#!/usr/bin/env python3
"""Bounded, static experiment navigation. Never executes or imports project code."""
import argparse
import ast
import hashlib
import importlib.util
from collections import deque
from dataclasses import dataclass, field
import json
import math
import os
from pathlib import Path
import re
import shlex
import time

# The host launches with Python -I, so load this bundled helper by exact path
# instead of adding the workspace or script directory to module search paths.
_workflow_spec = importlib.util.spec_from_file_location('_experiment_workflow_trace',
    Path(__file__).with_name('workflow_trace.py'))
_workflow_module = importlib.util.module_from_spec(_workflow_spec)
_workflow_spec.loader.exec_module(_workflow_module)
build_workflow = _workflow_module.build_workflow
_outputs_spec = importlib.util.spec_from_file_location('_experiment_python_outputs',
    Path(__file__).with_name('python_outputs.py'))
_outputs_module = importlib.util.module_from_spec(_outputs_spec)
_outputs_spec.loader.exec_module(_outputs_module)
extract_python_outputs = _outputs_module.extract_python_outputs

SCHEMA = 1
SKIP = {'.git', '.agents', '.codex', '.aws', '.venv', 'venv', 'env', 'node_modules',
        '__pycache__', '.pytest_cache', '.ruff_cache', 'dataset', 'datasets', 'data',
        'checkpoint', 'checkpoints', 'lightning_logs', 'wandb', 'results', 'logs',
        'figures', 'tables', 'experiment_explorer'}
# Kept as an empty compatibility constant for older scanner integrations.
# Representative launchers are selected from each scan, never from project names.
REPRESENTATIVES = ()
SHORT = {'J': 'job-name', 'o': 'output', 'e': 'error', 'c': 'cpus-per-task',
         't': 'time', 'p': 'partition', 'N': 'nodes', 'n': 'ntasks', 'a': 'array',
         'A': 'account', 'D': 'chdir', 'q': 'qos', 'G': 'gpus'}
GENERATED_OUTPUT_FLAGS = {'output-dir', 'output-directory', 'output-root', 'output',
                          'out-dir', 'outdir', 'save-dir', 'report-dir', 'plots-dir', 'plot-dir',
                          'output-csv', 'output-tex', 'output-plot', 'csv-output',
                          'latex-output', 'appendix-output', 'summary-output'}
FILE_OUTPUT_FLAGS = {'output-csv', 'output-tex', 'output-plot', 'csv-output',
                     'latex-output', 'appendix-output', 'summary-output'}
# These flags can refer to retained inputs, caches or checkpoints. Keep their
# paths available to the bounded index without presenting them as generated results.
REFERENCE_OUTPUT_FLAGS = {'results-dir', 'results-root', 'analysis-dir',
                          'graph-cache-dir', 'checkpoint-directory'}
OUTPUT_FLAGS = GENERATED_OUTPUT_FLAGS | REFERENCE_OUTPUT_FLAGS
ARTIFACT_SUFFIXES = {'.json', '.jsonl', '.csv', '.tsv', '.txt', '.log', '.out', '.err',
                     '.pdf', '.png', '.svg', '.jpg', '.jpeg', '.tex', '.yaml', '.yml',
                     '.npz', '.npy', '.pt', '.pth', '.pkl', '.ckpt', '.parquet', '.html'}


def output_role(declaration):
    return 'generated' if declaration['flag'].replace('_', '-') in GENERATED_OUTPUT_FLAGS else 'reference'


def is_file_output(declaration):
    flag = declaration['flag'].replace('_', '-')
    return bool(declaration.get('file_shaped_output')) or flag in FILE_OUTPUT_FLAGS or (flag == 'output' and
        Path(declaration['value']).suffix.lower() in ARTIFACT_SUFFIXES)


def inside(root, path):
    try:
        path.resolve().relative_to(root.resolve())
        return True
    except (ValueError, OSError, RuntimeError):
        return False


def location(path, line=1):
    return {'path': str(path), 'line': int(line)}


def modified_time(value):
    """Return a finite filesystem timestamp; unknown dates remain JSON null."""
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        try:
            if math.isfinite(value):
                return value
        except OverflowError:
            pass
    return None


@dataclass
class Limits:
    shell_files: int = 500
    discovery_entries: int = 6000
    source_bytes: int = 1_000_000
    modules: int = 80
    calls: int = 450
    call_depth: int = 5
    wrapper_depth: int = 4
    wrapper_files: int = 80
    wrapper_commands: int = 450
    wrapper_environment_bytes: int = 16_384
    artifact_entries: int = 3500
    artifact_files: int = 900
    artifact_dirs: int = 250
    artifact_per_root: int = 100
    artifact_entries_per_root: int = 600
    artifact_depth: int = 7
    artifact_seconds: float = 4.0
    artifact_bytes: int = 512_000
    output_path_checks: int = 600
    total_seconds: float = 25.0


@dataclass
class Value:
    values: list = field(default_factory=list)
    array: bool = False
    notes: list = field(default_factory=list)


def words(text):
    """Keep single-quoted dollars literal; otherwise use shell lexical quoting."""
    saved = []
    def protect(match):
        saved.append(match.group(0)[1:-1])
        return '__LITERAL_%d__' % (len(saved) - 1)
    text = re.sub(r"'[^']*'", protect, text)
    try:
        result = shlex.split(text, comments=True, posix=True)
    except ValueError:
        return [], ['Unsupported or unbalanced shell quoting']
    return result, saved


def expand(text, env):
    """Literal variables, arrays and nested defaults; no shell evaluation."""
    notes = []
    # Whole-array expansion preserves elements, including spaces in quoted items.
    full = re.fullmatch(r'\$\{([A-Za-z_]\w*)\[([@*]|\d+)\]\}', text)
    if full:
        value = env.get(full[1])
        if value:
            if full[2] == '@':
                return Value(value.values[:], True, value.notes[:])
            if full[2] == '*':
                return Value([' '.join(value.values)], False, value.notes[:])
            index = int(full[2])
            if index < len(value.values):
                return Value([value.values[index]], False, value.notes[:])
        return Value([text], False, ['Unresolved array ' + full[1]])

    def replacement(expr, original):
        default = re.fullmatch(r'([A-Za-z_]\w*)(:-|-)(.*)', expr, re.S)
        if default:
            name, op, fallback = default.groups()
            value = env.get(name)
            if value and (value.values or op == '-') and not any('Conditional' in n for n in value.notes):
                notes.extend(value.notes)
                return value.values[0] if value.values else ''
            notes.append('Environment default assumed for ' + name + '; submission environment may override it')
            resolved = expand(fallback, env)
            notes.extend(resolved.notes)
            return ' '.join(resolved.values)
        if re.fullmatch(r'[A-Za-z_]\w*', expr):
            value = env.get(expr)
            if value:
                notes.extend(value.notes)
                if value.array and len(value.values) > 1:
                    notes.append(expr + ' is an array; scalar reference selects element 0')
                return value.values[0] if value.values else ''
        indexed = re.fullmatch(r'([A-Za-z_]\w*)\[(\d+)\]', expr)
        if indexed and indexed[1] in env:
            value = env[indexed[1]]
            if int(indexed[2]) < len(value.values):
                notes.extend(value.notes)
                return value.values[int(indexed[2])]
        notes.append('Unresolved shell expansion ' + original)
        return original

    def braces(value):
        output, i = '', 0
        while i < len(value):
            if value[i:i+2] == '${':
                depth, end = 1, i + 2
                while end < len(value) and depth:
                    if value[end:end+2] == '${':
                        depth += 1
                        end += 2
                    elif value[end] == '}':
                        depth -= 1
                        end += 1
                    else:
                        end += 1
                if depth:
                    notes.append('Unbalanced shell expansion')
                    return output + value[i:]
                output += replacement(value[i+2:end-1], value[i:end])
                i = end
            else:
                output += value[i]
                i += 1
        return output

    # Resolve braced expressions first; do not recursively substitute unknowns.
    result = braces(text)
    result = re.sub(r'\$(?!\{)([A-Za-z_]\w*|[0-9@?#])',
                    lambda m: replacement(m[1], m[0]), result)
    if '$(' in result or '`' in result:
        notes.append('Command substitution/arithmetic left unevaluated')
    return Value([result], False, list(dict.fromkeys(notes)))


def shell_command_prefix(text):
    """Keep the first shell command, excluding unquoted control/redirection syntax.

    This is lexical only: substitutions remain unevaluated, and quoted '&' or
    '>' characters remain ordinary argument text. In particular, a background
    operator must never become another value of the preceding Python option.
    """
    quote, nested, index = None, [], 0
    while index < len(text):
        character = text[index]
        if character == '\\' and quote != "'":
            index += 2
            continue
        if quote:
            if character == quote:
                quote = None
            index += 1
            continue
        if character in "\"'`":
            quote = character
        elif text[index:index+2] in {'${', '$('}:
            nested.append('}' if text[index+1] == '{' else ')')
            index += 1
        elif nested and character == nested[-1]:
            nested.pop()
        elif not nested and character in '&|<>':
            prefix = text[:index]
            if character in '<>':
                # The descriptor in `2>file` belongs to the shell, not Python.
                prefix = re.sub(r'(?<!\S)\d+$', '', prefix)
            return prefix.rstrip()
        index += 1
    return text


def shell_boundary(token):
    return bool(re.fullmatch(r'[;&|<>]+|\d*[<>]&?\d*', token))


def tokenize(text, env, details=False, command=False):
    if command:
        text = shell_command_prefix(text)
    tokens, literals = words(text)
    if tokens == [] and literals and literals[0].startswith('Unsupported'):
        return ([], literals, []) if details else ([], literals)
    result, notes, token_notes = [], [], []
    for token in tokens:
        value = expand(token, env)
        # Literal markers are restored only after variable expansion.
        for item in value.values:
            item = re.sub(r'__LITERAL_(\d+)__', lambda m: literals[int(m[1])], item)
            result.append(item)
            token_notes.append(value.notes[:])
        notes.extend(value.notes)
    unique = list(dict.fromkeys(notes))
    return (result, unique, token_notes) if details else (result, unique)


def logical_lines(text):
    pending, start = '', 1
    for number, line in enumerate(text.splitlines(), 1):
        if not pending:
            start = number
        stripped = line.strip()
        if stripped.startswith('#') and not pending:
            yield number, stripped
            continue
        pending += (' ' if pending else '') + stripped.rstrip('\\').rstrip()
        continued = stripped.endswith('\\')
        # Multiline literal/command arrays only. Bash expressions are not evaluated.
        array_open = re.match(r'^(?:export\s+)?\w*\+?=\(', pending)
        if continued or (array_open and not re.search(r'\)\s*(?:#.*)?$', pending)):
            continue
        yield start, pending
        pending = ''
    if pending:
        yield start, pending


def parse_arguments(tokens):
    arguments, positionals, current = {}, [], None
    for token in tokens:
        if token.startswith('--'):
            key, sep, value = token[2:].partition('=')
            current = key
            arguments.setdefault(key, [])
            if sep:
                arguments[key].append(value)
        elif current:
            arguments[current].append(token)
        else:
            positionals.append(token)
    return arguments, positionals


def argument_items(tokens):
    """Retain option occurrence/order for parameter previews (including repeats)."""
    items, counts, current = [], {}, None
    for token in tokens:
        if token.startswith('--'):
            name, sep, value = token[2:].partition('=')
            occurrence = counts.get(name, 0)
            counts[name] = occurrence + 1
            current = {'id': '%s:%d' % (name, occurrence), 'name': name,
                       'occurrence': occurrence, 'values': [value] if sep else []}
            items.append(current)
        elif current:
            current['values'].append(token)
    return items


def argument_evidence(tokens, token_notes):
    result, current = {}, None
    for token, notes in zip(tokens, token_notes):
        if token.startswith('--'):
            current = token[2:].partition('=')[0]
            result.setdefault(current, [])
        if current:
            result[current].extend(notes)
    return {key: {'status': 'candidate' if values else 'literal/resolved',
                  'notes': list(dict.fromkeys(values))} for key, values in result.items()}


def python_command(tokens):
    # Restrict detection to the command position, after known launch prefixes.
    pos = 0
    while pos < len(tokens):
        token = tokens[pos]
        base = token.rsplit('/', 1)[-1]
        if token in {'exec', 'then', 'else', 'env', 'if', '!'} or re.match(r'^\w+=', token):
            pos += 1
        elif base == 'srun':
            pos += 1
            while pos < len(tokens) and tokens[pos].startswith('-'):
                flag = tokens[pos]
                pos += 1
                if '=' not in flag and flag not in {'--exclusive', '--overlap', '--unbuffered', '-u'} and pos < len(tokens):
                    pos += 1
        else:
            break
    if pos >= len(tokens) or not re.fullmatch(r'python(?:\d+(?:\.\d+)*)?', tokens[pos].rsplit('/', 1)[-1]):
        return None
    interpreter = tokens[pos]
    pos += 1
    while pos < len(tokens) and tokens[pos].startswith('-') and tokens[pos] != '-m':
        if tokens[pos] in {'-c', '-'}:
            return None
        pos += 1
    if pos >= len(tokens):
        return None
    module = tokens[pos] == '-m'
    pos += int(module)
    if pos >= len(tokens):
        return None
    return interpreter, module, tokens[pos], tokens[pos+1:]


def shell_wrapper(root, path, segment, env, exported, cwd, line, conditional, limits):
    """Recognize a literal bash delegation without evaluating shell syntax."""
    # This one command substitution has a known lexical meaning for the file
    # currently being inspected. All other substitutions remain unresolved.
    dirname = r'\$\(\s*dirname\s+(?:"?\$\{BASH_SOURCE\[0\]\}"?|"?\$0"?)\s*\)'
    directory_marker = '__EXPLORER_WRAPPER_DIRECTORY__'
    rewritten = re.sub(dirname, directory_marker, segment)
    tokens, notes = tokenize(rewritten, env, command=True)
    tokens = [token.replace(directory_marker, str(path.parent)) for token in tokens]
    index = int(bool(tokens and tokens[0] == 'exec'))
    if index >= len(tokens) or tokens[index].rsplit('/', 1)[-1] != 'bash':
        return None
    index += 1
    while index < len(tokens) and tokens[index].startswith('-'):
        option = tokens[index]
        index += 1
        if option == '--':
            break
        if not re.fullmatch(r'-[euxvET]+', option):
            return {'command': segment.strip(), 'source': location(path.relative_to(root).as_posix(), line),
                    'target': None, 'notes': ['Unsupported bash option; delegation not followed']}
    environment, environment_bytes = {}, 0
    for name in sorted(exported):
        if name not in env:
            continue
        value = env[name]
        size = len(name.encode('utf-8')) + sum(len(item.encode('utf-8')) for item in value.values + value.notes)
        if environment_bytes + size > limits.wrapper_environment_bytes:
            notes.append('Exported environment byte limit reached; omitted ' + name)
            continue
        environment[name] = {'values': value.values[:], 'array': value.array, 'notes': value.notes[:]}
        environment_bytes += size
    wrapper = {'command': segment.strip(), 'source': location(path.relative_to(root).as_posix(), line),
               'target': None, 'cwd': cwd, 'conditional': conditional, 'notes': notes,
               'environment': environment, 'exported_names': sorted(environment)}
    if index >= len(tokens):
        wrapper['notes'].append('No literal shell target found')
        return wrapper
    token = tokens[index]
    wrapper['arguments'] = tokens[index+1:]
    if wrapper['arguments']:
        wrapper['notes'].append('Wrapper positional arguments are not propagated; target parameters remain static candidates')
    if any(c in (cwd + token) for c in '$`*?[]{};|<>()') or Path(token).suffix != '.sh':
        wrapper['notes'].append('Dynamic or unsupported shell target; delegation not followed')
        return wrapper
    target = Path(os.path.normpath(str(root / cwd / token)))
    if inside(root, target):
        wrapper['declared_target'] = target.relative_to(root).as_posix()
        if target.is_file():
            wrapper['target'] = location(wrapper['declared_target'])
        else:
            wrapper['notes'].append('Declared shell target is missing')
    else:
        wrapper['notes'].append('Shell target leaves the repository; delegation not followed')
    return wrapper


def parse_shell(root, path, limits=None, inherited_env=None, inherited_cwd='.', honor_sbatch=True):
    limits = limits or Limits()
    modified = None
    with path.open('rb') as stream:
        raw = stream.read(limits.source_bytes+1)
        try:
            # Use the same open file as the bounded source read. A stat failure
            # must not discard launcher content that was successfully read.
            modified = modified_time(os.fstat(stream.fileno()).st_mtime)
        except OSError:
            pass
    text = raw[:limits.source_bytes].decode('utf-8', errors='replace')
    rel = path.relative_to(root).as_posix()
    run = {'id': rel, 'path': rel, 'source': location(rel), 'job': {}, 'commands': [],
           'variables': [], 'outputs': [], 'logs': [], 'warnings': [], 'wrappers': [],
           'modified': modified, 'modified_source': location(rel) if modified is not None else None,
           'representative': False}
    if len(raw) > limits.source_bytes:
        run['warnings'].append('Shell file truncated at source byte limit')
    env = {name: Value(value.values[:], value.array, value.notes[:])
           for name, value in (inherited_env or {}).items()}
    exported, depth, cwd = set(env), 0, inherited_cwd
    cwd_note = 'Relative paths assume submission from repository root; submission overrides are unknown'
    header = True
    for line, statement in logical_lines(text):
        if not statement or statement.startswith('#'):
            if statement.startswith('#SBATCH'):
                if not honor_sbatch:
                    continue  # A bash child does not submit its SBATCH comments.
                if not header:
                    run['warnings'].append('SBATCH after executable content ignored at line %d' % line)
                    continue
                opts, literals = words(statement[len('#SBATCH'):].strip())
                opts = [re.sub(r'__LITERAL_(\d+)__', lambda m: literals[int(m[1])], option) for option in opts]
                if opts:
                    flag, _, val = opts[0].partition('=')
                    if flag.startswith('--'):
                        key = flag[2:]
                    else:
                        key = SHORT.get(flag[1:2], flag[1:])
                        if len(flag) > 2:
                            val = flag[2:]
                    val = val or (' '.join(opts[1:]))
                    run['job'][key] = {'value': val, 'source': location(rel, line), 'basis': 'literal SBATCH directive'}
                    scheduler_vars = {'cpus-per-task': 'SLURM_CPUS_PER_TASK', 'ntasks': 'SLURM_NTASKS', 'job-name': 'SLURM_JOB_NAME'}
                    if key in scheduler_vars:
                        env[scheduler_vars[key]] = Value([val], notes=['Assumed from SBATCH ' + key + '; submission overrides unknown'])
                    if key in {'output', 'error'}:
                        run['logs'].append({'kind': key, 'value': val, 'source': location(rel, line), 'basis': 'literal SBATCH template'})
                    if '$' in val:
                        run['warnings'].append('SBATCH does not expand shell variables: ' + val)
            continue
        header = False
        # Control flow is recorded conservatively, never interpreted.
        if re.match(r'^(fi|done|esac)\b', statement):
            depth = max(0, depth - 1)
        control = re.match(r'^(if|for|while|case|until|select)\b', statement)
        if control:
            depth += 1
            if control[1] == 'for':
                loop = re.match(r'for\s+(\w+)\s+in\s+(.+?)(?:;\s*do)?$', statement)
                if loop:
                    candidates, _ = tokenize(loop[2], env)
                    env[loop[1]] = Value(['${' + loop[1] + '}'], False,
                        ['Loop variable ' + loop[1] + ' unresolved; candidates: ' + ' '.join(candidates)[:250]])
            # Commands on inline branch lines are still inspected below.
            if ';' not in statement and not re.search(r'\bsrun\b', statement):
                continue
        assignment = re.match(r'^(?:export\s+)?([A-Za-z_]\w*)(\+?=)(.*)$', statement, re.S)
        read = re.match(r'read\s+.*?-a\s+(\w+)\s*<<<\s*(.*)$', statement)
        if assignment or read:
            if read:
                name, rhs, array, append = read[1], read[2], True, False
            else:
                name, op, rhs = assignment.groups()
                array, append = rhs.startswith('('), op == '+='
                if array:
                    # Strip trailing comment after the last array parenthesis.
                    end = rhs.rfind(')')
                    rhs = rhs[1:end] if end >= 0 else rhs[1:]
            vals, notes = tokenize(rhs, env)
            if read:
                vals = ' '.join(vals).split()
            if not array:
                vals = [' '.join(vals)]
            if depth:
                notes.append('Conditional assignment at line %d: candidate only, branch not evaluated' % line)
                previous = env.get(name)
                if previous and previous.values != vals:
                    notes.append('Earlier value(s) of ' + name + ': ' + ' | '.join(previous.values)[:300])
            if append:
                prior = env.get(name, Value([], True))
                vals = prior.values + vals
                notes += prior.notes
            env[name] = Value(vals, array, list(dict.fromkeys(notes)))
            if statement.startswith('export '):
                exported.add(name)
            run['variables'].append({'name': name, 'values': vals, 'array': array,
                                     'source': location(rel, line), 'notes': notes})
            continue
        export_names = re.fullmatch(r'export\s+([A-Za-z_]\w*(?:\s+[A-Za-z_]\w*)*)', statement)
        if export_names:
            exported.update(export_names[1].split())
            continue
        if statement.startswith(('source ', '. ')):
            run['warnings'].append('Sourced shell/environment not followed at line %d' % line)
        if statement.startswith('cd '):
            values, notes = tokenize(statement[3:], env)
            if len(values) == 1 and not any(c in values[0] for c in '$`') and not depth:
                candidate = Path(cwd) / values[0]
                if inside(root, root / candidate):
                    cwd = candidate.as_posix()
                    cwd_note = 'Working directory from literal shell cd; assumes submission from repository root'
                else:
                    cwd_note = 'Working directory leaves repository; relative entry points unresolved'
                    cwd = '${EXTERNAL_CWD}'
            else:
                cwd, cwd_note = '${CWD}', 'Dynamic/conditional cd: working directory unresolved'
        # Inspect commands after inline control separators, without evaluating them.
        segments = re.split(r';\s*(?:then\s+|else\s+)?|\bthen\s+|\belse\s+', statement)
        for segment in segments:
            tokens, notes, token_notes = tokenize(segment, env, details=True, command=True)
            if shell_command_prefix(segment) != segment:
                notes.append('Shell control/redirection syntax excluded from Python arguments; subsequent commands on this segment are not followed')
            parsed = python_command(tokens)
            if not parsed:
                wrapper_cwd = run['job'].get('chdir', {}).get('value') if cwd == '.' else cwd
                wrapper = shell_wrapper(root, path, segment, env, exported, wrapper_cwd or cwd, line, bool(depth), limits)
                if wrapper:
                    if len(run['wrappers']) < 32:
                        run['wrappers'].append(wrapper)
                    elif 'Shell delegation target count limit reached' not in run['warnings']:
                        run['warnings'].append('Shell delegation target count limit reached')
                continue
            interpreter, module, entry, args = parsed
            arguments, positionals = parse_arguments(args)
            evidence = argument_evidence(args, token_notes[len(tokens)-len(args):])
            chdir = run['job'].get('chdir', {}).get('value')
            command_cwd = cwd
            if chdir and cwd == '.':
                command_cwd = chdir
                cwd_note = 'Working directory from SBATCH --chdir (submission override still possible)'
            source_path = Path(entry.replace('.', '/') + '.py') if module else Path(entry)
            candidate = Path(os.path.normpath(str(root / command_cwd / source_path)))
            if module and not candidate.is_file():
                package = root / command_cwd / entry.replace('.', '/') / '__main__.py'
                if package.is_file():
                    candidate = package
            exists = '$' not in str(candidate) and inside(root, candidate) and candidate.is_file()
            source = location(candidate.relative_to(root).as_posix()) if exists else None
            # A missing source file does not make an otherwise literal launch target
            # unknowable. Keep its identity separate from available source evidence.
            static_entry = (bool(re.fullmatch(r'[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*', entry)) if module else
                            Path(entry).suffix == '.py' and not any(c in entry for c in '$`*?[]{};|<>()'))
            # Interpreter/environment selection does not change the entry file's
            # browsing identity. The working directory still has to be static.
            static_context = not any(c in command_cwd for c in '$`*?[]{};|<>()')
            declared_entry_path = (candidate.relative_to(root).as_posix()
                                   if static_entry and static_context and inside(root, candidate) else None)
            canonical_entry_path = (candidate.resolve().relative_to(root).as_posix()
                                    if declared_entry_path and exists else declared_entry_path)
            command = {'source': location(rel, line), 'raw': segment.strip(), 'tokens': tokens,
                       'interpreter': interpreter, 'module': module, 'entry': entry,
                       'entry_source': source, 'declared_entry_path': declared_entry_path,
                       'canonical_entry_path': canonical_entry_path,
                       'arguments': arguments, 'positionals': positionals,
                       'argument_items': argument_items(args),
                       'argument_evidence': evidence,
                       'datasets': arguments.get('datasets', arguments.get('dataset', [])),
                       'cwd': command_cwd, 'notes': list(dict.fromkeys(notes + [cwd_note])),
                       'conditional': bool(depth), 'steps': [], 'code': {}}
            if not exists:
                command['notes'].append('Entry point missing or unresolved in repository: ' + str(source_path))
            if depth:
                command['notes'].append('Command occurs in shell control flow; execution and multiplicity unknown')
            for key, values in arguments.items():
                if key.replace('_', '-') in OUTPUT_FLAGS:
                    for value in values:
                        if value:
                            run['outputs'].append({'flag': key, 'value': value, 'cwd': command_cwd,
                                                   'command_index': len(run['commands']),
                                                   'role': 'generated' if key.replace('_', '-') in GENERATED_OUTPUT_FLAGS else 'reference',
                                                   'source': location(rel, line), 'notes': notes,
                                                   'status': evidence.get(key, {}).get('status', 'candidate'),
                                                   'basis': 'argument in statically observed Python launch'})
            run['commands'].append(command)
    if not run['logs']:
        run['logs'].append({'kind': 'output', 'value': 'slurm-%j.out', 'source': location(rel),
                            'basis': 'Slurm default; assumes no submission override'})
    if run['wrappers']:
        run['warnings'].append('Shell delegation detected; only bounded literal bash targets and exported values can be followed statically')
    if not run['commands']:
        run['warnings'].append('No statically resolvable Python launch found; inspect source (wrapper or dynamic command possible)')
    run['warnings'].append('Static configuration, not execution history. Shell branches, CLI/env overrides and job IDs are unknown')
    run['working_directory_note'] = cwd_note
    return run


def follow_shell_wrappers(root, runs, limits=None, started=None):
    """Add candidate Python calls from safe bash targets; preserve launcher jobs.

    Child scripts are parsed as bash input, so their SBATCH comments do not
    replace the submitting wrapper's resources/logs. No shell code is run.
    """
    limits, started = limits or Limits(), started or time.monotonic()
    files_read, commands_added = 0, 0

    def follow(wrapper, chain, ancestors, depth):
        nonlocal files_read, commands_added
        environment = wrapper.pop('environment', {})
        target = wrapper.get('target')
        if not target:
            wrapper['status'] = 'unresolved'
            return [], []
        canonical = (root / target['path']).resolve()
        if canonical in ancestors:
            wrapper['status'] = 'cycle'
            wrapper.setdefault('notes', []).append('Shell delegation cycle stopped')
            return [], []
        if (depth >= limits.wrapper_depth or files_read >= limits.wrapper_files or
                commands_added >= limits.wrapper_commands or time.monotonic()-started > limits.total_seconds):
            wrapper['status'] = 'bounded'
            wrapper.setdefault('notes', []).append('Shell delegation scan limit reached')
            return [], []
        files_read += 1
        inherited = {name: Value(value['values'][:], value.get('array', False),
            list(dict.fromkeys(value.get('notes', []) + ['Inherited exported value from shell wrapper; runtime environment and control flow remain unknown'])))
            for name, value in environment.items()}
        try:
            child = parse_shell(root, root / target['path'], limits, inherited_env=inherited,
                                inherited_cwd=wrapper.get('cwd', '.'), honor_sbatch=False)
        except (OSError, ValueError, RecursionError) as error:
            wrapper['status'] = 'unreadable'
            wrapper.setdefault('notes', []).append('Could not inspect shell target: ' + type(error).__name__)
            return [], []
        wrapper['status'] = 'followed'
        chain = chain + [wrapper['source']]
        commands, outputs = [], []
        for index, command in enumerate(child['commands']):
            if commands_added >= limits.wrapper_commands:
                wrapper.setdefault('notes', []).append('Delegated command scan limit reached')
                break
            command['delegated'] = True
            command['delegation'] = chain[:]
            command['conditional'] = command['conditional'] or any(item.get('conditional') for item in [wrapper])
            command['notes'] = list(dict.fromkeys(command['notes'] + wrapper.get('notes', []) +
                ['Python launch inherited through static shell delegation; runtime execution and forwarded arguments are unknown']))
            commands_added += 1
            new_index = len(commands)
            commands.append(command)
            for output in child['outputs']:
                if output.get('command_index') == index:
                    outputs.append(dict(output, command_index=new_index, delegated=True, delegation=chain[:]))
        for nested in child['wrappers']:
            nested['conditional'] = nested.get('conditional', False) or wrapper.get('conditional', False)
            nested_commands, nested_outputs = follow(nested, chain, ancestors | {canonical}, depth+1)
            offset = len(commands)
            commands.extend(nested_commands)
            outputs.extend(dict(output, command_index=output['command_index']+offset) for output in nested_outputs)
            wrapper.setdefault('children', []).append(nested)
        return commands, outputs

    for run in runs:
        for wrapper in run['wrappers']:
            commands, outputs = follow(wrapper, [], {(root / run['path']).resolve()}, 0)
            offset = len(run['commands'])
            run['commands'].extend(commands)
            run['outputs'].extend(dict(output, command_index=output['command_index']+offset) for output in outputs)
        if run['wrappers'] and run['commands']:
            run['warnings'] = [warning for warning in run['warnings'] if not warning.startswith('No statically resolvable Python launch found')]
            run['warnings'].append('Delegated Python calls are static candidates. Wrapper environment defaults and positional forwarding can differ at submission time.')
    return {'files_read': files_read, 'commands_added': commands_added}


def dotted(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        prefix = dotted(node.value)
        return prefix + '.' + node.attr if prefix else node.attr
    return ''


def walk_scope(node):
    for child in ast.iter_child_nodes(node):
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            continue
        yield child
        yield from walk_scope(child)


GROUPS = [
    ('Loading data', r'(get_dataset|load_dataset|dataset_split|DataLoader|read_csv|read_parquet)',
     'Call names suggest reading datasets, selecting data splits or batching inputs.'),
    ('Rewiring / graph preparation', r'(rewir|make_variants|prepare_dataset|reverse_edge|bidirectionali)',
     'Call names suggest building or transforming graph structure.'),
    ('Training', r'(^|\.)(fit|train|train_once|train_dataset|train_model|tune|run_training)(_|$|\.)',
     'Call names suggest fitting or tuning a model, possibly optimizing its parameters.'),
    ('Evaluation', r'(^|\.)(test|evaluate|eval|validate|predict|score)(_|$|\.)',
     'Call names suggest testing, predicting or scoring model outputs; whether data is held out requires source review.'),
    ('Analysis / metrics', r'(compute_|analy[sz]|metric|distance|gap|entropy|reciprocity|probe)',
     'Call names suggest computing graph or model statistics and diagnostic metrics.'),
    ('Results / plotting', r'(save_json|save_results|to_csv|write_text|dump|plot_|savefig|export_)',
     'Call names suggest serializing results, exporting tables or creating figures.'),
]


def purpose_documentation(value):
    """Select a short purpose paragraph; never evaluate strings or templates."""
    if not isinstance(value, str):
        return None
    # Documentation is already bounded by the source-file byte cap. Keep the
    # additional processing small, even for a large literal module docstring.
    paragraphs = re.split(r'\n\s*\n', value[:6000].strip())
    boilerplate = re.compile(r'copyright|\bSPDX\b|all rights reserved|permission is hereby granted|'
                             r'\b(?:MIT|BSD|Apache|GNU|GPL)\s+(?:license|general)|'
                             r'licensed under|redistribution and use|author\s*:', re.I)
    heading = re.compile(r'^(?:usage|examples?|arguments?|parameters?|inputs?|outputs?|'
                         r'options?|returns?|raises?|notes?|references?|license)\s*[:\n]?', re.I)
    generic = re.compile(r'^(?:main (?:function|entry ?point)|entry ?point|'
                         r'(?:parse|command.line) arguments?|argument parser|'
                         r'(?:helper|utility) (?:function|module)|python script)\.?$', re.I)
    for paragraph in paragraphs[:12]:
        lines = [line.strip() for line in paragraph.splitlines() if line.strip()]
        if not lines or boilerplate.search(paragraph) or heading.match(lines[0]):
            continue
        if any(line.startswith(('>>>', '$ ', '--', '#!')) for line in lines):
            continue
        candidate = re.sub(r'\s+', ' ', ' '.join(lines)).strip(' #\t')
        if len(candidate) < 12 or len(candidate.split()) < 3 or generic.fullmatch(candidate):
            continue
        # A two-sentence excerpt retains the author's purpose without copying
        # lengthy CLI instructions, metadata, or argument inventories.
        sentences = re.split(r'(?<=[.!?])\s+(?=[A-Z])', candidate)
        candidate = ' '.join(sentences[:2])
        if len(candidate) > 400:
            candidate = candidate[:397].rsplit(' ', 1)[0].rstrip(' ,;:') + '…'
        return candidate
    return None


def behavior_summary(info, steps, calls=()):
    """Describe documented purpose or bounded operation-name evidence."""
    tree = info['tree']
    candidates = [(tree, 'Module purpose documentation')]
    main = info['definitions'].get('main')
    if isinstance(main, (ast.FunctionDef, ast.AsyncFunctionDef)):
        candidates.append((main, 'Main function documentation'))
    for node, name in candidates:
        text = purpose_documentation(ast.get_docstring(node, clean=True))
        if text:
            source = location(info['rel'], node.body[0].lineno)
            return {'text': text, 'basis': 'source documentation', 'source': source,
                    'evidence': [{'name': name, 'source': source}]}
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        name = dotted(node.func)
        bits = name.split('.')
        qualified = '.'.join([info['imports'].get(bits[0], bits[0])] + bits[1:])
        if qualified != 'argparse.ArgumentParser':
            continue
        literal = next((keyword.value for keyword in node.keywords if keyword.arg == 'description'), None)
        if not isinstance(literal, ast.Constant) or not isinstance(literal.value, str):
            continue
        text = purpose_documentation(literal.value)
        if text:
            source = location(info['rel'], literal.lineno)
            return {'text': text, 'basis': 'source documentation', 'source': source,
                    'evidence': [{'name': 'ArgumentParser purpose description', 'source': source}]}
    operations = {
        'Loading data': 'loading data',
        'Rewiring / graph preparation': 'preparing or transforming graph structure',
        'Training': 'fitting or tuning models',
        'Evaluation': 'evaluating model predictions',
        'Analysis / metrics': 'computing diagnostics or metrics',
        'Results / plotting': 'writing results or creating figures',
    }
    # Common graph helpers can be meaningful even when the broad navigation
    # category patterns do not recognize their spelling (e.g. bidirectional).
    graph_calls = [call for call in calls if re.search(
        r'(^|\.)(bidirectional|to_undirected|add_reverse_edges?)$', call.get('name', ''), re.I)]
    summary_steps = list(steps)
    if graph_calls and not any(step.get('title') == 'Rewiring / graph preparation' for step in summary_steps):
        position = next((i for i, step in enumerate(summary_steps) if step.get('title') != 'Loading data'), len(summary_steps))
        summary_steps.insert(position, {'title': 'Rewiring / graph preparation', 'evidence': graph_calls})
    phrases, evidence = [], []
    for step in summary_steps:
        phrase = operations.get(step.get('title'))
        if not phrase:
            continue
        phrases.append(phrase)
        if step.get('evidence'):
            item = step['evidence'][0]
            evidence.append({key: item[key] for key in ('name', 'source', 'target') if item.get(key)})
    if len(phrases) > 1:
        phrase = ', '.join(phrases[:-1]) + ' and ' + phrases[-1]
    else:
        phrase = phrases[0] if phrases else None
    text = ('Static call names suggest operations for ' + phrase + '.' if phrase else
            'The bounded static inspection did not establish enough behavior to generate a useful description.')
    return {'text': text, 'basis': 'inferred',
            'source': evidence[0]['source'] if evidence else location(info['rel']),
            'evidence': evidence[:3]}


class CodeIndex:
    def __init__(self, root, limits):
        self.root, self.limits = root, limits
        self.cache, self.warnings = {}, []
        self.paths, self.targets, self.traces = {}, {}, {}
        self.deadline = time.monotonic() + limits.total_seconds

    def module_path(self, module):
        if module in self.paths:
            return self.paths[module]
        if not module or not re.fullmatch(r'[\w.]+', module):
            return None
        for relative in (module.replace('.', '/') + '.py', module.replace('.', '/') + '/__init__.py'):
            path = self.root / relative
            if path.is_file() and inside(self.root, path):
                self.paths[module] = path
                return path
        self.paths[module] = None
        return None

    def load(self, path):
        key = str(path)
        if key in self.cache:
            return self.cache[key]
        if len(self.cache) >= self.limits.modules:
            self.warnings.append('Project AST module limit reached')
            return None
        try:
            with path.open('rb') as stream:
                raw = stream.read(self.limits.source_bytes + 1)
            if len(raw) > self.limits.source_bytes:
                self.warnings.append('AST file byte limit: ' + str(path.relative_to(self.root)))
                self.cache[key] = None
                return None
            tree = ast.parse(raw, filename=str(path))
        except (OSError, SyntaxError, ValueError, RecursionError) as error:
            self.warnings.append('Cannot parse %s: %s' % (path.name, type(error).__name__))
            self.cache[key] = None
            return None
        rel = path.relative_to(self.root).as_posix()
        module = rel[:-3].replace('/', '.')
        package = module.rsplit('.', 1)[0] if '.' in module else ''
        if path.name == '__init__.py':
            package = module.rsplit('.', 1)[0]
        definitions, imports = {}, {}
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                definitions[node.name] = node
        # Imports inside functions are also navigation hints; scope conflicts are a limitation.
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    imports[alias.asname or alias.name.split('.')[0]] = alias.name if alias.asname else alias.name.split('.')[0]
            elif isinstance(node, ast.ImportFrom):
                base = node.module or ''
                if node.level:
                    parts = package.split('.') if package else []
                    base = '.'.join(parts[:len(parts)-node.level+1] + ([base] if base else []))
                for alias in node.names:
                    if alias.name != '*':
                        imports[alias.asname or alias.name] = '.'.join(filter(None, [base, alias.name]))
        result = {'tree': tree, 'definitions': definitions, 'imports': imports, 'path': path, 'rel': rel}
        self.cache[key] = result
        return result

    def resolve(self, info, name):
        key = (info['rel'], name)
        if key in self.targets:
            return self.targets[key]
        result = self._resolve(info, name)
        self.targets[key] = result
        return result

    def _resolve(self, info, name):
        parts = name.split('.')
        if len(parts) == 1 and name in info['definitions']:
            return info, info['definitions'][name]
        target = info['imports'].get(parts[0])
        if not target:
            return None
        qualified = '.'.join([target] + parts[1:])
        bits = qualified.split('.')
        for index in range(len(bits)-1, 0, -1):
            path = self.module_path('.'.join(bits[:index]))
            if path:
                target_info = self.load(path)
                symbol = '.'.join(bits[index:])
                if target_info and symbol in target_info['definitions']:
                    return target_info, target_info['definitions'][symbol]
        return None

    def trace(self, source):
        if source['path'] in self.traces:
            return self.traces[source['path']]
        info = self.load(self.root / source['path'])
        if not info:
            return [], {'warnings': self.warnings[:], 'modules': [], 'calls': []}
        queue, visited, calls, modules = deque([(info, info['tree'], 0, '<module>')]), set(), [], set()
        truncated = False
        while queue:
            if time.monotonic() > self.deadline:
                self.warnings.append('Overall AST time limit reached')
                truncated = True
                break
            current, scope, depth, scope_name = queue.popleft()
            identity = (current['rel'], getattr(scope, 'lineno', 0))
            if identity in visited:
                continue
            visited.add(identity)
            modules.add(current['rel'])
            nodes = sorted((n for n in walk_scope(scope) if isinstance(n, ast.Call)), key=lambda n: (n.lineno, n.col_offset))
            for node in nodes:
                if len(calls) >= self.limits.calls or time.monotonic() > self.deadline:
                    truncated = True
                    break
                name = dotted(node.func)
                if not name:
                    # A literal function dictionary is a finite set of possible targets.
                    if isinstance(node.func, ast.Subscript) and isinstance(node.func.value, ast.Dict):
                        for value in node.func.value.values[:12]:
                            candidate_name = dotted(value)
                            candidate = self.resolve(current, candidate_name) if candidate_name else None
                            if candidate:
                                target_info, target_node = candidate
                                calls.append({'name': candidate_name, 'source': location(current['rel'], node.lineno),
                                    'scope': scope_name, 'depth': depth, 'dispatch_candidate': True,
                                    'target': location(target_info['rel'], target_node.lineno)})
                                if depth < self.limits.call_depth:
                                    queue.append((target_info, target_node, depth+1, target_node.name))
                    continue
                resolved = self.resolve(current, name)
                item = {'name': name, 'source': location(current['rel'], node.lineno),
                        'scope': scope_name, 'depth': depth, 'target': None}
                if resolved:
                    target_info, target_node = resolved
                    item['target'] = location(target_info['rel'], target_node.lineno)
                    if isinstance(target_node, ast.ClassDef):
                        init = next((n for n in target_node.body if isinstance(n, ast.FunctionDef) and n.name == '__init__'), None)
                        if init:
                            target_node = init
                    if depth < self.limits.call_depth:
                        queue.append((target_info, target_node, depth+1, target_node.name))
                    else:
                        truncated = True
                calls.append(item)
            if len(calls) >= self.limits.calls:
                break
        steps = []
        for title, pattern, description in GROUPS:
            matches = [item for item in calls if re.search(pattern, item['name'], re.I)]
            if matches:
                spellings = list(dict.fromkeys(item['name'] for item in matches))[:3]
                steps.append({'title': title, 'basis': 'inferred grouping',
                    'description': description + ' Observed call spellings: ' + ', '.join(spellings) +
                        '. Branches and stage arguments are not evaluated.',
                    'evidence': matches[:18], 'total_evidence': len(matches)})
        notes = [
            'Static call navigation is not the conceptual experiment pipeline or proof of runtime order.',
            'All reachable branches are included; --stage, callbacks, dynamic dispatch/imports, registries, re-exports and object methods are not fully resolved.',
            'Literal function dictionaries are followed as candidate branches; no dictionary key or runtime argument is evaluated.',
            'Import aliases are resolved when unambiguous by spelling; local shadowing and nested import scope may make a target uncertain.',
            'External/library calls stop at their call site. Group descriptions are inferred from names.',
        ]
        if truncated:
            notes.append('Call count or depth limit reached; navigation is partial')
        result = steps, {'modules': sorted(modules), 'calls': calls,
                         'summary': behavior_summary(info, steps, calls),
                         'workflow': build_workflow(self, info, GROUPS, GENERATED_OUTPUT_FLAGS),
                         'warnings': notes + list(dict.fromkeys(self.warnings))}
        self.traces[source['path']] = result
        return result


def discover(root, limits):
    queue, files, entries, warnings = deque([(root, 0)]), [], 0, []
    started = time.monotonic()
    while queue and len(files) < limits.shell_files and entries < limits.discovery_entries:
        if time.monotonic() - started > 3:
            warnings.append('Discovery time limit reached')
            break
        directory, depth = queue.popleft()
        try:
            with os.scandir(directory) as iterator:
                for item in iterator:
                    entries += 1
                    if entries > limits.discovery_entries:
                        break
                    if item.is_symlink():
                        continue
                    if item.is_dir(follow_symlinks=False):
                        if depth < 5 and item.name not in SKIP and not item.name.startswith('.'):
                            queue.append((Path(item.path), depth+1))
                    elif item.name.endswith('.sh'):
                        try:
                            with open(item.path, 'rb') as stream:
                                prefix = stream.read(limits.source_bytes)
                            if re.search(rb'^\s*#SBATCH\b', prefix, re.M):
                                files.append(Path(item.path))
                                if len(files) >= limits.shell_files:
                                    break
                        except OSError:
                            warnings.append('Unreadable launcher: ' + item.name)
        except OSError as error:
            warnings.append('Cannot scan %s: %s' % (directory.name, type(error).__name__))
    if queue or entries >= limits.discovery_entries or len(files) >= limits.shell_files:
        warnings.append('Discovery bounded: shell-file, directory-depth, entry or time cap may omit launchers')
    return sorted(files), {'entries': entries, 'warnings': warnings, 'excluded': sorted(SKIP), 'max_depth': 5}


def concrete_root(root, declaration, cwd='.', verify_containment=True, allow_prefix=True):
    value = declaration
    if shell_boundary(value.strip()):
        return None
    if not allow_prefix and any(character in value + cwd for character in '$`~*?[]{}'):
        return None
    if any(c in value for c in '$`~'):
        # Prefix can still provide a possible relationship, never an exact attribution.
        prefix = re.split(r'[$`~]', value, maxsplit=1)[0].rstrip('/')
        value = prefix if prefix and '/' in prefix else ''
    if not value or '${' in cwd:
        return None
    path = Path(os.path.normpath(str(root / cwd / value)))
    try:
        path.relative_to(root)
    except ValueError:
        return None
    # Metadata-only consumers use the already verified directory allowlist.
    # Resolving symlinks here would issue uncapped repeated filesystem checks.
    return path if not verify_containment or inside(root, path) else None


def log_pattern(value, job_name):
    substitutions = {'j': r'\d+', 'A': r'\d+', 'a': r'\d+', 'x': re.escape(job_name) if job_name else '.+',
                     'N': '.+', 'n': r'\d+', 't': r'\d+', 'u': '.+', '%': '%'}
    pieces, end = [], 0
    for match in re.finditer(r'%(?:\d+)?([jAaxNntu%])', value):
        pieces.append(re.escape(value[end:match.start()]))
        pieces.append(substitutions[match[1]])
        end = match.end()
    pieces.append(re.escape(value[end:]))
    return ''.join(pieces)


def explicit_provenance(path, root, run_ids, allowance):
    if path.suffix != '.json' or allowance <= 0:
        return [], 0
    try:
        size = path.stat().st_size
        if size > min(16384, allowance):
            return [], 0
        with path.open('rb') as stream:
            raw = stream.read(min(16384, allowance) + 1)
        if len(raw) > min(16384, allowance):
            return [], 0
        data = json.loads(raw)
    except (OSError, ValueError, RecursionError):
        return [], 0
    matches = []
    def visit(value, depth=0):
        if depth > 3 or not isinstance(value, dict):
            return
        for key, item in list(value.items())[:40]:
            if key in {'run_file', 'run_script', 'slurm_script', 'launcher'} and isinstance(item, str):
                basename_matches = [run_id for run_id in run_ids if Path(run_id).name == item]
                if len(basename_matches) > 1:
                    for run_id in basename_matches:
                        matches.append((run_id, 'possible', 'JSON field %s names ambiguous basename %s' % (key, item)))
                    continue
                candidate = root / item
                if inside(root, candidate):
                    relative = candidate.resolve().relative_to(root.resolve()).as_posix()
                    if relative in run_ids:
                        matches.append((relative, 'linked', 'JSON field %s explicitly names %s' % (key, item)))
            elif isinstance(item, dict):
                visit(item, depth+1)
    visit(data)
    return matches, len(raw)


def index_artifacts(root, runs, limits, focus=None):
    declarations, scan_roots, warnings = [], [], []
    root_priorities = {}
    started = time.monotonic()
    output_directory_cache, verified_output_directories = {}, set()
    output_checks_capped = False

    def output_directory_exists(path):
        """Bounded metadata checks, independent of artifact traversal/sample caps."""
        nonlocal output_checks_capped
        if path in output_directory_cache:
            return output_directory_cache[path]
        if (len(output_directory_cache) >= limits.output_path_checks or
                time.monotonic()-started > limits.artifact_seconds):
            output_checks_capped = True
            return False
        try:
            exists = inside(root, path) and path.is_dir()
        except OSError:
            exists = False
        output_directory_cache[path] = exists
        if exists:
            verified_output_directories.add(path)
        return exists

    def add_scan_root(path, priority):
        if path not in root_priorities:
            scan_roots.append(path)
            root_priorities[path] = priority
        else:
            root_priorities[path] = min(root_priorities[path], priority)

    run_ids = {run['id'] for run in runs}
    prioritized = sorted(runs, key=lambda run: run['id'] != focus) if focus else runs
    for run in prioritized:
        for output in run['outputs']:
            path = concrete_root(root, output['value'], output['cwd'], verify_containment=False)
            if path:
                declarations.append((run['id'], 'result', path, output['value'], output))
                exact = concrete_root(root, output['value'], output['cwd'],
                                      verify_containment=False, allow_prefix=False)
                destination = exact.parent if exact is not None and is_file_output(output) else exact
                destination_exists = destination is not None and output_directory_exists(destination)
                if any(part in {'dataset', 'data', 'checkpoint', 'checkpoints', 'lightning_logs', 'wandb'} for part in path.relative_to(root).parts):
                    warnings.append('Declared path indexed without traversal: ' + output['value'])
                elif destination_exists and not is_file_output(output):
                    add_scan_root(destination, 0 if output_role(output) == 'generated' else 1)
                elif destination_exists:
                    # A missing named output can still have an existing destination
                    # folder. Other records there remain unassigned without evidence.
                    add_scan_root(destination, 0)
        for log in run['logs']:
            value = log['value']
            directory = concrete_root(root, str(Path(value).parent), run['job'].get('chdir', {}).get('value', '.'))
            if directory:
                declarations.append((run['id'], 'log', directory, value, log))
                if directory.exists():
                    add_scan_root(directory, 3)
    # Keep files outside declared directories discoverable as unassigned candidates.
    for name, priority in (('results', 2), ('logs', 4)):
        if (root / name).is_dir():
            add_scan_root(root / name, priority)
    # Across all launchers, generated destinations get the bounded sample before
    # log trees. Focus only changes ordering within each evidence category.
    scan_roots.sort(key=root_priorities.get)
    # Depth-first within a root reaches nested result records before unrelated log trees.
    queue = deque((path, 0, index) for index, path in enumerate(scan_roots) if path.is_dir())
    directory_roots = {path for path, _, _ in queue}
    initial_files = [path for path in scan_roots if path.is_file()]
    seen_dirs, seen_files, artifacts = set(), set(), []
    entries, read_bytes, capped = 0, 0, False
    root_files, root_entries = {}, {}

    def add(path):
        nonlocal read_bytes
        if path in seen_files or len(artifacts) >= limits.artifact_files:
            return
        seen_files.add(path)
        if path.suffix.lower() not in ARTIFACT_SUFFIXES or path.is_symlink() or not inside(root, path):
            return
        try:
            stat = path.stat()
        except OSError:
            return
        rel = path.relative_to(root).as_posix()
        matches = {}
        matched_log = False
        for run_id, kind, directory, declared, declaration in declarations:
            if not path.is_relative_to(directory):
                continue
            if kind == 'log':
                run = next(run for run in runs if run['id'] == run_id)
                pattern = log_pattern(Path(declared).name, run['job'].get('job-name', {}).get('value', ''))
                if path.parent != directory or not re.fullmatch(pattern, path.name):
                    continue
                matched_log = True
                reason = 'Filename matches declared Slurm log template ' + declared + '; job identity is unknown'
            else:
                reason = 'Under %s --%s %s path %s; directory membership does not identify its producing launcher' % (
                    'candidate' if declaration.get('status') == 'candidate' else 'declared', declaration['flag'],
                    'output destination' if output_role(declaration) == 'generated' else 'reference/cache', declared)
                if declaration.get('status') == 'candidate':
                    reason += '. Conditional/default/unresolved candidate; runtime value unknown'
                if declaration.get('origin') in {'python-default', 'python-writer'}:
                    reason += '. Destination inferred from Python source, not supplied as a launcher output argument'
            matches[run_id] = {'run': run_id, 'status': 'possible', 'reason': reason}
        provenance, used = ([], 0) if matched_log else explicit_provenance(path, root, run_ids, limits.artifact_bytes-read_bytes)
        read_bytes += used
        for run_id, status, reason in provenance:
            matches[run_id] = {'run': run_id, 'status': status, 'reason': reason + '; self-reported provenance, not independently verified'}
        artifacts.append({'path': rel, 'size': stat.st_size, 'modified': stat.st_mtime,
                          'kind': 'log' if matched_log or path.suffix in {'.out', '.err', '.log'} else 'result',
                          'source': location(rel), 'matches': list(matches.values())})

    for path in initial_files:
        add(path)
    while queue:
        if (entries >= limits.artifact_entries or len(artifacts) >= limits.artifact_files or
                len(seen_dirs) >= limits.artifact_dirs or time.monotonic()-started > limits.artifact_seconds):
            capped = True
            break
        directory, depth, origin = queue.popleft()
        if root_files.get(origin, 0) >= limits.artifact_per_root or root_entries.get(origin, 0) >= limits.artifact_entries_per_root:
            capped = True
            warnings.append('Per-root sample cap: ' + str(scan_roots[origin].relative_to(root)))
            continue
        if directory in seen_dirs or directory.is_symlink() or not inside(root, directory):
            continue
        seen_dirs.add(directory)
        try:
            with os.scandir(directory) as iterator:
                for item in iterator:
                    entries += 1
                    root_entries[origin] = root_entries.get(origin, 0) + 1
                    if entries >= limits.artifact_entries or len(artifacts) >= limits.artifact_files or time.monotonic()-started > limits.artifact_seconds:
                        capped = True
                        break
                    if root_files.get(origin, 0) >= limits.artifact_per_root or root_entries[origin] >= limits.artifact_entries_per_root:
                        capped = True
                        warnings.append('Per-root sample cap: ' + str(scan_roots[origin].relative_to(root)))
                        break
                    if item.is_symlink():
                        continue
                    path = Path(item.path)
                    if item.is_dir(follow_symlinks=False):
                        if depth < limits.artifact_depth and item.name not in {'dataset', 'data', 'checkpoint', 'checkpoints', 'lightning_logs', 'wandb', '.git'}:
                            queue.appendleft((path, depth+1, origin))
                        else:
                            warnings.append('Artifact subdirectory skipped by depth/exclusion: ' + path.relative_to(root).as_posix())
                    elif item.is_file(follow_symlinks=False):
                        before = len(artifacts)
                        add(path)
                        root_files[origin] = root_files.get(origin, 0) + len(artifacts)-before
        except OSError as error:
            warnings.append('Cannot read artifact directory %s: %s' % (directory.name, type(error).__name__))
    if output_checks_capped:
        warnings.insert(0, 'Output folder verification bounded by metadata-check or artifact-time cap; unverified destinations are omitted from generated folder shortcuts. Declared paths remain available in launcher details.')
    return artifacts, {'entries': entries, 'directories': len(seen_dirs), 'files': len(artifacts),
        'metadata_bytes': read_bytes, 'truncated': capped or output_checks_capped,
        'output_directory_checks': len(output_directory_cache),
        'output_directory_checks_truncated': output_checks_capped,
        'focus': focus,
        'warnings': list(dict.fromkeys(warnings))[:30],
        'note': 'Bounded sample, prioritized by generated output destinations before reference paths and logs. No datasets, checkpoint trees, binary payloads or log bodies are read. Small JSON metadata only.',
        'directory_paths': sorted(path.relative_to(root).as_posix() for path in seen_dirs | directory_roots | verified_output_directories),
        'roots': [str(path.relative_to(root)) for path in scan_roots]}


def log_folder_summary(root, run, known_directories=()):
    """Describe SBATCH log parents using existing index metadata only."""
    root = Path(os.path.abspath(root))
    known, folders = set(known_directories), {}
    chdir = run['job'].get('chdir', {}).get('value', '.') or '.'
    dynamic = '$`%*?[]{}~'
    for declaration in run['logs']:
        parent = Path(declaration['value']).parent
        display, relative, issue = parent.as_posix(), None, None
        if any(character in display for character in dynamic):
            issue = 'Log parent contains an unexpanded shell variable, scheduler placeholder or unsupported path expression.'
        elif not parent.is_absolute() and any(character in chdir for character in dynamic):
            display = (Path(chdir) / parent).as_posix()
            issue = 'SBATCH working directory contains an unexpanded or unsupported path expression.'
        else:
            path = Path(os.path.normpath(str(root / chdir / parent)))
            try:
                relative = path.relative_to(root).as_posix()
                display = relative
            except ValueError:
                display = path.as_posix()
                issue = 'Declared log folder is outside the repository.'
        key = relative if relative is not None else 'unresolved:' + display
        folder = folders.setdefault(key, {'path': relative, 'display': display, 'source': None,
            'association': 'declared', 'declarations': [],
            'reason': 'Declared SBATCH log folder; this does not establish job execution. ' +
                ('Relative paths use literal SBATCH --chdir when provided, otherwise the repository submission-root assumption. ' if not parent.is_absolute() else '') +
                (issue if issue else 'Folder availability comes only from the bounded directory index.')})
        descriptor = {key: declaration.get(key) for key in ('kind', 'value', 'source', 'basis')}
        if descriptor not in folder['declarations']:
            folder['declarations'].append(descriptor)
        if relative is not None and relative in known:
            folder['source'] = {'path': relative, 'kind': 'directory'}
    return sorted(folders.values(), key=lambda folder: folder['display'])


def result_folder_summary(root, run, artifacts, known_directories=()):
    """Report verified directories only; keep unavailable declarations in run.outputs.

    Directory evidence comes from bounded metadata checks or existing artifact
    records. The summary performs no additional filesystem reads, and a file's
    provenance is never promoted to the entire folder.
    """
    known = set(known_directories)
    folders = {}

    def row(path, display=None):
        key = path.as_posix() if path is not None else 'unresolved:' + str(display)
        if key not in folders:
            relative = path.relative_to(root).as_posix() if path is not None else None
            folders[key] = {'path': relative, 'display': relative if relative is not None else display,
                'declarations': [], 'sampled_results': 0, 'explicit_records': 0,
                'association': 'unassigned', 'role': 'reference', 'source': None}
        return folders[key]

    for declaration in run['outputs']:
        path = concrete_root(root, declaration['value'], declaration.get('cwd', '.'),
                             verify_containment=False, allow_prefix=False)
        file_shaped = is_file_output(declaration)
        # A declared output may be a file; report its containing directory.
        if path is not None and file_shaped:
            path = path.parent
        display = Path(declaration['value']).parent.as_posix() if path is None and file_shaped else declaration['value']
        folder = row(path, display)
        descriptor = {key: declaration.get(key) for key in ('flag', 'value', 'status', 'source', 'command_index')}
        for key in ('origin', 'basis', 'notes', 'producer_source'):
            if key in declaration:
                descriptor[key] = declaration[key]
        descriptor['role'] = output_role(declaration)
        descriptor['file_shaped_output'] = file_shaped
        if descriptor not in folder['declarations']:
            folder['declarations'].append(descriptor)
        folder['association'] = 'declared'
        if descriptor['role'] == 'generated':
            folder['role'] = 'generated'

    for artifact in artifacts:
        if artifact['kind'] != 'result':
            continue
        match = next((match for match in artifact['matches'] if match['run'] == run['id']), None)
        if match is None:
            continue
        path = root / artifact['path']
        candidates = [folder for folder in folders.values() if folder['path'] is not None and
                      path != root / folder['path'] and path.is_relative_to(root / folder['path'])]
        folder = max(candidates, key=lambda folder: len(Path(folder['path']).parts)) if candidates else row(path.parent)
        folder['sampled_results'] += 1
        folder['explicit_records'] += int(match['status'] == 'linked')
        # Individual records can be linked; the entire folder remains a possible relationship.
        folder['association'] = 'possible'
        known.add(folder['path'])

    for folder in folders.values():
        if not folder['declarations'] and folder['explicit_records']:
            folder['role'] = 'evidence'
        if folder['path'] is not None and folder['path'] in known:
            folder['source'] = {'path': folder['path'], 'kind': 'directory'}
            folder['exists'] = True
        if folder['sampled_results']:
            folder['reason'] = 'Sampled results have evidence for this run. Directory membership does not identify the producer of the whole folder.'
            if folder['explicit_records']:
                folder['reason'] += ' %d sampled metadata record(s) explicitly name this launcher; that claim is not inherited by other contents.' % folder['explicit_records']
        elif folder['declarations']:
            folder['reason'] = ('Configured output destination' if folder['role'] == 'generated' else
                                'Referenced input/cache/checkpoint path; generation is not established') + \
                '; no results indexed here in this bounded sample. This does not mean the folder is empty or missing.'
        if folder['role'] == 'reference' and folder['sampled_results']:
            folder['reason'] += ' This path is referenced by the launcher; it is not established as a generated output destination.'
        if any(declaration.get('status') == 'candidate' for declaration in folder['declarations']):
            folder['reason'] += ' Path is a default or conditional/unresolved candidate; runtime values are unknown.'
        if any(declaration.get('origin') == 'python-default' for declaration in folder['declarations']):
            folder['reason'] += ' Python output default used as a candidate because this invocation has no output argument.'
        if any(declaration.get('origin') == 'python-writer' for declaration in folder['declarations']):
            folder['reason'] += ' Destination inferred from a Python writer call; its execution is not established.'
        if any(declaration.get('file_shaped_output') for declaration in folder['declarations']):
            folder['reason'] += ' Containing directory inferred from a file-output argument.'
        if folder['path'] is None:
            folder['reason'] += ' Directory could not be resolved inside the repository.'
    return sorted((folder for folder in folders.values() if folder.get('exists')),
                  key=lambda folder: folder['display'])


def unassigned_result_folder_summary(artifacts):
    folders = {}
    for artifact in artifacts:
        if artifact['kind'] != 'result' or artifact['matches']:
            continue
        parent = Path(artifact['path']).parent.as_posix()
        folder = folders.setdefault(parent, {'path': parent, 'display': parent,
            'sampled_results': 0, 'association': 'unassigned',
            'exists': True,
            'source': {'path': parent, 'kind': 'directory'}})
        folder['sampled_results'] += 1
    return sorted(folders.values(), key=lambda folder: folder['path'])


def group_experiments(runs):
    """One browsing family per entry file, retaining original launch occurrences.

    A launcher invoking A and B belongs to both families. It cannot connect A
    transitively to a launcher invoking B and C. Shell environments, invocation
    forms and parameters remain properties of the original commands.
    """
    families = {}

    def identity(key):
        serialized = json.dumps(key, ensure_ascii=True)
        return 'experiment:' + hashlib.sha256(serialized.encode()).hexdigest()[:16]

    def legacy_identity(run):
        # Exact pre-global-grouping identity, for migration of saved visibility.
        signatures = []
        for command in run['commands']:
            declared = command.get('declared_entry_path')
            if any(c in (command['cwd'] + command['interpreter']) for c in '$`*?[]{};|<>()'):
                declared = None
            signature = (command['entry_source']['path'] if command['entry_source'] else declared,
                         command['module'], command['entry'], command['cwd'], command['interpreter'])
            if not signatures or signature != signatures[-1]:
                signatures.append(signature)
        reliable = bool(signatures) and not run['wrappers'] and all(
            signature[0] and '$' not in signature[3] for signature in signatures)
        key = ('family', Path(run['path']).parent.as_posix(), tuple(signatures)) if reliable else ('launcher', run['id'])
        return identity(key)

    def family_for(run, entry_path):
        key = ('script', entry_path) if entry_path else ('launcher', run['id'])
        family_id = identity(key)
        if family_id not in families:
            families[family_id] = {'id': family_id, 'label': entry_path or run['path'],
                'entry_path': entry_path, 'folder': '.', 'folders': [],
                'members': [], 'occurrences': [], 'stages': [], 'command_count': 0,
                'modified': None, 'modified_source': None,
                'basis': ('Inferred browsing family: launchers target the same canonical Python entry file, '
                          'across folders, interpreters, working directories and argument variations. '
                          'Direct-file and module invocations retain separate parameter forms.' if entry_path else
                          'Launcher-specific browsing fallback: no reliable project Python entry file was established for these commands.'),
                'warnings': ['Shell setup, resources, conditions and environments can differ. Original launchers remain the source of truth.',
                             'Parameter combinations are observed invocations, not a Cartesian sweep or evidence of completed jobs.']}
        family = families[family_id]
        if run['id'] not in family['members']:
            family['members'].append(run['id'])
            family['folders'].append(Path(run['path']).parent.as_posix())
            modified = modified_time(run.get('modified'))
            source = location(run['path'])
            if modified is not None and (family['modified'] is None or modified > family['modified'] or
                    (modified == family['modified'] and source['path'] < family['modified_source']['path'])):
                family['modified'], family['modified_source'] = modified, source
        if family_id not in run['experiments']:
            run['experiments'].append(family_id)
        return family

    for run in runs:
        run['legacy_experiment'] = legacy_identity(run)
        run['experiments'] = []
        for index, command in enumerate(run['commands']):
            entry_path = command.get('canonical_entry_path',
                command['entry_source']['path'] if command['entry_source'] else command.get('declared_entry_path'))
            family = family_for(run, entry_path)
            family['command_count'] += 1
            family['occurrences'].append({'run': run['id'], 'command': index})
            stage = next((stage for stage in family['stages'] if
                          (stage['module'], stage['entry']) == (command['module'], command['entry'])), None)
            if stage is None:
                stage = {'entry': command['entry'], 'module': command['module'],
                    'entry_source': command['entry_source'], 'parameters': [], 'combinations': [],
                    'declared_entry_path': command.get('declared_entry_path'),
                    'source_available': bool(command['entry_source']),
                    'source_warning': None if command['entry_source'] else
                        'Python entry point source is unavailable; internal behavior cannot be verified from current source.',
                    'command_count': 0}
                family['stages'].append(stage)
            elif command['entry_source'] and not stage['source_available']:
                stage.update(entry_source=command['entry_source'], source_available=True, source_warning=None)
            items = command.get('argument_items')
            if items is None:
                items = [{'id': key + ':0', 'name': key, 'occurrence': 0, 'values': values}
                         for key, values in command['arguments'].items()]
            values = {item['id']: item['values'] for item in items}
            order = [item['id'] for item in items]
            stage['command_count'] += 1
            combo = next((candidate for candidate in stage['combinations'] if
                          candidate['values'] == values and candidate['order'] == order and
                          candidate['positionals'] == command['positionals']), None)
            if combo is None:
                combo = {'values': values, 'order': order, 'positionals': command['positionals'], 'occurrences': []}
                stage['combinations'].append(combo)
            combo['occurrences'].append({'run': run['id'], 'command': index})
            known = {parameter['id'] for parameter in stage['parameters']}
            for item in items:
                if item['id'] not in known:
                    stage['parameters'].append({'id': item['id'], 'name': item['name'],
                        'occurrence': item['occurrence'], 'options': [], 'candidate': False})
                    known.add(item['id'])
                parameter = next(p for p in stage['parameters'] if p['id'] == item['id'])
                if command['argument_evidence'].get(item['name'], {}).get('status') == 'candidate':
                    parameter['candidate'] = True
        if not run['commands']:
            family_for(run, None)
        # Compatibility for older consumers; a launcher can now belong to many.
        run['experiment'] = run['experiments'][0]
    for family in families.values():
        family['members'].sort()
        family['folders'] = sorted(set(family['folders']))
        family['folder'] = os.path.commonpath(family['folders']) or '.'
        family['occurrences'].sort(key=lambda occurrence: (occurrence['run'], occurrence['command']))
        for stage in family['stages']:
            for combo in stage['combinations']:
                combo['occurrences'].sort(key=lambda occurrence: (occurrence['run'], occurrence['command']))
        availability = [stage['source_available'] for stage in family['stages']]
        family['source_availability'] = ('available' if availability and all(availability) else
                                         'partial' if any(availability) else 'missing')
        family['obsolete'] = any(stage['declared_entry_path'] and not stage['source_available']
                                 for stage in family['stages'])
        family['grouping_evidence'] = {'kind': 'canonical Python entry file' if family['entry_path'] else 'unresolved launcher',
            'entry_path': family['entry_path'],
            'entry_points': [stage['entry'] for stage in family['stages']],
            'invocation_forms': len(family['stages']), 'launchers': len(family['members']),
            'observed_invocations': family['command_count']}
        family['varied_parameters'] = []
        if availability and not all(availability):
            family['warnings'].append('One or more declared Python entry points have no source available in the repository. Grouping uses launcher declarations; their internal behavior cannot be explained from current source.')
        if family['obsolete']:
            family['basis'] += ' Declared entry retained as obsolete because its source is unavailable.'
        for stage_index, stage in enumerate(family['stages']):
            for parameter in stage['parameters']:
                options = []
                for combo in stage['combinations']:
                    value = combo['values'].get(parameter['id'])
                    if value not in options:
                        options.append(value)
                parameter['options'] = options
                parameter['varies'] = len(options) > 1
                if parameter['varies']:
                    family['varied_parameters'].append({'stage': stage_index,
                        'name': parameter['name'], 'occurrence': parameter['occurrence'],
                        'options': options, 'candidate': parameter['candidate']})
    return sorted(families.values(), key=lambda family: (family['folder'].casefold(), family['label'].casefold(), family['id']))


def add_python_output_fallbacks(code, runs):
    """Fill missing destinations from source without changing observed CLI args."""
    cache, count = {}, 0
    for run in runs:
        for index, command in enumerate(run['commands']):
            explicit = any(flag.replace('_', '-') in GENERATED_OUTPUT_FLAGS for flag in command['arguments'])
            if explicit or not command.get('entry_source'):
                continue
            if time.monotonic() > code.deadline:
                run['warnings'].append('Python output fallback time limit reached; destinations may be incomplete')
                return count
            source = command['entry_source']
            key = (source['path'], command.get('cwd', '.'), json.dumps({
                'arguments': command['arguments'], 'tokens': command.get('tokens', [])}, sort_keys=True))
            if key not in cache:
                cache[key] = extract_python_outputs(code, source, command, GENERATED_OUTPUT_FLAGS)
            outputs, notes = cache[key]
            for output in outputs:
                declaration = dict(output, command_index=index)
                # Shared parser results are immutable; each command keeps its
                # own association and the original argv remains unchanged.
                if command.get('delegated'):
                    declaration['delegated'] = True
                    declaration['delegation'] = command.get('delegation', [])
                run['outputs'].append(declaration)
                count += 1
            command['notes'] = list(dict.fromkeys(command['notes'] + notes))
    return count


def select_representatives(runs, groups, limit=9):
    """Choose a bounded, deterministic overview from facts already scanned.

    First cover distinct canonical-entry groups (including unresolved launchers).
    Remaining slots prefer unseen invocation forms and launcher folders. This is
    only navigation sampling: it does not rank experiment quality or completeness.
    """
    by_id = {run['id']: run for run in runs}
    selected = []
    limit = max(0, min(9, limit))
    for group in sorted(groups, key=lambda item: (item.get('entry_path') or '', item['id'])):
        if len(selected) >= limit:
            break
        members = sorted(member for member in group['members'] if member in by_id)
        if members and not any(member in selected for member in members):
            selected.append(members[0])

    def form(run):
        return (bool(run.get('wrappers')), len(run['commands']) > 1,
                tuple(sorted({(bool(command.get('module')), bool(command.get('conditional')),
                               tuple(sorted(command.get('arguments', {}))))
                              for command in run['commands']})))

    forms = {form(by_id[identifier]) for identifier in selected}
    folders = {Path(identifier).parent.as_posix() for identifier in selected}
    remaining = set(by_id) - set(selected)
    while remaining and len(selected) < limit:
        identifier = min(remaining, key=lambda item: (
            form(by_id[item]) in forms, Path(item).parent.as_posix() in folders, item))
        selected.append(identifier)
        forms.add(form(by_id[identifier]))
        folders.add(Path(identifier).parent.as_posix())
        remaining.remove(identifier)
    return selected


def scan(root, limits=None, focus=None):
    root, limits = root.resolve(), limits or Limits()
    started = time.monotonic()
    files, discovery = discover(root, limits)
    files.sort(key=lambda path: path.relative_to(root).as_posix())
    runs, warnings, traces = [], [], {}
    code = CodeIndex(root, limits)
    for path in files:
        if time.monotonic()-started > limits.total_seconds:
            warnings.append('Overall scan time limit reached; remaining launchers omitted')
            break
        try:
            run = parse_shell(root, path, limits)
            runs.append(run)
        except (OSError, ValueError, RecursionError) as error:
            warnings.append('Could not inspect %s: %s' % (path.name, type(error).__name__))
    wrapper_scan = follow_shell_wrappers(root, runs, limits, started)
    # Entry declarations and output defaults get first access to the bounded
    # AST cache, before a deep training trace consumes its module allowance.
    entries = {command['entry_source']['path'] for run in runs for command in run['commands']
               if command.get('entry_source')}
    for entry in sorted(entries):
        if time.monotonic() > code.deadline:
            break
        code.load(root / entry)
    python_output_count = add_python_output_fallbacks(code, runs)
    for run in runs:
        for command in run['commands']:
            if command['entry_source']:
                key = command['entry_source']['path']
                if key not in traces:
                    if time.monotonic()-started > limits.total_seconds:
                        warnings.append('Overall scan time limit reached; remaining code traces omitted')
                        break
                    steps, navigation = code.trace(command['entry_source'])
                    traces[key] = {'steps': steps, 'code': navigation}
                command['trace'] = key
    artifacts, artifact_scan = index_artifacts(root, runs, limits, focus)
    for run in runs:
        run['artifact_counts'] = {'linked': 0, 'possible': 0}
        for artifact in artifacts:
            for match in artifact['matches']:
                if match['run'] == run['id']:
                    run['artifact_counts'][match['status']] += 1
        run['result_folders'] = result_folder_summary(root, run, artifacts, artifact_scan['directory_paths'])
        run['log_folders'] = log_folder_summary(root, run, artifact_scan['directory_paths'])
    groups = group_experiments(runs)
    representatives = select_representatives(runs, groups)
    representative_ids = set(representatives)
    for run in runs:
        run['representative'] = run['id'] in representative_ids
    return {'schema': SCHEMA, 'root': str(root), 'runs': runs, 'groups': groups, 'traces': traces, 'artifacts': artifacts,
            'unassigned_result_folders': unassigned_result_folder_summary(artifacts),
            'scan': {'seconds': round(time.monotonic()-started, 3), 'discovery': discovery, 'wrappers': wrapper_scan,
                     'python_output_candidates': python_output_count,
                     'artifacts': artifact_scan, 'limits': vars(limits), 'warnings': warnings,
                     'representatives': representatives,
                     'safety': 'Read-only static scan; no shell, project imports, Slurm or training execution'}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path.cwd())
    parser.add_argument('--focus', help='Prioritize artifact roots declared by this repository-relative launcher')
    args = parser.parse_args()
    print(json.dumps(scan(args.root, focus=args.focus), ensure_ascii=True))


if __name__ == '__main__':
    main()
