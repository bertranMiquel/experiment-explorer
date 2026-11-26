// Pure behavior descriptions. Inputs and launcher parameters are not summaries.
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ExperimentDescriptions = factory();
})(globalThis, function () {
  'use strict';
  const list = value => Array.isArray(value) ? value : [];
  const text = value => typeof value === 'string' ? value : '';
  const operations = new Map([
    ['Loading data', 'loading data'],
    ['Rewiring / graph preparation', 'preparing or transforming graph structure'],
    ['Training', 'fitting or tuning models'],
    ['Evaluation', 'evaluating model predictions'],
    ['Analysis / metrics', 'computing diagnostics or metrics'],
    ['Results / plotting', 'writing results or creating figures']
  ]);
  function short(value, limit = 400) {
    const string = text(value).replace(/\s+/g, ' ').trim();
    if (string.length <= limit) return string;
    return string.slice(0, limit - 1).replace(/\s+\S*$/, '').replace(/[ ,;:]+$/, '') + '…';
  }
  function sourceCopy(value) {
    if (!value || typeof value.path !== 'string' || !value.path) return undefined;
    const result = {path:value.path};
    if (Number.isInteger(value.line) && value.line > 0) result.line = value.line;
    return result;
  }
  function evidenceCopy(value) {
    const source = sourceCopy(value?.source);
    if (!source) return undefined;
    const result = {name:text(value.name),source};
    const target = sourceCopy(value.target);
    if (target) result.target = target;
    return result;
  }
  function evidenceFor(items) {
    const result = [], seen = new Set();
    for (const item of items) {
      const copied = evidenceCopy(item);
      if (!copied) continue;
      const key = JSON.stringify(copied);
      if (seen.has(key)) continue;
      seen.add(key); result.push(copied);
      if (result.length === 3) break;
    }
    return result;
  }
  function traceDescription(trace) {
    if (!trace || typeof trace !== 'object') return undefined;
    const summary = trace.code?.summary;
    if (text(summary?.text).trim() && ['source documentation','inferred'].includes(summary?.basis)) {
      const evidence = evidenceFor(list(summary.evidence));
      const source = sourceCopy(summary.source);
      if (!evidence.length && source) evidence.push({name:'Script purpose evidence',source});
      return {text:short(summary.text),basis:summary.basis,evidence};
    }
    // Old saved scans can still describe operations, without treating their
    // category list as a proven sequence or borrowing argument metadata.
    const steps = list(trace.steps).filter(step => operations.has(step?.title));
    const phrases = [...new Set(steps.map(step => operations.get(step.title)))];
    if (!phrases.length) return undefined;
    const phrase = phrases.length > 1 ? phrases.slice(0,-1).join(', ') + ' and ' + phrases.at(-1) : phrases[0];
    return {text:short('Static call names suggest operations for ' + phrase + '.'),basis:'inferred',
      evidence:evidenceFor(steps.map(step => list(step.evidence)[0]))};
  }
  function describe(snapshot, entries, {obsolete=false,noEntry=false}={}) {
    const seen = new Set(), descriptions = [];
    let missing = 0;
    for (const entry of entries) {
      const path = text(entry.path);
      if (!path || entry.available === false) { missing++; continue; }
      if (seen.has(path)) continue;
      seen.add(path);
      const description = traceDescription(snapshot?.traces?.[path]);
      if (description) descriptions.push(description);
      else missing++;
    }
    if (!descriptions.length) {
      const message = obsolete ? 'Obsolete pipeline: Python entry source is unavailable; its internal behavior cannot be described from this checkout.' :
        noEntry ? 'No Python entry point could be resolved from this launcher; its internal behavior is unavailable.' :
          'The available static inspection does not establish enough script behavior to generate a useful description.';
      return {text:message,basis:'unavailable',evidence:[],generated:true};
    }
    const unique = descriptions.filter((description,index) => descriptions.findIndex(item => item.text === description.text) === index);
    const many = unique.length > 1;
    const suffix = missing ? ' Some entry sources or behavior evidence are unavailable.' : '';
    const limit = 400 - suffix.length;
    const descriptionText = many ? unique.slice(0,2).map(item => short(item.text,Math.floor((limit-1)/Math.min(2,unique.length)))).join(' ') : unique[0].text;
    return {text:short(descriptionText,limit) + suffix,
      basis:many || missing || unique.some(item => item.basis !== 'source documentation') ? 'inferred' : 'source documentation',
      evidence:evidenceFor(descriptions.flatMap(item => item.evidence)),generated:true};
  }
  function forGroup(snapshot, group) {
    const stages = list(group?.stages);
    const entries = stages.map(stage => ({path:stage?.entry_source?.path,
      available:stage?.source_available !== false && stage?.entry_available !== false}));
    if (!entries.length && group?.entry_path) entries.push({path:group.entry_path});
    return describe(snapshot,entries,{obsolete:group?.obsolete === true,noEntry:!entries.length});
  }
  function forRun(snapshot, run) {
    const commands = list(run?.commands);
    const entries = commands.map(command => ({path:command?.trace || command?.entry_source?.path,
      available:!!command?.entry_source}));
    const obsolete = commands.some(command => !command?.entry_source && command?.declared_entry_path);
    return describe(snapshot,entries,{obsolete,noEntry:!commands.length});
  }
  return {forGroup,forRun};
});
