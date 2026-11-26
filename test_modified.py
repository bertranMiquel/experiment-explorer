"""Last-modified ordering is based only on bounded launcher source reads."""
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from scanner import Limits, follow_shell_wrappers, group_experiments, parse_shell, scan


class ModifiedTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='modified scanner ')
        self.root = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def write(self, name, content, modified=None):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
        if modified is not None:
            os.utime(path, (modified, modified))
        return path

    def parse(self, name, content='python entry.py\n', modified=None):
        return parse_shell(self.root, self.write(name, content, modified))

    def test_launcher_uses_fstat_of_open_source(self):
        path = self.write('runfiles/test.sh', '#SBATCH -J example\npython entry.py\n', 1700000000.125)
        expected = path.stat().st_mtime
        actual_fstat = os.fstat
        with patch('scanner.os.fstat', wraps=actual_fstat) as stat:
            run = parse_shell(self.root, path)
        self.assertEqual(stat.call_count, 1)
        self.assertEqual(run['modified'], expected)
        self.assertEqual(run['modified_source'], {'path': 'runfiles/test.sh', 'line': 1})
        self.assertEqual(run['commands'][0]['entry'], 'entry.py')

    def test_read_limit_and_source_are_preserved(self):
        path = self.write('run.sh', '#SBATCH -J example\n' + '# more source\n' * 100, 1700000001)
        before, modified = path.read_bytes(), path.stat().st_mtime
        run = parse_shell(self.root, path, Limits(source_bytes=25))
        self.assertEqual(run['modified'], modified)
        self.assertIn('Shell file truncated at source byte limit', run['warnings'])
        self.assertEqual(path.read_bytes(), before)
        self.assertEqual(path.stat().st_mtime, modified)

    def test_fstat_failure_keeps_readable_launcher(self):
        path = self.write('run.sh', '#SBATCH -J kept\npython entry.py\n')
        with patch('scanner.os.fstat', side_effect=OSError('unavailable')):
            run = parse_shell(self.root, path)
        self.assertEqual(run['job']['job-name']['value'], 'kept')
        self.assertEqual(len(run['commands']), 1)
        self.assertIsNone(run['modified'])
        self.assertIsNone(run['modified_source'])
        json.dumps(run, allow_nan=False)

    def test_nonfinite_source_timestamp_stays_unknown(self):
        path = self.write('run.sh', 'python entry.py\n')
        for value in [None, True, '2026-11-25', float('nan'), float('inf'), -float('inf'), 10**400]:
            with self.subTest(value=value), patch('scanner.os.fstat', return_value=SimpleNamespace(st_mtime=value)):
                run = parse_shell(self.root, path)
                self.assertIsNone(run['modified'])
                self.assertIsNone(run['modified_source'])
                json.dumps(run, allow_nan=False)

    def test_newest_launcher_is_shared_across_its_script_groups_and_fallback(self):
        self.write('a.py', '')
        self.write('b.py', '')
        shared = self.parse('runfiles/shared.sh', 'python a.py\npython b.py\n', 100)
        newer = self.parse('runfiles/newer.sh', 'python a.py\n', 200)
        fallback = self.parse('runfiles/opaque.sh', '#SBATCH -J opaque\nsrun external-command\n', 300)
        groups = {group['entry_path']: group for group in group_experiments([shared, newer, fallback])}
        self.assertEqual(groups['a.py']['modified'], 200)
        self.assertEqual(groups['a.py']['modified_source']['path'], newer['path'])
        self.assertEqual(groups['b.py']['modified'], 100)
        self.assertEqual(groups['b.py']['modified_source']['path'], shared['path'])
        self.assertEqual(groups[None]['modified'], 300)
        self.assertEqual(groups[None]['modified_source']['path'], fallback['path'])

    def test_group_ignores_unknown_or_invalid_values(self):
        runs = [self.parse('runfiles/%d.sh' % index) for index in range(9)]
        for run, value in zip(runs, [None, False, '2026-11-25', float('nan'), float('inf'), -float('inf'), 10**400, -10, 0]):
            run['modified'] = value
        group = group_experiments(runs)[0]
        self.assertEqual(group['modified'], 0)
        self.assertEqual(group['modified_source']['path'], 'runfiles/8.sh')
        group = group_experiments(runs[:-1])[0]
        self.assertEqual(group['modified'], -10)
        self.assertEqual(group['modified_source']['path'], 'runfiles/7.sh')

    def test_group_with_no_known_timestamp_stays_unknown(self):
        runs = [self.parse('runfiles/%d.sh' % index) for index in range(2)]
        runs[0].pop('modified')
        runs[1]['modified'] = None
        group = group_experiments(runs)[0]
        self.assertIsNone(group['modified'])
        self.assertIsNone(group['modified_source'])
        json.dumps(group, allow_nan=False)

    def test_tied_group_timestamp_source_is_deterministic(self):
        first = self.parse('runfiles/a.sh', modified=100)
        second = self.parse('runfiles/b.sh', modified=100)
        for runs in [[first, second], [second, first]]:
            group = group_experiments(runs)[0]
            self.assertEqual(group['modified'], 100)
            self.assertEqual(group['modified_source']['path'], first['path'])

    def test_shell_delegate_does_not_replace_submitting_launcher_timestamp(self):
        self.write('entry.py', '')
        self.write('runfiles/base.sh', 'python entry.py\n', 500)
        submitter = self.parse('runfiles/wrapper.sh', '#SBATCH -J wrapper\nexec bash runfiles/base.sh\n', 100)
        follow_shell_wrappers(self.root, [submitter])
        self.assertEqual(submitter['commands'][0]['source']['path'], 'runfiles/base.sh')
        self.assertEqual(submitter['modified'], 100)
        group = group_experiments([submitter])[0]
        self.assertEqual(group['modified'], 100)
        self.assertEqual(group['modified_source']['path'], 'runfiles/wrapper.sh')

    def test_scan_does_not_use_python_result_or_log_dates(self):
        self.write('entry.py', 'raise RuntimeError("do not execute project code")\n', 700)
        launcher = self.write('runfiles/test.sh', '#SBATCH -J test\n#SBATCH -o logs/test.log\n'
                              'python entry.py --output-dir results/test\n', 100)
        self.write('results/test/metrics.csv', 'accuracy\n1\n', 800)
        self.write('logs/test.log', 'not an execution status\n', 900)
        before = {path: (path.read_bytes(), path.stat().st_mtime) for path in self.root.rglob('*') if path.is_file()}
        snapshot = scan(self.root, Limits(total_seconds=3, artifact_seconds=1))
        self.assertEqual(len(snapshot['runs']), 1)
        self.assertEqual(snapshot['runs'][0]['modified'], launcher.stat().st_mtime)
        self.assertEqual(snapshot['groups'][0]['modified'], 100)
        self.assertEqual(snapshot['groups'][0]['modified_source']['path'], 'runfiles/test.sh')
        for path, (content, modified) in before.items():
            self.assertEqual(path.read_bytes(), content)
            self.assertEqual(path.stat().st_mtime, modified)


if __name__ == '__main__':
    unittest.main()
