// Pure folder presentation. Navigation and clipboard actions remain host-validated.
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ExperimentOutputs = factory();
})(globalThis, function () {
  'use strict';
  const list = value => Array.isArray(value) ? value : [];
  const text = value => typeof value === 'string' ? value : '';
  const esc = value => String(value ?? '').replace(/[&<>"']/g, character => ({
    '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
  }[character]));
  const count = value => Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  const short = value => text(value).slice(0, 1200);
  const originFor = declaration => ['python-default', 'python-writer'].includes(declaration.origin)
    ? declaration.origin : 'runfile';
  const originLabels = {'runfile':'Runfile', 'python-default':'Python default', 'python-writer':'Python writer'};
  const evidenceLabels = {'runfile':'Output argument in runfile', 'python-default':'Output default in Python',
    'python-writer':'Output writer in Python'};
  const maxFolders = 200;

  function sourceCopy(value) {
    if (!value || !text(value.path)) return undefined;
    const source = {path:value.path};
    if (Number.isInteger(value.line) && value.line > 0) source.line = value.line;
    if (value.kind === 'directory') source.kind = 'directory';
    return source;
  }

  // The scanner's folder model already deduplicates shared directories. Keep
  // that property when the renderer is also used with raw or repeated rows.
  function prepare(folders) {
    const unique = new Map();
    let skipped = 0;
    for (const raw of list(folders)) {
      if (!raw || raw.role === 'reference' || raw.role === 'log' || raw.kind === 'log') continue;
      const path = text(raw.path) || null;
      const verifiedSource = sourceCopy(raw.source);
      // Declared paths remain code facts in the launcher details. Folder cards
      // are reserved for directories whose existence the scanner verified.
      if (raw.exists !== true || path === null || /^[&|;<>]+$/.test(path.trim()) ||
          verifiedSource?.kind !== 'directory' || verifiedSource.path !== path) continue;
      const display = text(raw.display) || path;
      if (!display) continue;
      const key = path === null ? 'text:' + display : 'path:' + path;
      if (!unique.has(key)) {
        if (unique.size === maxFolders) { skipped++; continue; }
        unique.set(key, {path, display, exists:true, copy_path:path, declarations:[],
          source:undefined, sampled_results:0, explicit_records:0, declared_runs:0,
          matched_runs:0, explicit_runs:0, association:'unassigned', reason:'', uncertainty:'',
          reasons:[], role:raw.role || 'generated'});
      }
      const folder = unique.get(key);
      if (!folder.source) folder.source = verifiedSource;
      for (const field of ['sampled_results','explicit_records','declared_runs','matched_runs','explicit_runs']) {
        folder[field] = Math.max(folder[field], count(raw[field]));
      }
      if (raw.association === 'possible' || count(raw.sampled_results) || count(raw.explicit_records)) folder.association = 'possible';
      else if (folder.association !== 'possible' && raw.association === 'declared') folder.association = 'declared';
      if (!folder.reason) folder.reason = short(raw.reason);
      if (!folder.uncertainty) folder.uncertainty = short(raw.uncertainty);
      for (const reason of list(raw.reasons)) {
        const value = short(reason);
        if (value && !folder.reasons.includes(value) && folder.reasons.length < 5) folder.reasons.push(value);
      }
      for (const rawDeclaration of list(raw.declarations)) {
        if (!rawDeclaration || rawDeclaration.role === 'reference') continue;
        const declaration = {};
        for (const field of ['flag','value','status','role','origin','basis']) {
          if (typeof rawDeclaration[field] === 'string') declaration[field] = rawDeclaration[field];
        }
        const source = sourceCopy(rawDeclaration.source);
        if (source) declaration.source = source;
        declaration.notes = list(rawDeclaration.notes).filter(note => typeof note === 'string').slice(0, 5).map(short);
        if (rawDeclaration.file_shaped_output) declaration.file_shaped_output = true;
        const serialized = JSON.stringify(declaration);
        if (folder.declarations.length < 24 && !folder.declarations.some(existing => JSON.stringify(existing) === serialized)) {
          folder.declarations.push(declaration);
        }
      }
    }
    return {folders:[...unique.values()], skipped};
  }

  function nameFor(folder) {
    const path = (folder.path || folder.display).replace(/[\\/]+$/, '');
    const parts = path.split(/[\\/]/).filter(Boolean);
    return parts.at ? parts.at(-1) || folder.display : parts[parts.length - 1] || folder.display;
  }

  function associationFor(folder) {
    if (folder.association === 'possible' || folder.sampled_results || folder.explicit_records) {
      return 'Possible run association';
    }
    if (!folder.declarations.length) return 'Producer not established';
    return folder.declarations.some(declaration => declaration.status === 'candidate' ||
      declaration.basis === 'inferred' || ['python-default','python-writer'].includes(declaration.origin))
      ? 'Candidate destination' : 'Configured destination';
  }

  function render(folders, options = {}) {
    const {folders:rows, skipped} = prepare(folders);
    const compact = options.compact === true;
    const source = typeof options.source === 'function' ? options.source : () => '';
    const register = typeof options.registerFolder === 'function' ? options.registerFolder : () => null;
    const sourceButton = (location, label) => {
      const copied = sourceCopy(location);
      if (!copied) return '';
      const rendered = source(copied, label);
      return typeof rendered === 'string' ? rendered : '';
    };
    const renderEvidence = folder => {
      const origins = new Map();
      for (const declaration of folder.declarations) {
        const origin = originFor(declaration);
        if (!origins.has(origin)) origins.set(origin, []);
        origins.get(origin).push(declaration);
      }
      const evidence = [...origins].map(([origin, declarations]) => {
        const declaration = declarations.find(item => item.source);
        const button = declaration ? sourceButton(declaration.source, evidenceLabels[origin]) : '';
        const flags = [...new Set(declarations.map(item => item.flag).filter(Boolean))].slice(0, 12)
          .map(flag => '--' + flag.replace(/^-+/, ''));
        return `<li>${button || `<span>${esc(originLabels[origin])}</span>`}${flags.length ? `<span class="outputs-flags">${flags.map(flag=>`<code>${esc(flag)}</code>`).join(' ')}</span>` : ''}</li>`;
      }).join('');
      const details = new Set();
      if (folder.reason) details.add(folder.reason);
      for (const reason of folder.reasons) details.add(reason);
      for (const declaration of folder.declarations) {
        for (const note of declaration.notes) details.add(note);
      }
      if (folder.path === null) details.add('This destination contains unresolved text. Copying preserves the expression; no folder navigation is available.');
      if ([...origins.keys()].some(origin => origin === 'python-default')) details.add('Python defaults may be overridden at runtime.');
      if ([...origins.keys()].some(origin => origin === 'python-writer')) details.add('Writer destinations are static candidates; runtime path construction and execution are unconfirmed.');
      if (folder.association === 'possible' || folder.explicit_records) details.add('A matching record does not confirm the producer of every result in a shared folder.');
      if (folder.declarations.some(declaration => declaration.file_shaped_output)) details.add('The script declares an output file; this shortcut opens its containing folder.');
      if (folder.uncertainty) details.add(folder.uncertainty);
      const counts = [];
      if (folder.declared_runs) counts.push(folder.declared_runs + ' launcher' + (folder.declared_runs === 1 ? '' : 's') + ' with destination evidence');
      if (folder.sampled_results) counts.push(folder.sampled_results + ' sampled result' + (folder.sampled_results === 1 ? '' : 's'));
      if (folder.explicit_records) counts.push(folder.explicit_records + ' record' + (folder.explicit_records === 1 ? '' : 's') + ' naming a launcher');
      return `<details class="outputs-evidence"><summary>Why this folder?</summary>
        ${evidence ? `<ul class="outputs-source-list">${evidence}</ul>` : '<p>No declaring source was established.</p>'}
        ${counts.length ? `<p class="outputs-counts">${esc(counts.join(' · '))}</p>` : ''}
        ${details.size ? `<ul class="outputs-assumptions">${[...details].slice(0, 12).map(detail=>`<li>${esc(detail)}</li>`).join('')}</ul>` : ''}
        <p class="outputs-bounded">This directory existed when scanned. Result sampling is bounded, and a declared destination does not prove that a job produced results. Rescan after folders change.</p>
      </details>`;
    };
    const renderRow = folder => {
      const registered = register(folder);
      const index = Number.isInteger(registered) && registered >= 0 && registered < 10000000 ? registered : null;
      const indexed = Boolean(folder.source);
      const origins = [...new Set(folder.declarations.map(originFor))];
      const name = nameFor(folder);
      return `<article class="outputs-folder" aria-label="Output folder ${esc(name)}">
        <div class="outputs-folder-heading"><div class="outputs-folder-identity">
          <h4 class="outputs-folder-name"><span class="outputs-folder-icon" aria-hidden="true">▱</span>${esc(name)}</h4>
          <code class="outputs-folder-path">${esc(folder.display)}</code>
        </div><div class="outputs-folder-actions">
          ${indexed && index !== null ? `<button class="outputs-open" data-folder="${index}" aria-label="Open folder ${esc(folder.display)}">Open folder</button>` : ''}
          ${index !== null ? `<button class="secondary outputs-copy" data-copy-folder="${index}" aria-label="Copy path ${esc(folder.display)}">Copy path</button>` : ''}
        </div></div>
        <div class="outputs-folder-status"><span class="outputs-status outputs-indexed">Existing folder</span>
          ${origins.map(origin=>`<span class="outputs-origin">${esc(originLabels[origin])}</span>`).join('')}
          <span class="outputs-association">${esc(associationFor(folder))}</span>
        </div>
        ${renderEvidence(folder)}
      </article>`;
    };
    const limit = compact ? 1 : 4;
    const inspected = rows.length ? '' : sourceButton(options.inspectSource, 'Inspect script');
    return `<section class="outputs-section${compact ? ' outputs-compact' : ''}" aria-label="Generated outputs">
      <div class="outputs-section-heading"><h3>${esc(text(options.title) || 'Generated outputs')}</h3>${rows.length ? `<span class="outputs-total">${rows.length}${skipped ? '+' : ''} folder${rows.length === 1 && !skipped ? '' : 's'}</span>` : ''}</div>
      ${rows.length ? rows.slice(0, limit).map(renderRow).join('') : `<div class="outputs-empty"><p>No existing output folder verified in this scan.</p><p class="note">Missing, unresolved and outside-workspace destinations are omitted. Declared paths remain in the launcher and Python source. Rescan after outputs are created; bounded scanning may omit other folders.${inspected ? ` ${inspected}` : ''}</p></div>`}
      ${rows.length > limit ? `<details class="outputs-more"><summary>${rows.length - limit} more output folder${rows.length - limit === 1 ? '' : 's'}</summary><div class="outputs-more-list">${rows.slice(limit).map(renderRow).join('')}</div></details>` : ''}
      ${skipped ? `<p class="outputs-cap">Showing the first ${maxFolders} unique folders. Additional destination rows were omitted to keep this view responsive.</p>` : ''}
    </section>`;
  }

  return {render, prepare};
});
