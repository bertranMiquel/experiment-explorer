"""Integration checks for Python destinations missing from launcher arguments."""
from pathlib import Path
import tempfile
import unittest

from scanner import scan


class OutputFallbackTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)

    def tearDown(self):
        self.directory.cleanup()

    def write(self, path, content):
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)
        return target

    def test_python_default_indexes_folder_without_changing_cli_or_files(self):
        entry = self.write('entry.py', '''import argparse
from pathlib import Path
Path('must-not-run').write_text('bad')
def main():
 parser = argparse.ArgumentParser()
 parser.add_argument('--output-dir', type=Path, default=Path('results/default'))
 args = parser.parse_args()
 frame.to_csv(args.output_dir / 'embeddings.csv')
main()
''')
        shell = self.write('run.sh', '#SBATCH -J example\n#SBATCH -o logs/%j.out\npython entry.py --dataset cora\n')
        result = self.write('results/default/embeddings.csv', 'x,y\n1,2\n')
        before = {path: path.read_bytes() for path in (entry, shell, result)}
        snapshot = scan(self.root)
        run = snapshot['runs'][0]
        self.assertNotIn('output-dir', run['commands'][0]['arguments'])
        folder = next(folder for folder in run['result_folders'] if folder['path'] == 'results/default')
        self.assertEqual(folder['role'], 'generated')
        declaration = folder['declarations'][0]
        self.assertEqual(declaration['origin'], 'python-default')
        self.assertEqual(declaration['source']['path'], 'entry.py')
        self.assertEqual(declaration['status'], 'candidate')
        self.assertEqual(declaration['command_index'], 0)
        self.assertEqual(folder['association'], 'possible')
        self.assertIn('Python', folder['reason'])
        self.assertEqual(run['log_folders'][0]['display'], 'logs')
        self.assertFalse((self.root / 'must-not-run').exists())
        self.assertEqual(before, {path: path.read_bytes() for path in before})

    def test_explicit_outputs_win_per_invocation_in_multi_script_launcher(self):
        source = '''import argparse
p=argparse.ArgumentParser()
p.add_argument('--output-dir', default='results/default')
args=p.parse_args()
'''
        self.write('a.py', source)
        self.write('b.py', source.replace('results/default', 'results/second'))
        self.write('run.sh', '#SBATCH -J test\npython a.py --output-dir results/explicit\npython b.py\n')
        run = scan(self.root)['runs'][0]
        values = [(output['command_index'], output['value']) for output in run['outputs']]
        self.assertIn((0, 'results/explicit'), values)
        self.assertIn((1, 'results/second'), values)
        self.assertNotIn((0, 'results/default'), values)
        self.assertTrue(all(output.get('origin') == 'python-default' for output in run['outputs'] if output['command_index'] == 1))

    def test_unresolved_explicit_argument_is_not_replaced_by_python_default(self):
        self.write('entry.py', '''import argparse
p=argparse.ArgumentParser()
p.add_argument('--output-dir', default='results/default')
''')
        self.write('run.sh', '#SBATCH -J test\npython entry.py --output-dir "$UNKNOWN"\n')
        run = scan(self.root)['runs'][0]
        self.assertEqual(len(run['outputs']), 1)
        self.assertIn('$UNKNOWN', run['outputs'][0]['value'])
        self.assertNotIn('origin', run['outputs'][0])

    def test_short_argument_variants_do_not_share_the_wrong_writer_destination(self):
        self.write('entry.py', '''import argparse
from pathlib import Path
p=argparse.ArgumentParser()
p.add_argument('-o', '--output', type=Path, default=Path('results/default.csv'))
args=p.parse_args()
frame.to_csv(args.output)
''')
        self.write('run.sh', '#SBATCH -J test\npython entry.py -o results/one.csv\npython entry.py -o results/two.csv\n')
        run = scan(self.root)['runs'][0]
        values = {(output['command_index'], output['value']) for output in run['outputs']}
        self.assertEqual(values, {(0, 'results/one.csv'), (1, 'results/two.csv')})

    def test_reference_argument_does_not_block_file_default_and_missing_source_stays_unknown(self):
        self.write('entry.py', '''import argparse
from pathlib import Path
p=argparse.ArgumentParser()
p.add_argument('--results-dir', default='results/input')
p.add_argument('--output-csv', type=Path, default=Path('tables/summary.csv'))
''')
        self.write('run.sh', '#SBATCH -J test\npython entry.py --results-dir results/input\npython removed.py\n')
        (self.root / 'tables').mkdir()
        snapshot = scan(self.root)
        run = snapshot['runs'][0]
        generated = [folder for folder in run['result_folders'] if folder['role'] == 'generated']
        self.assertEqual([folder['path'] for folder in generated], ['tables'])
        self.assertEqual(generated[0]['declarations'][0]['command_index'], 0)
        self.assertEqual(generated[0]['declarations'][0]['origin'], 'python-default')
        self.assertTrue(next(group for group in snapshot['groups'] if group['entry_path'] == 'removed.py')['obsolete'])
        self.assertFalse(any(output['command_index'] == 1 for output in run['outputs']))


if __name__ == '__main__':
    unittest.main()
