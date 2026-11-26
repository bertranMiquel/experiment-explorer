"""Candidate Python outputs are extracted without importing project code."""
from pathlib import Path
import tempfile
import time
import unittest

from python_outputs import extract_python_outputs
from scanner import CodeIndex, GENERATED_OUTPUT_FLAGS, Limits


class PythonOutputTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def write(self, name, text):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        return path

    def extract(self, text, name='entry.py', arguments=None, cwd='.', tokens=None, limits=None):
        self.write(name, text)
        index = CodeIndex(self.root, limits or Limits())
        command = {'source': {'path': 'run.sh', 'line': 2}, 'cwd': cwd,
                   'arguments': arguments or {}, 'tokens': tokens or []}
        return extract_python_outputs(index, {'path': name, 'line': 1}, command,
                                      GENERATED_OUTPUT_FLAGS | {'outdir'})

    def test_argparse_default_and_code_evidence(self):
        outputs, warnings = self.extract('''import argparse
from pathlib import Path
raise RuntimeError('must never execute')
p = argparse.ArgumentParser()
p.add_argument('--output-dir', type=Path, default=Path('results/plots'))
args = p.parse_args()
''')
        self.assertEqual([(out['flag'], out['value']) for out in outputs], [('output-dir', 'results/plots')])
        self.assertEqual(outputs[0]['source'], {'path': 'entry.py', 'line': 5})
        self.assertEqual(outputs[0]['origin'], 'python-default')
        self.assertEqual(outputs[0]['status'], 'candidate')
        self.assertFalse(warnings)

    def test_file_root_resolve_parent_and_parents(self):
        outputs, _ = self.extract('''from pathlib import Path as P
from argparse import ArgumentParser as AP
ROOT = P(__file__).resolve().parents[1]
OUT = ROOT / 'results' / 'embeddings'
p = AP()
p.add_argument('--output_root', default=OUT)
p.parse_args()
''', name='scripts/entry.py')
        self.assertEqual(outputs[0]['value'], 'results/embeddings')
        self.assertEqual(outputs[0]['flag'], 'output-root')

    def test_dest_alias_set_defaults_and_file_outputs(self):
        outputs, _ = self.extract('''import argparse
p=argparse.ArgumentParser()
p.add_argument('-o', '--destination', dest='output_dir', default='results/old')
p.add_argument('--output-csv', default='results/table.csv')
p.set_defaults(output_dir='results/new')
p.parse_args()
''')
        self.assertEqual({out['value'] for out in outputs}, {'results/new', 'results/table.csv'})
        self.assertEqual(next(out for out in outputs if out['flag'] == 'output-dir')['source']['line'], 5)

    def test_set_defaults_before_add_argument(self):
        outputs, _ = self.extract('''from argparse import ArgumentParser
p=ArgumentParser()
p.set_defaults(output_dir='results/earlier')
p.add_argument('--output-dir')
p.parse_args()
''')
        self.assertEqual(outputs[0]['value'], 'results/earlier')
        self.assertEqual(outputs[0]['source']['line'], 3)

    def test_default_in_project_parser_builder(self):
        self.write('project/__init__.py', '')
        self.write('project/cli.py', '''from argparse import ArgumentParser
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
def build_parser():
    p=ArgumentParser()
    p.add_argument('--output-dir', type=Path, default=ROOT/'results/rewirings')
    return p
''')
        outputs, _ = self.extract('''from project.cli import build_parser
def main():
    parser=build_parser()
    args=parser.parse_args()
if __name__ == '__main__':
    main()
''', name='scripts/run.py')
        self.assertEqual(outputs[0]['value'], 'results/rewirings')
        self.assertEqual(outputs[0]['source'], {'path': 'project/cli.py', 'line': 6})

    def test_parser_passed_to_helper(self):
        outputs, _ = self.extract('''import argparse
def add_outputs(parser):
    parser.add_argument('--outdir', default='results/connectivity_metrics')
def main():
    p=argparse.ArgumentParser()
    add_outputs(p)
    return p.parse_args()
main()
''')
        self.assertEqual(outputs[0]['value'], 'results/connectivity_metrics')

    def test_explicit_normalized_alias_suppresses_default(self):
        outputs, _ = self.extract('''import argparse
p=argparse.ArgumentParser()
p.add_argument('--output_dir', default='results/default')
p.parse_args()
''', arguments={'output-dir': ['results/explicit']})
        self.assertFalse(outputs)

    def test_short_alias_suppresses_default(self):
        outputs, _ = self.extract('''import argparse
p=argparse.ArgumentParser()
p.add_argument('-o', '--output-dir', default='results/default')
p.parse_args()
''', tokens=['python', 'entry.py', '-o', 'results/explicit'])
        self.assertFalse(outputs)

    def test_required_output_has_no_invented_default(self):
        outputs, warnings = self.extract('''import argparse
p=argparse.ArgumentParser()
p.add_argument('--output-dir', required=True, default='results/not_a_default')
p.parse_args()
''')
        self.assertFalse(outputs)
        self.assertTrue(any('required' in warning for warning in warnings))

    def test_unresolved_environment_factory_is_not_executed(self):
        outputs, warnings = self.extract('''import argparse, os
def factory():
    return os.environ['RESULTS']
p=argparse.ArgumentParser()
p.add_argument('--output-dir', default=factory())
p.parse_args()
''')
        self.assertFalse(outputs)
        self.assertTrue(any('unresolved Python default' in warning for warning in warnings))

    def test_outside_root_and_symlink_escape_are_excluded(self):
        outside = Path(self.temp.name).parent / 'not-an-output-here'
        self.root.joinpath('escape').symlink_to(outside, target_is_directory=True)
        outputs, warnings = self.extract('''import argparse
p=argparse.ArgumentParser()
p.add_argument('--output-dir', default='escape/plots')
p.parse_args()
''')
        self.assertFalse(outputs)
        self.assertTrue(any('outside the repository' in warning for warning in warnings))

    def test_relative_paths_follow_launch_cwd(self):
        outputs, _ = self.extract('''from pathlib import Path
import argparse
p=argparse.ArgumentParser()
p.add_argument('--output-dir', default=Path.cwd()/'plots')
p.parse_args()
''', cwd='work')
        self.assertEqual(outputs[0]['value'], 'work/plots')
        self.assertEqual(outputs[0]['cwd'], '.')

    def test_unresolved_cwd_does_not_borrow_scanner_cwd(self):
        outputs, warnings = self.extract('''from pathlib import Path
import argparse
p=argparse.ArgumentParser()
p.add_argument('--output-dir', default='plots')
p.parse_args()
''', cwd='$SUBMISSION_ROOT')
        self.assertFalse(outputs)
        self.assertTrue(any('unresolved launch working directory' in warning for warning in warnings))

    def test_os_path_join_and_module_constants(self):
        outputs, _ = self.extract('''import os
import argparse
ROOT=os.path.dirname(os.path.dirname(__file__))
p=argparse.ArgumentParser()
p.add_argument('--output-dir', default=os.path.join(ROOT, 'results', 'reports'))
p.parse_args()
''', name='scripts/main.py')
        self.assertEqual(outputs[0]['value'], 'results/reports')

    def test_hardcoded_writer_output_has_actual_producer(self):
        outputs, _ = self.extract('''from pathlib import Path
import matplotlib.pyplot as plt
OUT=Path('results/plots')
plt.savefig(OUT/'plot.pdf')
(OUT/'summary.json').write_text('{}')
''')
        self.assertEqual({out['value'] for out in outputs}, {'results/plots/plot.pdf', 'results/plots/summary.json'})
        self.assertTrue(all(out['origin'] == 'python-writer' for out in outputs))
        self.assertTrue(all(out['file_shaped_output'] for out in outputs))
        self.assertEqual(outputs[0]['producer_source'], {'path': 'entry.py', 'line': 4})

    def test_input_default_is_only_promoted_at_actual_writer_path(self):
        outputs, _ = self.extract('''import argparse
from pathlib import Path
p=argparse.ArgumentParser()
p.add_argument('--input-dir', type=Path, default=Path('results/progressive_bidirectionality'))
a=p.parse_args()
root=a.input_dir
data.to_csv(root/'statistics/strategy_minus_random.csv')
''')
        self.assertEqual(outputs[0]['value'], 'results/progressive_bidirectionality/statistics/strategy_minus_random.csv')
        self.assertEqual(outputs[0]['producer_source']['line'], 7)
        self.assertEqual(outputs[0]['origin'], 'python-writer')

    def test_string_default_is_converted_to_path_for_writer_namespace(self):
        outputs, _ = self.extract('''from argparse import ArgumentParser
from pathlib import Path
p=ArgumentParser()
p.add_argument('--input-dir', type=Path, default='results/input')
args=p.parse_args()
data.to_csv(args.input_dir/'plots/report.csv')
''')
        self.assertEqual(outputs[0]['value'], 'results/input/plots/report.csv')

    def test_custom_argument_type_does_not_guess_transformed_default(self):
        outputs, warnings = self.extract('''from argparse import ArgumentParser
from pathlib import Path
def custom_path(value):
    return Path('different/runtime/root')/value
p=ArgumentParser()
p.add_argument('--output-dir', type=custom_path, default='results/apparent')
p.parse_args()
''')
        self.assertFalse(outputs)
        self.assertTrue(any('unresolved Python default' in warning for warning in warnings))

    def test_writer_helper_gets_known_path_parameter(self):
        outputs, _ = self.extract('''from pathlib import Path
def save_paper_figure(fig, path):
    fig.savefig(path)
def main():
    root=Path('results/study')
    save_paper_figure(unknown_figure, root/'plots/final.pdf')
main()
''')
        self.assertEqual(outputs[0]['value'], 'results/study/plots/final.pdf')
        self.assertEqual(outputs[0]['producer_source']['line'], 3)

    def test_dynamic_final_filename_retains_only_inferred_writer_folder(self):
        outputs, _ = self.extract('''from pathlib import Path
def save_paper_figure(fig, output_path):
    output_path=Path(output_path)
    fig.savefig(output_path)
def main():
    root=Path('results/study')
    path=root/'plots'/f'{unknown_dataset}_accuracy.pdf'
    save_paper_figure(unknown_figure, path)
main()
''')
        self.assertEqual(len(outputs), 1)
        self.assertEqual(outputs[0]['value'], 'results/study/plots')
        self.assertEqual(outputs[0]['flag'], 'output-dir')
        self.assertFalse(outputs[0]['file_shaped_output'])
        self.assertEqual(outputs[0]['producer_source']['line'], 4)
        self.assertIn('inferred', outputs[0]['basis'])
        self.assertTrue(any('final filename is unresolved' in note for note in outputs[0]['notes']))

    def test_dynamic_arbitrary_subpath_does_not_promote_input_root(self):
        outputs, warnings = self.extract('''from pathlib import Path
root=Path('results/input')
figure.savefig(root/unknown_subpath)
''')
        self.assertFalse(outputs)
        self.assertTrue(any('no path was guessed' in warning for warning in warnings))

    def test_dynamic_fstring_with_literal_subdirectories_is_not_filename(self):
        outputs, _ = self.extract('''from pathlib import Path
root=Path('results/input')
figure.savefig(root/f'{unknown_subpath}/plot.pdf')
''')
        self.assertFalse(outputs)

    def test_torch_numpy_and_open_writer_destinations(self):
        outputs, _ = self.extract('''import torch, numpy as np
torch.save(embedding, 'results/embeddings.pt')
np.save('results/embeddings.npy', embedding)
with open('results/summary.json', 'w') as stream:
    stream.write('{}')
''')
        self.assertEqual({out['value'] for out in outputs}, {'results/embeddings.pt', 'results/embeddings.npy', 'results/summary.json'})

    def test_log_checkpoint_input_paths_are_not_outputs(self):
        outputs, _ = self.extract('''import torch
from pathlib import Path
torch.save(model, 'checkpoints/latest.pt')
Path('logs/job.txt').write_text('log')
Path('dataset/derived.json').write_text('{}')
table.to_csv('results/report.csv')
''')
        self.assertEqual([out['value'] for out in outputs], ['results/report.csv'])

    def test_default_output_root_preferred_over_individual_writer_paths(self):
        outputs, _ = self.extract('''import argparse
from pathlib import Path
p=argparse.ArgumentParser()
p.add_argument('--output-dir', type=Path, default=Path('results/study'))
args=p.parse_args()
table.to_csv(args.output_dir/'scores.csv')
''')
        self.assertEqual([out['value'] for out in outputs], ['results/study'])

    def test_project_side_effects_and_commands_are_never_executed(self):
        sentinel = self.root/'executed'
        outputs, _ = self.extract('''import os, subprocess
from pathlib import Path
Path(%r).write_text('side effect must not occur')
subprocess.run(['touch', %r])
os.system('false')
''' % (str(sentinel), str(sentinel)))
        self.assertFalse(sentinel.exists())
        self.assertFalse(outputs)

    def test_time_and_recursive_bounds(self):
        self.write('entry.py', 'def recurse():\n    recurse()\nrecurse()\n')
        index=CodeIndex(self.root, Limits())
        index.deadline=time.monotonic()-1
        outputs, warnings=extract_python_outputs(index, {'path':'entry.py'}, {'cwd':'.','arguments':{}}, GENERATED_OUTPUT_FLAGS)
        self.assertFalse(outputs)
        self.assertTrue(any('bound' in warning for warning in warnings))
        index=CodeIndex(self.root, Limits())
        outputs, warnings=extract_python_outputs(index, {'path':'entry.py'}, {'cwd':'.','arguments':{}}, GENERATED_OUTPUT_FLAGS)
        self.assertFalse(outputs)
        self.assertTrue(any('bound' in warning for warning in warnings))


if __name__ == '__main__':
    unittest.main()
