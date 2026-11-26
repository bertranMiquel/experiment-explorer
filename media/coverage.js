// Coverage means source declarations, never scheduled or completed jobs.
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ExperimentCoverage = factory();
})(globalThis, function () {
  'use strict';
  const MAX_REFS = 2000, MAX_PARAMETERS = 50, MAX_AXIS = 24;
  const POSITIONALS = '$positionals';
  const list = value => Array.isArray(value) ? value : [];
  const text = value => typeof value === 'string' ? value : String(value ?? '');
  const escape = value => text(value).replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  const valueKey = value => JSON.stringify(value);
  const valueLabel = value => value === null ? '(omitted)' : !value.length ? '(flag, no value)' : value.length === 1 ? (value[0] === '' ? '(empty string)' : value[0]) : JSON.stringify(value);

  function parametersFor(command) {
    const result = new Map(), seen = new Map(), names = new Map();
    const items = Array.isArray(command.argument_items) ? command.argument_items : Object.entries(command.arguments || {}).map(([name, values]) => ({name, id:name + ':0', values}));
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const name = text(item.name || item.id);
      if (!name) continue;
      const occurrence = names.get(name) || 0;
      names.set(name, occurrence + 1);
      const base = typeof item.id === 'string' && item.id ? item.id : name + ':' + occurrence;
      const duplicate = seen.get(base) || 0;
      seen.set(base, duplicate + 1);
      // Scanner IDs already distinguish repeated flags. Retain malformed duplicate
      // IDs separately too, rather than silently replacing their first values.
      const id = duplicate ? base + ':repeat:' + duplicate : base;
      const values = list(item.values).map(text);
      result.set(id, {id, name, occurrence, values,
        candidate:command.argument_evidence?.[name]?.status === 'candidate' || values.some(value => /\$|`/.test(value))});
    }
    if (list(command.positionals).length) result.set(POSITIONALS, {id:POSITIONALS, name:'Positional arguments', occurrence:0, values:command.positionals.map(text), candidate:command.positionals.some(value => /\$|`/.test(text(value)))});
    return result;
  }

  function priority(parameter) {
    const name = parameter.name.toLowerCase().replace(/_/g, '-');
    const dataset = /^(?:datasets?|data|data-name|dataset-name|graph|graph-name)$/.test(name);
    const model = /^(?:models?|model-name|conv-type|architecture|arch|encoder)$/.test(name);
    return (parameter.varies ? 100 : 0) + (dataset ? 20 : model ? 10 : 0);
  }

  function build(group, runs, options = {}) {
    options = options || {};
    const runMap = new Map(list(runs).filter(run => run && typeof run.id === 'string').map(run => [run.id, run]));
    const records = [], seen = new Set();
    let total = 0, invalid = 0, duplicate = 0, candidates = 0;
    for (const ref of list(group?.occurrences)) {
      // Membership comes only from this group and the explicitly supplied view.
      // A command for another script in a shared launcher never enters this model.
      const run = runMap.get(ref?.run);
      if (!run) continue;
      if (!Number.isInteger(ref.command) || ref.command < 0 || !run.commands?.[ref.command]) { invalid++; continue; }
      const key = JSON.stringify([ref.run, ref.command]);
      if (seen.has(key)) { duplicate++; continue; }
      seen.add(key);
      total++;
      if (records.length >= MAX_REFS) continue;
      const command = run.commands[ref.command], params = parametersFor(command);
      const candidate = Boolean(command.conditional) || list(command.notes).some(note => /shell control flow|execution and multiplicity|candidate|symbolic|loop/i.test(text(note))) || [...params.values()].some(param => param.candidate);
      if (candidate) candidates++;
      records.push({ref:{run:ref.run, command:ref.command}, params});
    }
    const byId = new Map();
    for (const record of records) for (const parameter of record.params.values()) {
      if (!byId.has(parameter.id)) byId.set(parameter.id, {...parameter, distinct:new Map()});
      if (parameter.candidate) byId.get(parameter.id).candidate = true;
    }
    const names = new Map();
    for (const parameter of byId.values()) names.set(parameter.name, (names.get(parameter.name) || 0) + 1);
    for (const parameter of byId.values()) {
      for (const record of records) {
        const value = record.params.get(parameter.id)?.values ?? null;
        parameter.distinct.set(valueKey(value), value);
      }
      parameter.varies = parameter.distinct.size > 1;
      parameter.label = parameter.id === POSITIONALS ? 'Positional arguments' : '--' + parameter.name + ((names.get(parameter.name) || 0) > 1 ? ' (occurrence ' + (parameter.occurrence + 1) + ')' : '');
    }
    const allParameters = [...byId.values()].sort((a,b) => priority(b) - priority(a));
    // Explicit axes remain available even when a command has over 50 options.
    const requested = [...new Set([options.rowKey, options.columnKey])].map(id => byId.get(id)).filter(Boolean);
    const selectedParameters = [...requested, ...allParameters.filter(parameter => !requested.includes(parameter))].slice(0, MAX_PARAMETERS);
    // Controls retain a stable useful order regardless of which axis was selected.
    selectedParameters.sort((a,b) => allParameters.indexOf(a) - allParameters.indexOf(b));
    const parameters = selectedParameters.map(({id,label,varies,candidate,distinct}) => ({id,label,varies,candidate,distinctCount:distinct.size}));
    const ids = new Set(parameters.map(parameter => parameter.id));
    const rowKey = ids.has(options.rowKey) ? options.rowKey : parameters[0]?.id ?? null;
    const columnKey = ids.has(options.columnKey) && options.columnKey !== rowKey ? options.columnKey : parameters.find(parameter => parameter.id !== rowKey)?.id ?? null;
    const valuesFor = id => id === null ? [{key:'all', label:'All source invocations'}] : [...byId.get(id).distinct].map(([key,value]) => ({key,label:valueLabel(value)}));
    const allRows = valuesFor(rowKey), allColumns = valuesFor(columnKey);
    const rows = allRows.slice(0, MAX_AXIS), columns = allColumns.slice(0, MAX_AXIS);
    const rowIds = new Set(rows.map(row => row.key)), columnIds = new Set(columns.map(column => column.key));
    const cells = [], cellMap = new Map();
    for (const row of rows) for (const column of columns) {
      const cell = {rowKey:row.key,columnKey:column.key,count:0,refs:[]};
      cells.push(cell);
      cellMap.set(JSON.stringify([row.key,column.key]), cell);
    }
    let outsideMatrix = 0;
    for (const record of records) {
      const row = rowKey === null ? 'all' : valueKey(record.params.get(rowKey)?.values ?? null);
      const column = columnKey === null ? 'all' : valueKey(record.params.get(columnKey)?.values ?? null);
      if (!rowIds.has(row) || !columnIds.has(column)) { outsideMatrix++; continue; }
      const cell = cellMap.get(JSON.stringify([row,column]));
      cell.count++;
      cell.refs.push(record.ref);
    }
    const truncation = {invocations:total-records.length,parameters:Math.max(0,allParameters.length-parameters.length),rows:allRows.length-rows.length,columns:allColumns.length-columns.length,outsideMatrix};
    const warnings = ['Counts represent static launcher source occurrences, not submitted or completed jobs. Empty cells do not establish a missing or intended sweep combination.'];
    if (candidates) warnings.push(candidates + ' considered source occurrence(s) contain shell control flow, symbolic arguments or candidate values; actual values and execution multiplicity are unknown.');
    if (truncation.invocations) warnings.push(truncation.invocations + ' additional source occurrence(s) omitted by the 2,000-occurrence limit.');
    if (truncation.parameters) warnings.push(truncation.parameters + ' additional parameter axis/axes omitted by the 50-parameter limit.');
    if (truncation.rows || truncation.columns) warnings.push(truncation.rows + ' row value(s) and ' + truncation.columns + ' column value(s) omitted by the 24-value axis limit; ' + outsideMatrix + ' considered occurrence(s) are outside the displayed matrix.');
    if (invalid) warnings.push(invalid + ' invalid source reference(s) skipped.');
    if (duplicate) warnings.push(duplicate + ' duplicate source reference(s) counted once.');
    return {parameters,rowKey,columnKey,rows,columns,cells,total,considered:records.length,warnings,truncation,candidates};
  }

  function render(model, options = {}) {
    const esc = options?.esc || escape;
    if (!model || !model.considered) return '<p class="note">No source invocations are available in this visibility view.</p>' + list(model?.warnings).map(warning => '<p class="note">' + esc(warning) + '</p>').join('');
    const selector = (axis, key) => '<label>' + (axis === 'row' ? 'Rows' : 'Columns') + '<select data-coverage-axis="' + axis + '"' + (!model.parameters.length ? ' disabled' : '') + '>' + (key === null ? '<option value="">All source invocations</option>' : '') + model.parameters.map(parameter => '<option value="' + esc(parameter.id) + '"' + (key === parameter.id ? ' selected' : '') + '>' + esc(parameter.label) + (parameter.candidate ? ' · candidate' : '') + '</option>').join('') + '</select></label>';
    const cells = new Map(model.cells.map(cell => [JSON.stringify([cell.rowKey,cell.columnKey]),cell]));
    const rows = model.rows.map((row, rowIndex) => '<tr><th scope="row">' + esc(row.label) + '</th>' + model.columns.map((column,columnIndex) => {
      const cell = cells.get(JSON.stringify([row.key,column.key]));
      return '<td>' + (cell?.count ? '<button class="coverage-cell" data-coverage-row="' + rowIndex + '" data-coverage-column="' + columnIndex + '" aria-label="' + esc(row.label + '; ' + column.label + ': ' + cell.count + ' source occurrence' + (cell.count === 1 ? '' : 's')) + '">' + cell.count + '</button>' : '<span class="note" aria-label="No source invocation">—</span>') + '</td>';
    }).join('') + '</tr>').join('');
    return '<p class="note">' + model.considered + ' of ' + model.total + ' source occurrence(s) considered. Select a populated cell to inspect the exact launchers and observed parameters.</p><div class="filters coverage-axes">' + selector('row',model.rowKey) + selector('column',model.columnKey) + '</div><div class="coverage-scroll" tabindex="0" role="region" aria-label="Parameter source coverage"><table class="coverage-table"><caption>Observed parameter combinations in launcher source</caption><thead><tr><th scope="col">' + esc(model.parameters.find(parameter => parameter.id === model.rowKey)?.label || 'Source invocations') + ' / ' + esc(model.parameters.find(parameter => parameter.id === model.columnKey)?.label || 'All') + '</th>' + model.columns.map(column => '<th scope="col">' + esc(column.label) + '</th>').join('') + '</tr></thead><tbody>' + rows + '</tbody></table></div>' + model.warnings.map(warning => '<p class="note">' + esc(warning) + '</p>').join('');
  }
  return {MAX_REFS,MAX_PARAMETERS,MAX_AXIS,POSITIONALS,build,render};
});
