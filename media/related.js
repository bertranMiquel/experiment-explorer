// Pure, bounded navigation index. Associations never establish that a job ran.
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./workflow.js'));
  else root.ExperimentRelated = factory(root.ExperimentWorkflow);
})(globalThis, function (workflow) {
  'use strict';
  const list = value => Array.isArray(value) ? value : [];
  const limit = {groups:10000, runs:10000, commands:2000, refs:20000, evidence:8, sources:8, traceItems:4000, folders:2000};
  const rank = {launcher:0, entry:1, 'project-source':2, output:3};
  function pathFor(value) {
    if (typeof value !== 'string' || !value || value.length > 4096 || value.startsWith('/') ||
        /[\\\x00-\x1f\x7f$`*?\[\]{}]/.test(value) || /^[A-Za-z]:/.test(value)) return null;
    const bits = value.split('/');
    if (bits.includes('..')) return null;
    return bits.filter(bit => bit && bit !== '.').join('/') || '.';
  }
  const pythonPath = value => { const path = pathFor(value); return path?.endsWith('.py') ? path : null; };
  function sourceFor(value) {
    const path = pathFor(value?.path);
    if (!path) return null;
    const source = {path};
    if (Number.isInteger(value.line) && value.line > 0) source.line = value.line;
    if (value.kind === 'directory') source.kind = 'directory';
    return source;
  }
  function createIndex(snapshot) {
    const exact = new Map(), outputs = new Map();
    const runs = new Map(list(snapshot?.runs).slice(0,limit.runs).filter(run => typeof run?.id === 'string').map(run => [run.id,run]));
    const groups = list(snapshot?.groups).slice(0,limit.groups).filter(group => typeof group?.id === 'string');
    const traceCache = new Map();
    function add(map,path,groupId,runIds,kind,reason,sources=[]) {
      if (!path) return;
      if (!map.has(path)) map.set(path,new Map());
      const byGroup = map.get(path);
      if (!byGroup.has(groupId)) byGroup.set(groupId,{groupId,runIds:new Set(),kind,basis:kind === 'launcher' || kind === 'entry' ? 'fact' : 'possible',reasons:new Set(),sources:new Map()});
      const item = byGroup.get(groupId);
      for (const id of runIds) item.runIds.add(id);
      if (rank[kind] < rank[item.kind]) { item.kind=kind; item.basis=kind === 'launcher' || kind === 'entry' ? 'fact' : 'possible'; }
      if (item.reasons.size < limit.evidence) item.reasons.add(reason);
      for (const value of sources) {
        const source = sourceFor(value);
        if (source && item.sources.size < limit.sources) item.sources.set(JSON.stringify(source),source);
      }
    }
    function tracePaths(key) {
      if (traceCache.has(key)) return traceCache.get(key);
      const trace = typeof key === 'string' && Object.hasOwn(snapshot?.traces || {},key) ? snapshot.traces[key] : null;
      const paths = new Map();
      let remaining = limit.traceItems * 4;
      function remember(value) {
        if (remaining-- <= 0) return;
        const source = typeof value === 'string' ? {path:value} : value;
        const path = pythonPath(source?.path);
        if (!path || paths.size >= limit.traceItems) return;
        if (!paths.has(path)) paths.set(path,[]);
        const saved = sourceFor(source), evidence = paths.get(path);
        if (saved && evidence.length < limit.sources && !evidence.some(item => JSON.stringify(item) === JSON.stringify(saved))) evidence.push(saved);
      }
      function evidence(item) {
        remember(item?.source); remember(item?.target);
        for (const part of list(item?.evidence).slice(0,32)) { if (remaining <= 0) break; remember(part?.source); remember(part?.target); }
      }
      for (const module of list(trace?.code?.modules).slice(0,limit.traceItems)) { if (remaining <= 0) break; remember(module); }
      for (const call of list(trace?.code?.calls).slice(0,limit.traceItems)) { if (remaining <= 0) break; evidence(call); }
      for (const node of list(trace?.code?.workflow?.nodes).slice(0,limit.traceItems)) { if (remaining <= 0) break; evidence(node); }
      for (const step of list(trace?.steps).slice(0,limit.traceItems)) { if (remaining <= 0) break; evidence(step); }
      traceCache.set(key,paths);
      return paths;
    }
    for (const group of groups) {
      const stages = list(group.stages).slice(0,limit.commands);
      const groupRuns = [...new Set(list(group.members).slice(0,limit.runs))].map(id => runs.get(id)).filter(Boolean);
      const groupEntries = new Set([group.entry_path,...stages.flatMap(stage => [stage?.entry_source?.path,stage?.declared_entry_path])].map(pythonPath).filter(Boolean));
      const refs = list(group.occurrences).slice(0,limit.refs);
      if (!refs.length) {
        for (const stage of stages) {
          for (const combo of list(stage?.combinations).slice(0,limit.commands)) {
            for (const ref of list(combo?.occurrences).slice(0,limit.refs-refs.length)) refs.push(ref);
            if (refs.length >= limit.refs) break;
          }
          if (refs.length >= limit.refs) break;
        }
      }
      if (!refs.length) {
        for (const run of groupRuns) {
          for (const [index,command] of list(run.commands).slice(0,limit.commands).entries()) {
            const entry = pythonPath(command?.canonical_entry_path || command?.entry_source?.path || command?.declared_entry_path);
            if (!groupEntries.size || groupEntries.has(entry)) refs.push({run:run.id,command:index});
            if (refs.length >= limit.refs) break;
          }
          if (refs.length >= limit.refs) break;
        }
      }
      const selected = new Map();
      for (const ref of refs) {
        const run = runs.get(ref?.run);
        if (!run || !Number.isInteger(ref.command) || ref.command < 0 || ref.command >= limit.commands || !run.commands?.[ref.command]) continue;
        if (!selected.has(run.id)) selected.set(run.id,new Set());
        selected.get(run.id).add(ref.command);
      }
      const members = [...new Set([...groupRuns.map(run => run.id),...selected.keys()])];
      for (const id of members) {
        const run = runs.get(id);
        for (const path of new Set([pathFor(run.path),pathFor(run.source?.path)].filter(Boolean)))
          add(exact,path,group.id,[id],'launcher','This launcher belongs to this experiment; execution is not established.',[run.source]);
      }
      for (const path of groupEntries) add(exact,path,group.id,members,'entry','Launchers declare this Python entry file; execution is not established.',
        stages.filter(stage => pythonPath(stage?.entry_source?.path) === path).map(stage => stage.entry_source));
      for (const [id,indices] of selected) {
        const run = runs.get(id);
        for (const index of indices) {
          const command = run.commands[index];
          const entries = new Set([command.canonical_entry_path,command.entry_source?.path,command.declared_entry_path].map(pythonPath).filter(Boolean));
          for (const path of entries) add(exact,path,group.id,[id],'entry','A launcher command declares this Python entry file; execution is not established.',[command.source,command.entry_source]);
          const key = command.trace || command.entry_source?.path;
          for (const [path,sources] of tracePaths(key)) add(exact,path,group.id,[id],'project-source',
            'Static project-code navigation reaches this file; branches, imports and runtime execution may differ.',sources);
        }
      }
      const scopedGroup = {...group,occurrences:[...selected].flatMap(([run,indices]) => [...indices].map(command => ({run,command})))};
      // scopedRuns retains only output declarations attributed to these commands.
      const candidates = members.map(id => {
        const run = runs.get(id), locations = new Map();
        for (const command of list(run.commands).slice(0,limit.commands)) {
          const source = sourceFor(command?.source), key = source && source.path+':'+source.line;
          if (key) locations.set(key,(locations.get(key) || 0)+1);
        }
        return {...run,result_folders:list(run.result_folders).slice(0,limit.folders).flatMap(folder => {
          if (!folder || (folder.role || 'generated') !== 'generated') return [];
          const declarations = list(folder?.declarations);
          if (!declarations.length) return [folder];
          const unambiguous = declarations.filter(declaration => {
            if (Number.isInteger(declaration?.command_index)) return true;
            const source = sourceFor(declaration?.source);
            return source && Number.isInteger(source.line) && locations.get(source.path+':'+source.line) === 1;
          });
          return unambiguous.length ? [{...folder,declarations:unambiguous}] : [];
        })};
      });
      const scoped = selected.size ? workflow.scopedRuns(scopedGroup,candidates) : [];
      for (const run of scoped) for (const folder of list(run.result_folders).slice(0,limit.folders)) {
        const path = pathFor(folder?.path);
        if (!path || (folder.role || 'generated') !== 'generated') continue;
        const declarations = list(folder.declarations).filter(item => item?.role !== 'reference' && item?.role !== 'log');
        if (list(folder.declarations).length && !declarations.length) continue;
        const origins = new Set(declarations.map(item => item.origin));
        const reason = origins.has('python-default') ? 'Inside a possible output destination from a Python default; runtime overrides and generation are unconfirmed.' :
          origins.has('python-writer') ? 'Inside a statically inferred Python writer destination; execution and generation are unconfirmed.' :
          declarations.length ? 'Inside a configured output destination; the folder may be shared and does not prove result provenance.' :
          'Inside a possibly associated result folder from the bounded scan; its producer is unconfirmed.';
        add(outputs,path,group.id,[run.id],'output',reason,[folder.source,...declarations.flatMap(item => [item.source,item.producer_source])]);
      }
    }
    const outputPaths = [...outputs.keys()].sort((left,right) => right.length-left.length || left.localeCompare(right));
    function find(value) {
      const path = pathFor(value);
      if (!path) return [];
      const matches = new Map();
      function merge(item) {
        if (!matches.has(item.groupId)) matches.set(item.groupId,{groupId:item.groupId,runIds:new Set(),kind:item.kind,basis:item.basis,reasons:new Set(),sources:new Map()});
        const target = matches.get(item.groupId);
        for (const id of item.runIds) target.runIds.add(id);
        if (rank[item.kind] < rank[target.kind]) { target.kind=item.kind; target.basis=item.basis; }
        for (const reason of item.reasons) if (target.reasons.size < limit.evidence) target.reasons.add(reason);
        for (const [key,source] of item.sources) if (target.sources.size < limit.sources) target.sources.set(key,source);
      }
      for (const item of exact.get(path)?.values() || []) merge(item);
      const outputGroups = new Set();
      for (const folder of outputPaths) if (path === folder || folder === '.' || path.startsWith(folder+'/')) {
        for (const item of outputs.get(folder).values()) {
          if (outputGroups.has(item.groupId)) continue; // Prefer the most specific configured folder for each group.
          outputGroups.add(item.groupId); merge(item);
        }
      }
      return [...matches.values()].sort((left,right) => rank[left.kind]-rank[right.kind] || left.groupId.localeCompare(right.groupId)).map(item => ({
        groupId:item.groupId,runIds:[...item.runIds].sort(),kind:item.kind,basis:item.basis,reasons:[...item.reasons],sources:[...item.sources.values()].map(source => ({...source}))
      }));
    }
    return {find};
  }
  return {createIndex};
});
