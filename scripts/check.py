#!/usr/bin/env python3
"""Run portable checks and verify the extension-only, reproducible package."""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]


def check_package():
    spec = importlib.util.spec_from_file_location('extension_build', ROOT / 'build_vsix.py')
    builder = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(builder)
    filename = builder.build()
    first = hashlib.sha256(filename.read_bytes()).hexdigest()
    assert hashlib.sha256(builder.build().read_bytes()).hexdigest() == first, 'Build is not reproducible'
    with ZipFile(filename) as archive:
        expected = {'extension/' + name for name in builder.RUNTIME_FILES}
        assert set(archive.namelist()) == expected | {'[Content_Types].xml', 'extension.vsixmanifest'}
        for name in builder.RUNTIME_FILES:
            assert archive.read('extension/' + name) == (ROOT / name).read_bytes(), name
        for required in ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'CHANGELOG.md']:
            assert 'extension/' + required in expected
        package = json.loads(archive.read('extension/package.json'))
        assert package['version'] in filename.name
        assert package['license'] == 'SEE LICENSE IN LICENSE'
    print('PASS: %d runtime/documentation assets; reproducible VSIX; SHA-256 %s' % (len(expected), first), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--node', default=os.environ.get('NODE_EXECUTABLE') or shutil.which('node'))
    args = parser.parse_args()
    if not args.node:
        parser.error('Node.js is required for development checks; put node on PATH or pass --node /path/to/node')
    result = subprocess.run([sys.executable, '-B', '-m', 'unittest', 'discover', '-s', str(ROOT), '-p', 'test_*.py', '-v'], cwd=ROOT)
    if result.returncode:
        return result.returncode
    files = sorted(ROOT.glob('test_*.cjs'))
    failures = 0

    def run(path):
        try:
            result = subprocess.run([args.node, str(path)], cwd=ROOT, capture_output=True, text=True, timeout=120)
            return path, result.returncode, result.stdout + result.stderr
        except subprocess.TimeoutExpired:
            return path, 1, 'Test exceeded the 120-second development timeout.'

    with ThreadPoolExecutor(max_workers=4) as pool:
        for future in as_completed([pool.submit(run, path) for path in files]):
            path, code, output = future.result()
            print(('FAIL: ' if code else 'PASS: ') + path.name, flush=True)
            if code:
                failures += 1
                print(output, flush=True)
    print('%d/%d JavaScript suites passed.' % (len(files) - failures, len(files)), flush=True)
    if failures:
        return 1
    check_package()
    return 0


if __name__ == '__main__':
    sys.exit(main())
