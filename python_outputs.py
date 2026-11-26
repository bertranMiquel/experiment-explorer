"""Small bounded AST interpreter for candidate Python output destinations.

This module never imports or executes the inspected project. Values below are
only a deliberately small vocabulary of literals, paths and argparse objects.
"""
import ast
import os
from pathlib import Path
import re
import time


_UNKNOWN = object()
_NO_RETURN = object()
_RESULT_SUFFIXES = {'.json', '.jsonl', '.csv', '.tsv', '.txt', '.pdf', '.png', '.svg',
                    '.jpg', '.jpeg', '.tex', '.npy', '.npz', '.pt', '.pth', '.pkl',
                    '.parquet', '.html'}


def _dotted(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        prefix = _dotted(node.value)
        return prefix + '.' + node.attr if prefix else ''
    return ''


def _normalize(value):
    return value.lstrip('-').replace('_', '-')


class _Parser:
    def __init__(self):
        self.specs, self.defaults = [], {}


class _Namespace:
    def __init__(self, values):
        self.values = values


class _Function:
    def __init__(self, info, node):
        self.info, self.node = info, node


class _PathPrefix:
    """Known path expression before an unresolved final f-string component."""
    def __init__(self, parent):
        self.parent = parent


class _Extractor:
    def __init__(self, index, source, command, output_flags):
        self.index, self.source, self.command = index, source, command
        self.root = index.root.resolve()
        self.flags = {_normalize(flag) for flag in output_flags}
        self.modules, self.parsers, self.used_parsers = {}, [], []
        self.stack, self.writers, self.warnings = [], [], []
        self.nodes, self.calls, self.truncated = 0, 0, False
        self.max_nodes = 20000
        self.max_calls = min(getattr(index.limits, 'calls', 450), 450)
        self.max_depth = min(getattr(index.limits, 'call_depth', 5), 5)
        self.deadline = index.deadline
        cwd = command.get('cwd', '.') or '.'
        self.cwd = None if any(c in cwd for c in '$`*?[]{}~') else (self.root / cwd).resolve()
        if self.cwd is not None and not self._inside(self.cwd):
            self.cwd = None

    def _inside(self, path):
        try:
            path.resolve().relative_to(self.root)
            return True
        except (ValueError, OSError, RuntimeError):
            return False

    def tick(self):
        self.nodes += 1
        if self.nodes > self.max_nodes or time.monotonic() > self.deadline:
            self.truncated = True
            return False
        return True

    @staticmethod
    def location(info, node):
        return {'path': info['rel'], 'line': getattr(node, 'lineno', 1)}

    def canonical(self, info, name):
        first, dot, rest = name.partition('.')
        return info['imports'].get(first, first) + (dot + rest if dot else '')

    def module(self, info):
        if info['rel'] in self.modules:
            return self.modules[info['rel']]
        env = {'__file__': str(info['path']), '__name__':
               '__main__' if info['rel'] == self.source['path'] else info['rel'][:-3].replace('/', '.')}
        self.modules[info['rel']] = env
        # Register definitions before walking statements, so ordinary forward
        # references remain navigable without importing the module.
        for name, node in info['definitions'].items():
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                env[name] = _Function(info, node)
        self.body(info['tree'].body, info, env, 0)
        return env

    def imported_value(self, info, name):
        qualified = info['imports'].get(name, '')
        parts = qualified.split('.')
        for offset in range(len(parts) - 1, 0, -1):
            if len(parts) - offset != 1:
                continue
            path = self.index.module_path('.'.join(parts[:offset]))
            target = self.index.load(path) if path else None
            if target:
                return self.module(target).get(parts[-1], _UNKNOWN)
        return _UNKNOWN

    def value(self, node, info, env, depth):
        if node is None or not self.tick():
            return _UNKNOWN
        try:
            if isinstance(node, ast.Constant):
                return node.value if isinstance(node.value, (str, int, float, bool, type(None))) else _UNKNOWN
            if isinstance(node, ast.Name):
                return env[node.id] if node.id in env else self.imported_value(info, node.id)
            if isinstance(node, (ast.List, ast.Tuple)):
                values = [self.value(item, info, env, depth) for item in node.elts[:32]]
                return values if len(node.elts) <= 32 else _UNKNOWN
            if isinstance(node, ast.Dict):
                result = {}
                for key, value in zip(node.keys[:32], node.values[:32]):
                    name = self.value(key, info, env, depth)
                    if not isinstance(name, (str, int)):
                        return _UNKNOWN
                    result[name] = self.value(value, info, env, depth)
                return result if len(node.keys) <= 32 else _UNKNOWN
            if isinstance(node, ast.Attribute):
                value = self.value(node.value, info, env, depth)
                if isinstance(value, _Namespace):
                    return value.values.get(node.attr, _UNKNOWN)
                if isinstance(value, _PathPrefix) and node.attr == 'parent':
                    return value.parent
                if isinstance(value, Path):
                    if node.attr == 'parent':
                        return value.parent
                    if node.attr == 'parents':
                        return list(value.parents)
                    if node.attr in {'name', 'stem', 'suffix'}:
                        return getattr(value, node.attr)
                return _UNKNOWN
            if isinstance(node, ast.Subscript):
                value = self.value(node.value, info, env, depth)
                key = self.value(node.slice, info, env, depth)
                if isinstance(value, (list, tuple)) and isinstance(key, int) and abs(key) < len(value):
                    return value[key]
                if isinstance(value, dict) and isinstance(key, (str, int)):
                    return value.get(key, _UNKNOWN)
                return _UNKNOWN
            if isinstance(node, ast.BinOp):
                left, right = self.value(node.left, info, env, depth), self.value(node.right, info, env, depth)
                if isinstance(node.op, ast.Div) and isinstance(left, Path) and isinstance(right, (str, Path)):
                    return left / right
                if (isinstance(node.op, ast.Div) and isinstance(left, Path) and right is _UNKNOWN
                        and isinstance(node.right, ast.JoinedStr)
                        and all(not isinstance(part, ast.Constant) or
                                isinstance(part.value, str) and '/' not in part.value and '\\' not in part.value
                                for part in node.right.values)):
                    # Preserve only the directory expression before a dynamic
                    # final filename. It remains an inference: interpolated
                    # values themselves can contain path separators at runtime.
                    return _PathPrefix(left)
                if isinstance(node.op, ast.Add) and isinstance(left, str) and isinstance(right, str):
                    return (left + right) if len(left) + len(right) < 16384 else _UNKNOWN
                return _UNKNOWN
            if isinstance(node, ast.JoinedStr):
                values = []
                for part in node.values:
                    if isinstance(part, ast.Constant) and isinstance(part.value, str):
                        values.append(part.value)
                    elif isinstance(part, ast.FormattedValue) and part.format_spec is None:
                        value = self.value(part.value, info, env, depth)
                        if not isinstance(value, (str, int, float, Path)):
                            return _UNKNOWN
                        values.append(str(value))
                    else:
                        return _UNKNOWN
                return ''.join(values) if sum(map(len, values)) < 16384 else _UNKNOWN
            if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not):
                value = self.value(node.operand, info, env, depth)
                return not value if isinstance(value, (str, int, float, bool, list, tuple, dict, type(None))) else _UNKNOWN
            if isinstance(node, ast.Compare) and len(node.ops) == len(node.comparators) == 1:
                left, right = self.value(node.left, info, env, depth), self.value(node.comparators[0], info, env, depth)
                if _UNKNOWN not in (left, right) and isinstance(node.ops[0], (ast.Eq, ast.NotEq, ast.Is, ast.IsNot)):
                    equal = left == right
                    return equal if isinstance(node.ops[0], (ast.Eq, ast.Is)) else not equal
                return _UNKNOWN
            if isinstance(node, ast.IfExp):
                condition = self.value(node.test, info, env, depth)
                if isinstance(condition, bool):
                    return self.value(node.body if condition else node.orelse, info, env, depth)
                return _UNKNOWN
            if isinstance(node, ast.Call):
                return self.call(node, info, env, depth)
        except (OSError, ValueError, TypeError, IndexError, RecursionError, OverflowError):
            return _UNKNOWN
        return _UNKNOWN

    def assign(self, target, value, env):
        if isinstance(target, ast.Name):
            env[target.id] = value
        elif isinstance(target, (ast.Tuple, ast.List)):
            values = value if isinstance(value, (tuple, list)) and len(value) == len(target.elts) else [_UNKNOWN] * len(target.elts)
            for child, item in zip(target.elts, values):
                self.assign(child, item, env)
        elif isinstance(target, ast.Attribute) and isinstance(target.value, ast.Name):
            parent = env.get(target.value.id)
            if isinstance(parent, _Namespace):
                parent.values[target.attr] = value

    def body(self, statements, info, env, depth):
        for node in statements:
            if not self.tick():
                break
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                env[node.name] = _Function(info, node)
            elif isinstance(node, (ast.Assign, ast.AnnAssign)):
                value = self.value(node.value, info, env, depth)
                for target in node.targets if isinstance(node, ast.Assign) else [node.target]:
                    self.assign(target, value, env)
            elif isinstance(node, ast.Expr):
                self.value(node.value, info, env, depth)
            elif isinstance(node, ast.Return):
                return self.value(node.value, info, env, depth) if node.value else None
            elif isinstance(node, ast.If):
                condition = self.value(node.test, info, env, depth)
                if isinstance(condition, bool):
                    result = self.body(node.body if condition else node.orelse, info, env, depth)
                    if result is not _NO_RETURN:
                        return result
                else:
                    branch_envs, results = [], []
                    for branch in (node.body, node.orelse):
                        branch_env = dict(env)
                        results.append(self.body(branch, info, branch_env, depth))
                        branch_envs.append(branch_env)
                    for name in set(branch_envs[0]) | set(branch_envs[1]):
                        left, right = branch_envs[0].get(name, _UNKNOWN), branch_envs[1].get(name, _UNKNOWN)
                        env[name] = left if self.same(left, right) else _UNKNOWN
                    if all(value is not _NO_RETURN for value in results):
                        return results[0] if self.same(*results) else _UNKNOWN
            elif isinstance(node, (ast.For, ast.AsyncFor)):
                values = self.value(node.iter, info, env, depth)
                if not isinstance(values, (list, tuple)) or len(values) > 12:
                    values = [_UNKNOWN]
                for item in values:
                    self.assign(node.target, item, env)
                    self.body(node.body, info, env, depth)
                self.body(node.orelse, info, env, depth)
            elif isinstance(node, (ast.With, ast.AsyncWith)):
                for item in node.items:
                    value = self.value(item.context_expr, info, env, depth)
                    if item.optional_vars:
                        self.assign(item.optional_vars, value, env)
                result = self.body(node.body, info, env, depth)
                if result is not _NO_RETURN:
                    return result
            elif isinstance(node, ast.Try):
                # Handler selection depends on runtime behavior. Inspect all as
                # possible branches, without treating their return as certain.
                self.body(node.body, info, env, depth)
                for handler in node.handlers:
                    self.body(handler.body, info, dict(env), depth)
                self.body(node.orelse, info, env, depth)
                self.body(node.finalbody, info, env, depth)
            elif isinstance(node, ast.While):
                self.body(node.body, info, dict(env), depth)
                self.body(node.orelse, info, dict(env), depth)
        return _NO_RETURN

    @staticmethod
    def same(left, right):
        if left is right:
            return True
        if isinstance(left, (str, int, float, bool, Path, type(None))) and isinstance(right, type(left)):
            return left == right
        return False

    def call(self, node, info, env, depth):
        self.calls += 1
        if self.calls > self.max_calls or not self.tick():
            self.truncated = True
            return _UNKNOWN
        name = _dotted(node.func)
        canonical = self.canonical(info, name) if name else ''
        receiver = self.value(node.func.value, info, env, depth) if isinstance(node.func, ast.Attribute) else None
        args = [self.value(item, info, env, depth) for item in node.args[:32]]
        kwargs = {}
        for item in node.keywords[:32]:
            value = self.value(item.value, info, env, depth)
            if item.arg:
                kwargs[item.arg] = value
            elif isinstance(value, dict):
                kwargs.update({key: value for key, value in value.items() if isinstance(key, str)})
        method = node.func.attr if isinstance(node.func, ast.Attribute) else ''
        if canonical in {'argparse.ArgumentParser', 'ArgumentParser'}:
            parser = _Parser()
            for parent in kwargs.get('parents', []) if isinstance(kwargs.get('parents'), list) else []:
                if isinstance(parent, _Parser):
                    parser.specs.extend(parent.specs)
                    parser.defaults.update(parent.defaults)
            self.parsers.append(parser)
            return parser
        if isinstance(receiver, _Parser):
            if method in {'add_argument_group', 'add_mutually_exclusive_group', 'add_subparsers'}:
                return receiver
            if method == 'add_parser':
                parser = _Parser()
                self.parsers.append(parser)
                return parser
            if method == 'add_argument':
                options = [item for item in args if isinstance(item, str) and item.startswith('-')]
                long_options = [option for option in options if option.startswith('--')]
                dest = kwargs.get('dest')
                if not isinstance(dest, str):
                    dest = (long_options[0] if long_options else options[0] if options else args[0] if args else '').lstrip('-').replace('-', '_')
                flag = next((_normalize(option) for option in long_options if _normalize(option) in self.flags),
                            _normalize(dest) if isinstance(dest, str) and _normalize(dest) in self.flags else None)
                type_node = next((item.value for item in node.keywords if item.arg == 'type'), None)
                type_name = self.canonical(info, _dotted(type_node)) if type_node is not None else ''
                unknown_type = (type_node is not None and type_name not in {'pathlib.Path', 'Path', 'str', 'builtins.str'}
                                and not isinstance(type_node, ast.Constant) or
                                isinstance(type_node, ast.Constant) and type_node.value is not None)
                receiver.specs.append({'options': options, 'dest': dest, 'flag': flag,
                    'default': kwargs.get('default', _UNKNOWN), 'has_default': 'default' in kwargs,
                    'source': self.location(info, node), 'required': kwargs.get('required') is True,
                    'path_type': type_name in {'pathlib.Path', 'Path'}, 'unknown_type': unknown_type,
                    'multiple': kwargs.get('nargs') in {'+', '*'} if isinstance(kwargs.get('nargs'), str) else False})
                return _UNKNOWN
            if method == 'set_defaults':
                for key, value in kwargs.items():
                    receiver.defaults[key] = {'value': value, 'source': self.location(info, node)}
                    for spec in receiver.specs:
                        if spec['dest'] == key:
                            spec['default'], spec['has_default'], spec['source'] = value, True, self.location(info, node)
                return None
            if method in {'parse_args', 'parse_known_args'}:
                if receiver not in self.used_parsers:
                    self.used_parsers.append(receiver)
                namespace = _Namespace({spec['dest']: self.argument_value(receiver, spec)[1] for spec in receiver.specs})
                return (namespace, []) if method == 'parse_known_args' else namespace
            return _UNKNOWN
        if canonical in {'pathlib.Path', 'pathlib.PosixPath', 'Path'}:
            if len(args) == 1 and isinstance(args[0], _PathPrefix):
                return args[0]
            return Path(*args) if args and all(isinstance(item, (str, Path)) for item in args) else self.cwd if not args else _UNKNOWN
        if canonical in {'pathlib.Path.cwd', 'Path.cwd', 'os.getcwd'}:
            return self.cwd if self.cwd is not None else _UNKNOWN
        if canonical in {'os.path.join', 'posixpath.join'} and args and all(isinstance(item, (str, Path)) for item in args):
            return os.path.join(*map(str, args))
        if canonical in {'os.path.dirname', 'posixpath.dirname'} and len(args) == 1 and isinstance(args[0], (str, Path)):
            return os.path.dirname(str(args[0]))
        if canonical in {'os.path.abspath', 'os.path.realpath'} and args and isinstance(args[0], (str, Path)) and self.cwd:
            return (self.cwd / args[0]).resolve()
        if isinstance(receiver, Path):
            if method in {'resolve', 'absolute'} and not args:
                return (self.cwd / receiver).resolve() if self.cwd else _UNKNOWN
            if method == 'joinpath' and all(isinstance(item, (str, Path)) for item in args):
                return receiver.joinpath(*args)
            if method in {'with_name', 'with_suffix'} and len(args) == 1 and isinstance(args[0], str):
                return getattr(receiver, method)(args[0])
            if method in {'as_posix', '__str__'}:
                return str(receiver)
        if canonical in {'str', 'int', 'float'} and len(args) == 1 and isinstance(args[0], (str, int, float, Path)):
            return {'str': str, 'int': int, 'float': float}[canonical](args[0])
        if canonical == 'getattr' and len(args) >= 2 and isinstance(args[0], _Namespace) and isinstance(args[1], str):
            return args[0].values.get(args[1], args[2] if len(args) > 2 else _UNKNOWN)
        if canonical == 'vars' and len(args) == 1 and isinstance(args[0], _Namespace):
            return args[0].values
        destination = self.writer_destination(canonical, method, receiver, args, kwargs)
        if destination is not _UNKNOWN:
            self.writers.append((destination, self.location(info, node), canonical or method))
        elif (method in {'write_text', 'write_bytes', 'savefig', 'to_csv', 'to_json',
                         'to_parquet', 'to_pickle', 'to_excel'} or canonical in {
                         'torch.save', 'numpy.save', 'numpy.savez', 'numpy.savez_compressed',
                         'matplotlib.pyplot.savefig'}):
            self.warnings.append('Python writer destination could not be resolved at %s:%s; no path was guessed.' %
                                 (info['rel'], node.lineno))
        # Project calls are followed only through the index's existing, bounded
        # import resolver. No callable or project module is ever executed.
        function = env.get(name) if name and '.' not in name else None
        resolved = ((function.info, function.node) if isinstance(function, _Function) else
                    self.index.resolve(info, name) if name and name not in env else None)
        if resolved and isinstance(resolved[1], (ast.FunctionDef, ast.AsyncFunctionDef)):
            target_info, target = resolved
            identity = (target_info['rel'], target.lineno)
            if depth >= self.max_depth or identity in self.stack:
                self.truncated = True
                return _UNKNOWN
            local = dict(self.module(target_info))
            parameters = list(target.args.posonlyargs) + list(target.args.args)
            defaults = [None] * (len(parameters) - len(target.args.defaults)) + list(target.args.defaults)
            for offset, (parameter, default) in enumerate(zip(parameters, defaults)):
                local[parameter.arg] = args[offset] if offset < len(args) else kwargs.get(parameter.arg,
                    self.value(default, target_info, local, depth + 1) if default is not None else _UNKNOWN)
            for parameter, default in zip(target.args.kwonlyargs, target.args.kw_defaults):
                local[parameter.arg] = kwargs.get(parameter.arg,
                    self.value(default, target_info, local, depth + 1) if default is not None else _UNKNOWN)
            self.stack.append(identity)
            result = self.body(target.body, target_info, local, depth + 1)
            self.stack.pop()
            return result if result is not _NO_RETURN else None
        return _UNKNOWN

    @staticmethod
    def writer_destination(canonical, method, receiver, args, kwargs):
        if isinstance(receiver, (Path, _PathPrefix)) and method in {'write_text', 'write_bytes'}:
            return receiver
        if method in {'savefig', 'to_csv', 'to_json', 'to_parquet', 'to_pickle', 'to_excel'} or canonical in {
                'numpy.save', 'numpy.savez', 'numpy.savez_compressed', 'matplotlib.pyplot.savefig'}:
            return args[0] if args else next((kwargs[key] for key in ('fname', 'path', 'path_or_buf', 'excel_writer', 'file') if key in kwargs), _UNKNOWN)
        if canonical in {'torch.save', 'pickle.dump', 'joblib.dump'}:
            return args[1] if len(args) > 1 else next((kwargs[key] for key in ('f', 'file', 'filename') if key in kwargs), _UNKNOWN)
        if canonical in {'open', 'io.open'}:
            mode = args[1] if len(args) > 1 else kwargs.get('mode', 'r')
            if isinstance(mode, str) and any(letter in mode for letter in 'wax'):
                return args[0] if args else kwargs.get('file', _UNKNOWN)
        # A generic save() call has ambiguous argument order. Named path
        # arguments are useful evidence; otherwise inspect its project body.
        if canonical.rsplit('.', 1)[-1] in {'save_json', 'save_results', 'export_results'}:
            return next((kwargs[key] for key in ('path', 'filename', 'output_path', 'destination') if key in kwargs), _UNKNOWN)
        return _UNKNOWN

    def explicit(self, spec):
        arguments = self.command.get('arguments', {})
        aliases = {_normalize(option) for option in spec['options']}
        if isinstance(spec['dest'], str):
            aliases.add(_normalize(spec['dest']))
        for key, values in arguments.items():
            if _normalize(key) in aliases:
                if not values:
                    return True, _UNKNOWN
                value = values if spec['multiple'] else values[-1]
                if isinstance(value, str) and any(character in value for character in '$`'):
                    value = _UNKNOWN
                elif spec['path_type'] and isinstance(value, str):
                    value = Path(value)
                return True, value
        # The launch parser deliberately exposes long options. Still honor a
        # parser-declared short alias so its default cannot win over `-o path`.
        tokens = self.command.get('tokens', [])
        for offset, token in enumerate(tokens):
            if token in spec['options'] and token.startswith('-') and not token.startswith('--'):
                value = tokens[offset + 1] if offset + 1 < len(tokens) else _UNKNOWN
                if isinstance(value, str) and not value.startswith('-') and not any(c in value for c in '$`'):
                    return True, Path(value) if spec['path_type'] else value
                return True, _UNKNOWN
        return False, _UNKNOWN

    def argument_value(self, parser, spec):
        explicit, value = self.explicit(spec)
        if not explicit:
            value = spec['default'] if spec['has_default'] else parser.defaults.get(spec['dest'], {}).get('value', None)
        # argparse converts string defaults as well as explicit CLI values.
        # Arbitrary project converters are intentionally not invoked or guessed.
        if isinstance(value, str):
            if spec['unknown_type']:
                value = _UNKNOWN
            elif spec['path_type']:
                value = Path(value)
        return explicit, value

    def destination(self, value, source, origin, flag, description, producer=None):
        inferred_parent = isinstance(value, _PathPrefix)
        if inferred_parent:
            if origin != 'python-writer':
                return None
            value, flag = value.parent, 'output-dir'
        if not isinstance(value, (str, Path)) or not str(value):
            return None
        text = str(value)
        if len(text) > 16384 or any(char in text for char in '$`*?[]{}~') or '://' in text:
            self.warnings.append('Python output path is dynamic or unsupported at %s:%s; it was not guessed.' % (source['path'], source['line']))
            return None
        path = Path(text)
        if not path.is_absolute():
            if self.cwd is None:
                self.warnings.append('Python output path needs an unresolved launch working directory; it was not guessed.')
                return None
            path = self.cwd / path
        if not self._inside(path):
            self.warnings.append('Python output path outside the repository was not indexed: ' + text)
            return None
        path = path.resolve()
        relative = path.relative_to(self.root)
        excluded = {'log', 'logs', 'checkpoint', 'checkpoints', 'lightning_logs', 'wandb', 'dataset', 'datasets'}
        if set(part.lower() for part in relative.parts) & excluded or path.suffix.lower() in {'.log', '.out', '.err', '.ckpt'} or 'checkpoint' in path.name.lower():
            self.warnings.append('Python destination looks like a log, checkpoint or dataset path and was excluded: ' + relative.as_posix())
            return None
        if origin == 'python-writer' and not inferred_parent and path.suffix.lower() not in _RESULT_SUFFIXES:
            return None
        result = {'flag': flag, 'value': relative.as_posix(), 'cwd': '.', 'source': source,
                  'status': 'candidate', 'role': 'generated', 'origin': origin,
                  'basis': description,
                  'notes': ['Static Python candidate; branches, environment and runtime path changes are not fully evaluated. No execution or result production is established.',
                            'Relative Python paths use the statically resolved launch working directory.']}
        if producer:
            result['producer_source'] = producer
        if (origin == 'python-writer' and not inferred_parent or
                origin == 'python-default' and flag == 'output' and path.suffix.lower() in _RESULT_SUFFIXES):
            result['file_shaped_output'] = True
        if inferred_parent:
            result['file_shaped_output'] = False
            result['basis'] += '; containing directory inferred before a dynamic final filename.'
            result['notes'].append('The final filename is unresolved. Only its preceding directory expression is shown; interpolated values may change the runtime path.')
        return result

    def extract(self):
        entry = self.root / self.source['path']
        if not self._inside(entry):
            return [], ['Python output entry lies outside the repository.']
        info = self.index.load(entry)
        if not info:
            return [], ['Python source could not be read for output extraction.']
        try:
            self.module(info)
        except (RecursionError, OSError, ValueError, TypeError):
            self.warnings.append('Python output extraction stopped at an unsupported or recursive expression.')
        outputs = []
        for parser in self.used_parsers or self.parsers:
            for spec in parser.specs:
                if not spec['flag']:
                    continue
                explicit, value = self.argument_value(parser, spec)
                if explicit:
                    continue
                if spec['required']:
                    self.warnings.append('--%s is required by Python but absent from the launcher; no default output was assumed.' % spec['flag'])
                    continue
                source = spec['source'] if spec['has_default'] else parser.defaults.get(spec['dest'], {}).get('source', spec['source'])
                candidate = self.destination(value, source, 'python-default', spec['flag'],
                    'Output default declared by Python argparse; the launcher does not supply this option.')
                if candidate:
                    outputs.append(candidate)
                elif value is _UNKNOWN:
                    self.warnings.append('--%s has an unresolved Python default at %s:%s; environment calls and factories are not evaluated.' %
                                         (spec['flag'], source['path'], source['line']))
        if not outputs:
            for value, source, spelling in self.writers:
                candidate = self.destination(value, source, 'python-writer', 'output',
                    'Candidate destination of a statically inspected Python writer call: ' + spelling, source)
                if candidate:
                    outputs.append(candidate)
        if self.truncated:
            self.warnings.append('Python output inspection reached its shared time, node, call or depth bound; destinations may be incomplete.')
        unique = {}
        for output in outputs:
            unique.setdefault((output['flag'], output['value'], output['source']['path'], output['source']['line']), output)
        return list(unique.values())[:32], list(dict.fromkeys(self.warnings))[:20]


def extract_python_outputs(index, source, command, output_flags):
    """Return candidate output declarations and warnings using a shared CodeIndex.

    Explicit launcher arguments take precedence over their parser defaults. The
    caller decides whether to enable this fallback for a particular launch and
    supplies command_index when adding returned declarations to its run.
    """
    return _Extractor(index, source, command, output_flags).extract()
