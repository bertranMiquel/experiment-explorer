#!/usr/bin/env python3
"""Prepare GitHub preview release checksums and notes without publishing."""
import argparse
import hashlib
import json
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check-tag', action='store_true')
    args = parser.parse_args()
    version = json.loads((ROOT / 'package.json').read_text())['version']
    if args.check_tag:
        tag = os.environ.get('GITHUB_REF_NAME')
        if tag != 'v' + version:
            raise SystemExit('Release tag must equal v' + version)
        return
    archive = ROOT / ('experiment-explorer-' + version + '.vsix')
    if not archive.is_file():
        raise SystemExit('Build and check the VSIX before preparing release assets.')
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    (ROOT / 'SHA256SUMS.txt').write_text(digest + '  ' + archive.name + '\n')
    notes = (
        '# Experiment Explorer ' + version + ' — public preview\n\n'
        'A local VS Code explorer for Slurm/Python experiment launchers.\n\n'
        'Download `' + archive.name + '`, run **Extensions: Install from VSIX…** '
        'in VS Code and open a trusted experiment workspace. Requires VS Code '
        '1.85+ and Python 3.9+ on the workspace host.\n\n'
        'Try the synthetic `examples/demo` project first. The extension groups '
        'launchers by Python entry, links source and output folders, surfaces '
        'logs, and supports collections, pins, parameter coverage and briefs.\n\n'
        'Scanning is bounded and local. Workflow explanations are static '
        'inferences; they do not establish the conceptual experiment pipeline '
        'or job execution. No jobs are submitted. Launcher edits require an '
        'explicit reviewed apply/save action.\n\n'
        'See the README and CHANGELOG for features and extraction limits. '
        '`SHA256SUMS.txt` records the downloadable VSIX digest.\n'
    )
    (ROOT / 'RELEASE_NOTES.md').write_text(notes)
    print('Prepared release notes and checksum for ' + archive.name)


if __name__ == '__main__':
    main()
