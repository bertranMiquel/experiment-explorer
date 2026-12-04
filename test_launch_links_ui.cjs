// Real browser renderer/event checks with synthetic records and a small DOM stub.
// No filesystem scan, log body read, experiment execution or file write occurs.
'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const organizationModel = require('./media/organization.js');
const visibilityModel = require('./media/visibility.js');
const clone = value => JSON.parse(JSON.stringify(value));
const loc = (path,line=1) => ({path,line});
const freeze = value => {
  if (value && typeof value === 'object') { Object.freeze(value);Object.values(value).forEach(freeze); }
  return value;
};

function fixture(root='/synthetic/launcher-log-shortcuts') {
  const command = (launcher,entry,line) => ({entry,module:false,source:loc(launcher,line),
    entry_source:loc(entry),trace:entry,interpreter:'python',cwd:'.',
    raw:'srun python '+entry+' --output-dir results/plots',arguments:{'output-dir':['results/plots']},
    argument_items:[{id:'output-dir:0',name:'output-dir',occurrence:0,values:['results/plots']}],
    argument_evidence:{},positionals:[],datasets:[],notes:[],steps:[],code:{calls:[]}});
  const run = (name,{shared=false,template='logs/shared/%j.out',indexed=true}={}) => {
    const id='runfiles/'+name+'.sh', own=command(id,'scripts/alpha.py',12);
    const commands=shared ? [command(id,'scripts/foreign.py',9),own] : [own];
    const declaration={kind:'output',value:template,source:loc(id,3),basis:'literal SBATCH template'};
    const parent=template.slice(0,template.lastIndexOf('/'));
    return {id,path:id,source:loc(id),experiments:shared ? ['alpha','foreign'] : ['alpha'],experiment:'alpha',
      representative:name==='alpha',job:{'job-name':{value:name,source:loc(id,2)}},commands,
      logs:[declaration],log_folders:[{path:parent.includes('$') ? null : parent,display:parent,role:'log',
        source:indexed ? {path:parent,kind:'directory'} : null,association:'declared',
        declarations:[declaration],reason:'Configured Slurm log directory; this does not establish job execution.'}],
      result_folders:[{path:'results/plots',display:'results/plots',role:'generated',exists:true,
        source:{path:'results/plots',kind:'directory'},association:'declared',sampled_results:0,explicit_records:0,
        declarations:[{flag:'output-dir',value:'results/plots',role:'generated',status:'literal',
          command_index:commands.length-1,source:own.source}]}],
      outputs:[],warnings:[],wrappers:[],variables:[],working_directory_note:'Repository root'};
  };
  const runs=[run('alpha',{shared:true}),run('beta'),run('dynamic',{template:'$LOG_ROOT/%j.err',indexed:false}),
    run('hidden',{template:'logs/private/%j.out'})];
  const group = (id,entry,refs) => ({id,label:entry,entry_path:entry,folder:'runfiles',folders:['runfiles'],
    members:refs.map(ref=>ref.run),occurrences:refs,command_count:refs.length,basis:'Same canonical Python entry.',warnings:[],
    stages:[{entry,module:false,entry_source:loc(entry),source_available:true,command_count:refs.length,
      parameters:[],combinations:[{values:{},order:[],positionals:[],occurrences:refs}]}]});
  const alphaRefs=runs.map(run=>({run:run.id,command:run.commands.length-1}));
  const artifact = (path,matches,kind='log',size=300) => ({path,kind,size,modified:1000,source:loc(path),matches});
  const match = (name,reason,status='possible') => ({run:'runfiles/'+name+'.sh',status,reason});
  return {root,runs,groups:[group('alpha','scripts/alpha.py',alphaRefs),
    group('foreign','scripts/foreign.py',[{run:runs[0].id,command:0}])],traces:{},
    artifacts:[
      artifact('logs/shared/123.out',[match('alpha','Filename matches declared Slurm log template logs/shared/%j.out; job identity is unknown'),
        match('beta','Filename matches shared Slurm template; job identity is unknown')]),
      artifact('logs/confirmed/alpha.log',[match('alpha','Self-reported provenance naming runfiles/alpha.sh','linked')]),
      artifact('logs/beta-only.log',[match('beta','Filename matches beta launcher template; job identity is unknown')]),
      artifact('logs/private/999.out',[match('hidden','Filename matches hidden launcher template')]),
      artifact('logs/unrelated.log',[]),
      artifact('results/plots/scatter.png',[match('alpha','Under declared output directory')],'result')],
    unassigned_result_folders:[],scan:{seconds:0,safety:'Synthetic static snapshot.',warnings:[],limits:{},
      discovery:{warnings:[],excluded:[]},artifacts:{entries:6,directories:4,metadata_bytes:0,
        note:'Bounded sample.',warnings:[],truncated:false}}};
}

function harness(initial=freeze(fixture())) {
  const listeners={}, windowListeners={}, messages=[], elements=new Map();
  const element=id=>{
    if (!elements.has(id)) elements.set(id,{id,tagName:'INPUT',textContent:'',focus(){},setSelectionRange(){},
      setAttribute(){},scrollIntoView(){},getBoundingClientRect(){return {left:0,top:0,width:900,height:560};}});
    return elements.get(id);
  };
  const app={innerHTML:'',addEventListener(type,listener){listeners[type]=listener;},
    insertAdjacentHTML(_,html){this.innerHTML=html+this.innerHTML;}};
  let savedState, snapshot=initial, indexBuilds=0;
  let visibility=visibilityModel.sanitize({runs:{'runfiles/hidden.sh':'hidden'}});
  const context=vm.createContext({console,document:{getElementById:id=>id==='app' ? app : element(id)},
    window:{addEventListener(type,listener){windowListeners[type]=listener;},scrollTo(){}},
    acquireVsCodeApi:()=>({getState:()=>({}),setState:state=>{savedState=clone(state);},
      postMessage:message=>messages.push(clone(message))}),trackLaunchIndex:()=>{indexBuilds++;}});
  for (const asset of ['visibility.js','workflow.js','canvas.js','organization.js','descriptions.js','outputs.js',
    'comparison.js','coverage.js','launch_links.js'])
    vm.runInContext(fs.readFileSync(path.join(__dirname,'media',asset),'utf8'),context,{filename:asset});
  vm.runInContext(`{
    const model=ExperimentLaunchLinks;
    globalThis.ExperimentLaunchLinks={...model,createIndex(...args){trackLaunchIndex();return model.createIndex(...args);}};
  }`,context);
  vm.runInContext(fs.readFileSync(path.join(__dirname,'media/app.js'),'utf8'),context,{filename:'app.js'});
  const send=message=>windowListeners.message({data:message});
  const snapshotMessage=(next=snapshot)=>{
    snapshot=next;send({type:'snapshot',snapshot,visibility,organization:organizationModel.sanitize()});
  };
  const click=dataset=>listeners.click({target:{dataset,closest:selector=>selector==='button' ? {dataset} : null},preventDefault(){}});
  const last=type=>messages.slice().reverse().find(message=>message.type===type);
  snapshotMessage();messages.length=0;
  return {app,messages,send,click,last,snapshotMessage,
    input(value){listeners.input({target:{id:'search',value,selectionStart:value.length}});},
    setVisibility(value){visibility=visibilityModel.sanitize(value);send({type:'visibility',root:snapshot.root,visibility});},
    registry(name){return vm.runInContext(name,context);},
    get snapshot(){return snapshot;},get savedState(){return savedState;},get indexBuilds(){return indexBuilds;}};
}

const sections=ui=>[...ui.app.innerHTML.matchAll(/<section\b[^>]*aria-label="Launchers and logs"[^>]*>[\s\S]*?<\/section>/g)].map(match=>match[0]);
const links=ui=>sections(ui).join('\n');
const buttons=html=>[...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map(match=>({
  attributes:match[1],label:match[2].replace(/<[^>]+>/g,''),
  dataset:Object.fromEntries([...match[1].matchAll(/data-([a-z-]+)="([^"]*)"/g)]
    .map(attribute=>[attribute[1].replace(/-([a-z])/g,(_,letter)=>letter.toUpperCase()),attribute[2]]))}));
function sourceButton(ui,html,path,line) {
  return buttons(html).find(button=>{
    if (button.dataset.source===undefined) return false;
    const source=ui.registry('sourceLocations')[Number(button.dataset.source)];
    return source?.path===path && (line===undefined || source.line===line);
  });
}
function pathButton(ui,html,path,attribute='copyPath') {
  return buttons(html).find(button=>button.dataset[attribute]!==undefined &&
    ui.registry('pathLocations')[Number(button.dataset[attribute])]===path);
}
let checks=0;
function check(label,fn){fn();checks++;console.log('PASS:',label);}

check('cards expose launcher and log shortcuts immediately beneath generated output folders',()=>{
  const ui=harness();
  assert.equal(sections(ui).length,2,'one shortcuts block per visible script group');
  const first=ui.app.innerHTML.indexOf('aria-label="Launchers and logs"');
  assert.ok(first>ui.app.innerHTML.indexOf('aria-label="Generated outputs"'));
  assert.match(links(ui),/runfiles\/alpha\.sh/);
  const button=sourceButton(ui,links(ui),'runfiles/alpha.sh',1);
  assert.ok(button,'the shell file has a direct source button rather than only a detail link');
  assert.match(button.label,/Open \.sh/);
  ui.click(button.dataset);assert.deepEqual(ui.last('open'),{type:'open',path:'runfiles/alpha.sh',line:1});
});

check('group details keep folder outputs and original shell/log access above the workflow and parameter controls',()=>{
  const ui=harness();ui.click({group:'alpha'});const html=ui.app.innerHTML;
  assert.equal(sections(ui).length,1);
  assert.ok(html.indexOf('Generated outputs')<html.indexOf('aria-label="Launchers and logs"'));
  assert.ok(html.indexOf('aria-label="Launchers and logs"')<html.indexOf('Explore the experiment'));
  assert.ok(html.indexOf('aria-label="Launchers and logs"')<html.indexOf('data-detail-section="parameters"'));
  assert.match(links(ui),/runfiles\/alpha\.sh/);assert.match(links(ui),/runfiles\/beta\.sh/);
  assert.doesNotMatch(links(ui),/runfiles\/hidden\.sh|logs\/private\/999\.out/);
});

check('actual log shortcuts open indexed source locations and show why the launcher association is possible',()=>{
  const ui=harness();ui.click({group:'alpha'});const html=links(ui);
  const button=sourceButton(ui,html,'logs/shared/123.out',1);assert.ok(button);
  ui.click(button.dataset);assert.deepEqual(ui.last('open'),{type:'open',path:'logs/shared/123.out',line:1});
  assert.match(html,/Possible|possible/);assert.match(html,/job identity is unknown/);
  assert.doesNotMatch(html,/logs\/unrelated\.log|results\/plots\/scatter\.png/);
});

check('shell files and large indexed logs can be revealed in Explorer without opening or reading their contents',()=>{
  const snapshot=fixture();snapshot.artifacts[0].size=2**31;
  const ui=harness(freeze(snapshot));ui.click({run:'runfiles/alpha.sh'});const html=links(ui);
  for (const path of ['runfiles/alpha.sh','logs/shared/123.out']) {
    const reveal=pathButton(ui,html,path,'revealFile');assert.ok(reveal,'an Explorer shortcut exists for '+path);
    ui.click(reveal.dataset);assert.deepEqual(ui.last('revealFile'),{type:'revealFile',root:ui.snapshot.root,path});
  }
  assert.equal(ui.messages.filter(message=>message.type==='open').length,0);
});

check('run details show only that launcher logs, including shared matches, while excluding other members',()=>{
  const ui=harness();ui.click({run:'runfiles/alpha.sh'});const html=links(ui);
  assert.equal(sections(ui).length,1);assert.match(html,/runfiles\/alpha\.sh/);
  assert.ok(sourceButton(ui,html,'logs/shared/123.out'));
  assert.ok(sourceButton(ui,html,'logs/confirmed/alpha.log'));
  assert.doesNotMatch(html,/logs\/beta-only\.log|runfiles\/beta\.sh|logs\/private\/999\.out/);
});

check('shared launchers retain their scheduler logs when viewed through a different Python script group',()=>{
  const ui=harness();ui.click({group:'foreign'});const html=links(ui);
  assert.match(html,/runfiles\/alpha\.sh/);assert.ok(sourceButton(ui,html,'logs/shared/123.out'));
  assert.ok(sourceButton(ui,html,'logs/confirmed/alpha.log'));
  assert.doesNotMatch(html,/logs\/beta-only\.log|runfiles\/beta\.sh|runfiles\/hidden\.sh/);
});

check('declared scheduler patterns remain labeled text with declaration and copy actions, without invented log file links',()=>{
  const ui=harness();ui.click({run:'runfiles/alpha.sh'});const html=links(ui);
  assert.match(html,/logs\/shared\/%j\.out/);assert.match(html,/Declared|declared/);
  const declaration=sourceButton(ui,html,'runfiles/alpha.sh',3);assert.ok(declaration);
  ui.click(declaration.dataset);assert.deepEqual(ui.last('open'),{type:'open',path:'runfiles/alpha.sh',line:3});
  const copy=pathButton(ui,html,'logs/shared/%j.out');assert.ok(copy);
  ui.click(copy.dataset);assert.deepEqual(ui.last('copyLaunchPath'),{
    type:'copyLaunchPath',root:ui.snapshot.root,path:'logs/shared/%j.out'});
  assert.ok(buttons(html).filter(button=>button.dataset.source!==undefined).every(button=>
    !ui.registry('sourceLocations')[Number(button.dataset.source)]?.path.includes('%')));
});

check('indexed log directories use existing folder navigation while dynamic declarations only offer copy/source access',()=>{
  const ui=harness();ui.click({run:'runfiles/alpha.sh'});
  const folder=buttons(links(ui)).find(button=>button.dataset.folder!==undefined &&
    ui.registry('folderLocations')[Number(button.dataset.folder)]?.path==='logs/shared');
  assert.ok(folder);ui.click(folder.dataset);assert.deepEqual(ui.last('revealFolder'),{
    type:'revealFolder',root:ui.snapshot.root,path:'logs/shared'});
  ui.click({run:'runfiles/dynamic.sh'});const html=links(ui);
  assert.match(html,/\$LOG_ROOT\/%j\.err/);
  assert.equal(buttons(html).some(button=>button.dataset.folder!==undefined),false);
  const copy=pathButton(ui,html,'$LOG_ROOT/%j.err');assert.ok(copy);ui.click(copy.dataset);
  assert.deepEqual(ui.last('copyLaunchPath'),{type:'copyLaunchPath',root:ui.snapshot.root,path:'$LOG_ROOT/%j.err'});
  assert.ok(sourceButton(ui,html,'runfiles/dynamic.sh',3));
});

check('visibility changes remove hidden launcher shortcuts and logs immediately and All restores their evidence',()=>{
  const ui=harness();ui.click({group:'alpha'});
  ui.setVisibility({runs:{'runfiles/hidden.sh':'hidden','runfiles/beta.sh':'hidden'}});
  assert.doesNotMatch(links(ui),/runfiles\/beta\.sh|logs\/beta-only\.log|runfiles\/hidden\.sh/);
  assert.ok(sourceButton(ui,links(ui),'logs/shared/123.out'),'shared logs remain for the visible alpha launcher');
  ui.setVisibility({runs:{'runfiles/hidden.sh':'hidden','runfiles/beta.sh':'hidden'},filter:'all'});
  assert.match(links(ui),/runfiles\/beta\.sh|runfiles\/hidden\.sh/);
  assert.ok(sourceButton(ui,links(ui),'logs/private/999.out'));
});

check('rendering and navigation reuse one artifact index per snapshot instead of reindexing each card or event',()=>{
  const ui=harness();assert.equal(ui.indexBuilds,1);
  ui.click({group:'alpha'});ui.click({run:'runfiles/alpha.sh'});ui.click({action:'overview'});
  ui.input('alpha');ui.input('');ui.setVisibility({runs:{'runfiles/hidden.sh':'hidden'}});
  assert.equal(ui.indexBuilds,1);assert.equal(ui.messages.filter(message=>message.type==='refresh').length,0);
  ui.snapshotMessage();assert.equal(ui.indexBuilds,2,'an explicit new snapshot rebuilds evidence exactly once');
});

check('a replacement snapshot clears old log evidence and stale path registry actions across repositories',()=>{
  const ui=harness();ui.click({run:'runfiles/alpha.sh'});
  const next=fixture('/synthetic/another-repository');next.artifacts=[];
  next.runs[0].logs=[{kind:'error',value:'other/%j.err',source:loc('runfiles/alpha.sh',5),basis:'literal SBATCH template'}];
  next.runs[0].log_folders=[];ui.snapshotMessage(freeze(next));
  assert.equal(ui.indexBuilds,2);assert.doesNotMatch(links(ui),/logs\/shared\/123\.out|logs\/confirmed\/alpha\.log/);
  assert.match(links(ui),/other\/%j\.err/);
  const copy=pathButton(ui,links(ui),'other/%j.err');assert.ok(copy);ui.click(copy.dataset);
  assert.deepEqual(ui.last('copyLaunchPath'),{type:'copyLaunchPath',root:next.root,path:'other/%j.err'});
});

check('generated outputs remain folder-only and the shortcuts do not mutate scan evidence or trigger execution',()=>{
  const snapshot=freeze(fixture()),before=JSON.stringify(snapshot),ui=harness(snapshot);ui.click({group:'alpha'});
  const outputs=[...ui.app.innerHTML.matchAll(/<section\b[^>]*aria-label="Generated outputs"[^>]*>[\s\S]*?<\/section>/g)].map(match=>match[0]).join('');
  assert.match(outputs,/results\/plots/);assert.doesNotMatch(outputs,/scatter\.png|logs\/|runfiles\//);
  assert.equal(JSON.stringify(snapshot),before);
  assert.ok(ui.messages.every(message=>['selection'].includes(message.type)));
});

console.log(`${checks} launcher and log UI integration checks passed. Synthetic DOM only; graphical appearance was not tested.`);
