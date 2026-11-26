"""Static shell delegation stays bounded and keeps submitting-job provenance."""
from pathlib import Path
import tempfile
import unittest

from scanner import Limits, follow_shell_wrappers, group_experiments, parse_shell


class WrapperTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='wrapper scanner ')
        self.root = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def write(self, name, content):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
        return path

    def parse(self, name, content):
        return parse_shell(self.root, self.write(name, content))

    def test_literal_and_dirname_wrappers_join_base_script_with_overrides(self):
        self.write('scripts/entry.py', 'raise RuntimeError("never execute project code")\n')
        base = self.parse('runfiles/base.sh', '''#SBATCH -J base
#SBATCH -o logs/base/%j.out
read -r -a METRICS <<< "${DISTANCE_METRICS:-cosine}"
python scripts/entry.py --metrics "${METRICS[@]}" --output-dir "${OUTPUT_DIR:-results/default}"
''')
        literal = self.parse('runfiles/literal.sh', '''#SBATCH -J wrapper
#SBATCH --cpus-per-task=7
#SBATCH -o logs/wrapper/%j.out
export DISTANCE_METRICS="${DISTANCE_METRICS:-cosine euclidean}"
export OUTPUT_DIR=results/wrapper
exec bash "runfiles/base.sh" "$@"
''')
        dirname = self.parse('runfiles/dirname.sh', '''#SBATCH -J dirname
export DISTANCE_METRICS=euclidean
exec bash "$(dirname "${BASH_SOURCE[0]}")/base.sh" "$@"
''')
        self.assertEqual(dirname['wrappers'][0]['target']['path'], 'runfiles/base.sh')
        stats = follow_shell_wrappers(self.root, [base, literal, dirname])
        groups = group_experiments([base, literal, dirname])
        self.assertEqual(len(groups), 1)
        self.assertEqual(groups[0]['command_count'], 3)
        self.assertEqual(stats, {'files_read': 2, 'commands_added': 2})
        command = literal['commands'][0]
        self.assertEqual(command['source']['path'], 'runfiles/base.sh')
        self.assertTrue(command['delegated'])
        self.assertEqual(command['delegation'][0]['path'], 'runfiles/literal.sh')
        self.assertEqual(command['arguments']['metrics'], ['cosine', 'euclidean'])
        self.assertEqual(dirname['commands'][0]['arguments']['metrics'], ['euclidean'])
        self.assertEqual(literal['job']['job-name']['value'], 'wrapper')
        self.assertEqual(literal['job']['cpus-per-task']['value'], '7')
        self.assertEqual(literal['logs'][0]['value'], 'logs/wrapper/%j.out')
        self.assertEqual(literal['outputs'][0]['value'], 'results/wrapper')
        self.assertEqual(literal['outputs'][0]['source']['path'], 'runfiles/base.sh')
        self.assertEqual(literal['outputs'][0]['command_index'], 0)
        self.assertEqual(command['argument_evidence']['metrics']['status'], 'candidate')
        self.assertTrue(any('forwarded arguments' in note for note in command['notes']))
        # Previous wrapper-only fallback IDs still migrate saved visibility.
        self.assertNotEqual(literal['legacy_experiment'], literal['experiment'])

    def test_nonexported_variables_do_not_leak_and_child_sbatch_is_not_applied(self):
        self.write('work/entry.py', '')
        self.write('work/base.sh', '''#SBATCH --chdir=outside
#SBATCH -J child
python entry.py --output-dir "${OUT:-results/default}"
''')
        run = self.parse('run.sh', '''#SBATCH -J actual
#SBATCH --chdir=work
OUT=results/not-exported
exec bash base.sh
''')
        follow_shell_wrappers(self.root, [run])
        self.assertEqual(run['commands'][0]['entry_source']['path'], 'work/entry.py')
        self.assertEqual(run['commands'][0]['arguments']['output-dir'], ['results/default'])
        self.assertEqual(run['job']['job-name']['value'], 'actual')

    def test_nested_chain_keeps_source_offsets_and_stops_cycles(self):
        self.write('entry.py', '')
        self.write('middle.sh', '#SBATCH -J mid\npython entry.py --output-dir results/middle\nexec bash last.sh\n')
        self.write('last.sh', '#SBATCH -J last\npython entry.py --output-dir results/last\nexec bash run.sh\n')
        run = self.parse('run.sh', '#SBATCH -J root\npython entry.py --output-dir results/root\nexec bash middle.sh\n')
        follow_shell_wrappers(self.root, [run])
        self.assertEqual([item['source']['path'] for item in run['commands']], ['run.sh', 'middle.sh', 'last.sh'])
        self.assertEqual([item['command_index'] for item in run['outputs']], [0, 1, 2])
        self.assertEqual(len(run['commands'][2]['delegation']), 2)
        stopped = run['wrappers'][0]['children'][0]['children'][0]
        self.assertEqual(stopped['status'], 'cycle')

    def test_depth_file_and_command_limits_are_enforced(self):
        self.write('entry.py', '')
        self.write('base.sh', '#SBATCH -J base\npython entry.py\npython entry.py --seed 1\nexec bash deeper.sh\n')
        self.write('deeper.sh', 'python entry.py --seed 2\n')
        for settings, expected in (({'wrapper_depth': 0}, 0), ({'wrapper_files': 0}, 0),
                                   ({'wrapper_commands': 1}, 1), ({'wrapper_depth': 1}, 2)):
            with self.subTest(settings=settings):
                run = self.parse('run.sh', '#SBATCH -J root\nexec bash base.sh\n')
                follow_shell_wrappers(self.root, [run], Limits(**settings))
                self.assertEqual(len(run['commands']), expected)

    def test_dynamic_external_and_bash_command_targets_are_never_followed(self):
        marker = self.root / 'must-not-exist'
        for command in ('exec bash "$(touch %s)/base.sh"' % marker,
                        'exec bash /tmp/not-this-repository.sh',
                        'exec bash -c "touch %s"' % marker):
            with self.subTest(command=command):
                run = self.parse('run.sh', '#SBATCH -J x\n' + command + '\n')
                follow_shell_wrappers(self.root, [run])
                self.assertEqual(run['commands'], [])
                self.assertIsNone(run['wrappers'][0]['target'])
        self.assertFalse(marker.exists())

    def test_exported_environment_is_bounded_and_not_serialized_after_following(self):
        self.write('base.sh', 'python missing.py --output-dir "${OUT:-results/default}"\n')
        run = self.parse('run.sh', '#SBATCH -J x\nexport OUT=' + 'a' * 50 + '\nexec bash base.sh\n')
        # Reparsing with a deliberately small cap must omit, rather than truncate,
        # the exported value and explicitly retain the uncertainty.
        run = parse_shell(self.root, self.root / 'run.sh', Limits(wrapper_environment_bytes=10))
        self.assertEqual(run['wrappers'][0]['exported_names'], [])
        follow_shell_wrappers(self.root, [run])
        self.assertNotIn('environment', run['wrappers'][0])
        self.assertEqual(run['commands'][0]['arguments']['output-dir'], ['results/default'])
        self.assertTrue(any('byte limit' in note for note in run['commands'][0]['notes']))

    def test_wrapper_variants_share_entry_and_parameter_family(self):
        self.write('project/compare.py', 'raise RuntimeError("never import")\n')
        base = self.parse('runs/compare.sh', """#SBATCH -J compare
read -r -a METRICS <<< "${METRICS:-cosine}"
read -r -a COMPONENTS <<< "${COMPONENTS:-gap}"
python project/compare.py --distance-metrics "${METRICS[@]}" --components "${COMPONENTS[@]}"
""")
        variants = [('euclidean', 'gap'), ('cosine euclidean', 'gap within between'), ('cosine', 'gap within between')]
        runs = [base]
        for index, (metrics, components) in enumerate(variants):
            runs.append(self.parse('runs/compare_%d.sh' % index, '#SBATCH -J variant\n'
                'export METRICS="%s"\nexport COMPONENTS="%s"\n'
                'exec bash "$(dirname "${BASH_SOURCE[0]}")/compare.sh"\n' % (metrics, components)))
        follow_shell_wrappers(self.root, runs)
        groups = group_experiments(runs)
        self.assertEqual(len(groups), 1)
        self.assertEqual(groups[0]['entry_path'], 'project/compare.py')
        self.assertEqual(len(groups[0]['members']), 4)
        self.assertEqual(groups[0]['command_count'], 4)
        parameters = {item['name']: item for item in groups[0]['stages'][0]['parameters']}
        self.assertCountEqual(parameters['distance-metrics']['options'],
                              [['cosine'], ['euclidean'], ['cosine', 'euclidean']])
        self.assertCountEqual(parameters['components']['options'],
                              [['gap'], ['gap', 'within', 'between']])
        for run in runs:
            self.assertEqual(len(run['commands']), 1)
            if run['wrappers']:
                self.assertEqual(run['commands'][0]['source']['path'], 'runs/compare.sh')


if __name__ == '__main__':
    unittest.main()
