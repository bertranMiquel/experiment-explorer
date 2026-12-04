'use strict';
// Snapshot-only handoff. This module never reads source, result contents or the clock.
const descriptions = require('./media/descriptions.js');
const organizationModel = require('./media/organization.js');
const visibilityModel = require('./media/visibility.js');
const workflow = require('./media/workflow.js');

const list = value => Array.isArray(value) ? value : [];
const own = (value,key) => Object.prototype.hasOwnProperty.call(value || {},key);
const limits = Object.freeze({launchers:20,invocations:12,resources:12,parameters:24,values:8,folders:10,warnings:16,evidence:6,text:800,report:40000});
const resourceKeys = new Set(['partition','account','qos','nodes','ntasks','ntasks-per-node','ntasks-per-core',
  'cpus-per-task','mem','mem-per-cpu','mem-per-gpu','gpus','gpus-per-node','gpus-per-task','gres','time',
  'constraint','exclusive','array','reservation','hint','distribution','threads-per-core']);

function build(snapshot,group,{organization,visibility,now}={}) {
  if (!snapshot || !group || !list(snapshot.groups).some(item=>item.id===group.id)) throw new Error('Choose an experiment from the current snapshot.');
  organization=organizationModel.sanitize(organization);
  visibility=visibilityModel.sanitize(visibility);
  const truncations = [], warnings = new Set(), lines = [];
  let clippedText=false;
  const clean = (value,maximum=limits.text) => {
    const text=String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,' ').replace(/\s+/g,' ').trim();
    if (text.length<=maximum) return text;
    clippedText=true; return text.slice(0,maximum-1)+'…';
  };
  const md = value => clean(value).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/[\\`*_{}\[\]()#+.!|~-]/g,'\\$&');
  const code = (value,maximum=limits.text) => {
    const text=clean(value,maximum), fences=text.match(/`+/g) || [];
    const delimiter='`'.repeat(Math.max(1,...fences.map(value=>value.length+1)));
    return delimiter+' '+text+' '+delimiter;
  };
  function source(location) {
    const raw=location?.path;
    const line=Number.isInteger(location?.line) && location.line>0 ? location.line : null;
    // Keep links portable and inert outside the repository; unsafe paths stay text.
    if (typeof raw!=='string' || !raw || raw.length>512 || /[\u0000-\u0020\u007f\\:?#%]/.test(raw) ||
        raw.startsWith('/') || raw.split('/').some(part=>!part || part==='.' || part==='..')) {
      return raw ? code(raw)+(line ? ':'+line : '') : 'Source unavailable';
    }
    const target=raw.split('/').map(part=>encodeURIComponent(part).replace(/[!'()*]/g,char=>'%'+char.charCodeAt(0).toString(16).toUpperCase())).join('/');
    return '['+md(raw+(line ? ':'+line : ''))+'](<' + target+(line ? '#L'+line : '')+'>)';
  }
  function section(title) { lines.push('', '## '+title, ''); }
  function bounded(values,maximum,label,render) {
    values.slice(0,maximum).forEach((value,index)=>lines.push(render(value,index)));
    if (values.length>maximum) { const message=`${label}: showing ${maximum} of ${values.length}.`; truncations.push(message); lines.push('- '+message); }
  }
  const runsById=new Map(list(snapshot.runs).map(run=>[run.id,run]));
  const ids=visibilityModel.memberIds({...group,members:list(group.members)},runsById,visibility);
  const visibleRuns=ids.map(id=>runsById.get(id));
  const visibleIds=new Set(ids);
  const refs=list(group.occurrences).length ? group.occurrences : list(group.stages).flatMap(stage=>list(stage.combinations).flatMap(combo=>list(combo.occurrences)));
  const seenRefs=new Set();
  let calls=[];
  for (const ref of refs) {
    const run=runsById.get(ref.run), command=run?.commands?.[ref.command], key=JSON.stringify([ref.run,ref.command]);
    if (!visibleIds.has(ref.run) || !Number.isInteger(ref.command) || !command || seenRefs.has(key)) continue;
    seenRefs.add(key); calls.push({run,command,index:ref.command});
  }
  // Compatibility with older snapshots that did not contain occurrence records.
  if (!refs.length) for (const run of visibleRuns) list(run.commands).forEach((command,index)=>{
    const entry=command.canonical_entry_path || command.entry_source?.path || command.declared_entry_path;
    if (group.entry_path && entry===group.entry_path) calls.push({run,command,index});
  });
  const metadata=organizationModel.item(organization,'group',group.id);
  const suggested=descriptions.forGroup(snapshot,group);
  const purpose=own(metadata,'description') ? {text:metadata.description,basis:'user description'} : suggested;
  lines.push('# '+md(metadata.name || group.label || 'Experiment brief'),'',
    '**Scope:** '+md(visibility.filter)+' view; '+visibleRuns.length+' of '+list(group.members).length+' launchers; '+calls.length+' observed invocation declarations.');
  if (now!==undefined && now!==null) {
    const date=now instanceof Date ? now : typeof now==='number' ? new Date(now) : null;
    if (date && Number.isFinite(date.getTime())) lines.push('Brief generated: '+date.toISOString()+'.');
  }
  lines.push('Source paths below are relative to the repository root. This brief uses the existing bounded scan snapshot.');
  section('Purpose');
  const label=purpose.basis==='source documentation' ? 'Fact: source documentation' : purpose.basis==='user description' ? 'User description' : purpose.basis==='inferred' ? 'Inferred from static source clues' : 'Unavailable';
  lines.push('**'+label+':** '+md(purpose.text || 'No description supplied.'));
  if (!own(metadata,'description')) bounded(list(suggested.evidence),limits.evidence,'Purpose evidence',item=>'- Evidence: '+source(item.source));
  if (metadata.tags.length) lines.push('', '**User tags:** '+metadata.tags.map(tag=>code(tag,48)).join(', '));
  section('Entry and source');
  lines.push('- Canonical Python entry: '+(group.entry_path ? source({path:group.entry_path,line:1}) : 'Unresolved.') );
  lines.push('- Grouping basis: '+md(group.basis || 'Common entry identity from launcher declarations; equivalent runtime behavior is not established.'));
  if (group.obsolete) lines.push('- **Obsolete warning:** Declared Python entry source is unavailable in this checkout. Its internal operations cannot be verified.');
  section('Generated output folders');
  const outputRuns=visibleRuns.map(run=>({...run,result_folders:list(run.result_folders).filter(folder=>
    !['log','reference'].includes(folder?.role) && folder?.kind!=='log')}));
  const folders=workflow.foldersFor(workflow.scopedRuns(group,outputRuns)).filter(folder=>!folder.role || folder.role==='generated');
  if (!folders.length) lines.push('No existing generated-output folder was verified for the visible scoped invocations in this scan. This does not establish that no outputs exist.');
  bounded(folders,limits.folders,'Output folders',folder=>{
    const origins=[...new Set(list(folder.declarations).map(item=>item.origin || 'runfile'))];
    const basis=folder.basis==='fact' ? 'Fact: configured destination' : 'Inferred/candidate destination or possible association';
    const evidence=list(folder.declarations).filter(item=>item.source).slice(0,2).map(item=>source(item.source)).join('; ');
    return '- '+code(folder.display || folder.path)+' — **'+basis+'**'+(origins.length ? '; '+origins.map(md).join(', ') : '')+'. '+md(folder.reason)+
      (evidence ? ' Evidence: '+evidence+'.' : '')+(folder.uncertainty ? ' '+md(folder.uncertainty) : '');
  });
  lines.push('', 'Only directories verified to exist during the scan are listed. The snapshot can become stale; rescan after folders change. Folder associations can be shared or conditional. A declared destination or sampled matching record does not establish which job produced the whole folder.');
  section('Observed launcher declarations');
  if (!visibleRuns.length) lines.push('No launchers are visible in this view. Change the visibility view to include the intended launchers.');
  bounded(visibleRuns,limits.launchers,'Launchers',run=>'- '+source(run.source || {path:run.path,line:1})+(run.job?.['job-name']?.value ? ' — job name '+code(run.job['job-name'].value,120) : ''));
  if (!calls.length) lines.push('', 'No scoped Python invocation was resolved for the visible launchers.');
  const itemsFor=command=>Array.isArray(command.argument_items) ? command.argument_items : Object.entries(command.arguments || {}).map(([name,values])=>({id:name+':0',name,occurrence:0,values}));
  function commandPreview(command) {
    const values=[command.interpreter || 'python',...(command.module ? ['-m'] : []),command.entry || '(unresolved)',...list(command.positionals)];
    for (const item of itemsFor(command)) values.push((String(item.name).startsWith('-') ? '' : '--')+item.name,...list(item.values));
    return values.map(value=>JSON.stringify(clean(value,160))).join(' ');
  }
  bounded(calls,limits.invocations,'Invocation declarations',({run,command})=>'- '+source(command.source || run.source)+' — '+code(commandPreview(command),600));
  lines.push('', 'Commands above summarize static declarations and resolved candidates. They have not been executed or checked against Python argument types/defaults. Shell setup and environment-variable blocks are omitted.');
  section('Distinct Slurm resource settings');
  const resourceSets=new Map();
  for (const run of visibleRuns) {
    const entries=Object.entries(run.job || {}).filter(([key])=>resourceKeys.has(key)).map(([key,value])=>[key,clean(value?.value,160)]).sort(([a],[b])=>a.localeCompare(b));
    const key=JSON.stringify(entries);
    if (!resourceSets.has(key)) resourceSets.set(key,{entries,runs:[]});
    resourceSets.get(key).runs.push(run);
  }
  bounded([...resourceSets.values()],limits.resources,'Resource settings',item=>'- '+(item.entries.length ? item.entries.map(([key,value])=>code('--'+key+'='+value,220)).join(', ') : 'No resource directives extracted')+' — '+item.runs.length+' launcher(s); example '+source(item.runs[0].source || {path:item.runs[0].path,line:1})+'.');
  lines.push('', 'SBATCH values are literal declarations; they do not establish allocated resources or job activity.');
  section('Observed argument variations');
  const argumentMaps=calls.map(({command})=>new Map(itemsFor(command).map(item=>[item.id || item.name+':'+(item.occurrence || 0),item])));
  const parameters=new Map();
  argumentMaps.forEach(map=>map.forEach((item,id)=>{if (!parameters.has(id)) parameters.set(id,item);}));
  let constantCount=0;
  const varied=[];
  parameters.forEach((item,id)=>{
    const options=new Map();
    argumentMaps.forEach(map=>{const value=map.has(id) ? list(map.get(id).values) : null; options.set(JSON.stringify(value),value);});
    if (options.size>1) varied.push({item,options:[...options.values()]}); else constantCount++;
  });
  if (!varied.length) lines.push('No argument variation was observed among the visible scoped invocations.');
  bounded(varied,limits.parameters,'Varied arguments',({item,options})=>{
    const name=(String(item.name).startsWith('-') ? '' : '--')+item.name+(item.occurrence ? ' (occurrence '+(item.occurrence+1)+')' : '');
    const values=options.slice(0,limits.values).map(value=>value===null ? '**omitted; Python default unknown**' : !value.length ? '**present flag; no values**' : code(JSON.stringify(value),200));
    if (options.length>limits.values) { values.push('+'+(options.length-limits.values)+' more observed values'); truncations.push('Values for '+clean(name,120)+': showing '+limits.values+' of '+options.length+'.'); }
    return '- '+code(name,120)+': '+values.join(' / ');
  });
  lines.push('', constantCount+' other argument(s) have one observed declaration in this view. Omission differs from a present flag or explicit value. Independent values do not imply a Cartesian sweep or completed executions.');
  const positionals=[...new Set(calls.map(({command})=>JSON.stringify(list(command.positionals))))];
  if (positionals.length>1) bounded(positionals,limits.values,'Positional argument variants',value=>'- Positional arguments: '+code(value,200));
  section('Evidence limits and warnings');
  list(group.warnings).forEach(value=>warnings.add(value));
  visibleRuns.forEach(run=>list(run.warnings).forEach(value=>warnings.add(value)));
  calls.forEach(({command})=>{
    list(command.notes).forEach(value=>warnings.add(value));
    list(snapshot.traces?.[command.trace || command.entry_source?.path]?.code?.warnings).forEach(value=>warnings.add(value));
    Object.values(command.argument_evidence || {}).forEach(value=>{if (value?.status==='candidate') warnings.add('Some argument values are static candidates; shell branches or substitutions remain unresolved.');});
  });
  if (snapshot.scan?.artifacts?.truncated) warnings.add('The artifact index reached its scan limits. Missing matches do not establish missing outputs.');
  if (snapshot.scan?.discovery?.truncated) warnings.add('Runfile discovery reached its scan limits; the snapshot may omit launchers.');
  bounded([...warnings],limits.warnings,'Warnings',value=>'- '+md(value));
  lines.push('- Static imports and call sites are navigation evidence. They do not establish runtime order, executed branches, or the conceptual experiment pipeline.',
    '- Generated-output destinations and possible associations are separate from execution history. No Slurm jobs or training were run to prepare this brief.',
    '- The snapshot may be stale. Rescan in Experiment Explorer after source or output declarations change.');
  if (clippedText) truncations.push('Long field values were shortened; open source references for the complete declarations.');
  if (truncations.length) { section('Brief limits'); bounded([...new Set(truncations)],20,'Additional brief limits',value=>'- '+md(value)); }
  const result=lines.join('\n').trim()+'\n';
  if (result.length<=limits.report) return result;
  return result.slice(0,limits.report-160)+'\n\n**Report truncated at the character limit. Reopen the experiment for complete source evidence.**\n';
}

module.exports={build,limits};
