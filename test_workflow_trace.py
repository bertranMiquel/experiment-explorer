"""Workflow inference checks use source fixtures, never imported experiments."""
from pathlib import Path
import tempfile
import unittest

from scanner import CodeIndex, Limits


class WorkflowTraceTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)

    def tearDown(self):
        self.directory.cleanup()

    def trace(self, source):
        (self.root / 'entry.py').write_text(source)
        _, code = CodeIndex(self.root, Limits()).trace({'path': 'entry.py', 'line': 1})
        return code['workflow']

    def test_connected_calls_keep_source_order_and_output_writer(self):
        flow = self.trace('''import argparse
from pathlib import Path
def load_dataset(): return []
def train_model(data): return data
def export_embeddings(data, destination):
 destination.write_text(str(data))
def main():
 parser = argparse.ArgumentParser()
 parser.add_argument('--output-dir', type=Path)
 args = parser.parse_args()
 out = args.output_dir
 data = load_dataset()
 model = train_model(data)
 export_embeddings(model, out / 'embeddings.csv')
if __name__ == '__main__': main()
''')
        self.assertEqual([node['title'] for node in flow['nodes']], ['load_dataset', 'train_model', 'export_embeddings'])
        self.assertEqual(len(flow['edges']), 2)
        self.assertEqual(flow['edges'][0]['from'], flow['nodes'][0]['id'])
        self.assertTrue(all(edge['basis'] == 'inferred' for edge in flow['edges']))
        self.assertEqual(flow['nodes'][0]['output_flags'], [])
        self.assertFalse(flow['nodes'][0]['writer'])
        self.assertEqual(flow['nodes'][-1]['output_flags'], ['output-dir'])
        self.assertTrue(flow['nodes'][-1]['writer'])
        self.assertIn('branches', flow['note'])

    def test_destination_arguments_do_not_confuse_inputs_and_outputs(self):
        flow = self.trace('''import argparse
import torch
def main():
 parser = argparse.ArgumentParser()
 parser.add_argument('--output-dir')
 parser.add_argument('--plots-dir', dest='pictures')
 args = parser.parse_args()
 data = load_dataset(args.output_dir)
 torch.save(data, args.pictures)
 frame.to_csv(args.output_dir)
 status = args.output_dir.parent / f'{args.output_dir.name}_status' / 'status.json'
 status.write_text('status')
main()
''')
        by_name = {node['title']: node for node in flow['nodes']}
        self.assertEqual(by_name['load_dataset']['output_flags'], [])
        self.assertEqual(by_name['torch.save']['output_flags'], ['plots-dir'])
        self.assertEqual(by_name['frame.to_csv']['output_flags'], ['output-dir'])
        self.assertEqual(by_name['status.write_text']['output_flags'], [])

    def test_returned_and_alternative_branches_do_not_become_one_sequence(self):
        flow = self.trace('''def main():
 if plots_only:
  plot_results()
  return
 data = load_dataset()
 if mode:
  train_model(data)
 else:
  evaluate(data)
 save_results(data)
main()
''')
        names = {node['id']: node['title'] for node in flow['nodes']}
        edges = {(names[edge['from']], names[edge['to']]) for edge in flow['edges']}
        self.assertNotIn(('plot_results', 'load_dataset'), edges)
        self.assertNotIn(('train_model', 'evaluate'), edges)
        self.assertIn(('load_dataset', 'train_model'), edges)
        self.assertIn(('load_dataset', 'evaluate'), edges)
        self.assertIn(('train_model', 'save_results'), edges)
        self.assertIn(('evaluate', 'save_results'), edges)

    def test_project_imports_aliases_and_separate_output_paths(self):
        (self.root / 'writer.py').write_text('''def make_figures(root):
 folder = root / 'plots'
 figure.savefig(folder / 'plot.png')
def save_embeddings(destination):
 array.to_csv(destination / 'embedding.csv')
''')
        flow = self.trace('''import argparse
from writer import make_figures as render, save_embeddings
def main():
 parser = argparse.ArgumentParser()
 parser.add_argument('--output-dir')
 parser.add_argument('--plots-dir')
 args = parser.parse_args()
 render(args.plots_dir)
 save_embeddings(args.output_dir)
main()
''')
        by_name = {node['title']: node for node in flow['nodes']}
        self.assertEqual(by_name['render']['output_flags'], ['plots-dir'])
        self.assertEqual(by_name['render']['target']['path'], 'writer.py')
        self.assertEqual(by_name['save_embeddings']['output_flags'], ['output-dir'])

    def test_bounds_keep_late_training_and_writer_visible(self):
        flow = self.trace('''import argparse
def main():
 parser = argparse.ArgumentParser()
 parser.add_argument('--output-dir')
 args = parser.parse_args()
''' + ''.join(' compute_metric_%d()\n' % i for i in range(30)) + ''' train_model()
 frame.to_csv(args.output_dir)
main()
''')
        self.assertLessEqual(len(flow['nodes']), 12)
        self.assertTrue(flow['partial'])
        self.assertIn('train_model', [node['title'] for node in flow['nodes']])
        self.assertIn('frame.to_csv', [node['title'] for node in flow['nodes']])

    def test_training_branch_writer_is_not_loading(self):
        flow = self.trace("""import argparse
from pathlib import Path
def load_data(): return []
def train_once(data): return data
def save_json(value, destination):
 destination.write_text(str(value))
def report_only(destination):
 destination.write_text('report')
def main():
 parser = argparse.ArgumentParser()
 parser.add_argument('--output-dir', type=Path)
 args = parser.parse_args()
 if reports_only:
  report_only(args.output_dir / 'report.json')
  return
 data = load_data()
 model = train_once(data)
 save_json(model, args.output_dir / 'trained.json')
main()
""")
        writers = [node for node in flow['nodes'] if 'output-dir' in node['output_flags']]
        self.assertTrue(writers)
        self.assertTrue(all(node['writer'] for node in writers))
        self.assertTrue(all(node['category'] != 'Loading data' for node in writers))
        self.assertIn('train_once', [node['title'] for node in flow['nodes']])
        self.assertIn('save_json', [node['title'] for node in writers], 'training-path writer remains visible alongside report-only branches')


if __name__ == '__main__':
    unittest.main()
