"""Behavior checks for static parsing, provenance, and bounded read-only scanning."""
import json
import hashlib
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from scanner import (CodeIndex, Limits, REPRESENTATIVES, discover, index_artifacts,
                     group_experiments, parse_shell, scan, select_representatives, result_folder_summary,
                     unassigned_result_folder_summary, log_folder_summary)


class ScannerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def write(self, name, content):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
        return path

    def shell(self, content, name='run.sh'):
        return parse_shell(self.root, self.write(name, content))

    def test_arrays_defaults_and_sbatch_are_distinct(self):
        self.write('entry.py', 'raise RuntimeError("must never import")\n')
        run = self.shell('''#!/bin/bash
#SBATCH -J example
#SBATCH --cpus-per-task=8 # inline comment
#SBATCH --output=$OUT/%j.out
DATASETS=(cora "name with spaces" pubmed)
OUT="${RESULTS_ROOT:-${BASE:-results}/trial}"
read -r -a SEEDS <<< "${SEEDS:-1 2 3}"
# srun python no.py --datasets ignored
srun --cpus-per-task=$SLURM_CPUS_PER_TASK python -u -m entry \\
 --datasets "${DATASETS[@]}" --seeds "${SEEDS[@]}" --output-dir "$OUT" --gpu-idx -1
''')
        self.assertEqual(run['job']['cpus-per-task']['value'], '8')
        self.assertEqual(run['logs'][0]['value'], '$OUT/%j.out')
        self.assertEqual(len(run['commands']), 1)
        command = run['commands'][0]
        self.assertEqual(command['datasets'], ['cora', 'name with spaces', 'pubmed'])
        self.assertEqual(command['arguments']['seeds'], ['1', '2', '3'])
        self.assertEqual(command['arguments']['output-dir'], ['results/trial'])
        self.assertEqual(command['arguments']['gpu-idx'], ['-1'])
        self.assertIn('--cpus-per-task=8', command['tokens'])
        self.assertTrue(any('Environment default' in n for n in command['notes']))
        self.assertTrue(any('does not expand' in n for n in run['warnings']))

    def test_scalar_array_and_single_quoted_literal(self):
        run = self.shell('''#SBATCH -J x
ALL=(first second)
ONE=${ALL}
python missing.py --dataset "$ONE" --literal '$ONE'
''')
        self.assertEqual(run['commands'][0]['datasets'], ['first'])
        self.assertEqual(run['commands'][0]['arguments']['literal'], ['$ONE'])
        self.assertTrue(any('element 0' in n for n in run['commands'][0]['notes']))
        self.assertIsNone(run['commands'][0]['entry_source'])

    def test_command_array_conditional_and_append(self):
        self.write('entry.py', 'def train(): pass\ntrain()\n')
        run = self.shell('''#SBATCH -J array
COMMAND=(python -u entry.py --datasets a b)
if [[ -n "$UNKNOWN" ]]; then
 COMMAND+=(--output-dir results/shared)
fi
if "${COMMAND[@]}"; then
 echo done
fi
''')
        self.assertEqual(len(run['commands']), 1)
        self.assertEqual(run['commands'][0]['datasets'], ['a', 'b'])
        self.assertTrue(run['commands'][0]['conditional'])
        self.assertTrue(any('Conditional assignment' in n for n in run['commands'][0]['notes']))
        self.assertEqual(run['commands'][0]['argument_evidence']['output-dir']['status'], 'candidate')

    def test_cwd_and_substitution_remain_read_only(self):
        self.write('sub/entry.py', 'print("source only")\n')
        marker = self.root / 'should-not-exist'
        run = self.shell('''#SBATCH -J x
cd sub
OUT=$(touch %s)
python entry.py --output-dir "$OUT"
''' % marker)
        self.assertEqual(run['commands'][0]['entry_source']['path'], 'sub/entry.py')
        self.assertIn('touch', run['outputs'][0]['value'])
        self.assertFalse(marker.exists())
        self.assertTrue(any('unevaluated' in n for n in run['commands'][0]['notes']))

    def test_sbatch_header_stops_at_executable_line(self):
        run = self.shell('#SBATCH -J valid\necho hello\n#SBATCH -J ignored\n')
        self.assertEqual(run['job']['job-name']['value'], 'valid')
        self.assertTrue(any('ignored' in n for n in run['warnings']))

    def test_sbatch_single_quotes_and_underscore_output_flag(self):
        run = self.shell("#SBATCH -J 'quoted-name'\npython entry.py --output_dir results/example\n")
        self.assertEqual(run['job']['job-name']['value'], 'quoted-name')
        self.assertEqual(run['outputs'][0]['value'], 'results/example')

    def test_shell_background_and_redirections_are_not_python_output_arguments(self):
        suffixes = (' &', '&', ' 2>&1', ' 2>logs/error.log', '>logs/output.log',
                    ' &>logs/combined.log', ' | tee logs/job.log', ' && echo finished')
        for suffix in suffixes:
            with self.subTest(suffix=suffix):
                run = self.shell('#SBATCH -J operators\npython entry.py --output-dir results/plots%s\n' % suffix)
                command = run['commands'][0]
                self.assertEqual(command['arguments']['output-dir'], ['results/plots'])
                self.assertEqual(command['argument_items'][0]['values'], ['results/plots'])
                self.assertEqual([output['value'] for output in run['outputs']], ['results/plots'])
                self.assertEqual(command['raw'], 'python entry.py --output-dir results/plots' + suffix)
        quoted = self.shell('#SBATCH -J quoted\npython entry.py --label "&" --output-dir "results/plots&embeddings" &\n')
        self.assertEqual(quoted['commands'][0]['arguments']['label'], ['&'])
        self.assertEqual(quoted['outputs'][0]['value'], 'results/plots&embeddings')

    def test_output_folder_shortcuts_require_existing_directories_and_keep_declarations(self):
        self.write('entry.py', 'raise RuntimeError("never execute")\n')
        self.write('not-a-folder', 'plain file')
        (self.root / 'results/existing').mkdir(parents=True)
        (self.root / 'results/existing-prefix').mkdir()
        self.write('run.sh', '#SBATCH -J folders\npython entry.py --output-dir results/existing &\n'
                   'python entry.py --output-dir results/missing\n'
                   'python entry.py --output-dir not-a-folder\n'
                   'python entry.py --output-dir "$UNRESOLVED"\n'
                   'python entry.py --output-dir "results/$DATASET"\n'
                   'python entry.py --output-dir "results/existing-prefix/$DATASET"\n'
                   'python entry.py --output-dir "&"\n'
                   'python entry.py --output-csv tables/not-created.csv\n')
        snapshot = scan(self.root)
        run = snapshot['runs'][0]
        self.assertEqual([folder['path'] for folder in run['result_folders']], ['results/existing'])
        self.assertTrue(all(folder['exists'] and folder['source']['kind'] == 'directory'
                            for folder in run['result_folders']))
        self.assertEqual({output['value'] for output in run['outputs']},
                         {'results/existing', 'results/missing', 'not-a-folder', '$UNRESOLVED', 'results/$DATASET', 'results/existing-prefix/$DATASET', '&',
                          'tables/not-created.csv'})
        (self.root / 'tables').mkdir()
        restored = scan(self.root)['runs'][0]
        self.assertEqual({folder['path'] for folder in restored['result_folders']},
                         {'results/existing', 'tables'})
        self.assertFalse((self.root / 'tables/not-created.csv').exists())

    def test_output_directory_verification_is_bounded_cached_and_independent_of_sample(self):
        runs = []
        for number in range(3):
            (self.root / ('custom/%s' % number)).mkdir(parents=True)
            runs.append(self.shell('#SBATCH -J x\npython entry.py --output-dir custom/%s\n'
                                   'python entry.py --output-dir custom/%s\n' % (number, number),
                                   'run%s.sh' % number))
        artifacts, stats = index_artifacts(self.root, runs, Limits(output_path_checks=2, artifact_dirs=0))
        self.assertEqual(artifacts, [])
        self.assertEqual(stats['output_directory_checks'], 2)
        self.assertTrue(stats['output_directory_checks_truncated'])
        self.assertTrue(any('verification bounded' in warning for warning in stats['warnings']))
        folders = [folder for run in runs for folder in result_folder_summary(
            self.root, run, artifacts, stats['directory_paths'])]
        self.assertEqual({folder['path'] for folder in folders}, {'custom/0', 'custom/1'})
        with patch.object(Path, 'stat', side_effect=AssertionError('Summary must reuse metadata')), \
                patch('scanner.os.scandir', side_effect=AssertionError('Summary must not walk')):
            self.assertEqual(result_folder_summary(self.root, runs[2], artifacts, stats['directory_paths']), [])

    def test_output_directory_symlinks_cannot_escape_repository(self):
        with tempfile.TemporaryDirectory() as external:
            (self.root / 'outside').symlink_to(external, target_is_directory=True)
            run = self.shell('#SBATCH -J x\npython entry.py --output-dir outside\n')
            artifacts, stats = index_artifacts(self.root, [run], Limits())
            self.assertEqual(result_folder_summary(self.root, run, artifacts, stats['directory_paths']), [])

    def test_shell_wrapper_links_without_execution(self):
        self.write('runfiles/base.sh', '#SBATCH -J base\npython entry.py\n')
        run = self.shell('''#SBATCH -J wrapper
exec bash "$(dirname "${BASH_SOURCE[0]}")/base.sh"
''', 'runfiles/wrapper.sh')
        self.assertEqual(run['commands'], [])
        self.assertEqual(run['wrappers'][0]['target']['path'], 'runfiles/base.sh')

    def test_project_alias_relative_imports_recursion_and_dynamic_dispatch(self):
        self.write('pkg/__init__.py', '')
        self.write('pkg/data.py', 'def load_dataset():\n return 1\n')
        self.write('pkg/work.py', '''from .data import load_dataset as load
def train_once():
 load()
 train_once()
 trainer.fit()
''')
        self.write('entry.py', '''from pkg.work import train_once as fit
import pkg.data as source
raise RuntimeError("execution forbidden")
def main():
 source.load_dataset()
 {"train": fit}[unknown]()
main()
''')
        index = CodeIndex(self.root, Limits())
        steps, code = index.trace({'path': 'entry.py', 'line': 1})
        calls = code['calls']
        self.assertTrue(any(c.get('dispatch_candidate') and c['target']['path'] == 'pkg/work.py' for c in calls))
        self.assertTrue(any(c['target'] and c['target']['path'] == 'pkg/data.py' for c in calls))
        self.assertTrue(any(c['name'] == 'trainer.fit' and c['target'] is None for c in calls))
        self.assertIn('Training', [s['title'] for s in steps])
        self.assertIn('Loading data', [s['title'] for s in steps])
        descriptions = {step['title']: step['description'] for step in steps}
        self.assertIn('reading datasets', descriptions['Loading data'])
        self.assertIn('source.load_dataset', descriptions['Loading data'])
        self.assertIn('optimizing its parameters', descriptions['Training'])
        self.assertIn('trainer.fit', descriptions['Training'])
        self.assertIn('Branches and stage arguments are not evaluated', descriptions['Training'])
        self.assertLess(len(calls), 20)  # recursion visited once

    def test_shared_outputs_possible_explicit_json_provenance_linked(self):
        first = self.shell('#SBATCH -J a\n#SBATCH -o logs/%j.out\npython entry.py --output-dir results/shared\n', 'a.sh')
        second = self.shell('#SBATCH -J b\n#SBATCH -o logs/%j.out\npython entry.py --output-dir results/shared\n', 'b.sh')
        self.write('results/shared/plain.csv', 'accuracy\n0.8\n')
        self.write('results/shared/provenance.json', json.dumps({'run_file': 'a.sh'}))
        self.write('logs/123.out', 'body is deliberately not parsed')
        self.write('logs/unrelated.out', 'x')
        self.write('logs/123bad.out', 'x')
        artifacts, stats = index_artifacts(self.root, [first, second], Limits())
        plain = next(a for a in artifacts if a['path'].endswith('plain.csv'))
        self.assertEqual({m['status'] for m in plain['matches']}, {'possible'})
        self.assertEqual(len(plain['matches']), 2)
        explicit = next(a for a in artifacts if a['path'].endswith('provenance.json'))
        self.assertEqual(next(m['status'] for m in explicit['matches'] if m['run'] == 'a.sh'), 'linked')
        self.assertEqual(next(m['status'] for m in explicit['matches'] if m['run'] == 'b.sh'), 'possible')
        log = next(a for a in artifacts if a['path'] == 'logs/123.out')
        self.assertEqual(len(log['matches']), 2)
        self.assertTrue(all(m['status'] == 'possible' for m in log['matches']))
        self.assertFalse(next(a for a in artifacts if a['path'] == 'logs/unrelated.out')['matches'])
        self.assertFalse(next(a for a in artifacts if a['path'] == 'logs/123bad.out')['matches'])

    def test_conditional_paths_are_candidates_in_artifact_reasons(self):
        run = self.shell('''#SBATCH -J x
if [[ "$MODE" == "a" ]]; then
 OUT=results/a
else
 OUT=results/b
fi
python entry.py --output-dir "$OUT"
''')
        self.write('results/b/data.csv', 'x\n')
        self.assertEqual(run['outputs'][0]['status'], 'candidate')
        self.assertTrue(any('Earlier value' in n for n in run['commands'][0]['notes']))
        artifacts, _ = index_artifacts(self.root, [run], Limits())
        match = next(a for a in artifacts if a['path'].endswith('data.csv'))['matches'][0]
        self.assertEqual(match['status'], 'possible')
        self.assertIn('candidate', match['reason'])

    def test_duplicate_provenance_basenames_stay_possible(self):
        first = self.shell('#SBATCH -J a\npython entry.py\n', 'same.sh')
        second = self.shell('#SBATCH -J b\npython entry.py\n', 'nested/same.sh')
        self.write('results/provenance.json', '{"run_file":"same.sh"}')
        artifacts, _ = index_artifacts(self.root, [first, second], Limits())
        self.assertEqual(len(artifacts[0]['matches']), 2)
        self.assertTrue(all(m['status'] == 'possible' for m in artifacts[0]['matches']))
        self.assertTrue(all('ambiguous' in m['reason'] for m in artifacts[0]['matches']))

    def test_focus_prioritizes_selected_run_with_visible_caps(self):
        first = self.shell('#SBATCH -J a\npython entry.py --output-dir results/first\n', 'first.sh')
        second = self.shell('#SBATCH -J b\npython entry.py --output-dir results/selected\n', 'second.sh')
        for number in range(10):
            self.write('results/first/%d.csv' % number, 'a\n')
            self.write('results/selected/%d.csv' % number, 'b\n')
        artifacts, stats = index_artifacts(self.root, [first, second], Limits(artifact_files=4, artifact_per_root=3), focus='second.sh')
        self.assertEqual(stats['focus'], 'second.sh')
        self.assertTrue(stats['truncated'])
        self.assertEqual(sum(a['path'].startswith('results/selected/') for a in artifacts), 3)

    def test_discovery_and_artifact_bounds_with_symlink_cycle(self):
        self.write('run.sh', '#SBATCH -J x\npython entry.py --output-dir results/shared\n')
        self.write('dataset/ignore.sh', '#SBATCH -J forbidden\n')
        (self.root / 'cycle').symlink_to(self.root, target_is_directory=True)
        for index in range(30):
            self.write('results/shared/%d.json' % index, '{}')
        limits = Limits(artifact_files=5, artifact_entries=10)
        result = scan(self.root, limits)
        self.assertEqual(len(result['runs']), 1)
        self.assertLessEqual(len(result['artifacts']), 5)
        self.assertTrue(result['scan']['artifacts']['truncated'])
        self.assertFalse(any('dataset' in a['path'] for a in result['artifacts']))

    def test_oversized_source_and_metadata_are_not_read_whole(self):
        self.write('huge.py', 'x=1\n' * 200)
        index = CodeIndex(self.root, Limits(source_bytes=40))
        self.assertIsNone(index.load(self.root / 'huge.py'))
        self.assertTrue(any('byte limit' in n for n in index.warnings))
        run = self.shell('#SBATCH -J x\npython huge.py --output-dir results/shared\n')
        self.write('results/shared/large.json', '{"run_file":"run.sh", "payload":"' + 'x'*20000 + '"}')
        artifacts, stats = index_artifacts(self.root, [run], Limits())
        self.assertTrue(all(m['status'] == 'possible' for a in artifacts for m in a['matches']))
        self.assertEqual(stats['metadata_bytes'], 0)

    def test_external_artifacts_and_symlinks_not_followed(self):
        run = self.shell('#SBATCH -J x\npython entry.py --output-dir /etc\n')
        (self.root / 'results').mkdir()
        (self.root / 'results' / 'outside.json').symlink_to('/etc/passwd')
        artifacts, stats = index_artifacts(self.root, [run], Limits())
        self.assertEqual(artifacts, [])
        self.assertNotIn('/etc', stats['roots'])

    def test_families_preserve_repeated_options_and_omitted_flags(self):
        self.write('entry.py', 'print("never run")\n')
        first = self.shell('''#SBATCH -J first
python entry.py --dataset a --tag x --tag y --normalize
python entry.py --dataset a --tag x --tag z
''', 'family/first.sh')
        second = self.shell('''#SBATCH -J second
python entry.py --dataset b --tag x --tag y --normalize
python entry.py --dataset b --tag x --tag y --normalize
''', 'family/second.sh')
        before = json.dumps([r['commands'] for r in [first,second]], sort_keys=True)
        groups = group_experiments([first,second])
        self.assertEqual(len(groups),1)
        group = groups[0]
        self.assertEqual(group['command_count'],4)
        self.assertEqual(len(group['stages']),1)
        stage = group['stages'][0]
        self.assertEqual(len(stage['combinations']),3)
        self.assertEqual(sum(len(c['occurrences']) for c in stage['combinations']),4)
        parameters = {p['id']: p for p in stage['parameters']}
        self.assertEqual(parameters['tag:0']['options'], [['x']])
        self.assertEqual(parameters['tag:1']['options'], [['y'],['z']])
        self.assertIn(None,parameters['normalize:0']['options'])
        self.assertIn([],parameters['normalize:0']['options'])
        self.assertEqual(before,json.dumps([r['commands'] for r in [first,second]],sort_keys=True))

    def test_families_group_shared_entry_globally_and_separate_distinct_same_basename(self):
        self.write('entry.py','print("source only")\n')
        self.write('other.py','print("source only")\n')
        self.write('sub/entry.py','print("source only")\n')
        one = self.shell('#SBATCH -J a\npython entry.py --dataset a\n', 'family/one.sh')
        two = self.shell('#SBATCH -J b\npython entry.py --dataset b\n', 'elsewhere/two.sh')
        three = self.shell('#SBATCH -J c\ncd sub\npython entry.py --dataset c\n', 'family/three.sh')
        four = self.shell('#SBATCH -J d\npython entry.py\npython other.py\npython entry.py\n', 'family/four.sh')
        groups = group_experiments([one,two,three,four])
        self.assertEqual(len(groups),3)
        by_entry = {group['entry_path']: group for group in groups}
        self.assertEqual(by_entry['entry.py']['members'], [two['id'], four['id'], one['id']])
        self.assertEqual(by_entry['entry.py']['command_count'], 4)
        self.assertEqual(by_entry['entry.py']['folders'], ['elsewhere', 'family'])
        self.assertEqual(by_entry['entry.py']['folder'], '.')
        self.assertEqual(by_entry['entry.py']['label'], 'entry.py')
        self.assertEqual(by_entry['other.py']['members'], [four['id']])
        self.assertEqual(by_entry['sub/entry.py']['members'], [three['id']])
        self.assertEqual(four['experiments'], [by_entry['entry.py']['id'], by_entry['other.py']['id']])
        self.assertEqual(four['experiment'], by_entry['entry.py']['id'])
        self.assertEqual(by_entry['entry.py']['occurrences'], [
            {'run': two['id'], 'command': 0}, {'run': four['id'], 'command': 0},
            {'run': four['id'], 'command': 2}, {'run': one['id'], 'command': 0}])

    def test_global_groups_ignore_interpreter_cwd_and_environment_when_entry_file_matches(self):
        self.write('entry.py', 'raise RuntimeError("never execute")\n')
        (self.root / 'sub').mkdir()
        self.write('alias.py', '')
        (self.root / 'alias.py').unlink()
        (self.root / 'alias.py').symlink_to(self.root / 'entry.py')
        runs = [
            self.shell('#SBATCH -J a\npython entry.py --dataset a\n', 'runfiles/a.sh'),
            self.shell('#SBATCH -J b\ncd sub\n/env/other/python3 -u ../entry.py --dataset b\n', 'other/b.sh'),
            self.shell('#SBATCH -J c\nsource env.sh\npython -m entry --dataset c\n', 'third/c.sh'),
            self.shell('#SBATCH -J d\n/another/python alias.py --dataset d\n', 'elsewhere/d.sh'),
            self.shell('#SBATCH -J e\n$CONDA_PREFIX/bin/python entry.py --dataset e\n', 'fifth/e.sh'),
        ]
        before = json.dumps([run['commands'] for run in runs], sort_keys=True)
        groups = group_experiments(runs)
        self.assertEqual(len(groups), 1)
        group = groups[0]
        self.assertEqual(group['entry_path'], 'entry.py')
        self.assertEqual(group['command_count'], 5)
        self.assertEqual(group['folders'], ['elsewhere', 'fifth', 'other', 'runfiles', 'third'])
        self.assertEqual(len(group['stages']), 4)
        self.assertEqual({(stage['module'], stage['entry']) for stage in group['stages']},
                         {(False, 'entry.py'), (False, '../entry.py'), (True, 'entry'), (False, 'alias.py')})
        self.assertEqual(before, json.dumps([run['commands'] for run in runs], sort_keys=True))
        alias = runs[3]['commands'][0]
        self.assertEqual(alias['entry_source']['path'], 'alias.py')
        self.assertEqual(alias['canonical_entry_path'], 'entry.py')
        self.assertEqual(group['id'], group_experiments([runs[-1]])[0]['id'])

    def test_overlapping_multi_entry_launchers_do_not_merge_transitively(self):
        for name in ('a', 'b', 'c'):
            self.write(name + '.py', 'raise RuntimeError("never execute")\n')
        first = self.shell('#SBATCH -J ab\npython a.py --dataset first\npython b.py --dataset first\n', 'ab.sh')
        second = self.shell('#SBATCH -J bc\npython b.py --dataset second\npython c.py --dataset second\n', 'bc.sh')
        groups = group_experiments([first, second])
        by_entry = {group['entry_path']: group for group in groups}
        self.assertEqual(set(by_entry), {'a.py', 'b.py', 'c.py'})
        self.assertEqual(by_entry['a.py']['members'], ['ab.sh'])
        self.assertEqual(by_entry['b.py']['members'], ['ab.sh', 'bc.sh'])
        self.assertEqual(by_entry['c.py']['members'], ['bc.sh'])
        self.assertEqual(by_entry['b.py']['command_count'], 2)
        self.assertEqual(by_entry['b.py']['occurrences'], [
            {'run': 'ab.sh', 'command': 1}, {'run': 'bc.sh', 'command': 0}])
        for group in groups:
            refs = [reference for stage in group['stages'] for combo in stage['combinations']
                    for reference in combo['occurrences']]
            self.assertEqual(sorted(refs, key=lambda ref: (ref['run'], ref['command'])), group['occurrences'])

    def test_mixed_wrappers_and_dynamic_commands_do_not_prevent_known_script_grouping(self):
        self.write('entry.py', 'raise RuntimeError("never execute")\n')
        first = self.shell('#SBATCH -J mixed\npython entry.py\nexec bash other.sh\npython "$DYNAMIC.py"\n', 'mixed.sh')
        second = self.shell('#SBATCH -J plain\npython entry.py --dataset b\n', 'plain.sh')
        groups = group_experiments([first, second])
        self.assertEqual(len(groups), 2)
        script = next(group for group in groups if group['entry_path'])
        fallback = next(group for group in groups if group['entry_path'] is None)
        self.assertEqual(script['members'], ['mixed.sh', 'plain.sh'])
        self.assertEqual(script['command_count'], 2)
        self.assertEqual(fallback['members'], ['mixed.sh'])
        self.assertEqual(fallback['occurrences'], [{'run': 'mixed.sh', 'command': 1}])
        self.assertEqual(fallback['stages'][0]['entry'], '$DYNAMIC.py')

    def test_legacy_group_identity_retains_exact_previous_hash_for_visibility_migration(self):
        self.write('entry.py', 'raise RuntimeError("never execute")\n')
        run = self.shell('#SBATCH -J x\npython entry.py --dataset a\npython entry.py --dataset b\n', 'family/a.sh')
        key = ('family', 'family', (('entry.py', False, 'entry.py', '.', 'python'),))
        expected = 'experiment:' + hashlib.sha256(json.dumps(key, ensure_ascii=True).encode()).hexdigest()[:16]
        group_experiments([run])
        self.assertEqual(run['legacy_experiment'], expected)
        self.assertNotEqual(run['experiment'], expected)
        wrapper = self.shell('#SBATCH -J x\nexec bash other.sh\n', 'wrapper.sh')
        group_experiments([wrapper])
        key = ('launcher', 'wrapper.sh')
        expected = 'experiment:' + hashlib.sha256(json.dumps(key, ensure_ascii=True).encode()).hexdigest()[:16]
        self.assertEqual(wrapper['legacy_experiment'], expected)

    def test_output_declarations_retain_command_indices_on_same_shell_line(self):
        run = self.shell('#SBATCH -J x\npython a.py --output-dir results/a; python b.py --output-dir results/b\n')
        self.assertEqual([output['command_index'] for output in run['outputs']], [0, 1])
        self.assertEqual([output['source']['line'] for output in run['outputs']], [2, 2])
        folders = result_folder_summary(self.root, run, [], ['results/a', 'results/b'])
        self.assertEqual([folder['declarations'][0]['command_index'] for folder in folders], [0, 1])

    def test_static_missing_sources_group_and_keep_identity_when_restored(self):
        contents = [('#SBATCH -J a\npython -m pkg.missing --dataset a --alpha 0\n'
                     'python -m pkg.missing --dataset a --alpha 1\n', 'family/a.sh'),
                    ('#SBATCH -J b\npython -m pkg.missing --dataset b --alpha 0\n', 'family/b.sh')]
        runs = [self.shell(content, name) for content, name in contents]
        groups = group_experiments(runs)
        self.assertEqual(len(groups), 1)
        missing = groups[0]
        self.assertEqual(missing['command_count'], 3)
        self.assertEqual(missing['source_availability'], 'missing')
        self.assertTrue(missing['obsolete'])
        self.assertEqual(missing['stages'][0]['declared_entry_path'], 'pkg/missing.py')
        self.assertIsNone(missing['stages'][0]['entry_source'])
        self.assertIn('cannot be verified', missing['stages'][0]['source_warning'])
        self.assertEqual({p['name'] for p in missing['varied_parameters']}, {'dataset', 'alpha'})
        self.assertEqual(missing['grouping_evidence']['launchers'], 2)
        self.assertIn('obsolete', missing['basis'])
        self.write('pkg/missing.py', 'raise RuntimeError("source must not execute")\n')
        restored = group_experiments([self.shell(content, name) for content, name in contents])[0]
        self.assertEqual(missing['id'], restored['id'])
        self.assertEqual(restored['source_availability'], 'available')
        self.assertFalse(restored['obsolete'])
        self.assertIsNone(restored['stages'][0]['source_warning'])

    def test_static_missing_direct_files_group_with_distinct_launch_forms(self):
        direct = [self.shell('#SBATCH -J x\ncd sub\npython missing.py --dataset %s\n' % dataset,
                             'family/direct-%s.sh' % dataset) for dataset in ('a', 'b')]
        module = [self.shell('#SBATCH -J x\ncd sub\npython -m missing --dataset %s\n' % dataset,
                             'family/module-%s.sh' % dataset) for dataset in ('a', 'b')]
        groups = group_experiments(direct + module)
        self.assertEqual(len(groups), 1)
        self.assertEqual(len(groups[0]['members']), 4)
        self.assertTrue(groups[0]['obsolete'])
        self.assertEqual(groups[0]['entry_path'], 'sub/missing.py')
        self.assertEqual(len(groups[0]['stages']), 2)
        self.assertTrue(all(stage['declared_entry_path'] == 'sub/missing.py' for stage in groups[0]['stages']))

    def test_dynamic_invalid_external_targets_and_wrappers_remain_singletons(self):
        commands = ['python "$ENTRY.py"', 'python -m "src.$MODULE"',
                    'python -m src.invalid-module', 'python /outside/missing.py',
                    'cd "$PLACE"\npython missing.py', 'exec bash base.sh']
        runs = [self.shell('#SBATCH -J x\n%s --dataset %s\n' % (command, dataset),
                           'family/%d-%s.sh' % (index, dataset))
                for index, command in enumerate(commands) for dataset in ('a', 'b')]
        self.assertEqual(len(group_experiments(runs)), len(runs))
        self.assertTrue(all(command['declared_entry_path'] is None
                            for run in runs for command in run['commands']))

    def test_missing_source_symlink_escape_does_not_form_a_family(self):
        with tempfile.TemporaryDirectory() as external:
            (self.root / 'outside').symlink_to(external, target_is_directory=True)
            runs = [self.shell('#SBATCH -J x\npython outside/missing.py --dataset %s\n' % dataset,
                               'family/%s.sh' % dataset) for dataset in ('a', 'b')]
            self.assertTrue(all(run['commands'][0]['declared_entry_path'] is None for run in runs))
            self.assertEqual(len(group_experiments(runs)), 2)

    def test_result_folders_deduplicate_files_and_keep_provenance_local(self):
        run = self.shell('#SBATCH -J x\npython entry.py --output-dir results/run\npython entry.py --output-dir results/run\n')
        artifacts = [
            {'path':'results/run/data/a.csv','kind':'result','matches':[{'run':'run.sh','status':'possible'}]},
            {'path':'results/run/data/b.csv','kind':'result','matches':[{'run':'run.sh','status':'possible'}]},
            {'path':'results/run/manifest.json','kind':'result','matches':[{'run':'run.sh','status':'linked'}]},
            {'path':'results/run/job.log','kind':'log','matches':[{'run':'run.sh','status':'possible'}]},
        ]
        before = json.dumps(artifacts,sort_keys=True)
        folders = result_folder_summary(self.root,run,artifacts)
        self.assertEqual(len(folders),1)
        folder = folders[0]
        self.assertEqual(folder['display'],'results/run')
        self.assertEqual(folder['sampled_results'],3)
        self.assertEqual(folder['explicit_records'],1)
        self.assertEqual(folder['association'],'possible')
        self.assertIn('not inherited',folder['reason'])
        self.assertNotIn('a.csv',json.dumps(folder))
        self.assertEqual(json.dumps(artifacts,sort_keys=True),before)

    def test_log_folder_summary_deduplicates_declared_stdout_and_stderr(self):
        run = self.shell('''#SBATCH -J logs
#SBATCH --output=logs/homo/cora/%j.out
#SBATCH --error=logs/homo/cora/%j.err
python missing.py
''')
        folders = log_folder_summary(self.root, run, ['logs/homo/cora'])
        self.assertEqual(len(folders), 1)
        self.assertEqual(folders[0]['path'], 'logs/homo/cora')
        self.assertEqual(folders[0]['source'], {'path': 'logs/homo/cora', 'kind': 'directory'})
        self.assertEqual({declaration['kind'] for declaration in folders[0]['declarations']},
                         {'output', 'error'})
        self.assertEqual(folders[0]['declarations'][0]['source']['path'], 'run.sh')
        self.assertEqual(folders[0]['association'], 'declared')
        self.assertIn('does not establish job execution', folders[0]['reason'])

    def test_log_folders_use_sbatch_chdir_not_later_shell_cd(self):
        with_chdir = self.shell('''#SBATCH -J logs
#SBATCH --chdir=work
#SBATCH --output=logs/%j.out
cd later
python missing.py
''', 'with.sh')
        without_chdir = self.shell('''#SBATCH -J logs
#SBATCH --output=logs/%j.out
cd later
python missing.py
''', 'without.sh')
        self.assertEqual(log_folder_summary(self.root, with_chdir)[0]['path'], 'work/logs')
        self.assertEqual(log_folder_summary(self.root, without_chdir)[0]['path'], 'logs')

    def test_log_folders_never_invent_dynamic_or_unindexed_links_or_stat_paths(self):
        literal = self.shell('#SBATCH -J logs\n#SBATCH -o logs/known/%j.out\n')
        self.write('logs/known/existing.txt', 'existence alone must not create a link')
        shell_variable = self.shell('#SBATCH -J logs\n#SBATCH -o $LOGS/%j.out\nLOGS=logs/known\n')
        scheduler_parent = self.shell('#SBATCH -J logs\n#SBATCH -o logs/%x/%j.out\n')
        dynamic_chdir = self.shell('#SBATCH -J logs\n#SBATCH -D $WORK\n#SBATCH -o logs/%j.out\n')
        external = self.shell('#SBATCH -J logs\n#SBATCH -o /outside/logs/%j.out\n')
        with patch.object(Path, 'stat', side_effect=AssertionError('Unexpected filesystem stat')), \
                patch('scanner.os.scandir', side_effect=AssertionError('Unexpected directory walk')):
            unindexed = log_folder_summary(self.root, literal)[0]
            unresolved = [log_folder_summary(self.root, run, ['logs/known'])[0]
                          for run in (shell_variable, scheduler_parent, dynamic_chdir, external)]
        self.assertEqual(unindexed['path'], 'logs/known')
        self.assertIsNone(unindexed['source'])
        self.assertTrue(all(folder['path'] is None and folder['source'] is None for folder in unresolved))
        self.assertEqual(unresolved[0]['display'], '$LOGS')
        self.assertEqual(unresolved[1]['display'], 'logs/%x')

    def test_result_folders_keep_nested_roots_and_path_boundaries(self):
        run = self.shell('#SBATCH -J x\npython entry.py --output-dir results/run\npython entry.py --output-dir results/run/plots\n')
        artifacts = [
            {'path':'results/run/a.csv','kind':'result','matches':[{'run':'run.sh','status':'possible'}]},
            {'path':'results/run/plots/a.png','kind':'result','matches':[{'run':'run.sh','status':'possible'}]},
            {'path':'results/runtime/b.csv','kind':'result','matches':[{'run':'run.sh','status':'linked'}]},
        ]
        folders = {folder['path']:folder for folder in result_folder_summary(self.root,run,artifacts)}
        self.assertEqual(set(folders),{'results/run','results/run/plots','results/runtime'})
        self.assertTrue(all(folder['sampled_results']==1 for folder in folders.values()))

    def test_result_folders_resolve_cwd_and_omit_unverified_declarations(self):
        run = self.shell('#SBATCH -J x\ncd sub\npython entry.py --output-dir results/empty\npython entry.py --output-dir "$UNKNOWN"\n')
        folders = result_folder_summary(self.root,run,[],known_directories=['sub/results/empty'])
        concrete = next(folder for folder in folders if folder['path'])
        self.assertEqual(concrete['path'],'sub/results/empty')
        self.assertEqual(concrete['sampled_results'],0)
        self.assertIn('does not mean',concrete['reason'])
        self.assertEqual(concrete['source']['kind'],'directory')
        self.assertTrue(concrete['exists'])
        self.assertEqual(len(folders), 1)
        self.assertEqual(run['outputs'][1]['value'], '$UNKNOWN')

    def test_result_file_output_is_presented_as_its_folder(self):
        run = self.shell('#SBATCH -J x\npython entry.py --output results/summary.csv\n')
        artifacts = [{'path':'results/summary.csv','kind':'result','matches':[{'run':'run.sh','status':'possible'}]}]
        folders = result_folder_summary(self.root,run,artifacts)
        self.assertEqual(len(folders),1)
        self.assertEqual(folders[0]['path'],'results')
        self.assertEqual(folders[0]['sampled_results'],1)
        unindexed = result_folder_summary(self.root,run,[])
        self.assertEqual(unindexed, [])
        self.assertEqual(run['outputs'][0]['value'], 'results/summary.csv')
        verified = result_folder_summary(self.root,run,[], ['results'])[0]
        self.assertTrue(verified['exists'])
        self.assertIn('inferred', verified['reason'])

    def test_generated_destinations_and_references_have_distinct_roles(self):
        run = self.shell('''#SBATCH -J x
#SBATCH --output=logs/%j.out
python entry.py --output-root results/generated --results-root results/input --results-dir results/retained --analysis-dir results/analysis --graph-cache-dir results/cache --checkpoint-directory checkpoint/run
''')
        declarations = {item['flag']: item for item in run['outputs']}
        self.assertEqual(declarations['output-root']['role'], 'generated')
        self.assertTrue(all(item['role'] == 'reference' for flag, item in declarations.items()
                            if flag != 'output-root'))
        self.assertNotIn('logs/%j.out', {item['value'] for item in run['outputs']})
        artifacts = [
            {'path': 'results/input/claimed.json', 'kind': 'result',
             'matches': [{'run': 'run.sh', 'status': 'linked'}]},
            {'path': 'results/other/candidate.csv', 'kind': 'result',
             'matches': [{'run': 'run.sh', 'status': 'possible'}]},
            {'path': 'results/claimed/manifest.json', 'kind': 'result',
             'matches': [{'run': 'run.sh', 'status': 'linked'}]},
            {'path': 'logs/123.out', 'kind': 'log',
             'matches': [{'run': 'run.sh', 'status': 'possible'}]},
        ]
        folders = {folder['path']: folder for folder in result_folder_summary(
            self.root, run, artifacts, ['results/generated'])}
        self.assertEqual(folders['results/generated']['role'], 'generated')
        self.assertEqual(folders['results/input']['role'], 'reference')
        self.assertEqual(folders['results/input']['explicit_records'], 1)
        self.assertEqual(folders['results/other']['role'], 'reference')
        self.assertEqual(folders['results/claimed']['role'], 'evidence')
        self.assertEqual(folders['results/claimed']['association'], 'possible')
        self.assertIn('not inherited', folders['results/claimed']['reason'])
        self.assertNotIn('logs', folders)
        self.assertEqual(folders['results/input']['declarations'][0]['role'], 'reference')

    def test_file_output_aliases_use_parent_even_when_missing_or_extensionless(self):
        flags = ('output-csv', 'output-tex', 'output-plot', 'csv-output',
                 'latex-output', 'appendix-output', 'summary-output')
        for flag in flags:
            with self.subTest(flag=flag):
                run = self.shell('#SBATCH -J x\npython entry.py --%s tables/missing.anything\n' % flag)
                self.assertEqual(result_folder_summary(self.root, run, []), [])
                folder = result_folder_summary(self.root, run, [], ['tables'])[0]
                self.assertEqual(folder['path'], 'tables')
                self.assertEqual(folder['role'], 'generated')
                self.assertTrue(folder['declarations'][0]['file_shaped_output'])
                self.assertTrue(folder['exists'])
                self.assertEqual(folder['source'], {'path': 'tables', 'kind': 'directory'})
        run = self.shell('#SBATCH -J x\npython entry.py --summary-output tables/summary\n')
        self.assertEqual(result_folder_summary(self.root, run, [], ['tables'])[0]['path'], 'tables')
        run = self.shell('#SBATCH -J x\npython entry.py --output-dir results/plots.json --output-root results/embeddings.npz\n')
        artifacts = [{'path': 'results/plots.json/chart.png', 'kind': 'result',
                      'matches': [{'run': 'run.sh', 'status': 'possible'}]}]
        folders = result_folder_summary(self.root, run, artifacts, ['results/embeddings.npz'])
        self.assertEqual({folder['path'] for folder in folders},
                         {'results/plots.json', 'results/embeddings.npz'})
        self.assertTrue(all(not declaration['file_shaped_output'] for folder in folders
                            for declaration in folder['declarations']))

    def test_generated_destinations_are_sampled_before_other_launchers_logs(self):
        first = self.shell('#SBATCH -J logs\n#SBATCH --output=logs/early/%j.out\npython entry.py\n', 'first.sh')
        second = self.shell('#SBATCH -J plots\npython entry.py --output-root results/plots\n', 'second.sh')
        for number in range(10):
            self.write('logs/early/%d.out' % number, 'not a generated experiment result')
        for number in range(2):
            self.write('results/plots/%d.png' % number, 'binary payload must not be read')
        limits = Limits(artifact_files=2, artifact_entries=12)
        artifacts, stats = index_artifacts(self.root, [first, second], limits)
        self.assertEqual(stats['roots'][0], 'results/plots')
        self.assertEqual(len(artifacts), 2)
        self.assertTrue(all(artifact['path'].startswith('results/plots/') for artifact in artifacts))
        self.assertTrue(stats['truncated'])
        self.assertLessEqual(stats['entries'], limits.artifact_entries)

    def test_sbatch_log_with_json_extension_is_not_a_result_or_metadata(self):
        run = self.shell('#SBATCH -J x\n#SBATCH --output=logs/%j.json\npython entry.py --output-dir results/plots\n')
        self.write('logs/123.json', '{"run_file":"run.sh"}')
        artifacts, stats = index_artifacts(self.root, [run], Limits())
        log = next(artifact for artifact in artifacts if artifact['path'] == 'logs/123.json')
        self.assertEqual(log['kind'], 'log')
        self.assertEqual(stats['metadata_bytes'], 0)
        self.assertEqual(log['matches'][0]['status'], 'possible')
        folders = result_folder_summary(self.root, run, artifacts)
        self.assertEqual(folders, [])
        self.assertEqual(run['outputs'][0]['value'], 'results/plots')

    def test_unassigned_results_are_reported_as_folders_only(self):
        artifacts = [
            {'path':'results/unassigned/a.csv','kind':'result','matches':[]},
            {'path':'results/unassigned/b.json','kind':'result','matches':[]},
            {'path':'logs/job.out','kind':'log','matches':[]},
        ]
        folders = unassigned_result_folder_summary(artifacts)
        self.assertEqual(len(folders),1)
        self.assertEqual(folders[0]['path'],'results/unassigned')
        self.assertEqual(folders[0]['sampled_results'],2)
        self.assertNotIn('a.csv',json.dumps(folders))


class PortableRepositoryExamples(unittest.TestCase):
    """Integration fixtures are independent of the repository hosting this code."""
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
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

    def test_global_script_groups_include_launchers_from_all_folders(self):
        self.write('project/train.py', 'raise RuntimeError("static scan must never import")\n')
        paths = ['runs/train.sh', 'runs/variants/small.sh', 'other/baseline.sh']
        for index, path in enumerate(paths):
            entry = '-m project.train' if index == 1 else 'project/train.py'
            self.write(path, '#SBATCH -J train\npython %s --dataset dataset%d\n' % (entry, index))
        self.write('runs/retired.sh', '#SBATCH -J retired\npython -m project.removed --dataset old\n')
        files, discovery = discover(self.root, Limits())
        self.assertFalse(discovery['warnings'])
        runs = [parse_shell(self.root, path) for path in files]
        groups = group_experiments(runs)
        by_entry = {group['entry_path']: group for group in groups}
        group = by_entry['project/train.py']
        self.assertEqual(group['command_count'], 3)
        self.assertCountEqual(group['members'], paths)
        self.assertEqual(group['folders'], ['other', 'runs', 'runs/variants'])
        self.assertTrue(by_entry['project/removed.py']['obsolete'])
        run_by_id = {run['id']: run for run in runs}
        for group in groups:
            self.assertEqual(group['command_count'], len(group['occurrences']))
            for occurrence in group['occurrences']:
                command = run_by_id[occurrence['run']]['commands'][occurrence['command']]
                self.assertEqual(command['canonical_entry_path'], group['entry_path'])

    def test_output_roots_plots_and_table_destinations(self):
        examples = {
            'runs/train.sh': ('--output-root results/training', {'results/training'}),
            'runs/plots.sh': ('--results-dir results/input --output-dir results/report --plots-dir results/report/plots',
                             {'results/report', 'results/report/plots'}),
            'runs/table.sh': ('--output-csv results/audit/table.csv --output-tex results/audit/table.tex',
                             {'results/audit'}),
        }
        for name, (arguments, expected) in examples.items():
            with self.subTest(name=name):
                run = self.parse(name, '#SBATCH -J outputs\n#SBATCH -o logs/%%j.out\npython entry.py %s\n' % arguments)
                for directory in expected:
                    (self.root / directory).mkdir(parents=True, exist_ok=True)
                artifacts, stats = index_artifacts(self.root, [run], Limits())
                folders = result_folder_summary(self.root, run, artifacts, stats['directory_paths'])
                self.assertEqual({folder['path'] for folder in folders if folder['role'] == 'generated'}, expected)
                self.assertFalse(any(folder['path'].startswith('logs/') for folder in folders
                                     if folder['path'] is not None))
                if name.endswith('plots.sh'):
                    self.assertEqual(next(item['role'] for item in run['outputs'] if item['flag'] == 'results-dir'),
                                     'reference')

    def sweep(self, source_available=True):
        if source_available:
            self.write('project/train.py', 'def train(): pass\ntrain()\n')
        runs = []
        for dataset in ('small', 'medium', 'large'):
            commands = ['python -m project.train --dataset %s --model %s --alpha %s --normalize' %
                        (dataset, model, alpha) for model in ('gcn', 'sage') for alpha in ('0', '0.5', '1')]
            runs.append(self.parse('runs/sweep/%s.sh' % dataset, '#SBATCH -J sweep\n' + '\n'.join(commands) + '\n'))
        return runs

    def test_removed_entry_sweep_retains_complete_parameter_family(self):
        runs = self.sweep(source_available=False)
        group, = group_experiments(runs)
        self.assertEqual(group['command_count'], 18)
        self.assertEqual(group['grouping_evidence']['launchers'], 3)
        stage, = group['stages']
        self.assertEqual(stage['entry'], 'project.train')
        self.assertEqual(stage['declared_entry_path'], 'project/train.py')
        self.assertEqual(len(stage['combinations']), 18)
        parameters = {parameter['name']: parameter for parameter in stage['parameters']}
        self.assertEqual(len(parameters['dataset']['options']), 3)
        self.assertEqual(len(parameters['model']['options']), 2)
        self.assertEqual(parameters['alpha']['options'], [['0'], ['0.5'], ['1']])
        self.assertEqual(parameters['normalize']['options'], [[]])
        self.assertEqual({parameter['name'] for parameter in group['varied_parameters']}, {'dataset', 'model', 'alpha'})
        self.assertTrue(group['obsolete'])
        self.assertEqual(group['source_availability'], 'missing')
        self.assertIsNone(stage['entry_source'])

    def test_observed_sweep_combination_links_exact_launcher(self):
        runs = self.sweep()
        group, = group_experiments(runs)
        self.assertFalse(group['obsolete'])
        exact = [combo for combo in group['stages'][0]['combinations'] if
                 combo['values'].get('dataset:0') == ['medium'] and
                 combo['values'].get('model:0') == ['sage'] and
                 combo['values'].get('alpha:0') == ['0.5']]
        self.assertEqual(len(exact), 1)
        self.assertEqual(exact[0]['occurrences'][0]['run'], 'runs/sweep/medium.sh')

    def test_representatives_cover_groups_then_diverse_invocation_forms(self):
        self.write('project/train.py', '')
        self.write('project/evaluate.py', '')
        runs = [self.parse('runs/a.sh', '#SBATCH -J train\npython project/train.py\n'),
                self.parse('runs/b.sh', '#SBATCH -J train\npython project/train.py --seed 1\n'),
                self.parse('runs/c.sh', '#SBATCH -J train\npython project/train.py --seed 2\n'),
                self.parse('z/module.sh', '#SBATCH -J train\npython -m project.train --dataset small\n'),
                self.parse('runs/evaluate.sh', '#SBATCH -J evaluate\npython project/evaluate.py\n')]
        groups = group_experiments(runs)
        selected = select_representatives(runs, groups, limit=3)
        self.assertEqual(len(selected), 3)
        self.assertTrue(all(set(group['members']).intersection(selected) for group in groups))
        self.assertIn('runs/evaluate.sh', selected)
        self.assertIn('z/module.sh', selected, 'unseen module form and folder precede duplicate path forms')
        self.assertEqual(selected, select_representatives(list(reversed(runs)), list(reversed(groups)), limit=3))
        self.assertEqual(select_representatives(runs, groups, limit=0), [])
        self.assertEqual(REPRESENTATIVES, (), 'legacy compatibility constant contains no private paths')

    def test_scan_representative_flags_are_bounded_and_match_returned_ids(self):
        for index in range(12):
            self.write('project/task%d.py' % index, 'raise RuntimeError("never import")\n')
            self.write('runs/task%02d.sh' % index, '#SBATCH -J task\npython project/task%d.py\n' % index)
        first = scan(self.root)
        second = scan(self.root)
        selected = first['scan']['representatives']
        self.assertEqual(len(selected), 9)
        self.assertEqual(len(set(selected)), 9)
        self.assertEqual(selected, second['scan']['representatives'])
        self.assertCountEqual(selected, [run['id'] for run in first['runs'] if run['representative']])
        self.assertTrue(all(identifier in {run['id'] for run in first['runs']} for identifier in selected))

    def test_empty_repository_has_no_representatives(self):
        self.assertEqual(scan(self.root)['scan']['representatives'], [])
        self.assertEqual(select_representatives([], []), [])

    def test_cli_default_scans_working_directory(self):
        import subprocess
        import sys
        self.write('runs/example.sh', '#SBATCH -J cwd-example\npython missing.py\n')
        command = [sys.executable, '-I', str(Path(__file__).with_name('scanner.py').resolve())]
        completed = subprocess.run(command, cwd=self.root, check=True, capture_output=True, text=True, timeout=15)
        snapshot = json.loads(completed.stdout)
        self.assertEqual(snapshot['root'], str(self.root.resolve()))
        self.assertEqual([run['id'] for run in snapshot['runs']], ['runs/example.sh'])


if __name__ == '__main__':
    unittest.main()
