// Pure presentation of launcher sources and indexed log evidence. No I/O.
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ExperimentLaunchLinks = factory();
})(globalThis, function () {
  'use strict';
  const list = value => Array.isArray(value) ? value : [];
  const text = value => typeof value === 'string' ? value : '';
  const esc = value => String(value ?? '').replace(/[&<>"']/g, character => ({
    '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
  }[character]));
  const short = value => text(value).slice(0, 1200);
  const limits = Object.freeze({launchers:100, logs:30, declarations:6, folders:4, compactLaunchers:8, compactLogs:3});
  const validIndex = value => Number.isInteger(value) && value >= 0 && value < 10000000;
  const name = path => text(path).split(/[\\/]/).filter(Boolean).pop() || path;

  function sourceCopy(value, expectedPath, directory = false) {
    if (!value || !text(value.path) || (expectedPath && value.path !== expectedPath)) return undefined;
    if (directory ? value.kind !== 'directory' : value.kind === 'directory') return undefined;
    const source = {path:value.path};
    if (Number.isInteger(value.line) && value.line > 0) source.line = value.line;
    if (directory) source.kind = 'directory';
    return source;
  }

  // Only explicit indexed match.run relationships are used. Merely sharing a
  // directory or a filename never adds a relationship here.
  function createIndex(artifacts) {
    const byRun = new Map();
    for (const artifact of list(artifacts)) {
      if (!artifact || artifact.kind !== 'log' || !text(artifact.path)) continue;
      for (const match of list(artifact.matches)) {
        if (!match || !text(match.run)) continue;
        let records = byRun.get(match.run);
        if (!records) { records = new Map(); byRun.set(match.run, records); }
        const existing = records.get(artifact.path);
        const status = match.status === 'linked' ? 'linked' : 'possible';
        const reason = short(match.reason) || 'Indexed association; the producing job is unconfirmed.';
        if (!existing) {
          const row = {path:artifact.path, source:sourceCopy(artifact.source, artifact.path), status, reason,
            reasons:[reason]};
          if (Number.isFinite(artifact.size) && artifact.size >= 0) row.size = artifact.size;
          if (Number.isFinite(artifact.modified)) row.modified = artifact.modified;
          records.set(artifact.path, row);
        } else {
          if (!existing.source) existing.source = sourceCopy(artifact.source, artifact.path);
          if (existing.status !== 'linked' && status === 'linked') {
            existing.status = 'linked'; existing.reason = reason;
          }
          if (existing.reasons.length < 4 && !existing.reasons.includes(reason)) existing.reasons.push(reason);
        }
      }
    }
    return {byRun};
  }

  function prepare(runs, index) {
    const byRun = index?.byRun instanceof Map ? index.byRun : new Map();
    const launchers = new Map(), omitted = new Set();
    for (const run of list(runs)) {
      if (!run || !text(run.path)) continue;
      let row = launchers.get(run.path);
      if (!row) {
        if (launchers.size === limits.launchers) { omitted.add(run.path); continue; }
        row = {id:text(run.id) || run.path, path:run.path, source:sourceCopy(run.source,run.path),
          job_name:text(run.job?.['job-name']?.value), declarations:[], folders:[], logs:[],
          skipped:{declarations:0,folders:0,logs:0}, _declarations:new Map(), _folders:new Map(), _logs:new Map()};
        launchers.set(run.path,row);
      }
      if (!row.source) row.source = sourceCopy(run.source,run.path);
      for (const declaration of list(run.logs)) {
        if (!declaration || !text(declaration.value)) continue;
        let item = row._declarations.get(declaration.value);
        if (!item) {
          item = {value:declaration.value, kinds:[], basis:short(declaration.basis),
            source:sourceCopy(declaration.source), default:false};
          row._declarations.set(declaration.value,item);
        }
        const kind = text(declaration.kind);
        if (kind && !item.kinds.includes(kind)) item.kinds.push(kind);
        if (!item.source) item.source = sourceCopy(declaration.source);
        if (/^Slurm default\b/i.test(text(declaration.basis))) item.default = true;
      }
      for (const folder of list(run.log_folders)) {
        if (!folder) continue;
        const path = text(folder.path) || null, display = text(folder.display) || path;
        if (!display) continue;
        const key = path === null ? 'text:' + display : 'path:' + path;
        let item = row._folders.get(key);
        if (!item) {
          item = {path,display,copy_path:path || display,source:undefined,reason:short(folder.reason)};
          row._folders.set(key,item);
        }
        if (!item.source && path !== null) item.source = sourceCopy(folder.source,path,true);
      }
      for (const log of (byRun.get(text(run.id) || run.path)?.values() || [])) {
        const previous = row._logs.get(log.path);
        if (!previous || (previous.status !== 'linked' && log.status === 'linked')) {
          row._logs.set(log.path, {...log, source:sourceCopy(log.source,log.path), reasons:log.reasons.slice()});
        }
      }
    }
    const rows = [...launchers.values()];
    for (const row of rows) {
      row.declarations = [...row._declarations.values()].slice(0,limits.declarations);
      row.folders = [...row._folders.values()].slice(0,limits.folders);
      // Provenance-backed records get the small initial sample before candidate
      // matches. Input order otherwise remains stable; no job recency is guessed.
      row.logs = [...row._logs.values()].sort((a,b)=>(a.status === 'linked' ? 0 : 1)-(b.status === 'linked' ? 0 : 1)).slice(0,limits.logs);
      row.skipped.declarations = row._declarations.size-row.declarations.length;
      row.skipped.folders = row._folders.size-row.folders.length;
      row.skipped.logs = row._logs.size-row.logs.length;
      delete row._declarations; delete row._folders; delete row._logs;
    }
    return {launchers:rows,skipped:omitted.size};
  }

  function render(runs, index, options = {}) {
    const prepared = prepare(runs,index), compact = options.compact === true;
    const source = typeof options.source === 'function' ? options.source : () => '';
    const registerFolder = typeof options.registerFolder === 'function' ? options.registerFolder : () => null;
    const registerPath = typeof options.registerPath === 'function' ? options.registerPath : () => null;
    const sourceButton = (location,label) => {
      if (!location) return '';
      const result = source({...location},label);
      return typeof result === 'string' ? result : '';
    };
    const pathAction = (path,attribute,label) => {
      const registered = registerPath(path);
      return validIndex(registered) ? `<button class="secondary" ${attribute}="${registered}" aria-label="${esc(label + ' ' + path)}">${esc(label)}</button>` : '';
    };
    const renderLog = log => `<li class="launch-links-log">
      <div class="launch-links-log-heading">${sourceButton(log.source,name(log.path)) || `<code>${esc(name(log.path))}</code>`}
        ${pathAction(log.path,'data-reveal-file','Show in Explorer')}</div>
      <code class="launch-links-path">${esc(log.path)}</code>
      <span class="launch-links-status ${log.status === 'linked' ? 'launch-links-linked' : 'launch-links-possible'}">${log.status === 'linked' ? 'Explicit launcher reference' : 'Possible match'}</span>
      <p class="launch-links-reason">${esc(log.reason)}</p>
    </li>`;
    const renderFolder = folder => {
      const registered = folder.source ? registerFolder({...folder,source:{...folder.source}}) : null;
      return `<li class="launch-links-folder"><code class="launch-links-path">${esc(folder.display)}</code>
        <div class="launch-links-actions">${folder.source && validIndex(registered) ? `<button class="secondary" data-folder="${registered}" aria-label="Open log folder ${esc(folder.display)}">Open log folder</button>` : '<span class="launch-links-unindexed">Not indexed</span>'}
        ${pathAction(folder.copy_path,'data-copy-path','Copy path')}</div>
        ${folder.reason ? `<p class="launch-links-reason">${esc(folder.reason)}</p>` : ''}</li>`;
    };
    const renderDeclaration = declaration => {
      const labels = declaration.kinds.map(kind=>kind === 'output' ? 'stdout' : kind === 'error' ? 'stderr' : kind);
      const label = (labels.join(' / ') || 'log') + (declaration.default ? ' · Slurm default template' : ' · declared template');
      return `<li class="launch-links-template"><span class="launch-links-template-label">${esc(label)}</span><code class="launch-links-path">${esc(declaration.value)}</code>
        <div class="launch-links-actions">${sourceButton(declaration.source,'Open log declaration')}${pathAction(declaration.value,'data-copy-path','Copy template')}</div>
        ${declaration.basis ? `<p class="launch-links-reason">${esc(declaration.basis)}</p>` : ''}</li>`;
    };
    const renderLauncher = row => {
      const logCap = compact ? limits.compactLogs : limits.logs;
      const logs = row.logs.slice(0,logCap), omittedLogs = row.skipped.logs+row.logs.length-logs.length;
      return `<article class="launch-links-launcher" aria-label="Launcher ${esc(row.path)}">
        <div class="launch-links-launcher-heading"><div><h4>${esc(name(row.path))}</h4><code class="launch-links-path">${esc(row.path)}</code>${row.job_name ? `<span class="launch-links-job">Job: ${esc(row.job_name)}</span>` : ''}</div>
          <div class="launch-links-actions">${sourceButton(row.source,'Open .sh')}${pathAction(row.path,'data-reveal-file','Show in Explorer')}</div></div>
        <div class="launch-links-existing"><h5>Indexed log files</h5>${logs.length ? `<ul class="launch-links-log-list">${logs.slice(0,3).map(renderLog).join('')}</ul>` : '<p class="launch-links-empty">No matching log files in the bounded index.</p>'}
          ${logs.length > 3 ? `<details class="launch-links-more-logs"><summary>${logs.length-3} more indexed log files</summary><ul class="launch-links-log-list">${logs.slice(3).map(renderLog).join('')}</ul></details>` : ''}
          ${omittedLogs ? `<p class="launch-links-cap">${omittedLogs} more indexed log association${omittedLogs === 1 ? '' : 's'} omitted from this bounded view.${compact ? ' Open experiment details for more log links.' : ''}</p>` : ''}</div>
        ${row.folders.length ? `<div class="launch-links-folders"><h5>Log folders</h5><ul>${row.folders.map(renderFolder).join('')}</ul></div>` : ''}
        <details class="launch-links-declarations"><summary>Declared log templates${row.declarations.length ? ` (${row.declarations.length}${row.skipped.declarations ? '+' : ''})` : ''}</summary>
          ${row.declarations.length ? `<ul>${row.declarations.map(renderDeclaration).join('')}</ul>` : '<p>No log template was extracted. Open the launcher to inspect its logging setup.</p>'}
          <p class="launch-links-note">Templates describe configuration, not existing files. Scheduler placeholders and submission overrides may change the actual path.</p>
        </details>
        ${row.skipped.declarations || row.skipped.folders ? `<p class="launch-links-cap">This launcher view is limited to ${limits.declarations} log templates and ${limits.folders} log folders; additional extracted entries are omitted.</p>` : ''}
      </article>`;
    };
    const rowCap = compact ? limits.compactLaunchers : limits.launchers;
    const rows = prepared.launchers.slice(0,rowCap), initial = compact ? 1 : 3;
    const omitted = prepared.skipped+prepared.launchers.length-rows.length;
    return `<section class="launch-links-section${compact ? ' launch-links-compact' : ''}" aria-label="Launchers and logs">
      <div class="launch-links-heading"><h3>Launchers and logs</h3>${rows.length ? `<span class="launch-links-total">${rows.length}${omitted ? '+' : ''} launcher${rows.length === 1 && !omitted ? '' : 's'}</span>` : ''}</div>
      ${rows.length ? rows.slice(0,initial).map(renderLauncher).join('') : '<p class="launch-links-empty">No launcher links available in this view.</p>'}
      ${rows.length > initial ? `<details class="launch-links-more"><summary>${rows.length-initial} more launchers</summary><div>${rows.slice(initial).map(renderLauncher).join('')}</div></details>` : ''}
      ${omitted ? `<p class="launch-links-cap">Showing the first ${rowCap} unique launchers.${compact ? ' Open experiment details for more launcher links.' : ' Additional launchers are omitted to keep the view responsive.'}</p>` : ''}
      <p class="launch-links-note">Links refer to original launchers, independently of parameter edits. Log indexing is bounded. An unlisted file may still exist; a template match does not confirm which job produced it. Generated outputs are listed separately.</p>
    </section>`;
  }

  return {createIndex,prepare,render,limits};
});
