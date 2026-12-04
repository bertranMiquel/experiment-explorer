// Browser integration checks with synthetic source records and a small DOM stub.
// These exercise real app events without scanning, editing files or executing jobs.
'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const organizationModel = require('./media/organization.js');
const visibilityModel = require('./media/visibility.js');
const coverageModel = require('./media/coverage.js');
const clone = value => JSON.parse(JSON.stringify(value));
const location = (path,line=1) => ({path,line});
const freeze = value => { if (value && typeof value === 'object') { Object.freeze(value);Object.values(value).forEach(freeze); } return value; };

function fixture(root='/synthetic/usability') {
  const makeCommand = (launcher,line,dataset,model,seed,module=false) => {
    const entry=module ? 'scripts.alpha' : 'scripts/alpha.py';
    const items=[['dataset',[dataset]],['model',[model]],['seed',[seed]],['output-dir',['results/'+dataset]]].map(([name,values])=>({id:name+':0',name,occurrence:0,values}));
    if (module) items.push({id:'seed:1',name:'seed',occurrence:1,values:[String(Number(seed)*10)]});
    const arguments_=Object.fromEntries(items.map(item=>[item.name,item.values]));
    arguments_.seed=items.filter(item=>item.name==='seed').flatMap(item=>item.values);
    return {entry,module,source:location(launcher,line),entry_source:location('scripts/alpha.py'),trace:'scripts/alpha.py',
      raw:'srun python '+(module ? '-m ' : '')+entry+' --dataset '+dataset+' --model '+model+' --seed '+seed,
      interpreter:'python',cwd:'.',arguments:arguments_,argument_items:items,argument_evidence:{},positionals:module ? ['cache'] : [],
      datasets:[dataset],notes:[],steps:[],code:{calls:[]}};
  };
  const foreign = launcher => ({...makeCommand(launcher,3,'foreign','foreign','9999'),entry:'scripts/foreign.py',entry_source:location('scripts/foreign.py'),trace:'scripts/foreign.py'});
  const specs=[['a',10,'cora','sage','1',false,true],['b',11,'cora','sage','2',false,false],
    ['c',20,'citeseer','gcn','3',true,false],['d',30,'citeseer','gcn','4',true,true],['hidden',40,'pubmed','gat','5',false,false]];
  const runs=specs.map(([name,line,dataset,model,seed,module,shared])=>{
    const id='runfiles/'+name+'.sh', actual=makeCommand(id,line,dataset,model,seed,module), index=shared ? 1 : 0;
    const commands=shared ? [foreign(id),actual] : [actual];
    return {id,path:id,source:location(id),experiments:shared ? ['alpha','foreign'] : ['alpha'],experiment:'alpha',
      representative:name==='a',job:{},commands,
      result_folders:[{path:'results/'+dataset,display:'results/'+dataset,role:'generated',exists:true,source:{path:'results/'+dataset,kind:'directory'},association:'declared',
        sampled_results:0,explicit_records:0,declarations:[{flag:'output-dir',value:'results/'+dataset,role:'generated',status:'literal',command_index:index,source:actual.source}]}],
      outputs:[],logs:[],log_folders:[],warnings:[],wrappers:[],variables:[],working_directory_note:'Repository root'};
  });
  const occurrences=runs.map(run=>({run:run.id,command:run.commands.length-1}));
  const stage = module => {
    const refs=occurrences.filter(ref=>runs.find(run=>run.id===ref.run).commands[ref.command].module===module);
    const commands=refs.map(ref=>runs.find(run=>run.id===ref.run).commands[ref.command]);
    const ids=[...new Set(commands.flatMap(command=>command.argument_items.map(item=>item.id)))];
    return {entry:module ? 'scripts.alpha' : 'scripts/alpha.py',module,entry_source:location('scripts/alpha.py'),source_available:true,
      command_count:refs.length,parameters:ids.map(id=>{
        const item=commands.flatMap(command=>command.argument_items).find(item=>item.id===id);
        const options=[...new Map(commands.map(command=>{const value=command.argument_items.find(item=>item.id===id)?.values ?? null;return [JSON.stringify(value),value];})).values()];
        return {id,name:item.name,occurrence:item.occurrence,options,varies:options.length>1};
      }),combinations:commands.map((command,index)=>({values:Object.fromEntries(command.argument_items.map(item=>[item.id,item.values])),
        order:command.argument_items.map(item=>item.id),positionals:command.positionals,occurrences:[refs[index]]}))};
  };
  const group={id:'alpha',label:'scripts/alpha.py',entry_path:'scripts/alpha.py',members:runs.map(run=>run.id),
    folder:'runfiles',folders:['runfiles'],command_count:occurrences.length,occurrences,stages:[stage(false),stage(true)],
    basis:'Same canonical Python source.',warnings:[]};
  const foreignRefs=runs.filter(run=>run.commands.length>1).map(run=>({run:run.id,command:0}));
  const foreignGroup={id:'foreign',label:'scripts/foreign.py',entry_path:'scripts/foreign.py',members:foreignRefs.map(ref=>ref.run),
    folder:'runfiles',folders:['runfiles'],command_count:foreignRefs.length,occurrences:foreignRefs,stages:[],basis:'Different Python source.',warnings:[]};
  return {root,runs,groups:[group,foreignGroup],traces:{},artifacts:[],unassigned_result_folders:[],
    scan:{seconds:0,safety:'Synthetic static source.',warnings:[],limits:{},discovery:{warnings:[],excluded:[]},
      artifacts:{entries:0,directories:0,metadata_bytes:0,note:'Bounded.',warnings:[],truncated:false}}};
}

function harness(snapshot=freeze(fixture())) {
  const listeners={}, windowListeners={}, messages=[], elements=new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id,{id,tagName:'INPUT',textContent:'',focus(){},setSelectionRange(){},setAttribute(){},
      scrollIntoView(){this.scrolled=true;},getBoundingClientRect(){return {left:0,top:0,width:900,height:560};}});
    return elements.get(id);
  };
  const app={innerHTML:'',addEventListener(type,listener){listeners[type]=listener;},insertAdjacentHTML(_,html){this.innerHTML=html+this.innerHTML;}};
  let savedState, organization=organizationModel.sanitize(), currentSnapshot=snapshot;
  let visibility=visibilityModel.sanitize({runs:{'runfiles/hidden.sh':'hidden'}});
  const browser=vm.createContext({console,document:{getElementById:id=>id==='app' ? app : element(id)},
    window:{addEventListener(type,listener){windowListeners[type]=listener;},scrollTo(){}},
    acquireVsCodeApi:()=>({getState:()=>({}),setState:value=>{savedState=clone(value);},postMessage:value=>messages.push(clone(value))})});
  for (const asset of ['visibility.js','workflow.js','canvas.js','organization.js','descriptions.js','outputs.js','comparison.js','coverage.js','launch_links.js','app.js'])
    vm.runInContext(fs.readFileSync(path.join(__dirname,'media',asset),'utf8'),browser,{filename:asset});
  const send = message => windowListeners.message({data:message});
  const snapshotMessage = (next=currentSnapshot) => { currentSnapshot=next;send({type:'snapshot',snapshot:next,organization:clone(organization),visibility}); };
  const click = dataset => listeners.click({target:{dataset,closest:selector=>selector==='button' ? {dataset} : null},preventDefault(){}});
  const change = (id,value,dataset={}) => listeners.change({target:{id,value,dataset}});
  const input = (id,value,dataset={}) => listeners.input({target:{id,value,dataset,selectionStart:value.length}});
  const last = type => messages.slice().reverse().find(message=>message.type===type);
  const ack = (message=last('organization')) => {
    assert.ok(message);organization=organizationModel.apply(organization,message);
    send({type:'organization',root:currentSnapshot.root,requestId:message.requestId,organization});
  };
  const setVisibility = preferences => { visibility=visibilityModel.sanitize(preferences);send({type:'visibility',root:currentSnapshot.root,visibility}); };
  snapshotMessage();messages.length=0;
  return {app,messages,listeners,send,click,change,input,last,ack,snapshotMessage,setVisibility,element,
    get savedState(){return savedState;},get snapshot(){return currentSnapshot;},get organization(){return organization;},get visibility(){return visibility;}};
}
const coverageHTML = ui => ui.app.innerHTML.match(/<details class="coverage-view"[\s\S]*?<\/details>/)?.[0] || '';
const selectedHTML = ui => ui.app.innerHTML.match(/<section class="coverage-selection"[\s\S]*?<\/section>/)?.[0] || '';
const buttonFor = (ui,id) => ui.app.innerHTML.match(new RegExp('<button[^>]*data-pin-group="'+id+'"[^>]*>[^<]*<\/button>'))?.[0] || '';
function clickCell(ui,rowLabel,columnLabel) {
  const group=ui.snapshot.groups.find(group=>group.id==='alpha');
  const map=new Map(ui.snapshot.runs.map(run=>[run.id,run]));
  const members=visibilityModel.memberIds(group,map,ui.visibility).map(id=>map.get(id));
  const model=coverageModel.build(group,members);
  const row=model.rows.findIndex(row=>row.label===rowLabel),column=model.columns.findIndex(column=>column.label===columnLabel);
  assert.ok(row>=0 && column>=0,'fixture cell exists');
  ui.click({coverageRow:String(row),coverageColumn:String(column)});
}
const checks=[];
function check(name,fn) { fn();checks.push(name);console.log('PASS:',name); }

check('card pin uses acknowledged organization metadata and blocks a second pending click without rescanning',()=>{
  const ui=harness();ui.click({pinGroup:'alpha'});
  const request=ui.last('organization');
  assert.deepEqual({...request,requestId:undefined},{type:'organization',root:ui.snapshot.root,requestId:undefined,action:'updateItem',kind:'group',id:'alpha',patch:{pinned:true}});
  assert.match(buttonFor(ui,'alpha'),/aria-pressed="false"/);
  assert.match(buttonFor(ui,'alpha'),/disabled/);
  const count=ui.messages.length;ui.click({pinGroup:'alpha'});assert.equal(ui.messages.length,count);
  ui.ack(request);
  assert.match(buttonFor(ui,'alpha'),/aria-pressed="true"/);
  assert.doesNotMatch(buttonFor(ui,'alpha'),/disabled/);
  assert.match(ui.app.innerHTML,/aria-label="Pinned experiments"/);
  assert.equal(ui.messages.filter(message=>message.type==='refresh').length,0);
});

check('unpin updates the same experiment and removes its shortcut after acknowledgment',()=>{
  const ui=harness();ui.click({pinGroup:'alpha'});ui.ack();ui.click({pinGroup:'alpha'});
  assert.deepEqual(ui.last('organization').patch,{pinned:false});ui.ack();
  assert.match(buttonFor(ui,'alpha'),/aria-pressed="false"/);
  assert.doesNotMatch(ui.app.innerHTML,/aria-label="Pinned experiments"/);
});

check('failed pin persistence leaves the saved state unchanged and permits an explicit retry',()=>{
  const ui=harness();ui.click({pinGroup:'alpha'});const first=ui.last('organization');
  ui.send({type:'error',root:ui.snapshot.root,requestId:first.requestId,message:'Storage unavailable; retry.'});
  assert.match(buttonFor(ui,'alpha'),/aria-pressed="false"/);
  assert.doesNotMatch(buttonFor(ui,'alpha'),/disabled/);
  assert.match(ui.app.innerHTML,/Storage unavailable; retry/);
  ui.click({pinGroup:'alpha'});const retry=ui.last('organization');
  assert.notEqual(retry.requestId,first.requestId);assert.deepEqual(retry.patch,{pinned:true});
  ui.ack(retry);assert.equal(ui.organization.groups.alpha.pinned,true);
});

check('brief controls send only indexed group IDs and the current repository root from cards or details',()=>{
  const ui=harness();ui.click({briefGroup:'not-indexed'});assert.equal(ui.messages.length,0);
  ui.click({briefGroup:'alpha',root:'/injected'});
  assert.deepEqual(ui.last('openBrief'),{type:'openBrief',root:ui.snapshot.root,groupId:'alpha'});
  ui.click({group:'alpha'});assert.match(ui.app.innerHTML,/Open experiment brief/);
  ui.click({briefGroup:'alpha'});assert.deepEqual(ui.last('openBrief'),{type:'openBrief',root:ui.snapshot.root,groupId:'alpha'});
  assert.equal(ui.messages.filter(message=>message.type==='refresh').length,0);
});

check('group details show a bounded source-coverage matrix using only their visible script invocations',()=>{
  const ui=harness();ui.click({group:'alpha'});const html=coverageHTML(ui);
  assert.match(html,/Explore parameter coverage/);
  assert.match(html,/4 of 4 source occurrence\(s\) considered/);
  assert.match(html,/data-coverage-axis="row"/);assert.match(html,/data-coverage-axis="column"/);
  assert.doesNotMatch(html,/foreign|pubmed|9999/);
  assert.match(html,/not submitted or completed jobs/);
});

check('selecting a populated cell lists exact launcher lines and differing non-axis arguments',()=>{
  const ui=harness();ui.click({group:'alpha'});clickCell(ui,'cora','sage');
  const html=selectedHTML(ui);
  assert.match(html,/2 source invocations/);
  assert.match(html,/runfiles\/a.sh:10/);assert.match(html,/runfiles\/b.sh:11/);
  assert.match(html,/&quot;seed&quot;:\[&quot;1&quot;\]/);assert.match(html,/&quot;seed&quot;:\[&quot;2&quot;\]/);
  assert.doesNotMatch(html,/9999|hidden.sh|citeseer/);
  const sourceIndex=html.match(/data-source="(\d+)">runfiles\/a.sh:10/)[1];
  ui.click({source:sourceIndex});assert.deepEqual(ui.last('open'),{type:'open',path:'runfiles/a.sh',line:10});
  assert.match(coverageHTML(ui),/data-coverage-group="alpha"[^>]*\bopen\b/);
});

check('changing matrix axes keeps the section open and clears the previous cell selection',()=>{
  const ui=harness();ui.click({group:'alpha'});clickCell(ui,'cora','sage');
  ui.change('', 'seed:0',{coverageAxis:'row'});
  assert.match(coverageHTML(ui),/data-coverage-group="alpha"[^>]*\bopen\b/);
  assert.match(coverageHTML(ui),/<option value="seed:0" selected>/);
  assert.equal(selectedHTML(ui),'');
  ui.click({pinGroup:'alpha'});ui.ack();
  assert.match(coverageHTML(ui),/data-coverage-group="alpha"[^>]*\bopen\b/);
  assert.match(coverageHTML(ui),/<option value="seed:0" selected>/);
});

check('choosing an exact coverage reference restores its full preset and invocation form, clearing custom errors and prepared shell drafts',()=>{
  const ui=harness();ui.click({group:'alpha'});
  ui.change('group-stage','1');
  ui.change('param-2','custom',{param:'2'});ui.input('custom-2','[broken',{customParam:'2'});
  assert.match(ui.app.innerHTML,/Use text or a valid JSON array of strings/);
  ui.change('group-stage','0');ui.click({action:'author-prepare'});
  const request=ui.last('authorPrepare');assert.ok(request);
  ui.send({type:'authorPlan',root:ui.snapshot.root,requestId:request.requestId,id:'preview-1',runId:'runfiles/a.sh',text:'#!/bin/sh\n# prepared old parameters',warnings:[]});
  assert.match(ui.app.innerHTML,/prepared old parameters/);
  clickCell(ui,'citeseer','gcn');
  assert.match(selectedHTML(ui),/runfiles\/c.sh:20/);assert.match(selectedHTML(ui),/runfiles\/d.sh:30/);
  const use=[...selectedHTML(ui).matchAll(/data-coverage-use="(\d+)"/g)][1][1];
  ui.click({coverageUse:use});
  assert.match(ui.app.innerHTML,/<option value="1" selected>python -m scripts.alpha/);
  const draft=ui.savedState.drafts['alpha:1'];
  assert.equal(draft.preset,1);assert.deepEqual(draft.custom,{});assert.deepEqual(draft.errors,{});
  assert.deepEqual(draft.values['seed:0'],['4']);assert.deepEqual(draft.values['seed:1'],['40']);
  assert.deepEqual(draft.positionals,['cache']);
  assert.match(ui.app.innerHTML,/python -m scripts.alpha cache --dataset citeseer --model gcn --seed 4 --output-dir results\/citeseer --seed 40/);
  assert.doesNotMatch(ui.app.innerHTML,/prepared old parameters|Use text or a valid JSON array/);
  assert.deepEqual(ui.last('authorDiscard'),{type:'authorDiscard',root:ui.snapshot.root,id:'preview-1'});
  assert.equal(ui.element('parameter-preview').scrolled,true);
});

check('visibility changes remove hidden source references immediately, even from an already selected cell',()=>{
  const ui=harness();ui.click({group:'alpha'});clickCell(ui,'cora','sage');
  ui.setVisibility({runs:{'runfiles/hidden.sh':'hidden','runfiles/b.sh':'hidden'}});
  assert.match(coverageHTML(ui),/3 of 3 source occurrence\(s\) considered/);
  assert.match(selectedHTML(ui),/1 source invocation/);
  assert.match(selectedHTML(ui),/runfiles\/a.sh:10/);assert.doesNotMatch(selectedHTML(ui),/runfiles\/b.sh/);
  ui.setVisibility({runs:{'runfiles/hidden.sh':'hidden'},filter:'all'});
  assert.match(coverageHTML(ui),/5 of 5 source occurrence\(s\) considered/);
  assert.match(coverageHTML(ui),/pubmed/);
});

check('switching repositories discards prior matrix axes, selection and expansion state',()=>{
  const ui=harness();ui.click({group:'alpha'});clickCell(ui,'cora','sage');
  ui.change('','seed:0',{coverageAxis:'row'});
  const next=freeze(fixture('/synthetic/second-repository'));ui.snapshotMessage(next);
  assert.match(ui.app.innerHTML,/synthetic\/second-repository/);
  assert.equal(selectedHTML(ui),'');
  assert.doesNotMatch(coverageHTML(ui),/data-coverage-group="alpha"[^>]*\bopen\b/);
  assert.match(coverageHTML(ui),/<option value="dataset:0" selected>/);
});

check('output folder access remains above coverage, workflow and parameters on experiment details',()=>{
  const snapshot=freeze(fixture()), before=JSON.stringify(snapshot), ui=harness(snapshot);ui.click({group:'alpha'});
  const html=ui.app.innerHTML, output=html.indexOf('Generated outputs');
  assert.ok(output>=0 && output<html.indexOf('Explore parameter coverage'));
  assert.ok(output<html.indexOf('data-detail-section="parameters"'));
  assert.ok(output<html.indexOf('Why these launchers are grouped'));
  assert.match(html.slice(output,html.indexOf('Explore parameter coverage')),/results\/cora|results\/citeseer/);
  assert.equal(JSON.stringify(snapshot),before);
});

console.log(`${checks.length} usability UI integration checks passed. Synthetic DOM only; graphical appearance was not tested.`);
