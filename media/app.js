'use strict';
const host = acquireVsCodeApi();
const app = document.getElementById('app');
const restored = host.getState() || {};
let snapshot, selected = restored.selected || null, selectedGroup = restored.selectedGroup || null;
let runGroupId = restored.runGroupId || null;
let drafts = restored.drafts || {}, stageIndex = 0;
let authorInputs = restored.authorInputs || {}, authorPlan = null, authorRequest = 0, authorBusy = false, authorStatus = '';
let search = '', onlyRepresentatives = false, sortBy = 'entry', artifactKind = 'result', artifactPage = 0;
let runById = new Map();
let sourceLocations = [];
let folderLocations = [];
let pathLocations = [], logIndex;
let workflowNodes = [], workflowSelection = 'entry';
let workflowViewport = { zoom: 1, x: 0, y: 0 };
let workflowBounds = {width:1240,height:430}, workflowGesture = null, workflowSuppressClick = false;
let organization, organizationRequest = 0, organizationPending = null, organizationStatus = '';
let metadataEditor = null, metadataDrafts = {}, expandedDescriptions = new Set();
let collectionFilter = restored.collectionFilter || '', tagFilter = restored.tagFilter || '', savedViewId = '';
let collectionName = '', savedViewName = '', collectionEdits = {}, comparisonChoices = {};
const openComparisons = new Set();
let coverageChoices = {}, coverageSelection = {}, coverageReferences = [];
const coverageModels = new Map(), openCoverage = new Set();
// Native disclosure state stays local to the webview and is bounded across
// experiments. Keys are independent of parameter values and source-link indices.
function restoreDisclosures(value) {
  const contexts=new Map();
  for (const entry of (Array.isArray(value) ? value : []).slice(-40)) {
    if (!Array.isArray(entry) || typeof entry[0]!=='string' || entry[0].length>1300 || !Array.isArray(entry[1])) continue;
    contexts.set(entry[0],new Map(entry[1].slice(-150).filter(pair=>Array.isArray(pair) &&
      typeof pair[0]==='string' && pair[0].length<=240 && typeof pair[1]==='boolean')));
  }
  return contexts;
}
let disclosureState=restoreDisclosures(restored.disclosures), renderedDisclosures=[];
const renderedDisclosureOpen=new Map();
let pendingCopy = null;
let relatedContext = {path:'',matches:[]};
const generatedDescriptions = new Map();
const pendingOrganization = new Map();
const metadataSaving = key => [...pendingOrganization.values()].some(request=>request.saveKey===key);
const workflowModel = ExperimentWorkflow;
const canvasModel = ExperimentCanvas;
const visibilityModel = ExperimentVisibility;
const organizationModel = ExperimentOrganization;
const descriptionModel = ExperimentDescriptions;
const outputsModel = ExperimentOutputs;
const comparisonModel = ExperimentComparison;
const coverageModel = ExperimentCoverage;
const launchLinksModel = ExperimentLaunchLinks;
let visibility = visibilityModel.sanitize();
organization = organizationModel.sanitize();
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const badge = (label, kind = '') => `<span class="badge ${kind}">${esc(label)}</span>`;
function source(loc, label) {
  if (!loc) return '<span class="subtle">Unresolved source</span>';
  const index = sourceLocations.push(loc) - 1;
  return `<button class="link" data-source="${index}">${esc(label || `${loc.path}:${loc.line}`)}</button>`;
}
function folderLink(folder) {
  if (!folder.source) return `<code>${esc(folder.display)}</code>`;
  const index = folderLocations.push(folder.source)-1;
  return `<button class="link" data-folder="${index}">${esc(folder.display)}</button>`;
}
const notes = values => values?.length ? `<ul class="note">${[...new Set(values)].map(v => `<li>${esc(v)}</li>`).join('')}</ul>` : '';
const size = value => value < 1024 ? `${value} B` : value < 1048576 ? `${(value / 1024).toFixed(1)} KB` : `${(value / 1048576).toFixed(1)} MB`;
const modification = value => Number.isFinite(value) ? value : -Infinity;
function modifiedLabel(value) {
  if (!Number.isFinite(value)) return 'Modification time unknown';
  const date=new Date(value*1000);
  return Number.isFinite(date.getTime()) ? 'Newest runfile edit: '+date.toISOString().replace('T',' ').replace('Z',' UTC') : 'Modification time unknown';
}

function normalizeRelated(value) {
  const path=typeof value?.path==='string' ? value.path.slice(0,4096) : '';
  if (!path || !snapshot) return {path:'',matches:[]};
  const groups=new Set(snapshot.groups.map(group=>group.id)), runs=new Set(snapshot.runs.map(run=>run.id)), matches=new Map();
  for (const match of (Array.isArray(value.matches) ? value.matches : []).slice(0,1000)) {
    if (!match || !groups.has(match.groupId)) continue;
    const next={groupId:match.groupId,basis:match.basis==='fact' ? 'fact' : 'possible',
      kind:typeof match.kind==='string' ? match.kind.slice(0,80) : '',
      runIds:(Array.isArray(match.runIds) ? match.runIds : []).filter(id=>runs.has(id)).slice(0,1000),
      reasons:(Array.isArray(match.reasons) ? match.reasons : []).filter(reason=>typeof reason==='string').slice(0,8).map(reason=>reason.slice(0,600))};
    const previous=matches.get(next.groupId);
    if (!previous || (previous.basis!=='fact' && next.basis==='fact')) matches.set(next.groupId,next);
  }
  return {path,matches:[...matches.values()]};
}

function relatedOverview(groups) {
  if (!relatedContext.path) return '';
  const shown=new Set(groups.map(group=>group.id));
  const count=relatedContext.matches.length, visible=relatedContext.matches.filter(match=>shown.has(match.groupId)).length;
  return `<aside class="notice related-context" aria-label="Experiments related to the selected resource"><strong>${count ? `${count} related experiment${count===1 ? '' : 's'}` : 'No related experiments indexed'}</strong><code>${esc(relatedContext.path)}</code><span class="note">${count ? `${visible} shown in this view. ${count-visible ? `${count-visible} outside the current filters or visibility view. ` : ''}` : ''}Search, collections and archive preferences stay unchanged.</span></aside>`;
}

function relatedEvidence(match) {
  if (!match) return '';
  return `<details class="related-evidence"><summary>Why this experiment is ${match.basis==='fact' ? 'related' : 'a possible relation'}</summary>${match.reasons.length ? `<ul>${match.reasons.map(reason=>`<li>${esc(reason)}</li>`).join('')}</ul>` : '<p>Resource association from the current repository index.</p>'}${match.basis==='possible' ? '<p class="note">This association is a candidate; it does not establish which run produced these outputs.</p>' : ''}</details>`;
}

function renderRelatedUpdate() {
  const active=document.activeElement;
  const keepFocus=active?.id && ['INPUT','TEXTAREA','SELECT'].includes(active.tagName) && app.contains?.(active);
  const focus=keepFocus ? {id:active.id,tagName:active.tagName,start:active.selectionStart,end:active.selectionEnd,direction:active.selectionDirection} : null;
  render();
  if (!focus) return;
  const replacement=document.getElementById(focus.id);
  if (replacement?.tagName!==focus.tagName || !app.contains?.(replacement)) return;
  replacement.focus({preventScroll:true});
  if (Number.isInteger(focus.start) && Number.isInteger(focus.end) && typeof replacement.setSelectionRange==='function') {
    replacement.setSelectionRange(focus.start,focus.end,focus.direction);
  }
}

function disclosureContext() { return selected ? 'run:'+selected : selectedGroup ? 'group:'+selectedGroup : ''; }
function setDisclosure(key,open) {
  const context=disclosureContext();
  if (!context) return;
  const state=disclosureState.get(context) || new Map();
  state.delete(key); state.set(key,Boolean(open));
  while (state.size>150) state.delete([...state.keys()].find(value=>value!=='*'));
  disclosureState.delete(context); disclosureState.set(context,state);
  while (disclosureState.size>40) disclosureState.delete(disclosureState.keys().next().value);
}
function saveWebviewState() {
  host.setState({root:snapshot.root,selected,selectedGroup,runGroupId,drafts,authorInputs,collectionFilter,tagFilter,
    disclosures:[...disclosureState].map(([key,state])=>[key,[...state]])});
}
function detailSection(key,title,content,{open=true,replaceHeading=false}={}) {
  // Reuse the standalone renderers without repeating their heading in details.
  const body=replaceHeading ? content.replace(/<h[23]\b[^>]*>[\s\S]*?<\/h[23]>/,'') : content;
  return `<details class="detail-section" data-detail-section="${esc(key)}" ${open ? 'open' : ''}><summary>${esc(title)}</summary><div class="detail-section-content">${body}</div></details>`;
}
function detailSectionControls() {
  return '<div class="detail-section-controls" role="group" aria-label="Experiment section controls"><button id="detail-expand-all" class="secondary" data-action="expand-sections">Expand all</button><button id="detail-collapse-all" class="secondary" data-action="collapse-sections">Collapse all</button><span class="note">Section choices are remembered for this experiment.</span></div>';
}
function rememberDisclosures(markup) {
  const context=disclosureContext(), state=disclosureState.get(context), counts=new Map();
  renderedDisclosures=[]; renderedDisclosureOpen.clear();
  if (!context) return markup;
  // Summaries are generated HTML with escaped user text. Tag matching only adds
  // disclosure attributes; it never interprets or executes repository content.
  return markup.replace(/<details\b([^>]*)><summary>([\s\S]*?)<\/summary>/g,(_,attributes,summary)=>{
    const explicit=attributes.match(/\bdata-detail-section="([^"]+)"/)?.[1];
    const label=summary.replace(/<[^>]*>/g,'').trim().slice(0,160);
    const ordinal=counts.get(label) || 0; counts.set(label,ordinal+1);
    const key=explicit || `nested:${label}:${ordinal}`;
    const initial=/\sopen(?:\s|=|$)/.test(attributes);
    const open=state?.has(key) ? state.get(key) : state?.has('*') ? state.get('*') : initial;
    renderedDisclosures.push(key); renderedDisclosureOpen.set(key,open);
    attributes=attributes.replace(/\sopen(?:=(?:"[^"]*"|'[^']*'|[^\s>]+))?(?=\s|$)/g,'');
    return `<details${attributes} data-disclosure-key="${esc(key)}" data-disclosure-context="${esc(context)}"${open ? ' open' : ''}><summary>${summary}</summary>`;
  });
}

function outputAccess(runs, compact = false) {
  return outputsModel.render(workflowModel.foldersFor(runs), {compact,source,
    registerFolder:folder=>folderLocations.push(folder)-1,
    inspectSource:runs.flatMap(run=>run.commands).find(command=>command.entry_source)?.entry_source});
}

function launcherLinks(runs,compact=false) {
  return launchLinksModel.render(runs,logIndex,{compact,source,
    registerFolder:folder=>folderLocations.push(folder)-1,
    registerPath:value=>pathLocations.push(value)-1});
}

function outputDeclarations(runs) {
  const rows=[], seen=new Set();
  let capped=false, examined=0;
  outer: for (const run of runs) for (const declaration of run.outputs || []) {
    if (++examined>2000) { capped=true; break outer; }
    const key=JSON.stringify([declaration.flag,declaration.value,declaration.cwd,declaration.origin,
      declaration.role,declaration.status,declaration.source]);
    if (seen.has(key)) continue;
    if (rows.length===100) { capped=true; break outer; }
    seen.add(key); rows.push(declaration);
  }
  if (!rows.length) return '';
  return `<details data-detail-section="output-declarations"><summary>Declared output paths · source evidence</summary>
    <p class="note">These expressions describe destinations declared in code, including Python defaults and writer candidates. They do not establish that a folder exists or that results were produced. Verified existing folders are listed under Generated outputs.</p>
    <table><thead><tr><th>Declared path or expression</th><th>Source and assumptions</th></tr></thead><tbody>${rows.map(item=>`<tr><td><code>${esc(item.value)}</code><br><span class="note">${esc(item.role==='reference' ? 'Referenced input/cache' : 'Generated destination')} · working directory: <code>${esc(item.cwd || '.')}</code></span></td><td>${source(item.source,item.origin==='python-default' ? 'Python default' : item.origin==='python-writer' ? 'Python writer candidate' : 'Launcher argument')}<br><code>${esc(item.flag)}</code>${item.status==='candidate' ? badge('Candidate','inferred') : badge('Extracted declaration','fact')}${notes([item.basis,...(item.notes || [])].filter(Boolean))}</td></tr>`).join('')}</tbody></table>
    ${capped ? '<p class="note">Showing a bounded selection of up to 100 distinct declarations. Open the source for further destinations.</p>' : ''}</details>`;
}

function obsoleteNotice(group) {
  return group.obsolete ? '<div class="notice warn obsolete"><strong>Obsolete: entry source removed or unavailable</strong><p>The declared Python entry point is retained for grouping. Its internal behavior cannot be inspected in this checkout. Launch syntax and parameter variations are still available.</p></div>' : '';
}

function textLines(value, width = 29, maximum = 2) {
  const words = String(value).split(/\s+/), lines = [];
  let line = '';
  for (const word of words) {
    if (line && (line+' '+word).length > width) { lines.push(line); line = ''; }
    line += (line ? ' ' : '')+word;
  }
  if (line) lines.push(line);
  if (lines.length > maximum) lines[maximum-1] = lines[maximum-1].slice(0,width-1)+'…';
  return lines.slice(0,maximum);
}

function workflowView(group, runs) {
  const graph = workflowModel.graphFor(snapshot,group,runs,stageIndex);
  workflowNodes = graph.nodes;
  const chosen = graph.nodes.find(node=>node.id === workflowSelection) || graph.nodes.find(node=>node.id === 'entry') || graph.nodes[0];
  if (!chosen) return '';
  workflowSelection = chosen.id;
  const arrangement = canvasModel.layout(graph);
  workflowBounds = {width:arrangement.width,height:arrangement.height};
  workflowViewport = canvasModel.constrain(workflowViewport,workflowBounds);
  const inspector = `<aside class="workflow-inspector" aria-label="Selected block details"><div class="eyebrow">Selected block</div><h3>${esc(chosen.title)}</h3>${badge(chosen.basis,chosen.basis === 'fact' ? 'fact' : 'inferred')}<p>${esc(chosen.description)}</p>
    ${chosen.source ? `<p>${source(chosen.source,'Open source')}</p>` : ''}
    ${chosen.folder ? `<p>${folderLink(chosen.folder)}</p>` : ''}
    ${chosen.evidence?.length ? `<ul class="evidence">${chosen.evidence.map(item=>`<li><code>${esc(item.name || '')}</code> ${source(item.source)}${item.target ? '<br>'+source(item.target,'Candidate project definition') : ''}</li>`).join('')}</ul>` : ''}</aside>`;
  return `<section class="workflow-section"><h2>Explore the experiment</h2><p>${esc(graph.explanation)}</p>
    <p class="note">Arrows show source-supported relationships and inferred workflow. They do not prove runtime order or the conceptual experiment pipeline. Dashed arrows indicate inference.</p>
    <p id="workflow-help" class="note">Drag anywhere in the canvas to pan. Scroll over the canvas to zoom around the cursor. Select a block to inspect its source evidence. Toolbar controls also work with the keyboard.</p>
    <div class="workflow-toolbar" role="group" aria-label="Workflow canvas controls"><button class="secondary" data-action="graph-out" aria-label="Zoom out">−</button><span id="workflow-zoom">${Math.round(workflowViewport.zoom*100)}%</span><button class="secondary" data-action="graph-in" aria-label="Zoom in">+</button><button class="secondary" data-action="graph-left" aria-label="Pan left">←</button><button class="secondary" data-action="graph-up" aria-label="Pan up">↑</button><button class="secondary" data-action="graph-down" aria-label="Pan down">↓</button><button class="secondary" data-action="graph-right" aria-label="Pan right">→</button><button class="secondary" data-action="graph-fit">Fit</button></div>
    <div class="workflow-layout"><div class="workflow-canvas"><svg id="workflow-svg" xmlns="http://www.w3.org/2000/svg" viewBox="${canvasModel.viewBox(workflowViewport,workflowBounds)}" role="group" aria-label="Experiment workflow and source relationships" aria-describedby="workflow-help">
    <defs><marker id="workflow-arrow-fact" markerWidth="9" markerHeight="9" refX="8" refY="4" orient="auto" markerUnits="userSpaceOnUse"><path d="M 0 0 L 8 4 L 0 8 Z"/></marker><marker id="workflow-arrow-inferred" markerWidth="9" markerHeight="9" refX="8" refY="4" orient="auto" markerUnits="userSpaceOnUse"><path d="M 0 0 L 8 4 L 0 8 Z"/></marker></defs>
    ${graph.edges.map((edge,index)=>{
      const route = canvasModel.route(edge,arrangement,index);
      if (!route) return '';
      const basis = edge.basis === 'fact' ? 'fact' : 'inferred';
      return `<g class="workflow-edge ${basis}"><title>${esc(edge.label)}</title><path d="${route.path}" marker-end="url(#workflow-arrow-${basis})"/><text x="${route.labelX}" y="${route.labelY}">${textLines(edge.label,23,2).map((line,i)=>`<tspan x="${route.labelX}" dy="${i ? 13 : 0}">${esc(line)}</tspan>`).join('')}</text></g>`;
    }).join('')}
    ${graph.nodes.map(node=>{
      const {x,y}=arrangement.positions[node.id];
      return `<g id="workflow-node-${esc(node.id)}" class="workflow-node ${node.basis === 'fact' ? 'fact' : 'inferred'} ${node.id === chosen.id ? 'selected' : ''}" transform="translate(${x},${y})" role="button" tabindex="0" aria-label="${esc(node.title)}: ${esc(node.description)}" aria-pressed="${node.id === chosen.id}" data-workflow-node="${esc(node.id)}"><title>${esc(node.description)}</title><rect width="250" height="106" rx="9"/><circle cx="0" cy="53" r="5"/><circle cx="250" cy="53" r="5"/><text class="workflow-kind" x="14" y="22">${esc(node.kind)} · ${esc(node.basis)}</text><text class="workflow-title" x="14" y="49">${textLines(node.title).map((line,i)=>`<tspan x="14" dy="${i ? 22 : 0}">${esc(line)}</tspan>`).join('')}</text><text class="workflow-hint" x="14" y="93">Select to inspect evidence</text></g>`;
    }).join('')}</svg></div>${inspector}</div><details><summary>Interpretation limits and scan warnings</summary>${notes(graph.warnings)}</details></section>`;
}

function visibilitySelector() {
  return `<label>View <select id="visibility-filter">${visibilityModel.filters.map(filter=>{
    const count = snapshot.runs.filter(run=>visibilityModel.matches(visibility,run,filter)).length;
    return `<option value="${filter}" ${visibility.filter === filter ? 'selected' : ''}>${filter[0].toUpperCase()+filter.slice(1)} (${count} launchers)</option>`;
  }).join('')}</select></label>`;
}

function visibilityControls(kind,id) {
  const run = kind === 'run' ? runById.get(id) : null;
  const groupId = selectedGroup || runGroupId || undefined;
  const parent = run ? visibilityModel.parentStatus(visibility,run,groupId) : 'active';
  const inherited = parent !== 'active';
  const status = inherited ? parent : visibilityModel.ownStatus(visibility,kind,id);
  const defaultArchive = kind==='group' && visibility.defaultArchivedGroups?.includes(id) && !Object.prototype.hasOwnProperty.call(visibility.groups,id);
  const action = (value,label,targetKind=kind,targetId=id) => `<button class="secondary" data-visibility-kind="${targetKind}" data-visibility-id="${esc(targetId)}" data-visibility-status="${value}"${targetKind === 'run' && groupId ? ` data-visibility-group="${esc(groupId)}"` : ''}>${label}</button>`;
  if (inherited) return `<div class="visibility-actions">${badge(status+' by experiment')}${action('active','Restore parent experiment','group',visibilityModel.parentGroupId(visibility,run,groupId))}</div>`;
  return `<div class="visibility-actions">${badge(defaultArchive ? 'Archived by default · obsolete source' : 'Explorer: '+status)}${status !== 'hidden' ? action('hidden','Hide') : ''}${status !== 'archived' ? action('archived','Archive in Explorer') : ''}${status !== 'active' ? action('active','Restore') : ''}</div>`;
}

function visibleOccurrence(ref) {
  const run = runById.get(ref.run);
  return run && visibilityModel.matches(visibility,run,undefined,selectedGroup || undefined);
}

function itemName(kind,item) {
  return organizationModel.item(organization,kind,item.id).name ||
    (kind === 'group' ? item.label : item.job?.['job-name']?.value || item.path);
}
function generatedDescription(kind,item) {
  const key=kind+':'+item.id;
  if (!generatedDescriptions.has(key)) generatedDescriptions.set(key,kind === 'group' ? descriptionModel.forGroup(snapshot,item) : descriptionModel.forRun(snapshot,item));
  return generatedDescriptions.get(key);
}
function metadataFor(kind,item,context) {
  return organizationModel.effective(organization,kind,item.id,context);
}
function experimentActions(group) {
  const pinned=organizationModel.item(organization,'group',group.id).pinned===true;
  const saving=metadataSaving('pin:'+group.id);
  return `<div class="experiment-actions"><button class="secondary pin-button" data-pin-group="${esc(group.id)}" aria-pressed="${pinned}" ${saving ? 'disabled' : ''} title="Keep this experiment accessible beyond the seven-day Current window">${pinned ? '★ Pinned' : '☆ Pin experiment'}</button><button class="secondary" data-brief-group="${esc(group.id)}" title="Open a shareable Markdown summary with source and output-folder evidence">Open experiment brief</button></div>`;
}
function currentDescription(kind,item,context) {
  const metadata=metadataFor(kind,item,context), generated=generatedDescription(kind,item);
  return {text:metadata.description ?? generated.text, label:metadata.descriptionInherited ? 'Inherited description' : metadata.descriptionEdited ? 'Your description' :
    generated.basis === 'source documentation' ? 'From script documentation' : 'Suggested from static code', generated};
}
function tagChips(tags) {
  return (tags || []).map(tag=>`<button class="tag-chip" data-filter-tag="${esc(tag)}" title="Filter by tag ${esc(tag)}">${esc(tag)}</button>`).join('');
}
function behaviorView(kind,item,compact=false,context) {
  const description=currentDescription(kind,item,context), key=kind+':'+item.id;
  const expanded=expandedDescriptions.has(key), metadata=metadataFor(kind,item,context);
  return `<section class="behavior-description"><p class="description-label">${esc(description.label)}</p>
    <p class="behavior-text ${compact && !expanded ? 'clamped' : ''}">${esc(description.text)}</p>
    ${compact && description.text.length>170 ? `<button class="link" data-description-toggle="${esc(key)}">${expanded ? 'Show less' : 'Read description'}</button>` : ''}
    <div class="tag-list">${tagChips(metadata.tags)}</div>
    ${!compact ? `<details><summary>Script evidence and suggested description</summary><p>${esc(description.generated.text)}</p><p class="note">${esc(description.generated.basis)}. This describes source clues; it does not establish which branch ran.</p>${(description.generated.evidence || []).slice(0,4).map(e=>source(e.source,e.name || 'Open script evidence')).join(' · ')}</details>` : ''}</section>`;
}
function sendOrganization(action,saveKey) {
  const requestId=String(++organizationRequest);
  organizationPending={requestId,saveKey,action:action.action,id:action.id};
  pendingOrganization.set(requestId,organizationPending); organizationStatus='Saving…';
  host.postMessage({type:'organization',root:snapshot.root,requestId,...action});
}
function startMetadataEditor(kind,id,context) {
  const item=kind==='group' ? snapshot.groups.find(group=>group.id===id) : runById.get(id);
  if (!item) return;
  metadataEditor={kind,id,context};
  const key=kind+':'+id, own=organizationModel.item(organization,kind,id);
  if (!metadataDrafts[key]) metadataDrafts[key]={name:own.name || '',description:currentDescription(kind,item,context).text,originalDescription:currentDescription(kind,item,context).text,
    tags:(own.tags || []).join(', '),collectionIds:[...(own.collectionIds || [])]};
  render();
}
function suggestedTags(kind,item) {
  const runs=kind==='group' ? item.members.map(id=>runById.get(id)).filter(Boolean) : [item];
  const values=new Set();
  for (const run of runs) for (const command of run.commands) {
    for (const dataset of command.datasets || []) if (!/[${}]/.test(dataset)) values.add('dataset:'+dataset);
    for (const name of ['model','models','conv_type','conv-type']) for (const model of command.arguments?.[name] || []) if (!/[${}]/.test(model)) values.add('model:'+model);
  }
  return [...values].slice(0,12);
}
function metadataView(kind,item,context) {
  const own=organizationModel.item(organization,kind,item.id), effective=metadataFor(kind,item,context);
  const key=kind+':'+item.id, editing=metadataEditor?.kind===kind && metadataEditor?.id===item.id;
  const collections=organization.collections.filter(collection=>(effective.collectionIds || []).includes(collection.id));
  const button=`<button class="secondary" data-edit-kind="${kind}" data-edit-id="${esc(item.id)}"${context ? ` data-edit-context="${esc(context)}"` : ''}>Edit name, description and tags</button>`;
  if (!editing) return `<div class="metadata-toolbar">${button}${collections.map(collection=>`<button class="collection-chip" data-filter-collection="${esc(collection.id)}">${esc(collection.name)}</button>`).join('')}</div>`;
  const draft=metadataDrafts[key], inherited=kind==='run' ? organizationModel.item(organization,'group',context || '') : {};
  return `<section class="metadata-editor" aria-label="Edit experiment information"><h3>${kind==='group' ? 'Experiment information' : 'Run information'}</h3><fieldset class="metadata-fields" ${metadataSaving(key) ? 'disabled' : ''}>
    <p class="note">Saved locally for this repository and retained through rescans. ${kind==='run' ? 'Tags and collections from the parent experiment are inherited; these fields add run-specific information.' : 'Shared by the grouped launchers. Source paths remain available below.'}</p>
    <label>Descriptive name<input data-meta-field="name" id="meta-name" maxlength="120" value="${esc(draft.name)}" placeholder="${esc(kind==='group' ? item.label : item.path)}"></label>
    <label>Description · what the script does<textarea data-meta-field="description" id="meta-description" maxlength="4000" rows="4">${esc(draft.description)}</textarea></label>
    <button class="link" data-action="description-suggestion">Use ${kind==='run' && inherited.description ? 'inherited' : 'suggested'} description</button>
    <label>Tags <span class="note">Separate with commas</span><input data-meta-field="tags" id="meta-tags" value="${esc(draft.tags)}" placeholder="baseline, ablation, paper-figure-3"></label>
    <div class="suggested-tags"><span class="note">Suggestions from launcher values:</span> ${suggestedTags(kind,item).map(tag=>`<button class="tag-chip" data-suggest-tag="${esc(tag)}">+ ${esc(tag)}</button>`).join('') || '<span class="note">No tag suggestions available.</span>'}</div>
    ${(inherited.tags || []).length ? `<p class="note">Inherited tags: ${esc(inherited.tags.join(', '))}</p>` : ''}
    <fieldset><legend>${kind==='run' ? 'Additional collections' : 'Collections'}</legend>${organization.collections.map(collection=>{
      const inheritedMember=(inherited.collectionIds || []).includes(collection.id);
      return `<label class="inline-label"><input type="checkbox" data-meta-collection="${esc(collection.id)}" ${draft.collectionIds.includes(collection.id) || inheritedMember ? 'checked' : ''} ${inheritedMember ? 'disabled' : ''}>${esc(collection.name)}${inheritedMember ? ' · inherited' : ''}</label>`;
    }).join('') || '<p class="note">Create a collection in the experiment list to classify this item.</p>'}</fieldset>
    <div class="toolbar"><button data-action="metadata-save">Save information</button><button class="secondary" data-action="metadata-cancel">Cancel</button>${own.description !== undefined ? '<button class="secondary" data-action="description-reset">Restore inherited / suggested description</button>' : ''}</div></fieldset>
    <p class="note" role="status">${esc(organizationStatus)}</p></section>`;
}
function collectionDropzones(includeAll=false) {
  return `<div class="collection-dropzones" aria-label="Collection drop targets">${includeAll ? `<button class="collection-chip ${!collectionFilter ? 'selected' : ''}" data-filter-collection="">All experiments</button>` : '<span class="note">Drag a launcher to a collection:</span>'}<button class="collection-chip" data-filter-collection="unfiled" data-drop-collection="unfiled">Unfiled</button>${organization.collections.map(collection=>`<button class="collection-chip ${collectionFilter===collection.id ? 'selected' : ''}" data-filter-collection="${esc(collection.id)}" data-drop-collection="${esc(collection.id)}">${esc(collection.name)}</button>`).join('')}</div>`;
}
function organizationControls() {
  const tags=[...new Map([...Object.values(organization.groups),...Object.values(organization.runs)].flatMap(item=>item.tags || []).map(tag=>[tag.toLocaleLowerCase(),tag])).values()];
  if (tagFilter && !tags.some(tag=>tag.toLocaleLowerCase()===tagFilter.toLocaleLowerCase())) tags.push(tagFilter);
  tags.sort();
  return `<section class="organization-controls" aria-label="Organize experiments"><div class="filters">
    <label>Collection<select id="collection-filter"><option value="">All collections</option><option value="unfiled" ${collectionFilter==='unfiled' ? 'selected' : ''}>Unfiled</option>${organization.collections.map(collection=>`<option value="${esc(collection.id)}" ${collectionFilter===collection.id ? 'selected' : ''}>${esc(collection.name)}</option>`).join('')}</select></label>
    <label>Tag<select id="tag-filter"><option value="">All tags</option>${tags.map(tag=>`<option value="${esc(tag)}" ${tagFilter.toLocaleLowerCase()===tag.toLocaleLowerCase() ? 'selected' : ''}>${esc(tag)}</option>`).join('')}</select></label>
    <label>Saved view<select id="saved-view"><option value="">Custom view</option>${organization.savedViews.map(view=>`<option value="${esc(view.id)}" ${savedViewId===view.id ? 'selected' : ''}>${esc(view.name)}</option>`).join('')}</select></label>
    <input id="saved-view-name" maxlength="120" placeholder="Name this search and filters" aria-label="Saved view name" value="${esc(savedViewName)}"><button class="secondary" data-action="save-view">Save view</button>${savedViewId ? '<button class="secondary" data-action="delete-view">Remove saved view</button>' : ''}</div>
    <details><summary>Manage collections</summary><p class="note">Collections classify experiments and runs. Drag a card onto a collection to move its assignment, or select multiple collections in Edit information.</p>
    <div class="filters"><input id="collection-name" maxlength="120" aria-label="New collection name" placeholder="New collection name" value="${esc(collectionName)}"><button data-action="collection-create">Create collection</button></div>
    ${organization.collections.map(collection=>`<div class="collection-manager-row"><input data-collection-edit="${esc(collection.id)}" aria-label="Collection name" maxlength="120" value="${esc(collectionEdits[collection.id] ?? collection.name)}"><button class="secondary" data-collection-rename="${esc(collection.id)}">Rename</button><button class="secondary" data-collection-delete="${esc(collection.id)}">Remove collection</button></div>`).join('')}</details>
    ${collectionDropzones(true)}
    ${organizationStatus ? `<p class="note" role="status">${esc(organizationStatus)}</p>` : ''}</section>`;
}
function matchesText(value) {
  const text=String(value).toLowerCase();
  return search.toLowerCase().trim().split(/\s+/).filter(Boolean).every(term=>text.includes(term));
}
function groupSearch(group) {
  const meta=metadataFor('group',group);
  return [itemName('group',group),group.label,group.entry_path,currentDescription('group',group).text,...(meta.tags || [])].join(' ');
}
function runSearch(run,group) {
  const meta=metadataFor('run',run,group?.id);
  return [itemName('run',run),run.path,run.job?.['job-name']?.value,currentDescription('run',run,group?.id).text,...(meta.tags || []),
    ...run.commands.map(command=>command.entry+' '+JSON.stringify(command.arguments || {}))].join(' ');
}
function overviewMembers(group) {
  const groupMatches=matchesText(groupSearch(group));
  return visibilityModel.memberIds(group,runById,visibility).map(id=>runById.get(id)).filter(run=>{
    const meta=metadataFor('run',run,group.id), collections=meta.collectionIds || [];
    return (!onlyRepresentatives || run.representative) &&
      (!collectionFilter || (collectionFilter==='unfiled' ? !collections.length : collections.includes(collectionFilter))) &&
      (!tagFilter || (meta.tags || []).some(tag=>tag.toLocaleLowerCase()===tagFilter.toLocaleLowerCase())) && (groupMatches || matchesText(runSearch(run,group)));
  });
}
function comparisonView(group) {
  const refs=(group.occurrences || []).filter(visibleOccurrence).slice(0,2000);
  if (refs.length<2) return '';
  const choices=comparisonChoices[group.id] || (comparisonChoices[group.id]=[0,1]);
  const option=(ref,index)=>{const run=runById.get(ref.run),command=run.commands[ref.command]; return `<option value="${index}">${esc(run.path)}:${command.source.line} · ${esc(Object.entries(command.arguments || {}).slice(0,3).map(([key,value])=>'--'+key+' '+value.join(' ')).join(' · ').slice(0,150))}</option>`;};
  const select=(side)=>`<label>${side===0 ? 'Left invocation' : 'Right invocation'}<select data-compare-side="${side}">${refs.map((ref,index)=>option(ref,index).replace('<option value="'+index+'"','<option value="'+index+'"'+(choices[side]===index ? ' selected' : ''))).join('')}</select></label>`;
  choices[0]=Math.min(choices[0],refs.length-1); choices[1]=Math.min(choices[1],refs.length-1);
  const a=refs[choices[0]], b=refs[choices[1]], left=runById.get(a.run), right=runById.get(b.run);
  const diff=comparisonModel.compare(left,a.command,right,b.command);
  const value=(v,row)=>v===null ? 'Not specified' : Array.isArray(v) ? v.length ? v.join(' · ') : row.field.startsWith('--') ? 'Present flag / no values' : 'None extracted' : String(v);
  const rows=[...diff.arguments.map(row=>({...row,section:'Arguments'})),...diff.resources.map(row=>({...row,section:'Slurm settings'})),...diff.paths.map(row=>({...row,section:'Paths'}))];
  return `<details class="variant-comparison" data-detail-section="comparison" data-compare-group="${esc(group.id)}" ${openComparisons.has(group.id) ? 'open' : ''}><summary>Compare two parameter variants</summary><p class="note">Choose exact source invocations. Only changed arguments, Slurm settings and generated-output folders are shown.</p><div class="parameter-grid">${select(0)}${select(1)}</div>
    <p>${source(left.commands[a.command].source,'Left source')} · ${source(right.commands[b.command].source,'Right source')}</p>${rows.length ? `<table><thead><tr><th>Changed field</th><th>Left</th><th>Right</th></tr></thead><tbody>${rows.map(row=>`<tr><td><span class="note">${row.section}</span><br>${esc(row.field)}</td><td>${esc(value(row.left,row))}</td><td>${esc(value(row.right,row))}</td></tr>`).join('')}</tbody></table>` : '<p>The selected invocations have the same extracted arguments, Slurm settings and output folders.</p>'}${notes(diff.warnings)}${group.occurrences.length>refs.length ? '<p class="note">Comparison choices follow visibility and are capped at 2,000 invocations.</p>' : ''}</details>`;
}

function coverageView(group,members) {
  const model=coverageModel.build(group,members,coverageChoices[group.id]);
  coverageModels.set(group.id,model);
  const selection=coverageSelection[group.id];
  const cell=selection && model.cells.find(cell=>cell.rowKey===selection.row && cell.columnKey===selection.column);
  let detail='';
  if (cell?.count) {
    const pages=Math.max(1,Math.ceil(cell.refs.length/30));
    selection.page=Math.max(0,Math.min(selection.page || 0,pages-1));
    const row=model.rows.find(row=>row.key===cell.rowKey),column=model.columns.find(column=>column.key===cell.columnKey);
    detail=`<section class="coverage-selection" aria-label="Selected parameter combinations"><h3>${esc(row?.label)} × ${esc(column?.label)}</h3><p>${cell.count} source invocation${cell.count===1 ? '' : 's'}. Other arguments may differ; choose an exact invocation to load its complete observed parameter preset.</p><table><thead><tr><th>Source</th><th>Other extracted arguments</th><th>Explore</th></tr></thead><tbody>${cell.refs.slice(selection.page*30,(selection.page+1)*30).map(ref=>{
      const run=runById.get(ref.run),command=run?.commands[ref.command];
      if (!command) return '';
      const index=coverageReferences.push(ref)-1;
      return `<tr><td>${source(command.source)}<br><code>${esc(run.path)}</code></td><td><code>${esc(JSON.stringify(command.arguments || {}).slice(0,500))}</code></td><td><button class="secondary" data-coverage-use="${index}">Use observed parameters</button></td></tr>`;
    }).join('')}</tbody></table>${pages>1 ? `<div class="toolbar"><button class="secondary" data-coverage-page="-1" ${selection.page===0 ? 'disabled' : ''}>Previous</button><span>Page ${selection.page+1} / ${pages}</span><button class="secondary" data-coverage-page="1" ${selection.page===pages-1 ? 'disabled' : ''}>Next</button></div>` : ''}</section>`;
  }
  return `<details class="coverage-view" data-detail-section="coverage" data-coverage-group="${esc(group.id)}" ${openCoverage.has(group.id) ? 'open' : ''}><summary>Explore parameter coverage</summary>${coverageModel.render(model,{esc})}${detail}</details>`;
}

function useCoverageReference(ref) {
  const group=currentGroup();
  if (!group || !ref || !visibleOccurrence(ref)) return;
  for (let index=0;index<group.stages.length;index++) {
    const stage=group.stages[index],preset=stage.combinations.findIndex(combo=>combo.occurrences.some(item=>item.run===ref.run && item.command===ref.command));
    if (preset<0) continue;
    clearAuthorPlan(); stageIndex=index;
    const combo=stage.combinations[preset];
    drafts[`${group.id}:${index}`]={values:JSON.parse(JSON.stringify(combo.values)),positionals:combo.positionals.slice(),order:combo.order.slice(),preset,custom:{},errors:{},page:0};
    workflowSelection='entry'; workflowViewport={zoom:1,x:0,y:0};
    setDisclosure('parameters',true); render(); document.getElementById('parameter-preview')?.scrollIntoView?.({block:'center'}); return;
  }
}

function organizationClick(data) {
  if (data.pinGroup) {
    if (snapshot.groups.some(group=>group.id===data.pinGroup) && !metadataSaving('pin:'+data.pinGroup)) {
      sendOrganization({action:'updateItem',kind:'group',id:data.pinGroup,patch:{pinned:!organizationModel.item(organization,'group',data.pinGroup).pinned}},'pin:'+data.pinGroup);
      render();
    }
    return true;
  }
  if (data.briefGroup) {
    if (snapshot.groups.some(group=>group.id===data.briefGroup)) host.postMessage({type:'openBrief',root:snapshot.root,groupId:data.briefGroup});
    return true;
  }
  if (metadataEditor && metadataSaving(metadataEditor.kind+':'+metadataEditor.id) && (data.suggestTag || ['metadata-save','metadata-cancel','description-reset','description-suggestion'].includes(data.action))) return true;
  if (data.editKind && data.editId) { startMetadataEditor(data.editKind,data.editId,data.editContext); return true; }
  if (data.descriptionToggle) {
    if (expandedDescriptions.has(data.descriptionToggle)) expandedDescriptions.delete(data.descriptionToggle); else expandedDescriptions.add(data.descriptionToggle);
    render(); return true;
  }
  if (data.filterTag !== undefined) { tagFilter=data.filterTag; savedViewId=''; navigate(null,null); return true; }
  if (data.filterCollection !== undefined) { collectionFilter=data.filterCollection; savedViewId=''; navigate(null,null); return true; }
  if (data.collectionRename) { const name=collectionEdits[data.collectionRename]?.trim(); if (name) sendOrganization({action:'renameCollection',id:data.collectionRename,name}); render(); return true; }
  if (data.collectionDelete) { sendOrganization({action:'deleteCollection',id:data.collectionDelete}); render(); return true; }
  if (data.suggestTag && metadataEditor) {
    const draft=metadataDrafts[metadataEditor.kind+':'+metadataEditor.id];
    draft.tags=[...new Set([...draft.tags.split(/[,\n]/).map(tag=>tag.trim()).filter(Boolean),data.suggestTag])].join(', ');
    render(); return true;
  }
  const action=data.action;
  if (action==='metadata-cancel') { if (metadataEditor) delete metadataDrafts[metadataEditor.kind+':'+metadataEditor.id]; metadataEditor=null; organizationStatus=''; render(); return true; }
  if (['metadata-save','description-reset','description-suggestion'].includes(action) && metadataEditor) {
    const {kind,id,context}=metadataEditor, key=kind+':'+id, draft=metadataDrafts[key];
    const item=kind==='group' ? snapshot.groups.find(group=>group.id===id) : runById.get(id);
    if (action==='description-suggestion' || action==='description-reset') {
      const inherited=kind==='run' ? organizationModel.item(organization,'group',context || '') : {};
      draft.description=inherited.description ?? generatedDescription(kind,item).text; draft.useSuggested=true; render(); return true;
    }
    const own=organizationModel.item(organization,kind,id);
    const patch={name:draft.name.trim() || null,
      description:draft.useSuggested ? null : draft.description===draft.originalDescription ? own.description ?? null : draft.description,
      tags:draft.tags.split(/[,\n]/).map(tag=>tag.trim()).filter(Boolean),collectionIds:draft.collectionIds};
    sendOrganization({action:'updateItem',kind,id,patch},key); render(); return true;
  }
  if (action==='collection-create') {
    if (collectionName.trim()) { sendOrganization({action:'createCollection',id:'collection-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,7),name:collectionName.trim()}); collectionName=''; }
    else organizationStatus='Enter a collection name.';
    render(); return true;
  }
  if (action==='save-view') {
    if (savedViewName.trim()) sendOrganization({action:'saveView',id:savedViewId || 'view-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,7),name:savedViewName.trim(),query:search,collectionId:collectionFilter,tag:tagFilter,sortBy,onlyRepresentatives,visibilityFilter:visibility.filter});
    else organizationStatus='Enter a name for this saved view.';
    render(); return true;
  }
  if (action==='delete-view' && savedViewId) { sendOrganization({action:'deleteView',id:savedViewId}); savedViewId=''; render(); return true; }
  return false;
}

function header() {
  const scan = snapshot.scan;
  return `<div class="eyebrow">Experiment Explorer · source exploration and launcher drafts</div>
    <div class="toolbar"><h1>${selectedGroup ? 'Experiment details' : selected ? 'Run details' : 'Repository experiments'}</h1><span class="spacer"></span>
    ${selected || selectedGroup ? '<button data-action="overview">Experiment list</button>' : ''}${visibilitySelector()}<button data-action="refresh">Rescan</button></div>
    <p class="subtle">${esc(snapshot.root)} · ${scan.seconds}s scan · source facts and inference are labeled separately</p><span id="output-copy-status" class="note" role="status"></span>
    ${scan.artifacts.truncated ? '<p class="notice warn">Artifact index is a bounded sample. Use “Resample artifacts for this run” to prioritize a selected launcher. Missing matches do not establish missing outputs.</p>' : ''}`;
}

function overview() {
  const membersByGroup=new Map(snapshot.groups.map(group=>[group.id,overviewMembers(group)]));
  const groups = snapshot.groups.filter(group=>membersByGroup.get(group.id).length);
  groups.sort((a,b) => sortBy === 'size' ? b.command_count-a.command_count || a.label.localeCompare(b.label) :
    sortBy === 'modified' ? (modification(b.modified)-modification(a.modified)) || itemName('group',a).localeCompare(itemName('group',b)) :
    sortBy === 'name' ? itemName('group',a).localeCompare(itemName('group',b)) :
    sortBy === 'entry' ? (a.stages[0]?.entry || a.label).localeCompare(b.stages[0]?.entry || b.label) || a.folder.localeCompare(b.folder) :
    a.folder.localeCompare(b.folder) || a.label.localeCompare(b.label));
  const visibleRuns = new Set(groups.flatMap(group=>membersByGroup.get(group.id).map(run=>run.id)));
  const linked = snapshot.artifacts.filter(a => a.matches.some(m => m.status === 'linked')).length;
  return `${header()}<div class="cards">
    <div class="card"><strong>${snapshot.groups.length}</strong>Experiment families · ${snapshot.runs.length} source launchers</div>
    <div class="card"><strong>${snapshot.runs.reduce((n, r) => n+r.commands.length, 0)}</strong>Observed Python invocation sites</div>
    <div class="card"><strong>${snapshot.artifacts.length}</strong>Artifacts sampled · ${linked} with explicit provenance</div></div>
    <div class="notice">One experiment per Python entry file across the repository. Runfiles calling that file are grouped together across folders, environments and argument variations. A launcher calling several scripts appears under each relevant experiment. Missing entry source is retained and marked obsolete.</div>
    <div class="filters"><input id="search" aria-label="Search experiments" placeholder="Search names, descriptions, tags, scripts or datasets" value="${esc(search)}">
      <label>Order <select id="sort-by">${[['folder','Source folder'],['entry','Python entry point'],['name','Descriptive name'],['size','Most invocations'],['modified','Last modified (newest)']].map(([v,l])=>`<option value="${v}" ${sortBy === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label><input id="representatives" type="checkbox" ${onlyRepresentatives ? 'checked' : ''}> Representative launchers</label></div>
    ${organizationControls()}
    ${groups.some(group=>organizationModel.item(organization,'group',group.id).pinned) ? `<nav class="pinned-shortlist" aria-label="Pinned experiments"><strong>★ Pinned in this view</strong>${groups.filter(group=>organizationModel.item(organization,'group',group.id).pinned).map(group=>`<button class="secondary" data-group="${esc(group.id)}">${esc(itemName('group',group))}</button>`).join('')}</nav>` : ''}
    ${relatedOverview(groups)}<p class="subtle">${groups.length} experiments shown · ${visibleRuns.size} source launchers match the filter.</p>
    <div class="experiment-grid">${groups.map(g => {
      const members = membersByGroup.get(g.id);
      const related=relatedContext.matches.find(match=>match.groupId===g.id);
      return `<article class="experiment-card ${g.obsolete ? 'obsolete' : ''}${related ? ` related-experiment${related.basis==='possible' ? ' related-possible' : ''}` : ''}" draggable="true" data-org-drag-kind="group" data-org-drag-id="${esc(g.id)}"><div class="experiment-card-heading"><button class="link experiment-title" data-group="${esc(g.id)}">${esc(itemName('group',g))}</button>${g.obsolete ? badge('Obsolete · source unavailable','inferred') : ''}${related ? badge(related.basis==='fact' ? 'Related' : 'Possible relation',related.basis==='fact' ? 'related-badge' : 'related-badge possible') : ''}</div>
      ${experimentActions(g)}${relatedEvidence(related)}
      <p class="source-identity"><code>${esc(g.entry_path || g.label)}</code></p>${sortBy==='modified' ? `<p class="note">${esc(modifiedLabel(g.modified))}</p>` : ''}${behaviorView('group',g,true)}
      ${outputAccess(workflowModel.scopedRuns(g,members),true)}${launcherLinks(members,true)}${metadataView('group',g)}
      <details><summary>${members.length}/${g.members.length} launchers · ${g.command_count} invocation sites</summary><p class="subtle">${esc((g.folders || [g.folder]).join(' · '))}</p><p><span class="note">Varies:</span> ${esc([...new Set(g.stages.flatMap(s=>s.parameters.filter(p=>p.varies).map(p=>'--'+p.name)))].join(', ') || 'Constant arguments; custom preview available')}</p>${visibilityControls('group',g.id)}</details></article>`;
    }).join('')}</div>
      ${!groups.length ? '<p class="empty">No experiments match this filter. Choose Hidden, Archived, or All to find and restore other items.</p>' : ''}
      <p class="note">Obsolete pipelines start in Archived. Choose Archived or All to find them; Restore keeps a pipeline Active through rescans. Hide and Archive in Explorer save local view preferences. Files, outputs and scan evidence stay in place. Active families containing individually hidden/archived launchers appear in the corresponding view so those launchers can be restored.</p>${scanNotes()}`;
}

function scanNotes() {
  const scan = snapshot.scan;
  return `<details><summary>Scan bounds and extraction limitations</summary>
    <p>${esc(scan.safety)}</p><p>${esc(scan.artifacts.note)}</p>
    <p>${scan.artifacts.entries} artifact entries / ${scan.artifacts.directories} directories inspected; ${scan.artifacts.metadata_bytes} metadata bytes read.
      ${scan.artifacts.truncated ? badge('Artifact scan capped; results are partial', 'inferred') : badge('Within artifact scan caps')}</p>
    ${scan.artifacts.focus ? `<p>Artifact sampling prioritizes <code>${esc(scan.artifacts.focus)}</code>.</p>` : ''}
    ${notes([...scan.warnings, ...scan.discovery.warnings, ...scan.artifacts.warnings])}
    <p>Discovery excludes: ${esc(scan.discovery.excluded.join(', '))}. Source imports are followed by explicit module paths even when their names appear in that discovery exclusion list.</p>
    <pre>${esc(JSON.stringify(scan.limits, null, 2))}</pre></details>`;
}

function commandView(c, index, navigationOnly = false) {
  c = { ...c, ...(snapshot.traces?.[c.trace] || {}) };
  const args = Object.entries(c.arguments).map(([key, values]) => `<tr><td><code>--${esc(key)}</code></td><td><code>${esc(values.join(' ') || '(flag)')}</code><br>${badge(c.argument_evidence?.[key]?.status || 'candidate', c.argument_evidence?.[key]?.status === 'candidate' ? 'inferred' : 'fact')}${notes(c.argument_evidence?.[key]?.notes)}</td></tr>`).join('');
  return `<article class="launch"><h3>${navigationOnly ? 'Shared source' : 'Launch ' + (index + 1)}: ${esc(c.module ? 'python -m ' : 'python ')}${esc(c.entry)}</h3>
    ${badge('Observed launch syntax', 'fact')}${c.conditional ? badge('Conditional / repeated launch', 'inferred') : ''}
    <p>${source(c.source, 'Launcher source')} · ${source(c.entry_source, 'Python entry point')}</p>
    ${navigationOnly ? '' : `<details><summary>Command and resolved candidate arguments</summary><pre>${esc(c.raw)}</pre>
      <p>Interpreter: <code>${esc(c.interpreter)}</code> · working directory: <code>${esc(c.cwd)}</code></p>
      <table><thead><tr><th>Argument</th><th>Static value / candidate</th></tr></thead><tbody>${args}</tbody></table>
      ${notes(c.notes)}</details>`}
    <div class="pipeline">${c.steps.map(step => `<div class="step"><strong>${esc(step.title)}</strong><br>${badge('Inferred grouping', 'inferred')}<br><span class="subtle">${step.total_evidence} call-site clues</span></div>`).join('') || '<p class="subtle">No grouped operations found. Open the entry point or inspect call navigation below.</p>'}</div>
    ${c.steps.map(step => `<details><summary>${esc(step.title)} · source evidence</summary><p>${esc(step.description)}</p>
      <ul class="evidence">${step.evidence.map(call => `<li><code>${esc(call.name)}()</code> in <code>${esc(call.scope)}</code> · ${source(call.source)}
      ${call.target ? ' · '+source(call.target, 'Candidate project definition') : ' · <span class="subtle">target unresolved / external</span>'}</li>`).join('')}</ul>
      ${step.total_evidence > step.evidence.length ? `<p class="note">Showing ${step.evidence.length} of ${step.total_evidence} clues. All observed calls are below.</p>` : ''}</details>`).join('')}
    <details><summary>Project imports and call navigation (${c.code.calls?.length || 0} calls)</summary>
      <p>Modules with traversed call sites: ${esc((c.code.modules || []).join(', '))}</p>${notes(c.code.warnings)}
      <ul class="evidence">${(c.code.calls || []).map(call => `<li>Depth ${call.depth} · <code>${esc(call.name)}()</code> ${call.dispatch_candidate ? badge('Dictionary candidate', 'inferred') : ''} · ${source(call.source)}${call.target ? ' · '+source(call.target, 'Candidate definition') : ''}</li>`).join('')}</ul></details></article>`;
}

function artifactsView(run) {
  const folders = workflowModel.foldersFor([run]).filter(folder=>artifactKind !== 'log' &&
    (artifactKind !== 'linked' || folder.explicit_records > 0) &&
    (artifactKind !== 'possible' || folder.association === 'possible'));
  const logs = snapshot.artifacts.filter(a=>a.kind === 'log').map(a=>({...a,match:a.matches.find(m=>m.run === run.id)}))
    .filter(a=>a.match && artifactKind !== 'result' &&
      (artifactKind !== 'linked' || a.match.status === 'linked') && (artifactKind !== 'possible' || a.match.status === 'possible'));
  const pageSize = 50, pages = Math.max(1, Math.ceil(Math.max(folders.length,logs.length)/pageSize));
  artifactPage = Math.min(artifactPage, pages - 1);
  const folderBatch = folders.slice(artifactPage*pageSize,(artifactPage+1)*pageSize);
  const logBatch = logs.slice(artifactPage*pageSize,(artifactPage+1)*pageSize);
  const references = workflowModel.foldersFor([run],{referencesOnly:true});
  return `<h2>Logs and results</h2><p>Generated results are summarized by output folder. Counts cover sampled results only. Provenance in one contained record does not establish who produced the whole folder.</p>
    <p><button data-action="focus">Resample artifacts for this run</button> <span class="note">Prioritizes this run’s declared paths within the same limits.</span></p>
    <div class="filters"><label>Show <select id="artifact-kind">${[['all','Output folders and logs'],['linked','Folders containing explicit provenance / linked logs'],['possible','Possible matches'],['log','Logs'],['result','Output folders']].map(([v,l])=>`<option value="${v}" ${artifactKind === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    <span>${folders.length} folders · ${logs.length} log matches</span></div>
    ${artifactKind !== 'log' ? `<h3>Output folders</h3>${folderBatch.length ? `<table><thead><tr><th>Output folder / configured path</th><th>Association and evidence</th><th>Sampled results</th></tr></thead><tbody>
    ${folderBatch.map(folder=>`<tr><td class="artifact-path">${folderLink(folder)}<br><span class="subtle">${esc([...new Set(folder.declarations.map(d=>'--'+d.flag))].join(', ') || 'Folder inferred from sampled result locations')}</span></td><td>${badge(folder.association,folder.association === 'possible' ? 'inferred' : '')}<br>${esc(folder.reason)}</td><td>${folder.sampled_results}</td></tr>`).join('')}</tbody></table>` : '<p class="empty">No output folder was extracted or matched in this sample. This does not establish that the run has no outputs.</p>'}` : ''}
    ${artifactKind !== 'result' ? `<h3>Logs</h3>${logBatch.length ? `<table><thead><tr><th>Log</th><th>Association and evidence</th><th>Size</th></tr></thead><tbody>
    ${logBatch.map(a=>`<tr><td class="artifact-path">${source(a.source)}</td><td>${badge(a.match.status,a.match.status === 'possible' ? 'inferred' : 'fact')}<br>${esc(a.match.reason)}</td><td>${size(a.size)}</td></tr>`).join('')}</tbody></table>` : '<p class="subtle">No matching logs in this bounded sample.</p>'}` : ''}
    ${pages > 1 ? `<div class="toolbar"><button data-action="previous" ${artifactPage === 0 ? 'disabled' : ''}>Previous</button><span>Page ${artifactPage+1} / ${pages}</span><button data-action="next" ${artifactPage+1 === pages ? 'disabled' : ''}>Next</button></div>` : ''}
    ${references.length ? `<details><summary>Other artifact paths · role uncertain (${references.length})</summary><p>These arguments can identify inputs or reusable results, analysis or caches. They do not establish a generated-output destination.</p><ul>${references.map(folder=>`<li>${folderLink(folder)} · ${esc([...new Set(folder.declarations.map(d=>'--'+d.flag))].join(', '))}</li>`).join('')}</ul></details>` : ''}
    <details><summary>Other result folders with no launcher association (${snapshot.unassigned_result_folders?.length || 0})</summary><p>Sample only; no evidence ties these folders to this run.</p>
    <ul>${(snapshot.unassigned_result_folders || []).slice(0,30).map(folder=>`<li>${folderLink(folder)} · ${folder.sampled_results} sampled results</li>`).join('')}</ul></details>`;
}

const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const valueLabel = value => value === null ? 'Not specified (Python default unknown)' :
  !value.length ? 'Present (flag)' : value.length === 1 ? value[0] : JSON.stringify(value);
const quote = value => /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : "'" + value.replace(/'/g, "'\"'\"'") + "'";

function currentGroup() { return snapshot.groups.find(g => g.id === selectedGroup); }
function currentStage() { return currentGroup()?.stages[stageIndex]; }
function draftFor(group, index) {
  const key = `${group.id}:${index}`, stage = group.stages[index];
  if (!drafts[key]) {
    const preset = Math.max(0,stage.combinations.findIndex(combo=>combo.occurrences.some(visibleOccurrence)));
    const base = stage.combinations[preset];
    drafts[key] = { values: JSON.parse(JSON.stringify(base.values)), positionals: base.positionals.slice(),
      order: base.order.slice(), preset, custom: {}, errors: {}, page: 0 };
  }
  const draft = drafts[key];
  for (const p of stage.parameters) if (!(p.id in draft.values)) draft.values[p.id] = null;
  return draft;
}

function orderedParameters(stage, draft) {
  const known = new Set(stage.parameters.map(p=>p.id));
  return [...new Set([...draft.order, ...stage.parameters.map(p=>p.id)])].filter(id => known.has(id) && draft.values[id] !== null);
}

function preview(stage, draft) {
  const args = ['python', ...(stage.module ? ['-m'] : []), stage.entry, ...draft.positionals];
  for (const id of orderedParameters(stage, draft)) {
    const parameter = stage.parameters.find(p=>p.id === id);
    args.push('--'+parameter.name, ...draft.values[id]);
  }
  return args.map(quote).join(' ');
}

function matchingCombinations(stage, draft) {
  if (Object.keys(draft.errors).length) return [];
  return stage.combinations.filter(combo => stage.parameters.every(p => same(combo.values[p.id] ?? null, draft.values[p.id])) &&
    same(combo.positionals, draft.positionals) && same(combo.order, orderedParameters(stage, draft)));
}

function comboLabel(stage, combo) {
  const varying = stage.parameters.filter(p=>p.varies);
  return (varying.length ? varying : stage.parameters).map(p=>`--${p.name} ${valueLabel(combo.values[p.id] ?? null)}`).join(' · ').slice(0, 200);
}

function parameterFields(stage, draft) {
  return `<div class="parameter-grid">${stage.parameters.map((p,index)=>{
    const value = draft.values[p.id], custom = Object.hasOwn(draft.custom, p.id);
    return `<div class="parameter"><label for="param-${index}"><code>--${esc(p.name)}</code>${p.occurrence ? ' (occurrence '+(p.occurrence+1)+')' : ''} ${p.varies ? badge('Varies in source', 'fact') : ''}</label>
      <select id="param-${index}" data-param="${index}">
        <option value="omit" ${!custom && value === null ? 'selected' : ''}>Not specified (Python default unknown)</option>
        ${p.options.map((option,i)=>option === null ? '' : `<option value="${i}" ${!custom && same(value,option) ? 'selected' : ''}>${esc(valueLabel(option))}</option>`).join('')}
        <option value="custom" ${custom ? 'selected' : ''}>Custom value…</option></select>
      ${custom ? `<input id="custom-${index}" data-custom-param="${index}" aria-label="Custom --${esc(p.name)}" value="${esc(draft.custom[p.id])}"><span class="note">One value as text, or a JSON array for several values.</span>` : ''}
      ${draft.errors[p.id] ? `<p class="inferred">${esc(draft.errors[p.id])}</p>` : ''}
      ${p.candidate ? '<span class="note">Some source values depend on unresolved/default/conditional shell expansion.</span>' : ''}</div>`;
  }).join('')}</div>`;
}

function clearAuthorPlan() {
  if (authorPlan && snapshot) host.postMessage({type:'authorDiscard',root:snapshot.root,id:authorPlan.id});
  authorPlan = null; authorStatus = ''; authorBusy = false; authorRequest++;
}

function authorContext(group, reference) {
  const key = `${group.id}:${stageIndex}`, stage = group.stages[stageIndex];
  const members = visibilityModel.memberIds(group,runById,visibility);
  const refs = stage.combinations.flatMap(combo=>combo.occurrences).filter(ref=>{
    const run = runById.get(ref.run), command = run?.commands[ref.command];
    return members.includes(ref.run) && command && !command.delegated && command.source?.path === run.path;
  });
  if (!refs.length) return null;
  if (!authorInputs[key]) authorInputs[key] = {mode:'parameters',commandText:''};
  const options = authorInputs[key];
  if (!refs.some(ref=>ref.run === options.runId)) options.runId = refs.some(ref=>ref.run === reference?.run) ? reference.run : refs[0].run;
  const commands = refs.filter(ref=>ref.run === options.runId).filter((ref,index,all)=>all.findIndex(other=>other.command === ref.command) === index);
  if (!commands.some(ref=>ref.command === options.commandIndex)) options.commandIndex = commands.some(ref=>ref.command === reference?.command) ? reference.command : commands[0].command;
  return {options,commands,run:runById.get(options.runId),runs:[...new Set(refs.map(ref=>ref.run))].map(id=>runById.get(id))};
}

function authoringView(group, stage, draft, reference) {
  const context = authorContext(group,reference);
  if (!context) return '<p class="note">Shell generation needs an original launcher containing this Python invocation. Delegated wrapper calls are available for exploration; open a view containing the delegated launcher to use it as a template.</p>';
  const {options,commands,run,runs} = context;
  const invalid = options.mode === 'command' ? !options.commandText.trim() : Object.keys(draft.errors).length > 0;
  return `<section class="launcher-authoring"><h2>Create or modify a Slurm launcher</h2>
    <p>Generate a complete shell file from an original launcher. Replace one selected invocation; keep its Slurm settings, environment setup and other commands.</p>
    <div class="parameter-grid"><label>Template launcher<select id="author-template">${runs.map(item=>`<option value="${esc(item.id)}" ${item.id === options.runId ? 'selected' : ''}>${esc(item.path)}</option>`).join('')}</select></label>
    <label>Invocation to replace<select id="author-command-index">${commands.map(ref=>{const command=run.commands[ref.command];return `<option value="${ref.command}" ${ref.command === options.commandIndex ? 'selected' : ''}>Line ${command.source.line}: ${esc(command.raw.slice(0,160))}</option>`;}).join('')}</select></label>
    <label>Command source<select id="author-mode"><option value="parameters" ${options.mode === 'parameters' ? 'selected' : ''}>Current parameter controls</option><option value="command" ${options.mode === 'command' ? 'selected' : ''}>Paste a Python / srun command</option></select></label></div>
    ${options.mode === 'command' ? `<label for="author-command-text">Command for <code>${esc(stage.entry)}</code></label><textarea id="author-command-text" rows="4" spellcheck="false" placeholder="python ${stage.module ? '-m ' : ''}${esc(stage.entry)} --dataset …">${esc(options.commandText)}</textarea><p class="note">Use a single literal command for this entry point. The template's Python interpreter and srun settings are preserved. Shell operators and dynamic expressions require editing the shell file directly.</p>` : ''}
    <button data-action="author-prepare" ${invalid || authorBusy ? 'disabled' : ''}>${authorBusy ? 'Generating…' : 'Generate complete .sh preview'}</button>
    <p class="note">Generation opens a draft without changing experiment files. SBATCH job names, log paths and the remaining invocations are copied from the template; review them before saving. No job is submitted.</p>
    ${authorStatus ? `<p class="notice" role="status">${esc(authorStatus)}</p>` : ''}
    ${authorPlan ? `<details open><summary>Complete .sh preview · ${esc(authorPlan.runId)}</summary><pre class="launcher-preview">${esc(authorPlan.text)}</pre></details>${notes(authorPlan.warnings)}<div class="toolbar"><button data-action="author-save-new">Save as new .sh…</button><button class="secondary" data-action="author-diff">Review changes to existing launcher</button><button class="secondary" data-action="author-apply" ${authorPlan.reviewed ? '' : 'disabled'}>Apply to existing launcher</button></div><p class="note">Applying updates ${esc(authorPlan.runId)} after a full-file diff. Saving as new keeps that source launcher in place.</p>` : ''}</section>`;
}

function groupDetail() {
  const group = currentGroup();
  if (!group) { selectedGroup = null; return overview(); }
  stageIndex = Math.min(stageIndex, Math.max(0,group.stages.length-1));
  const stage = group.stages[stageIndex];
  const members = visibilityModel.memberIds(group,runById,visibility).map(id=>runById.get(id));
  const memberList = `<details class="detail-section" data-detail-section="launchers"><summary>Original source launchers (${members.length}/${group.members.length} in this view)</summary><div class="detail-section-content"><p>Each launcher keeps its own resources, logs and result evidence. Switch View to Hidden, Archived, or All to restore other launchers.</p>${collectionDropzones()}${organizationStatus ? `<p class="note" role="status">${esc(organizationStatus)}</p>` : ''}
    <table><thead><tr><th>Launcher / organization</th><th>Resources from source</th><th>This script / all invocations</th></tr></thead><tbody>${members.map(r=>`<tr draggable="true" data-org-drag-kind="run" data-org-drag-id="${esc(r.id)}"><td><button class="link" data-run="${esc(r.id)}">${esc(itemName('run',r))}</button><br><code>${esc(r.path)}</code><br>${source(r.source,'Open shell source')}${visibilityControls('run',r.id)}</td><td>${esc(r.job['cpus-per-task']?.value || '?')} CPUs/task · ${esc(r.job.gres?.value || r.job.gpus?.value || 'GPU unspecified')} · ${esc(r.job.time?.value || 'time unspecified')}</td><td>${group.occurrences ? group.occurrences.filter(ref=>ref.run === r.id).length : r.commands.length} / ${r.commands.length}</td></tr>`).join('')}</tbody></table></div></details>`;
  const organizationSection=detailSection('organization','Organization and grouping',`${metadataView('group',group)}${visibilityControls('group',group.id)}<p class="note">Organization applies to this script group. A launcher shared with other scripts stays available in their groups. Individual launcher preferences apply across groups.</p><div class="cards"><div class="card"><strong>${group.members.length}</strong>Original Slurm launchers</div><div class="card"><strong>${group.command_count}</strong>Invocations of this script</div><div class="card"><strong>${group.stages.length}</strong>Invocation forms</div></div><details><summary>Why these launchers are grouped</summary><p>${esc(group.basis)}</p>${notes(group.warnings)}</details>`,{open:false});
  const intro = `${header()}<h2>${esc(itemName('group',group))}</h2>${experimentActions(group)}<p class="source-identity"><code>${esc(group.entry_path || group.label)}</code></p>${detailSectionControls()}${obsoleteNotice(group)}${detailSection('description','What this script does',behaviorView('group',group))}${detailSection('outputs','Generated outputs',outputAccess(workflowModel.scopedRuns(group,members)),{replaceHeading:true})}${detailSection('links','Launchers and logs',launcherLinks(members),{replaceHeading:true})}${organizationSection}`;
  if (!stage) return intro + '<p class="notice">No resolved Python invocation to parameterize. Inspect the original launcher or delegated shell script below.</p>' + memberList + scanNotes();
  const draft = draftFor(group, stageIndex), combinations = matchingCombinations(stage, draft);
  const allOccurrences = combinations.flatMap(combo=>combo.occurrences);
  const occurrences = allOccurrences.filter(visibleOccurrence);
  const presets = stage.combinations.map((combo,index)=>({combo,index})).filter(({combo})=>combo.occurrences.some(visibleOccurrence));
  const pageSize = 30, pages = Math.max(1,Math.ceil(occurrences.length/pageSize));
  draft.page = Math.max(0,Math.min(draft.page,pages-1));
  const batch = occurrences.slice(draft.page*pageSize,(draft.page+1)*pageSize);
  const reference = occurrences[0] || allOccurrences[0] || stage.combinations[0].occurrences[0];
  const referenceCommand = runById.get(reference.run).commands[reference.command];
  const parameterContent=`<div class="notice">Edit parameters to explore one Python invocation. Preview changes stay in this view until you explicitly save or apply a generated launcher. Known presets contain combinations actually found in source.</div>
    <p><code>${esc(stage.entry)}</code></p>
    <label for="preset">Start from an observed combination (${presets.length}/${stage.combinations.length} in this view)</label>
    <div class="filters"><select id="preset"><option value="" ${!presets.some(p=>p.index === draft.preset) ? 'selected' : ''}>Edited parameters / preset outside this view</option>${presets.map(({combo,index})=>`<option value="${index}" ${draft.preset === index ? 'selected' : ''}>${esc(comboLabel(stage,combo))} · ${combo.occurrences.filter(visibleOccurrence).length} source occurrences in view</option>`).join('')}</select><button data-action="reset-parameters">Reset parameters</button></div>
    <p class="note">Presets and source lists respect View. Parameter value choices still describe all scanned source; hiding an item does not erase its values or change an existing draft.</p>
    ${parameterFields(stage,draft)}
    ${draft.positionals.length ? `<p class="note">Positional arguments from this preset: <code>${esc(JSON.stringify(draft.positionals))}</code>. Choose another observed preset to change these.</p>` : ''}
    <h3>Python arguments preview ${badge(allOccurrences.length ? 'Observed combination' : 'Custom combination', allOccurrences.length ? 'fact' : 'inferred')}</h3>
    <pre id="parameter-preview">${Object.keys(draft.errors).length ? 'Fix the invalid parameter value to preview the command.' : esc(preview(stage,draft))}</pre>
    <p class="note">Uses a generic Python command with literal static values. Python environment, Slurm settings and shell setup remain defined in the original launchers. No preview is executed.</p>`;
  const matchingContent=`${allOccurrences.length > occurrences.length ? `<p class="notice">${allOccurrences.length-occurrences.length} observed source invocation(s) are outside the current visibility view. Change View or restore the experiment/launcher to list them.</p>` : ''}
    ${occurrences.length ? `<p>These argument combinations and their order occur in the source. Open an original launcher for its logs and results; an observed source invocation does not prove it ran.</p>
    <table><thead><tr><th>Original launcher / evidence</th><th>Logs and results</th></tr></thead><tbody>${batch.map(ref=>{
      const run = runById.get(ref.run), command = run.commands[ref.command];
      const folders=workflowModel.foldersFor(workflowModel.scopedRuns(group,[run]));
      return `<tr><td>${source(command.source)}<br>${esc(run.job['job-name']?.value || '')}${visibilityControls('run',run.id)}</td><td><button class="link" data-run="${esc(run.id)}">Inspect original run and artifact evidence</button><br>${folders.slice(0,3).map(folderLink).join('<br>') || '<span class="note">No existing generated-output folder verified</span>'}${folders.length > 3 ? `<br><span class="note">${folders.length} folders in original run details</span>` : ''}</td></tr>`;
    }).join('')}</tbody></table>${pages > 1 ? `<div class="toolbar"><button data-action="group-previous" ${draft.page === 0 ? 'disabled' : ''}>Previous</button><span>Page ${draft.page+1} / ${pages}</span><button data-action="group-next" ${draft.page+1 === pages ? 'disabled' : ''}>Next</button></div>` : ''}` :
      allOccurrences.length ? '<p class="note">No matching source invocations in the selected visibility view.</p>' : '<p class="notice warn">Custom combination — no matching observed invocation. No resources, logs or results are assigned to this draft.</p>'}`;
  const invocationForm=group.stages.length > 1 ? detailSection('invocation-form','Python invocation form',`<label>Invocation form <select id="group-stage">${group.stages.map((s,i)=>`<option value="${i}" ${i === stageIndex ? 'selected' : ''}>${esc(s.module ? 'python -m ' : 'python ')}${esc(s.entry)}</option>`).join('')}</select></label><p class="note">These forms call the same Python file. Parameters and shell authoring use the selected form; the list does not establish pipeline order.</p>`,{open:false}) : '';
  return intro + invocationForm + coverageView(group,members) + detailSection('workflow','Explore the experiment',workflowView(group,members),{replaceHeading:true}) + comparisonView(group)
    + detailSection('parameters','Parameters',parameterContent)
    + detailSection('authoring','Create or modify a Slurm launcher',authoringView(group,stage,draft,reference),{open:false,replaceHeading:true})
    + detailSection('matching',`Matching source invocations (${occurrences.length})`,matchingContent,{open:false}) + memberList
    + detailSection('source','Shared code navigation',`<p class="note">Reference source from ${esc(reference.run)}. These inferred call-site groups are independent of parameter edits; Python branches are not evaluated. They do not establish the conceptual experiment pipeline or runtime order.</p>${outputDeclarations(workflowModel.scopedRuns(group,members))}${commandView(referenceCommand,stageIndex,true)}`,{open:false}) + scanNotes();
}

function detail() {
  const run = snapshot.runs.find(r => r.id === selected);
  if (!run) { selected = null; return overview(); }
  const groups = visibilityModel.memberships(run).map(id=>snapshot.groups.find(group=>group.id === id)).filter(Boolean);
  const organizationSection=detailSection('organization','Organization and visibility',`${metadataView('run',run,runGroupId)}<p><span class="collection-chip" draggable="true" data-org-drag-kind="run" data-org-drag-id="${esc(run.id)}">Drag this run onto a collection below</span></p>${collectionDropzones()}${organizationStatus ? `<p class="note" role="status">${esc(organizationStatus)}</p>` : ''}${visibilityControls('run',run.id)}`,{open:false});
  const slurmSection=detailSection('slurm','Slurm settings',`${badge('Extracted facts','fact')}<table><tbody>${Object.entries(run.job).map(([key,val])=>`<tr><td><code>${esc(key)}</code></td><td>${esc(val.value)}<br>${source(val.source)}</td></tr>`).join('')}</tbody></table>`,{open:false});
  const pathsSection=detailSection('paths','Paths and datasets',`<p><strong>Launch dataset values / candidates</strong><br>${esc([...new Set(run.commands.flatMap(c=>c.datasets))].join(', ') || 'None extracted')}<br><span class="note">See each launch’s argument evidence for expansion assumptions.</span></p>
      <p class="note">Existing generated-output folders and their declaring source are shown in the folder cards above.</p>
      ${outputDeclarations([run])}
      <p><strong>Log templates</strong></p>${run.logs.map(l=>`<p><code>${esc(l.value)}</code><br><span class="note">${esc(l.basis)}</span> · ${source(l.source)}</p>`).join('')}
      <p class="note">${esc(run.working_directory_note)}. SBATCH values are literal; shell variables do not expand there.</p>`,{open:false});
  return `${header()}${groups.length ? `<p>Script groups: ${groups.map(group=>`<button class="link" data-group="${esc(group.id)}">${esc(itemName('group',group))}</button>`).join(' · ')}</p>` : ''}<h2>${esc(itemName('run',run))}</h2><p class="source-identity"><code>${esc(run.path)}</code></p>${detailSectionControls()}${obsoleteNotice({obsolete:groups.some(group=>group.obsolete)})}<p>${source(run.source)} ${run.representative ? badge('Representative launcher') : ''}</p>${detailSection('description','What this script does',behaviorView('run',run,false,runGroupId))}${detailSection('outputs','Generated outputs',outputAccess([run]),{replaceHeading:true})}${detailSection('links','Launchers and logs',launcherLinks([run]),{replaceHeading:true})}${organizationSection}
    ${slurmSection}${pathsSection}
    <details class="detail-section" data-detail-section="shell"><summary>Shell extraction caveats and variable definitions</summary><div class="detail-section-content">${notes(run.warnings)}
      ${run.wrappers.map(w=>`<p>Shell wrapper: ${source(w.source)} ${w.target ? ' · '+source(w.target, 'Open delegated launcher') : ''}</p><pre>${esc(w.command)}</pre>`).join('')}
      <table><thead><tr><th>Variable</th><th>Value / candidate</th><th>Evidence</th></tr></thead><tbody>
      ${run.variables.map(v=>`<tr><td><code>${esc(v.name)}${v.array ? '[]' : ''}</code></td><td><code>${esc(v.values.join(' | '))}</code>${notes(v.notes)}</td><td>${source(v.source)}</td></tr>`).join('')}</tbody></table></div></details>
    ${detailSection('pipeline','Pipeline overview and source details',`<div class="notice warn">Pipeline cards are inferred groups of static call-site clues. All reachable branches may appear, including operations excluded by this launch’s stage argument. Their order does not establish runtime order or the conceptual experiment pipeline.</div>${run.commands.map((c,i)=>commandView(c,i)).join('') || '<p class="empty">Python launch unresolved. Open the wrapper source above to continue.</p>'}`,{open:false})}
    ${detailSection('artifacts','Logs and results evidence',artifactsView(run),{open:false,replaceHeading:true})}${scanNotes()}`;
}

function render() {
  if (!snapshot) return;
  finishWorkflowGesture();
  sourceLocations = [];
  folderLocations = [];
  pathLocations = [];
  coverageReferences = []; coverageModels.clear();
  workflowNodes = [];
  app.innerHTML = rememberDisclosures(selected ? detail() : selectedGroup ? groupDetail() : overview());
  saveWebviewState();
}

function navigate(runId, groupId, contextGroupId) {
  clearAuthorPlan();
  const context = contextGroupId || selectedGroup;
  selected = runId || null;
  selectedGroup = groupId || null;
  runGroupId = selected && visibilityModel.memberships(runById.get(selected) || {}).includes(context) ? context : null;
  stageIndex = 0; artifactPage = 0;
  workflowSelection = 'entry'; workflowViewport = {zoom:1,x:0,y:0};
  host.postMessage({type:'selection',runId:selected,groupId:selectedGroup,runGroupId});
  render(); window.scrollTo(0,0);
}

function workflowSvg(target) {
  const svg = target?.closest?.('#workflow-svg');
  return svg?.id === 'workflow-svg' ? svg : null;
}

function updateWorkflowViewport() {
  workflowViewport = canvasModel.constrain(workflowViewport,workflowBounds);
  document.getElementById('workflow-svg')?.setAttribute?.('viewBox',canvasModel.viewBox(workflowViewport,workflowBounds));
  const label = document.getElementById('workflow-zoom');
  if (label) label.textContent = `${Math.round(workflowViewport.zoom*100)}%`;
}

function finishWorkflowGesture(event) {
  const gesture = workflowGesture;
  if (!gesture || (event && event.pointerId !== gesture.pointerId)) return;
  workflowGesture = null;
  gesture.svg.classList?.remove('dragging');
  if (gesture.capture.hasPointerCapture?.(gesture.pointerId)) gesture.capture.releasePointerCapture?.(gesture.pointerId);
  if (gesture.moved) workflowSuppressClick = true;
}

app.addEventListener('pointerdown', event => {
  const svg = workflowSvg(event.target);
  if (!svg || event.button !== 0 || event.isPrimary === false || !svg.getBoundingClientRect) return;
  finishWorkflowGesture();
  workflowSuppressClick = false;
  // Capture on the block itself when pressed: browsers can retarget the later
  // click to the capture owner. Capturing only on SVG would lose block clicks.
  const block = event.target.closest('[data-workflow-node]');
  const capture = block?.setPointerCapture ? block : svg;
  workflowGesture = {svg,capture,pointerId:event.pointerId,x:event.clientX,y:event.clientY,viewport:{...workflowViewport},rect:svg.getBoundingClientRect(),moved:false};
  capture.setPointerCapture?.(event.pointerId);
  event.preventDefault();
});
app.addEventListener('pointermove', event => {
  const gesture = workflowGesture;
  if (!gesture || event.pointerId !== gesture.pointerId) return;
  const dx = event.clientX-gesture.x, dy = event.clientY-gesture.y;
  if (!gesture.moved && Math.hypot(dx,dy) < 4) return;
  gesture.moved = true;
  gesture.svg.classList?.add('dragging');
  workflowViewport = canvasModel.pan(gesture.viewport,workflowBounds,gesture.rect,dx,dy);
  updateWorkflowViewport();
  event.preventDefault();
});
app.addEventListener('pointerup', finishWorkflowGesture);
app.addEventListener('pointercancel', finishWorkflowGesture);
app.addEventListener('lostpointercapture', finishWorkflowGesture);
app.addEventListener('wheel', event => {
  const svg = workflowSvg(event.target);
  if (!svg || !svg.getBoundingClientRect) return;
  finishWorkflowGesture();
  const rect = svg.getBoundingClientRect();
  const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1);
  workflowViewport = canvasModel.zoomAt(workflowViewport,workflowBounds,rect,event.clientX,event.clientY,Math.exp(-Math.max(-600,Math.min(600,delta))*.0015));
  updateWorkflowViewport();
  event.preventDefault();
}, {passive:false});

app.addEventListener('click', event => {
  if (workflowSuppressClick && workflowSvg(event.target)) { workflowSuppressClick = false; event.preventDefault(); return; }
  workflowSuppressClick = false;
  const node = event.target.closest('[data-workflow-node]');
  if (node?.dataset.workflowNode && workflowNodes.some(item=>item.id === node.dataset.workflowNode)) {
    workflowSelection = node.dataset.workflowNode; render(); return;
  }
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.action==='expand-sections' || button.dataset.action==='collapse-sections') {
    const open=button.dataset.action==='expand-sections';
    const context=disclosureContext();
    if (context) { disclosureState.set(context,new Map()); setDisclosure('*',open); }
    render(); document.getElementById(open ? 'detail-expand-all' : 'detail-collapse-all')?.focus?.({preventScroll:true});
    return;
  }
  if (organizationClick(button.dataset)) return;
  if (button.dataset.copyPath!==undefined) {
    const value=pathLocations[Number(button.dataset.copyPath)];
    if (typeof value==='string') { pendingCopy={button,path:value}; host.postMessage({type:'copyLaunchPath',root:snapshot.root,path:value}); }
    return;
  }
  if (button.dataset.revealFile!==undefined) {
    const value=pathLocations[Number(button.dataset.revealFile)];
    if (typeof value==='string') host.postMessage({type:'revealFile',root:snapshot.root,path:value});
    return;
  }
  if (button.dataset.coverageRow!==undefined && button.dataset.coverageColumn!==undefined) {
    const group=currentGroup(),model=coverageModels.get(group?.id);
    const row=Number(button.dataset.coverageRow),column=Number(button.dataset.coverageColumn);
    if (model && Number.isInteger(row) && Number.isInteger(column) && model.rows[row] && model.columns[column]) {
      coverageSelection[group.id]={row:model.rows[row].key,column:model.columns[column].key,page:0};
      openCoverage.add(group.id); setDisclosure('coverage',true); render();
    }
    return;
  }
  if (button.dataset.coverageUse!==undefined) { useCoverageReference(coverageReferences[Number(button.dataset.coverageUse)]); return; }
  if (button.dataset.coveragePage!==undefined) {
    const group=currentGroup(),selection=coverageSelection[group?.id];
    if (selection && ['-1','1'].includes(button.dataset.coveragePage)) { selection.page+=Number(button.dataset.coveragePage); render(); }
    return;
  }
  if (button.dataset.copyFolder !== undefined) {
    const folder=folderLocations[Number(button.dataset.copyFolder)];
    if (folder) { const path=folder.copy_path || folder.display || folder.path; pendingCopy={button,path}; host.postMessage({type:'copyFolder',root:snapshot.root,path}); }
    return;
  }
  if (button.dataset.source !== undefined) {
    const loc = sourceLocations[Number(button.dataset.source)];
    if (loc) host.postMessage({ type: 'open', ...loc });
  }
  if (button.dataset.folder !== undefined) {
    const folder = folderLocations[Number(button.dataset.folder)];
    if (folder) host.postMessage({type:'revealFolder',root:snapshot.root,path:folder.path});
  }
  if (button.dataset.visibilityKind) host.postMessage({type:'visibility',root:snapshot.root,kind:button.dataset.visibilityKind,id:button.dataset.visibilityId,status:button.dataset.visibilityStatus,groupId:button.dataset.visibilityGroup});
  if (button.dataset.run) navigate(button.dataset.run,null);
  if (button.dataset.group) navigate(null,button.dataset.group);
  if (button.dataset.action === 'overview') navigate(null,null);
  if (button.dataset.action === 'refresh') host.postMessage({ type: 'refresh' });
  if (button.dataset.action === 'focus') host.postMessage({ type: 'focus', runId: selected });
  if (button.dataset.action === 'previous') { artifactPage--; render(); }
  if (button.dataset.action === 'next') { artifactPage++; render(); }
  if (button.dataset.action === 'reset-parameters') { clearAuthorPlan(); delete drafts[`${selectedGroup}:${stageIndex}`]; render(); }
  if (button.dataset.action === 'group-previous') { draftFor(currentGroup(),stageIndex).page--; render(); }
  if (button.dataset.action === 'group-next') { draftFor(currentGroup(),stageIndex).page++; render(); }
  if (button.dataset.action === 'author-prepare') {
    const group = currentGroup(), stage = currentStage(), context = authorContext(group);
    if (!context) return;
    const draft = draftFor(group,stageIndex), options = context.options;
    if (options.mode === 'parameters' && Object.keys(draft.errors).length) return;
    clearAuthorPlan(); authorBusy = true;
    host.postMessage({type:'authorPrepare',root:snapshot.root,groupId:group.id,stageIndex,runId:options.runId,commandIndex:options.commandIndex,requestId:authorRequest,
      ...(options.mode === 'command' ? {commandText:options.commandText} : {draft:{values:draft.values,order:orderedParameters(stage,draft),positionals:draft.positionals}})});
    render();
  }
  if (authorPlan && ['author-save-new','author-diff','author-apply'].includes(button.dataset.action)) {
    const type = {'author-save-new':'authorSaveNew','author-diff':'authorDiff','author-apply':'authorApply'}[button.dataset.action];
    if (type !== 'authorApply' || authorPlan.reviewed) host.postMessage({type,root:snapshot.root,id:authorPlan.id});
  }
  if (button.dataset.action?.startsWith('graph-')) {
    const action = button.dataset.action;
    finishWorkflowGesture();
    if (action === 'graph-in' || action === 'graph-out') {
      const svg = document.getElementById('workflow-svg');
      const rect = svg?.getBoundingClientRect?.() || {left:0,top:0,width:workflowBounds.width,height:workflowBounds.height};
      workflowViewport = canvasModel.zoomAt(workflowViewport,workflowBounds,rect,rect.left+rect.width/2,rect.top+rect.height/2,action === 'graph-in' ? 1.25 : 1/1.25);
    }
    if (action === 'graph-left') workflowViewport.x -= 120/workflowViewport.zoom;
    if (action === 'graph-right') workflowViewport.x += 120/workflowViewport.zoom;
    if (action === 'graph-up') workflowViewport.y -= 90/workflowViewport.zoom;
    if (action === 'graph-down') workflowViewport.y += 90/workflowViewport.zoom;
    if (action === 'graph-fit') workflowViewport = {zoom:1,x:0,y:0};
    updateWorkflowViewport();
  }
});
app.addEventListener('keydown', event => {
  const node = event.target.closest('[data-workflow-node]');
  if (node?.dataset.workflowNode && ['Enter',' '].includes(event.key) && workflowNodes.some(item=>item.id === node.dataset.workflowNode)) {
    event.preventDefault(); workflowSelection = node.dataset.workflowNode; render();
    document.getElementById('workflow-node-'+workflowSelection)?.focus();
  }
});
app.addEventListener('input', event => {
  if (event.target.dataset?.metaField && metadataEditor) {
    if (metadataSaving(metadataEditor.kind+':'+metadataEditor.id)) return;
    const draft=metadataDrafts[metadataEditor.kind+':'+metadataEditor.id];
    draft[event.target.dataset.metaField]=event.target.value;
    if (event.target.dataset.metaField==='description') draft.useSuggested=false;
  }
  if (event.target.dataset?.collectionEdit) collectionEdits[event.target.dataset.collectionEdit]=event.target.value;
  if (event.target.id==='collection-name') collectionName=event.target.value;
  if (event.target.id==='saved-view-name') savedViewName=event.target.value;
  if (event.target.id === 'search') {
    savedViewId='';
    const cursor = event.target.selectionStart;
    search = event.target.value; render();
    const input = document.getElementById('search'); input.focus(); input.setSelectionRange(cursor, cursor);
  }
  if (event.target.id === 'author-command-text') {
    const context = authorContext(currentGroup());
    if (context) {
      clearAuthorPlan(); context.options.commandText = event.target.value;
      const cursor = event.target.selectionStart; render();
      const input = document.getElementById('author-command-text'); input.focus(); input.setSelectionRange(cursor,cursor);
    }
  }
  if (event.target.dataset?.customParam !== undefined) {
    clearAuthorPlan();
    const index = Number(event.target.dataset.customParam), stage = currentStage(), draft = draftFor(currentGroup(),stageIndex), parameter = stage.parameters[index];
    const text = event.target.value, cursor = event.target.selectionStart;
    draft.custom[parameter.id] = text;
    draft.preset = null; draft.page = 0;
    try {
      const values = text.startsWith('[') ? JSON.parse(text) : [text];
      if (!Array.isArray(values) || !values.every(value=>typeof value === 'string')) throw new Error('Use text or a JSON array of strings.');
      draft.values[parameter.id] = values;
      delete draft.errors[parameter.id];
    } catch (_) { draft.errors[parameter.id] = 'Use text or a valid JSON array of strings.'; }
    render();
    const input = document.getElementById(`custom-${index}`); input.focus(); input.setSelectionRange(cursor,cursor);
  }
});
app.addEventListener('change', event => {
  if (event.target.dataset?.metaCollection && metadataEditor) {
    if (metadataSaving(metadataEditor.kind+':'+metadataEditor.id)) return;
    const draft=metadataDrafts[metadataEditor.kind+':'+metadataEditor.id], id=event.target.dataset.metaCollection;
    draft.collectionIds=event.target.checked ? [...new Set([...draft.collectionIds,id])] : draft.collectionIds.filter(value=>value!==id);
  }
  if (event.target.dataset?.compareSide !== undefined) {
    const group=currentGroup();
    if (group) { const choices=comparisonChoices[group.id] || (comparisonChoices[group.id]=[0,1]); choices[Number(event.target.dataset.compareSide)]=Math.max(0,Number(event.target.value)||0); openComparisons.add(group.id); setDisclosure('comparison',true); render(); }
  }
  if (['row','column'].includes(event.target.dataset?.coverageAxis)) {
    const group=currentGroup();
    if (group) {
      const model=coverageModels.get(group.id);
      coverageChoices[group.id]={rowKey:model?.rowKey,columnKey:model?.columnKey,...coverageChoices[group.id],[event.target.dataset.coverageAxis+'Key']:event.target.value};
      delete coverageSelection[group.id]; openCoverage.add(group.id); setDisclosure('coverage',true); render();
    }
  }
  if (event.target.id==='collection-filter') { collectionFilter=event.target.value; savedViewId=''; render(); }
  if (event.target.id==='tag-filter') { tagFilter=event.target.value; savedViewId=''; render(); }
  if (event.target.id==='saved-view') {
    const view=organization.savedViews.find(candidate=>candidate.id===event.target.value);
    savedViewId=view?.id || '';
    if (view) {
      search=view.query; collectionFilter=view.collectionId; tagFilter=view.tag; sortBy=view.sortBy;
      onlyRepresentatives=view.onlyRepresentatives; savedViewName=view.name;
      if (view.visibilityFilter!==visibility.filter) host.postMessage({type:'visibilityFilter',root:snapshot.root,filter:view.visibilityFilter});
    }
    render();
  }
  if (event.target.id === 'visibility-filter') { savedViewId=''; host.postMessage({type:'visibilityFilter',root:snapshot.root,filter:event.target.value}); }
  if (event.target.id === 'representatives') { savedViewId=''; onlyRepresentatives = event.target.checked; render(); }
  if (event.target.id === 'artifact-kind') { artifactKind = event.target.value; artifactPage = 0; render(); }
  if (event.target.id === 'sort-by') { savedViewId=''; sortBy = event.target.value; render(); }
  if (['author-template','author-command-index','author-mode'].includes(event.target.id)) {
    const context = authorContext(currentGroup());
    if (context) {
      clearAuthorPlan();
      if (event.target.id === 'author-template') { context.options.runId = event.target.value; context.options.commandIndex = null; }
      if (event.target.id === 'author-command-index') context.options.commandIndex = Number(event.target.value);
      if (event.target.id === 'author-mode') context.options.mode = event.target.value === 'command' ? 'command' : 'parameters';
      render();
    }
  }
  if (event.target.id === 'group-stage') { clearAuthorPlan(); stageIndex = Number(event.target.value); workflowSelection = 'entry'; workflowViewport = {zoom:1,x:0,y:0}; render(); }
  if (event.target.id === 'preset' && event.target.value !== '') {
    clearAuthorPlan();
    const group = currentGroup(), stage = currentStage(), combo = stage.combinations[Number(event.target.value)];
    drafts[`${group.id}:${stageIndex}`] = { values: JSON.parse(JSON.stringify(combo.values)), positionals: combo.positionals.slice(),
      order: combo.order.slice(), preset: Number(event.target.value), custom: {}, errors: {}, page: 0 };
    render();
  }
  if (event.target.dataset?.param !== undefined) {
    clearAuthorPlan();
    const stage = currentStage(), draft = draftFor(currentGroup(),stageIndex), p = stage.parameters[Number(event.target.dataset.param)];
    draft.preset = null; draft.page = 0; delete draft.errors[p.id];
    if (event.target.value === 'custom') {
      draft.custom[p.id] = draft.values[p.id]?.length === 1 ? draft.values[p.id][0] : JSON.stringify(draft.values[p.id] || []);
      if (draft.values[p.id] === null) draft.values[p.id] = [];
    } else {
      delete draft.custom[p.id];
      draft.values[p.id] = event.target.value === 'omit' ? null : p.options[Number(event.target.value)].slice();
    }
    render();
  }
});
app.addEventListener('toggle', event => {
  if (typeof app.contains==='function' && !app.contains(event.target)) return;
  const key=event.target.dataset?.disclosureKey;
  if (key && event.target.dataset.disclosureContext===disclosureContext() && renderedDisclosures.includes(key) &&
      renderedDisclosureOpen.get(key)!==event.target.open) {
    renderedDisclosureOpen.set(key,event.target.open);
    setDisclosure(key,event.target.open); saveWebviewState();
  }
  const id=event.target.dataset?.compareGroup;
  if (id) { if (event.target.open) openComparisons.add(id); else openComparisons.delete(id); }
  const coverageId=event.target.dataset?.coverageGroup;
  if (coverageId) { if (event.target.open) openCoverage.add(coverageId); else openCoverage.delete(coverageId); }
}, true);
window.addEventListener('message', event => {
  const message = event.data;
  if (message.type === 'snapshot' && message.snapshot) {
    clearAuthorPlan();
    if ((snapshot && snapshot.root!==message.snapshot.root) || (!snapshot && restored.root && restored.root!==message.snapshot.root)) {
      disclosureState.clear();
      metadataEditor=null; metadataDrafts={}; collectionFilter=''; tagFilter=''; search=''; savedViewId=''; organizationStatus='';
      coverageChoices={}; coverageSelection={}; openCoverage.clear();
      pendingOrganization.clear(); organizationPending=null;
      openComparisons.clear(); comparisonChoices={};
    }
    snapshot = message.snapshot;
    logIndex=launchLinksModel.createIndex(snapshot.artifacts || []);
    relatedContext=normalizeRelated(message.related);
    generatedDescriptions.clear();
    organization=organizationModel.sanitize(message.organization);
    for (const draft of Object.values(metadataDrafts)) draft.collectionIds=draft.collectionIds.filter(id=>organization.collections.some(collection=>collection.id===id));
    if (collectionFilter && collectionFilter!=='unfiled' && !organization.collections.some(collection=>collection.id===collectionFilter)) collectionFilter='';
    visibility = visibilityModel.sanitize(message.visibility);
    runById = new Map(snapshot.runs.map(run=>[run.id,run]));
    if (message.runId !== undefined) selected = message.runId;
    if (message.groupId !== undefined) selectedGroup = message.groupId;
    if (message.runGroupId !== undefined) runGroupId = message.runGroupId;
    if (!selected || !visibilityModel.memberships(runById.get(selected) || {}).includes(runGroupId)) runGroupId = null;
    render();
  }
  if (message.type==='related' && snapshot && message.root===snapshot.root) {
    relatedContext=normalizeRelated(message.related);
    if (!selected && !selectedGroup) renderRelatedUpdate();
  }
  if (message.type==='organization' && snapshot && message.root===snapshot.root) {
    organization=organizationModel.sanitize(message.organization);
    for (const draft of Object.values(metadataDrafts)) draft.collectionIds=draft.collectionIds.filter(id=>organization.collections.some(collection=>collection.id===id));
    const completed=pendingOrganization.get(message.requestId);
    pendingOrganization.delete(message.requestId);
    if (completed?.saveKey) {
      delete metadataDrafts[completed.saveKey];
      if (metadataEditor && metadataEditor.kind+':'+metadataEditor.id===completed.saveKey) metadataEditor=null;
    }
    if (completed?.action==='saveView') savedViewId=completed.id;
    if (collectionFilter && collectionFilter!=='unfiled' && !organization.collections.some(collection=>collection.id===collectionFilter)) collectionFilter='';
    organizationPending=[...pendingOrganization.values()].at(-1) || null;
    organizationStatus=organizationPending ? 'Saving…' : completed ? 'Saved.' : '';
    render();
  }
  if (message.type==='copied' && snapshot && message.root===snapshot.root) {
    if (pendingCopy?.path===message.path) { pendingCopy.button.textContent='Copied'; pendingCopy=null; }
    const status=document.getElementById('output-copy-status');
    if (status) status.textContent='Path copied.';
  }
  if (message.type === 'visibility' && snapshot && message.root === snapshot.root) {
    clearAuthorPlan();
    visibility = visibilityModel.sanitize(message.visibility);
    render();
  }
  if (message.type === 'authorPlan' && snapshot && message.root === snapshot.root && message.requestId === authorRequest) {
    authorPlan = {...message,reviewed:false}; authorBusy = false; authorStatus = ''; render();
  }
  if (message.type === 'authorReviewed' && authorPlan && message.root === snapshot.root && message.id === authorPlan.id) {
    authorPlan.reviewed = true; authorStatus = 'Diff opened. Apply writes the reviewed complete script to the selected launcher.'; render();
  }
  if (message.type === 'authorSaved' && authorPlan && message.root === snapshot.root && message.id === authorPlan.id) {
    authorPlan = null; authorBusy = false; authorStatus = `Launcher ${message.mode === 'modify' ? 'updated' : 'created'}: ${message.path}. Rescan to refresh the experiment index.`; render();
  }
  if (message.type === 'authorError' && snapshot && message.root === snapshot.root &&
      (message.requestId === authorRequest || (authorPlan && message.id === authorPlan.id))) {
    authorBusy = false; authorStatus = message.message; render();
  }
  if (message.type === 'authorCancelled' && authorPlan && message.root === snapshot.root && message.id === authorPlan.id) {
    authorBusy = false; authorStatus = 'Save cancelled; no file changed.'; render();
  }
  if (message.type === 'loading') app.insertAdjacentHTML('afterbegin', '<p class="notice">Scanning… previous snapshot retained until complete.</p>');
  if (message.type === 'error') {
    if (message.root===snapshot?.root && pendingOrganization.has(message.requestId)) {
      pendingOrganization.delete(message.requestId); organizationPending=[...pendingOrganization.values()].at(-1) || null;
      organizationStatus=message.message; render();
    }
    app.insertAdjacentHTML('afterbegin', `<p class="notice warn">${esc(message.message)}</p>`);
  }
});

app.addEventListener('dragstart',event=>{
  const item=event.target.closest('[data-org-drag-kind]');
  if (!item?.dataset.orgDragKind || !event.dataTransfer) return;
  if (event.target.closest('input,textarea,select')) { event.preventDefault(); return; }
  event.dataTransfer.setData('application/vnd.experiment-explorer.item',JSON.stringify({root:snapshot.root,kind:item.dataset.orgDragKind,id:item.dataset.orgDragId,groupId:selectedGroup || runGroupId}));
  event.dataTransfer.effectAllowed='move';
});
app.addEventListener('dragover',event=>{
  if (event.target.closest('[data-drop-collection]')?.dataset.dropCollection !== undefined) { event.preventDefault(); if (event.dataTransfer) event.dataTransfer.dropEffect='move'; }
});
app.addEventListener('drop',event=>{
  const target=event.target.closest('[data-drop-collection]');
  if (target?.dataset.dropCollection === undefined || !event.dataTransfer) return;
  event.preventDefault();
  try {
    const item=JSON.parse(event.dataTransfer.getData('application/vnd.experiment-explorer.item'));
    const known=item.kind==='group' ? snapshot.groups.some(group=>group.id===item.id) : item.kind==='run' && runById.has(item.id);
    const collectionId=target.dataset.dropCollection;
    if (item.root!==snapshot.root || !known || (collectionId!=='unfiled' && !organization.collections.some(collection=>collection.id===collectionId))) return;
    const contextGroup=item.groupId || selectedGroup || runGroupId;
    if (collectionId==='unfiled' && item.kind==='run' && visibilityModel.memberships(runById.get(item.id)).includes(contextGroup) && organizationModel.item(organization,'group',contextGroup).collectionIds.length) {
      organizationStatus='This launcher inherits its experiment’s collections. Move the parent experiment to Unfiled to remove that inherited membership.'; render(); return;
    }
    sendOrganization({action:'updateItem',kind:item.kind,id:item.id,patch:{collectionIds:collectionId==='unfiled' ? [] : [collectionId]}}); render();
  } catch (_) { /* Ignore external or malformed drag payloads. */ }
});
host.postMessage({ type: 'ready' });
