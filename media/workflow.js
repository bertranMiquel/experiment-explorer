// Pure view model: relationships found in launchers and code, never runtime order.
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ExperimentWorkflow = factory();
})(globalThis, function () {
  'use strict';
  const list = value => Array.isArray(value) ? value : [];
  const text = value => typeof value === 'string' ? value : '';
  const count = value => Number.isFinite(value) && value > 0 ? value : 0;
  const short = (value, limit = 110) => {
    const string = String(value);
    return string.length > limit ? string.slice(0, limit - 1) + '…' : string;
  };
  function sourceCopy(source) {
    if (!source || typeof source.path !== 'string' || !source.path) return undefined;
    const result = {path: source.path};
    if (Number.isInteger(source.line) && source.line > 0) result.line = source.line;
    if (source.kind === 'directory') result.kind = 'directory';
    return result;
  }
  function evidenceCopy(evidence) {
    const source = sourceCopy(evidence?.source);
    if (!source) return undefined;
    const result = {name: text(evidence.name), source};
    const target = sourceCopy(evidence.target);
    if (target) result.target = target;
    return result;
  }
  function uniqueEvidence(items) {
    const seen = new Set(), result = [];
    for (const item of items) {
      const evidence = evidenceCopy(item);
      if (!evidence) continue;
      const key = JSON.stringify(evidence);
      if (!seen.has(key)) { result.push(evidence); seen.add(key); }
      if (result.length === 3) break;
    }
    return result;
  }

  function foldersFor(runs, {referencesOnly = false} = {}) {
    const folders = new Map();
    list(runs).forEach((run, index) => {
      const runId = text(run.id) || 'row:' + index;
      for (const folder of list(run.result_folders)) {
        if (!folder || folder.role === 'log' || folder.kind === 'log') continue;
        const role = folder.role || 'generated';
        if ((role === 'reference') !== referencesOnly) continue;
        const path = typeof folder.path === 'string' ? folder.path : null;
        const verifiedSource = sourceCopy(folder.source);
        if (folder.exists !== true || !path || /^[&|;<>]+$/.test(path.trim()) ||
            verifiedSource?.kind !== 'directory' || verifiedSource.path !== path) continue;
        const display = text(folder.display) || path;
        if (!display) continue;
        const key = path !== null ? 'path:' + path : 'display:' + display;
        if (!folders.has(key)) folders.set(key, {
          path, display, role, exists:true, source: undefined, declarations: [], sampled_results: 0,
          explicit_records: 0, association: 'unassigned',
          declared: new Set(), matched: new Set(), explicit: new Set(), reasons: new Set()
        });
        const target = folders.get(key);
        if (role === 'generated') target.role = role;
        const declarations = list(folder.declarations);
        for (const declaration of declarations) {
          const copy = {};
          for (const field of ['flag','value','status','role','origin','basis']) {
            if (typeof declaration[field] === 'string') copy[field] = declaration[field];
          }
          const source = sourceCopy(declaration.source);
          if (source) copy.source = source;
          const producer = sourceCopy(declaration.producer_source);
          if (producer) copy.producer_source = producer;
          if (Number.isInteger(declaration.command_index)) copy.command_index = declaration.command_index;
          if (Array.isArray(declaration.notes)) copy.notes = declaration.notes.filter(note => typeof note === 'string').slice();
          if (declaration.file_shaped_output) copy.file_shaped_output = true;
          if (!target.declarations.some(existing => JSON.stringify(existing) === JSON.stringify(copy))) target.declarations.push(copy);
        }
        if (declarations.length) target.declared.add(runId);
        if (count(folder.sampled_results)) target.matched.add(runId);
        if (count(folder.explicit_records)) target.explicit.add(runId);
        // Runs can match the same sampled files. These maxima are lower bounds,
        // rather than an invented count of distinct files across the family.
        target.sampled_results = Math.max(target.sampled_results, count(folder.sampled_results));
        target.explicit_records = Math.max(target.explicit_records, count(folder.explicit_records));
        const possible = folder.association === 'possible' || count(folder.sampled_results) || count(folder.explicit_records);
        if (possible) target.association = 'possible';
        else if (target.association !== 'possible' && (folder.association === 'declared' || declarations.length)) target.association = 'declared';
        if (!target.source) target.source = verifiedSource;
        if (typeof folder.reason === 'string' && folder.reason) target.reasons.add(folder.reason);
      }
    });
    return [...folders.values()].map(folder => {
      const {declared, matched, explicit, reasons, ...result} = folder;
      result.declared_runs = declared.size;
      result.matched_runs = matched.size;
      result.explicit_runs = explicit.size;
      const origins = new Set(result.declarations.map(item => item.origin || 'runfile'));
      const fromDefault = origins.has('python-default'), fromWriter = origins.has('python-writer');
      const sources = [];
      if ([...origins].some(origin => origin !== 'python-default' && origin !== 'python-writer')) sources.push('launcher arguments');
      if (fromDefault) sources.push('Python defaults');
      if (fromWriter) sources.push('Python writer destinations');
      result.basis = result.role !== 'reference' && declared.size && !matched.size && !result.declarations.some(item=>item.status === 'candidate' || item.file_shaped_output || item.basis === 'inferred' || item.origin === 'python-default' || item.origin === 'python-writer') ? 'fact' : 'inferred';
      result.reason = result.role === 'reference' ? 'Artifact path from an input or ambiguous argument; its role as a generated-output destination is not established.' : matched.size
        ? 'Possible folder association from sampled results; a record naming a launcher does not confirm the whole folder.'
        : declared.size ? 'Output directory from ' + sources.join(', ') + '; no indexed results in the bounded sample.'
          : 'Sampled result directory; no producer established.';
      if (fromDefault) result.reason += ' Python defaults are fallback candidates and may be overridden at runtime.';
      if (fromWriter) result.reason += ' Python writer destinations are static candidates; execution and the complete runtime path are unconfirmed.';
      result.uncertainty = 'Bounded sample. Shared file counts use a maximum across launchers, not a sum or a distinct-file total.';
      result.reasons = [...reasons];
      return result;
    }).sort((a,b) => a.display.localeCompare(b.display));
  }

  function scopedRuns(group, runs) {
    const refs = Array.isArray(group?.occurrences) ? group.occurrences :
      list(group?.stages).flatMap(stage=>list(stage.combinations).flatMap(combo=>list(combo.occurrences)));
    if (!refs.length) return list(runs);
    const indices = new Map();
    for (const ref of refs) {
      if (!indices.has(ref.run)) indices.set(ref.run,new Set());
      indices.get(ref.run).add(ref.command);
    }
    return list(runs).filter(run=>indices.has(run.id)).map(run=>{
      const selected = indices.get(run.id);
      const locations = new Set([...selected].map(index=>run.commands?.[index]?.source)
        .filter(Boolean).map(source=>source.path+':'+source.line));
      const belongs = declaration=>Number.isInteger(declaration.command_index) ? selected.has(declaration.command_index) :
        declaration.source && locations.has(declaration.source.path+':'+declaration.source.line);
      const folders = list(run.result_folders).flatMap(folder=>{
        const declarations = list(folder.declarations);
        if (!declarations.length) return selected.size === list(run.commands).length ? [folder] : [];
        const matching = declarations.filter(belongs);
        return matching.length ? [{...folder,declarations:matching,
          role:matching.some(item=>item.role === 'generated') ? 'generated' : matching.every(item=>item.role === 'reference') ? 'reference' : folder.role}] : [];
      });
      return {...run,outputs:list(run.outputs).filter(belongs),result_folders:folders};
    });
  }

  function optionText(option) {
    if (option === null || option === undefined) return '(absent)';
    if (Array.isArray(option)) return option.length ? option.map(String).join(' ') : '(flag)';
    return String(option);
  }
  function parameterText(parameter) {
    const options = list(parameter.options);
    const values = options.slice(0, 5).map(option => short(optionText(option), 45));
    if (options.length > 5) values.push('+' + (options.length - 5) + ' more');
    return (text(parameter.name).startsWith('-') ? text(parameter.name) : '--' + text(parameter.name)) + ': ' + values.join(' / ');
  }

  const normalizeFlag = flag => text(flag).replace(/^-+/, '').replace(/_/g, '-').toLowerCase();
  function flagsFor(folder) {
    return new Set(list(folder.declarations).filter(item => item.role !== 'reference' && item.origin !== 'python-writer')
      .map(item => normalizeFlag(item.flag)).filter(Boolean));
  }
  function writesFolder(operation, folder) {
    if (operation.writer !== true) return false;
    const directWriter = list(folder.declarations).some(declaration => {
      const producer = declaration.origin === 'python-writer' && declaration.role !== 'reference' ? declaration.producer_source : undefined;
      return producer && Number.isInteger(producer.line) && producer.line > 0 && list(operation.evidence).some(evidence =>
        evidence?.source?.path === producer.path && evidence.source.line === producer.line);
    });
    const flags = flagsFor(folder);
    return directWriter || list(operation.output_flags).some(flag => flags.has(normalizeFlag(flag)));
  }

  // Older snapshots contain categories rather than call-site relationships.
  // Connect only categories with ascending call locations in a shared source,
  // and retain that weaker basis rather than inventing a category pipeline.
  function categoryWorkflow(steps, entrySource) {
    const nodes = list(steps).map((step, index) => {
      const evidence = uniqueEvidence(list(step.evidence));
      const anchor = evidence.find(item => item.source.path === entrySource?.path) || evidence[0];
      return {id:'category:' + index, title:step.title, description:step.description,
        evidence, source:anchor?.source, category:step.title, writer:false, output_flags:[]};
    });
    const ordered = nodes.filter(node => Number.isInteger(node.source?.line)).slice().sort((a,b) =>
      a.source.path.localeCompare(b.source.path) || a.source.line - b.source.line);
    const edges = [];
    for (let i=1; i<ordered.length; i++) {
      const before = ordered[i-1], after = ordered[i];
      if (before.source.path !== after.source.path || before.source.line >= after.source.line) continue;
      edges.push({from:before.id, to:after.id, label:'call-site source order; branches unresolved', basis:'inferred',
        evidence:[{name:text(before.title),source:before.source},{name:text(after.title),source:after.source}]});
    }
    return {nodes,edges};
  }

  function graphFor(snapshot, group, runs, stageIndex = 0) {
    const members = new Set(list(group?.members));
    const selectedRuns = list(runs).filter(run => !members.size || members.has(run.id));
    const stages = list(group?.stages);
    const index = Number.isInteger(stageIndex) && stageIndex >= 0 && stageIndex < stages.length ? stageIndex : 0;
    const stage = stages[index] || {};
    const entry = text(stage.entry) || '(no extracted Python entry)';
    const source = sourceCopy(stage.entry_source);
    const available = Boolean(source && stage.entry_available !== false && stage.source_available !== false);
    const unavailableReason = group?.obsolete || stage.declared_entry_path
      ? 'Obsolete · entry source removed or unavailable.' : 'Entry source unavailable.';
    const trace = available ? snapshot?.traces?.[source.path] : null;
    const varied = list(stage.parameters).filter(parameter => parameter.varies || list(parameter.options).length > 1);
    const parameters = varied.length ? varied : list(stage.parameters).slice(0, 3);
    const commandCount = count(group?.command_count) || selectedRuns.reduce((sum,run) => sum + list(run.commands).length, 0);
    const selectedCount = count(stage.command_count);
    const invocationText = commandCount + ' extracted invocation' + (commandCount === 1 ? '' : 's');
    const launcherCount = members.size || selectedRuns.length;
    let explanation = launcherCount + ' launcher' + (launcherCount === 1 ? '' : 's') + ' contain ' + invocationText + '. ';
    if (selectedRuns.length !== launcherCount) explanation += selectedRuns.length + ' launchers are in the current visibility view. ';
    explanation += 'Selected declared entry: ' + entry + (selectedCount ? ' (' + selectedCount + ' invocations)' : '') + '. ';
    explanation += varied.length
      ? 'Observed parameter variation: ' + varied.slice(0, 6).map(parameterText).join('; ') + (varied.length > 6 ? '; more parameters in the details.' : '.')
      : 'Repeated invocations are shown together; the extracted arguments do not establish a parameter sweep.';
    if (!available) explanation += ' ' + unavailableReason + ' The declared entry remains visible; its internal operations cannot be inspected.';

    const warnings = [
      'This graph shows static source relationships, not a conceptual experiment pipeline or runtime order. A static call graph does not necessarily represent either.',
      'Operation descriptions are inferred from names in static call navigation. Branches and stage arguments are not evaluated.',
      'Dynamic imports, callbacks, object methods, registries and dispatch may be unresolved; library calls stop at their call sites.',
      'Extracted invocations are configuration, not evidence that jobs ran or completed. Shell setup, resources and conditions may differ.',
      'Folder links and result associations use bounded scan evidence. Provenance in one record does not identify the producer of the entire folder.',
      'Writer-to-folder connections require a matching output argument propagated through source expressions, or the exact source call for a Python writer destination; they are inferred path flow, not proof that files were generated.',
      'When a launcher omits an output folder, Python defaults and writer destinations are static fallback candidates. Defaults may be overridden and writer paths may change at runtime.',
      ...list(group?.warnings), ...list(trace?.code?.warnings)
    ].filter(item => typeof item === 'string' && item);
    const nodes = [], edges = [];
    const launchEvidence = uniqueEvidence(selectedRuns.map(run => ({name: text(run.path), source: run.source})));
    nodes.push({id:'launchers', title:selectedRuns.length + ' launchers', kind:'launchers', basis:'fact',
      description:'Script total: ' + invocationText + '; source evidence and folders below respect the current visibility view. Repeated calls to this file are parameter variants; original environments and resources may differ.',
      source:launchEvidence[0]?.source, evidence:launchEvidence});
    if (parameters.length) {
      nodes.push({id:'parameters', title:varied.length ? 'Observed parameter variants' : 'Extracted arguments', kind:'parameters', basis:'fact',
        description:parameters.slice(0, 5).map(parameterText).join('; ')});
      edges.push({from:'launchers',to:'parameters',label:'extracts arguments',basis:'fact'});
      edges.push({from:'parameters',to:'entry',label:'arguments to declared entry',basis:'fact'});
    }
    nodes.push({id:'entry', title:entry, kind:available ? 'entry' : 'unavailable', basis:available ? 'fact' : 'unavailable',
      description:available ? 'Literal Python entry referenced by the launchers. Its source is available for static inspection.'
        : unavailableReason + ' The launcher declaration is retained; no internal operations are invented.',
      ...(available ? {source} : {}), evidence:available ? uniqueEvidence([{name:entry,source}]) : launchEvidence});
    edges.push({from:'launchers',to:'entry',label:'declares invocation',basis:'fact'});

    const folders = foldersFor(scopedRuns(group,selectedRuns));
    const outputs = folders.slice(0, 4);
    if (folders.length > outputs.length) warnings.push('Graph shows ' + outputs.length + ' of ' + folders.length + ' output folders; all remain available in the folder summary.');
    const hasWorkflow = available && trace?.code?.workflow && Array.isArray(trace.code.workflow.nodes);
    const workflow = !available ? {nodes:[],edges:[]} : hasWorkflow ? trace.code.workflow : categoryWorkflow(trace?.steps,source);
    if (text(workflow.note)) warnings.push(workflow.note);
    if (workflow.partial) warnings.push('Workflow inspection is bounded; some operations or path flows may be omitted.');
    if (available && !hasWorkflow) warnings.push('Older trace: category connections use call-site source order only. Categories may combine different branches and are not an established experiment sequence. Output producers cannot be recovered from category names.');
    const rawOperations = [], seenOperations = new Set();
    for (const operation of list(workflow.nodes)) {
      if (!operation || typeof operation.id !== 'string' || seenOperations.has(operation.id)) continue;
      seenOperations.add(operation.id);
      rawOperations.push(operation);
    }
    const sourceEdges = list(workflow.edges).filter(edge =>
      seenOperations.has(edge.from) && seenOperations.has(edge.to) && edge.from !== edge.to);
    const sourceAdjacency = new Map();
    for (const edge of sourceEdges) {
      if (!sourceAdjacency.has(edge.from)) sourceAdjacency.set(edge.from,[]);
      sourceAdjacency.get(edge.from).push(edge);
    }
    const trainingReachable = new Set(), trainingQueue = rawOperations.filter(operation => /train/i.test(text(operation.category)))
      .flatMap(operation => (sourceAdjacency.get(operation.id) || []).map(edge => edge.to));
    while (trainingQueue.length) {
      const id = trainingQueue.shift();
      if (trainingReachable.has(id)) continue;
      trainingReachable.add(id);
      trainingQueue.push(...(sourceAdjacency.get(id) || []).map(edge => edge.to));
    }
    // Known writers are reserved below; an unknown slot is needed only for
    // folders with no matching source-path evidence in the scanner graph.
    const needsUnknown = outputs.some(folder => !rawOperations.some(operation => writesFolder(operation,folder)));
    const operationBudget = Math.max(0, 16 - nodes.length - outputs.length - (needsUnknown ? 1 : 0));
    const selectedOperations = new Set();
    // Keep the output writers and one representative of each meaningful
    // category before source-order detail. Many early writer variations must
    // not crowd a late training or evaluation call out of the pipeline view.
    for (const folder of outputs) {
      const matching = rawOperations.filter(operation => writesFolder(operation,folder));
      const downstream = matching.filter(operation => trainingReachable.has(operation.id));
      const candidates = downstream.length ? downstream : matching;
      // An early-return report writer must not displace the writer reached by
      // the training branch. Without that source evidence, prefer the last
      // matching writer while retaining early variants when space permits.
      const writer = candidates[candidates.length-1];
      if (writer && selectedOperations.size < operationBudget) selectedOperations.add(writer);
    }
    const categories = new Map();
    for (const operation of rawOperations) {
      const category = text(operation.category).trim();
      if (!category) continue;
      if (!categories.has(category)) categories.set(category,[]);
      categories.get(category).push(operation);
    }
    const omittedCategories = [];
    for (const [category, candidates] of categories) {
      const datasetLoader = /load/i.test(category) ? candidates.find(operation =>
        /(?:^|\.)(?:load_.*dataset|get_dataset)(?:$|\b)/i.test(text(operation.title)) ||
        list(operation.evidence).some(item => /(?:^|\.)(?:load_.*dataset|get_dataset)(?:$|\b)/i.test(text(item?.name)))) : undefined;
      const representative = datasetLoader || candidates.find(operation => selectedOperations.has(operation)) || candidates[0];
      if (selectedOperations.has(representative)) continue;
      if (selectedOperations.size < operationBudget) selectedOperations.add(representative);
      else omittedCategories.push(category);
    }
    if (omittedCategories.length) warnings.push('Node cap leaves these operation categories outside the graph: ' + omittedCategories.join(', ') + '.');
    for (const operation of rawOperations) {
      if (selectedOperations.size >= operationBudget) break;
      selectedOperations.add(operation);
    }
    const represented = rawOperations.filter(operation => selectedOperations.has(operation));
    const operationIds = new Map();
    for (const [i,operation] of represented.entries()) {
      const id = 'operation:' + i;
      operationIds.set(operation.id,id);
      const evidence = uniqueEvidence(list(operation.evidence));
      const operationSource = sourceCopy(operation.source) || evidence[0]?.source;
      const target = sourceCopy(operation.target);
      nodes.push({id,title:text(operation.title) || 'Possible operation',kind:'operation',basis:'inferred',
        description:text(operation.description) || 'Static source relationships suggest this operation; execution is not established.',
        ...(operationSource ? {source:operationSource} : {}), ...(target ? {target} : {}),
        evidence, category:text(operation.category), writer:operation.writer === true,
        output_flags:list(operation.output_flags).filter(flag => typeof flag === 'string').slice(), order:i});
    }
    const originalIncoming = new Set(sourceEdges.map(edge => edge.to));
    const edgeKeys = new Set(), representedAdjacency = new Map();
    const reaches = (from,to) => {
      const queue = [from], seen = new Set();
      while (queue.length) {
        const current = queue.shift();
        if (current === to) return true;
        if (seen.has(current)) continue;
        seen.add(current);
        queue.push(...(representedAdjacency.get(current) || []));
      }
      return false;
    };
    let cycleOmitted = false;
    const addOperationEdge = (from,to,label,evidence) => {
      const key = from + '\0' + to + '\0' + label;
      if (edgeKeys.has(key)) return;
      if (reaches(to,from)) { cycleOmitted = true; return; }
      edgeKeys.add(key);
      if (!representedAdjacency.has(from)) representedAdjacency.set(from,new Set());
      representedAdjacency.get(from).add(to);
      edges.push({from,to,label,basis:'inferred',evidence:uniqueEvidence(evidence)});
    };
    for (const edge of sourceEdges) {
      const from = operationIds.get(edge.from), to = operationIds.get(edge.to);
      if (!from || !to || from === to) continue;
      const label = text(edge.label) || 'static source relationship';
      addOperationEdge(from,to,label,list(edge.evidence));
    }
    // Compress only paths that exist in the scanner graph. Stop at the first
    // displayed node; never invent a shortcut across unrelated operations.
    for (const operation of represented) {
      const start = operation.id;
      const queue = (sourceAdjacency.get(start) || []).filter(edge => !operationIds.has(edge.to))
        .map(edge => ({id:edge.to,evidence:list(edge.evidence)}));
      const visited = new Set([start]);
      while (queue.length) {
        const current = queue.shift();
        if (visited.has(current.id)) continue;
        visited.add(current.id);
        for (const edge of sourceAdjacency.get(current.id) || []) {
          const evidence = [...current.evidence,...list(edge.evidence)];
          const to = operationIds.get(edge.to), from = operationIds.get(start);
          if (to) {
            if (to === from || representedAdjacency.get(from)?.has(to)) continue;
            // Keep evidence at both ends of longer compressed paths.
            const proof = evidence.length > 3 ? [evidence[0],evidence[Math.floor(evidence.length/2)],evidence[evidence.length-1]] : evidence;
            addOperationEdge(from,to,'source flow via omitted operations',proof);
          } else if (!visited.has(edge.to)) queue.push({id:edge.to,evidence});
        }
      }
    }
    for (const operation of represented) {
      const id = operationIds.get(operation.id);
      if (!originalIncoming.has(operation.id)) edges.push({from:'entry',to:id,label:'static entry navigation',basis:'inferred',
        evidence:uniqueEvidence(list(operation.evidence))});
    }
    if (cycleOmitted) warnings.push('Cyclic source relationships were omitted from this bounded pipeline overview; the underlying call navigation remains available.');
    if (rawOperations.length > represented.length) warnings.push('Operation nodes are capped. Connections labelled source flow via omitted operations compress an existing scanner path; other connections are not invented. The detailed source view contains additional operations.');
    if (available && !rawOperations.length) warnings.push('No operation relationships were available in the bounded static trace; this does not mean the entry has no operations.');
    let unknownProducer = false;
    for (const [i,folder] of outputs.entries()) {
      const evidence = uniqueEvidence(folder.declarations.map(declaration => ({name:declaration.flag,source:declaration.source})));
      nodes.push({id:'output:' + i,title:folder.display,kind:'output',basis:folder.basis,
        description:folder.reason,folder,evidence});
      const writers = represented.filter(operation => writesFolder(operation,folder));
      if (writers.length) {
        for (const writer of writers) edges.push({from:operationIds.get(writer.id),to:'output:' + i,
          label:'inferred output-path flow; generation unproven',basis:'inferred',
          evidence:uniqueEvidence(list(writer.evidence))});
      } else {
        unknownProducer = true;
        edges.push({from:'producer:unknown',to:'output:' + i,label:'producer not established',basis:'inferred',evidence});
      }
    }
    if (unknownProducer) {
      nodes.push({id:'producer:unknown',title:'Output producer unknown',kind:'unavailable',role:'unknown-producer',basis:'unavailable',
        description:'No represented writer has an established source-expression path from an output argument or the exact call-site evidence for a Python writer destination. The folder is retained without assigning it to loading, entry or another arbitrary operation.',evidence:[]});
      warnings.push('Some output producers are unknown because source-path flow is unresolved, unavailable, or outside the displayed node cap.');
    }
    return {nodes,edges,explanation,warnings:[...new Set(warnings)]};
  }
  return {foldersFor,scopedRuns,graphFor};
});
