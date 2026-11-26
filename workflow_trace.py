"""Bounded workflow clues from AST source and output-path propagation.

This is deliberately an approximation: lexical order includes branches and loops,
and path propagation does not prove runtime values or that a writer executed.
"""
import ast
import re
import time


def build_workflow(index, entry_info, groups, output_flags):
    def loc(info, node):
        return {'path': info['rel'], 'line': getattr(node, 'lineno', 1)}

    def name_of(node):
        if isinstance(node, ast.Name):
            return node.id
        if isinstance(node, ast.Attribute):
            prefix = name_of(node.value)
            return (prefix + '.' if prefix else '') + node.attr
        return ''

    budget = [min(index.limits.calls, 600)]
    partial = [False]
    cache = {}
    attributes = {flag.replace('-', '_'): {flag} for flag in output_flags}
    # argparse aliases/dest are facts about spelling, not evaluated arguments.
    for node in ast.walk(entry_info['tree']):
        if not isinstance(node, ast.Call) or not name_of(node.func).endswith('.add_argument'):
            continue
        flags = {arg.value[2:].replace('_', '-') for arg in node.args
                 if isinstance(arg, ast.Constant) and isinstance(arg.value, str)
                 and arg.value.startswith('--')} & output_flags
        if flags:
            dest = next((kw.value.value for kw in node.keywords if kw.arg == 'dest'
                         and isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, str)), None)
            if dest:
                attributes[dest] = flags

    def scope_nodes(scope):
        stack = list(reversed(list(ast.iter_child_nodes(scope))))
        result = []
        while stack:
            node = stack.pop()
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
                continue
            result.append(node)
            stack.extend(reversed(list(ast.iter_child_nodes(node))))
        return result

    def origins(expr, bindings):
        result = set()
        pending = [expr]
        while pending:
            node = pending.pop()
            if isinstance(node, ast.Attribute) and node.attr in {'parent', 'parents', 'name', 'stem', 'suffix'}:
                # A sibling/status path is not known to be inside the output.
                continue
            if isinstance(node, ast.Name):
                result.update(bindings.get(node.id, ()))
            elif isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
                # An attribute alone is insufficient; only a parsed args namespace
                # (or its alias) is seeded below. Do not taint unrelated objects.
                if '@args' in bindings.get(node.value.id, ()):
                    result.update(attributes.get(node.attr, ()))
            pending.extend(ast.iter_child_nodes(node))
        return result - {'@args'}

    def bindings_for(nodes, seeds):
        bindings = {key: set(value) for key, value in seeds.items()}
        # Several passes resolve simple aliases and derived Path expressions.
        # Merging branches is conservative, never a solved control-flow value.
        for _ in range(4):
            changed = False
            for node in nodes:
                if isinstance(node, (ast.Assign, ast.AnnAssign)) and node.value is not None:
                    value = origins(node.value, bindings)
                    if isinstance(node.value, ast.Call) and name_of(node.value.func).endswith(('.parse_args', '.parse_known_args')):
                        value.add('@args')
                    if isinstance(node.value, ast.Name):
                        value.update(bindings.get(node.value.id, ()))
                    targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                    for target in targets:
                        for leaf in ast.walk(target):
                            if isinstance(leaf, ast.Name) and value - bindings.get(leaf.id, set()):
                                bindings.setdefault(leaf.id, set()).update(value)
                                changed = True
            if not changed:
                break
        return bindings

    def writer_destination(call):
        name = name_of(call.func)
        tail = name.rsplit('.', 1)[-1]
        arg_index = None
        keyword_names = ()
        if tail in {'write_text', 'write_bytes'} and isinstance(call.func, ast.Attribute):
            return call.func.value
        if tail in {'savefig', 'to_csv', 'to_parquet', 'save_json', 'save_results', 'savez', 'savez_compressed'}:
            arg_index, keyword_names = 0, ('path', 'fname', 'path_or_buf', 'file')
        elif tail == 'save_result_csv' or name in {'torch.save', 'pickle.dump', 'json.dump'}:
            arg_index, keyword_names = 1, ('path', 'f', 'file', 'fp')
        elif name in {'np.save', 'numpy.save'}:
            arg_index, keyword_names = 0, ('file',)
        if arg_index is None:
            return None
        for kw in call.keywords:
            if kw.arg in keyword_names:
                return kw.value
        return call.args[arg_index] if len(call.args) > arg_index else None

    def category(name):
        # Specific writer names take precedence over an enclosing module name.
        tail = name.rsplit('.', 1)[-1]
        if re.search(r'^(save|plot|export|report|refresh_plots)|to_csv|write_text|savefig', tail, re.I):
            return 'Results / plotting'
        if re.search(r'^(load_|get_dataset|read_csv|read_parquet)', tail, re.I):
            return 'Loading data'
        if re.search(r'canonicalize_.*graph|variant_edges|intervention_edges|reverse_order|bidirected_edges', tail):
            return 'Rewiring / graph preparation'
        for title, pattern, _ in groups:
            if re.search(pattern, tail, re.I):
                return title
        return None

    def evidence(info, call, resolved):
        return {'name': name_of(call.func), 'source': loc(info, call),
                'target': loc(*resolved) if resolved else None}

    def callee_seeds(call, resolved, bindings):
        if not resolved or not isinstance(resolved[1], (ast.FunctionDef, ast.AsyncFunctionDef)):
            return {}
        args = resolved[1].args
        params = list(args.posonlyargs) + list(args.args)
        result = {param.arg: origins(value, bindings) for param, value in zip(params, call.args)}
        for param, value in zip(params, call.args):
            if isinstance(value, ast.Name) and '@args' in bindings.get(value.id, ()):
                result[param.arg].add('@args')
        for kw in call.keywords:
            if kw.arg:
                result[kw.arg] = origins(kw.value, bindings)
        return result

    def summary(info, scope, seeds, depth=0, ancestors=frozenset()):
        key = (info['rel'], getattr(scope, 'lineno', 0), tuple(sorted((k, tuple(sorted(v))) for k, v in seeds.items())))
        identity = key[:2]
        if key in cache:
            return cache[key]
        result = {'categories': set(), 'flags': set(), 'writers': [], 'calls': []}
        if identity in ancestors or depth > 3:
            return result
        nodes = scope_nodes(scope)
        bindings = bindings_for(nodes, seeds)
        for call in sorted((n for n in nodes if isinstance(n, ast.Call)), key=lambda n: (n.lineno, n.col_offset)):
            if (depth > 0 and budget[0] <= 0) or time.monotonic() > index.deadline:
                partial[0] = True
                break
            budget[0] -= 1
            name = name_of(call.func)
            resolved = index.resolve(info, name) if name else None
            item = evidence(info, call, resolved)
            destination = writer_destination(call)
            flags = origins(destination, bindings) if destination is not None else set()
            child = summary(*resolved, callee_seeds(call, resolved, bindings), depth+1, ancestors | {identity}) if resolved else None
            cat = category(name)
            if destination is not None:
                result['writers'].append(item)
                result['flags'].update(flags)
                result['categories'].add('Results / plotting')
            if cat:
                result['categories'].add(cat)
            if child:
                result['categories'].update(child['categories'])
                result['flags'].update(child['flags'])
                result['writers'].extend(child['writers'][:8])
            result['calls'].append((call, resolved, item, cat, child, flags, destination is not None))
        cache[key] = result
        return result

    # Start inside a conventional main() when the module invokes it. This avoids
    # presenting imports and plotting-backend setup as experiment stages.
    scope = entry_info['tree']
    top_calls = [n for n in scope_nodes(scope) if isinstance(n, ast.Call)]
    main = entry_info['definitions'].get('main')
    if main and any(name_of(call.func) == 'main' for call in top_calls):
        scope = main
    top = summary(entry_info, scope, {})
    candidates, seen = [], set()
    for call, resolved, item, cat, child, flags, writer in top['calls']:
        child_categories = child['categories'] if child else set()
        # Keep meaningful functions, not Path constructors, logger calls, or
        # argument-parser plumbing. A transitive writer qualifies its module.
        if not (cat or child_categories or writer):
            continue
        if name_of(call.func).startswith(('LOG.', 'logging.', 'parser.')):
            continue
        if item['name'] in {'json.dumps', 'str', 'repr'}:
            continue
        identity = (item['source']['path'], call.lineno, call.col_offset)
        if identity in seen:
            continue
        seen.add(identity)
        all_flags = set(flags) | (child['flags'] if child else set())
        writers = ([item] if writer else []) + (child['writers'] if child else [])
        categories = ({cat} if cat else set()) | child_categories
        primary = cat or ('Results / plotting' if writers else next((title for title, _, _ in groups if title in categories), 'Operation'))
        docstring = ast.get_docstring(resolved[1]) if resolved and isinstance(resolved[1], (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) else None
        candidates.append({'id': 'flow:' + str(len(candidates)), 'title': item['name'],
            'category': primary, 'basis': 'inferred', 'source': item['source'], 'target': item['target'],
            'description': (('Source docstring: ' + docstring.splitlines()[0][:220] + ' ') if docstring else '') +
                primary + ' inferred from this call and statically reachable project calls. '
                'Its position follows source order; branches, loops and callbacks may change execution.',
            'evidence': [item] + writers[:8], 'writer': bool(writers), 'output_flags': sorted(all_flags),
            '_line': call.lineno, '_call': call})
    # Reserve room for writers and each operation category before adding detail.
    selected = []
    for title, _, _ in groups:
        matches = [node for node in candidates if node['category'] == title]
        if title == 'Loading data':
            matches.sort(key=lambda node: not bool(re.search(r'load_.*dataset|get_dataset', node['title'])))
        if matches:
            selected.append(matches[0])
    for flag in sorted(output_flags):
        matching = [node for node in candidates if flag in node['output_flags']]
        # An early report-only branch must not crowd out a writer after training.
        training_line = min((node['_line'] for node in candidates if node['category'] == 'Training'), default=0)
        after_training = [node for node in matching if training_line and node['_line'] > training_line]
        for writer in matching[:1] + after_training[:1] + matching[-1:]:
            if writer not in selected and len(selected) < 12:
                selected.append(writer)
    for node in candidates:
        if len(selected) >= 12:
            break
        if node not in selected:
            selected.append(node)
    selected.sort(key=lambda node: node['_line'])
    # Build possible source control flow rather than connecting mutually
    # exclusive branches or a returned branch to subsequent training.
    selected_calls = {id(node['_call']): node for node in selected}
    edges, edge_keys = [], set()

    def expression(expr, frontier):
        if expr is None or isinstance(expr, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            return frontier
        for child in ast.iter_child_nodes(expr):
            frontier = expression(child, frontier)
        node = selected_calls.get(id(expr))
        if node:
            for before in frontier:
                key = (before['id'], node['id'])
                if key[0] != key[1] and key not in edge_keys:
                    edges.append({'from': key[0], 'to': key[1], 'basis': 'inferred',
                        'label': 'possible source flow · branches / loops',
                        'evidence': [before['evidence'][0], node['evidence'][0]]})
                    edge_keys.add(key)
            return [node]
        return frontier

    def merge(*frontiers):
        result = {}
        for frontier in frontiers:
            for node in frontier:
                result[node['id']] = node
        return list(result.values())

    def statements(body, frontier):
        for statement in body:
            if isinstance(statement, ast.If):
                start = expression(statement.test, frontier)
                frontier = merge(statements(statement.body, start), statements(statement.orelse, start))
            elif isinstance(statement, (ast.For, ast.AsyncFor, ast.While)):
                start = expression(statement.test if isinstance(statement, ast.While) else statement.iter, frontier)
                frontier = statements(statement.orelse, merge(start, statements(statement.body, start)))
            elif isinstance(statement, ast.Try):
                normal = statements(statement.orelse, statements(statement.body, frontier))
                handlers = [statements(handler.body, frontier) for handler in statement.handlers]
                frontier = statements(statement.finalbody, merge(normal, *handlers))
            elif isinstance(statement, (ast.With, ast.AsyncWith)):
                for item in statement.items:
                    frontier = expression(item.context_expr, frontier)
                frontier = statements(statement.body, frontier)
            else:
                frontier = expression(statement, frontier)
                if isinstance(statement, (ast.Return, ast.Raise, ast.Break, ast.Continue)):
                    return []
        return frontier

    statements(scope.body, [])
    for node in selected:
        node.pop('_line')
        node.pop('_call')
    return {'nodes': selected, 'edges': edges, 'partial': partial[0] or len(candidates) > len(selected),
            'note': 'Inferred workflow from meaningful calls and possible control flow in one orchestration scope. '
                'Alternative branches and loops are retained without evaluating conditions; output path propagation is conservative, not runtime provenance.'}
