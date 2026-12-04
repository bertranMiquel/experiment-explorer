'use strict';
// Isolated VS Code host harness: no scanner process, no source writes, no user settings.
const assert = require('assert/strict');
const path = require('path');
const Module = require('module');
const o = require('./media/organization.js');
const commands = new Map(), storage = new Map(), errors = [], posted = [];
let provider, treeOptions, onMessage, webview, rejectWrites = false, copied, blockWrite;
const uri = file=>({fsPath:file,toString:()=>file});
const disposable = {dispose(){}};
const source = root=>({schema:1,root,scan:{seconds:0.01},groups:[{id:'g',label:'src/train.py',members:['run.sh','second.sh'],basis:'Same entry point',folders:['runfiles']}],
  runs:['run.sh','second.sh'].map(id=>({id,path:id,experiment:'g',experiments:['g'],source:{path:id,line:1},job:{},commands:[],artifact_counts:{possible:0},result_folders:[
    {path:'results/plots',display:'results/plots',exists:true,source:{path:'results/plots',kind:'directory'}},
    {path:null,display:'${DEST}/plots'}, {path:'&',display:'&'},
    {path:'results/missing',display:'results/missing',source:{path:'results/missing',kind:'directory'}},
    {path:'results/wrong-source',display:'results/wrong-source',exists:true,source:{path:'elsewhere',kind:'directory'}}
  ]})),traces:{}});
const initialA = source('/repository/a');
const vscode = {
  EventEmitter:class {event=()=>disposable; fire(){} dispose(){}},
  TreeItem:class {constructor(label){this.label=label;}},TreeItemCollapsibleState:{Collapsed:1},ThemeIcon:class {constructor(id){this.id=id;}},
  DataTransferItem:class {constructor(value){this.value=value;} async asString(){return this.value;}},
  Uri:{file:uri,joinPath:(base,...parts)=>uri(path.join(base.fsPath,...parts))},ViewColumn:{Active:-1},ProgressLocation:{Notification:15},
  env:{clipboard:{async writeText(value){copied=value;}}},
  workspace:{workspaceFolders:[{uri:uri('/repository/a')}],registerTextDocumentContentProvider:()=>disposable,
    getConfiguration:()=>({get:()=> 'python3'})},
  commands:{registerCommand:(id,fn)=>{commands.set(id,fn);return disposable;}},
  window:{createOutputChannel:()=>({appendLine(){},dispose(){}}),
    registerWebviewViewProvider:()=>disposable,
    createTreeView:(id,options)=>{if (id==='experimentExplorer.runs') {treeOptions=options;provider=options.treeDataProvider;}return {visible:false,onDidChangeVisibility:()=>disposable,dispose(){}};},
    showErrorMessage:message=>errors.push(message),showInformationMessage(){},
    withProgress:(_,fn)=>fn({},{onCancellationRequested:()=>disposable}),
    createWebviewPanel:()=>{webview={cspSource:'webview:',asWebviewUri:value=>value.toString(),postMessage:message=>posted.push(message),onDidReceiveMessage:fn=>{onMessage=fn;return disposable;}};return {webview,reveal(){},onDidDispose:()=>disposable};}}
};
const context = {extensionUri:uri(__dirname),extensionPath:__dirname,subscriptions:[],workspaceState:{
  get:key=>storage.has(key) ? JSON.parse(JSON.stringify(storage.get(key))) : undefined,
  async update(key,value){
    if (key.startsWith('experimentExplorer.organization.') && blockWrite) await blockWrite;
    if (key.startsWith('experimentExplorer.organization.') && rejectWrites) throw new Error('Storage full');
    storage.set(key,JSON.parse(JSON.stringify(value)));
  }
}};
const originalLoad = Module._load;
Module._load = (name,...args)=>name === 'vscode' ? vscode : name === 'child_process' ? {execFile:(_python,_args,options,callback)=>{
  setImmediate(()=>callback(null,JSON.stringify(source(options.cwd)),''));return {kill(){}};
}} : originalLoad(name,...args);
require('./extension.js').activate(context);
Module._load = originalLoad;
const last = type=>posted.filter(message=>message.type === type).at(-1);
const send = (action,extra={})=>onMessage({type:'organization',root:'/repository/a',...action,...extra});
const update = patch=>send({action:'updateItem',kind:'group',id:'g',patch});

(async()=>{
  await commands.get('experimentExplorer.openOverview')();
  assert.deepEqual(last('snapshot').organization,o.sanitize());
  assert.match(webview.html,/organization\.js/);
  assert.equal(provider.getChildren()[0].label,'src/train.py');
  await send({action:'updateItem',kind:'group',id:'g',patch:{name:'Direction experiment',description:'Trains and evaluates edge-direction variants.'}},{requestId:'rename:1'});
  assert.equal(last('organization').requestId,'rename:1');
  assert.equal(last('organization').organization.groups.g.name,'Direction experiment');
  assert.equal(provider.getChildren()[0].label,'Direction experiment');
  assert.equal(last('snapshot').snapshot.groups[0].label,initialA.groups[0].label,'friendly metadata does not rewrite extracted labels');
  assert.ok(storage.has(o.storageKey('/repository/a')));
  console.log('PASS: repository metadata persists and updates labels only after acknowledgement');

  const before = JSON.stringify(storage.get(o.storageKey('/repository/a'))), messages = posted.length;
  await send({action:'updateItem',kind:'group',id:'absent',patch:{name:'Wrong'}});
  await send({action:'updateItem',kind:'group',id:'g',patch:{name:'Wrong'}},{root:'/repository/b'});
  await send({action:'updateItem',kind:'run',id:'run.sh',groupId:'not-a-parent',patch:{name:'Wrong'}});
  assert.equal(JSON.stringify(storage.get(o.storageKey('/repository/a'))),before);
  assert.equal(posted.length,messages);
  await send({action:'updateItem',kind:'group',id:'absent',patch:{name:'Wrong'}},{requestId:'stale:group'});
  assert.equal(last('error').requestId,'stale:group');
  assert.equal(last('error').root,'/repository/a');
  assert.match(last('error').message,/no longer available/);
  await send({action:'updateItem',kind:'run',id:'run.sh',groupId:'not-a-parent',patch:{name:'Wrong'}},{requestId:'stale:membership'});
  assert.equal(last('error').requestId,'stale:membership');
  const afterStale = posted.length;
  await send({action:'updateItem',kind:'group',id:'absent',patch:{name:'Wrong'}},{root:'/repository/b',requestId:'wrong:root'});
  assert.equal(posted.length,afterStale,'cross-repository requests remain ignored');
  await update({description:7});
  assert.match(last('error').message,/Description/);
  assert.equal(JSON.stringify(storage.get(o.storageKey('/repository/a'))),before);
  console.log('PASS: unknown IDs, wrong roots, invalid membership and field types cannot change metadata');

  rejectWrites = true;
  await send({action:'updateItem',kind:'group',id:'g',patch:{name:'Not saved'}},{requestId:'failed:2'});
  assert.equal(last('error').requestId,'failed:2');
  assert.equal(provider.getChildren()[0].label,'Direction experiment');
  assert.equal(JSON.stringify(storage.get(o.storageKey('/repository/a'))),before);
  rejectWrites = false;
  let unblock;
  blockWrite = new Promise(resolve=>{unblock=resolve;});
  const first = update({tags:['baseline']}), second = update({description:'Compares graph variants after training.'});
  unblock(); blockWrite = null;
  await Promise.all([first,second]);
  assert.deepEqual(last('organization').organization.groups.g.tags,['baseline']);
  assert.equal(last('organization').organization.groups.g.description,'Compares graph variants after training.');
  console.log('PASS: failed writes keep drafts unsaved and serialized later writes preserve both updates');

  await send({action:'createCollection',id:'c:paper',name:'Paper'});
  await update({collectionIds:['c:paper']});
  let folders = provider.getChildren();
  assert.deepEqual(folders.map(item=>item.label),['Paper','Unfiled']);
  const grouped = provider.getChildren(folders[0]);
  assert.equal(grouped[0].label,'Direction experiment');
  assert.equal(provider.getChildren(grouped[0]).length,2);
  assert.match(grouped[0].description,/2\/2 launchers/);
  assert.equal(provider.getChildren(folders[1]).length,0);
  await send({action:'updateItem',kind:'run',id:'run.sh',patch:{name:'Reverse graph variant'}});
  assert.equal(provider.getChildren(grouped[0])[0].label,'Reverse graph variant');
  const transfer = new Map();
  treeOptions.dragAndDropController.handleDrag([grouped[0]],transfer);
  await treeOptions.dragAndDropController.handleDrop(folders[1],transfer);
  assert.equal(provider.getChildren(provider.getChildren()[1])[0].groupId,'g');
  await send({action:'updateItem',kind:'run',id:'run.sh',patch:{collectionIds:['c:paper']}});
  const subset = provider.getChildren(provider.getChildren()[0])[0];
  assert.match(subset.description,/1\/2 launchers/,'collection count uses the same scoped membership as its children');
  assert.equal(provider.getChildren(subset).length,1);
  const unfiled = provider.getChildren(provider.getChildren()[1])[0];
  assert.match(unfiled.description,/1\/2 launchers/);
  assert.equal(provider.getChildren(unfiled)[0].runId,'second.sh');
  assert.equal(last('organization').organization.groups.g.description,'Compares graph variants after training.');
  console.log('PASS: shallow virtual collections and native drag/drop preserve experiments and notes');

  await onMessage({type:'copyFolder',root:'/repository/a',path:'../../etc/passwd'});
  await onMessage({type:'copyFolder',root:'/repository/b',path:'results/plots'});
  assert.equal(copied,undefined);
  await onMessage({type:'copyFolder',root:'/repository/a',path:'results/plots'});
  assert.equal(copied,'results/plots');
  for (const candidate of ['${DEST}/plots','&','results/missing','results/wrong-source']) {
    await onMessage({type:'copyFolder',root:'/repository/a',path:candidate});
    assert.equal(copied,'results/plots','reject unverified output folder '+candidate);
  }
  assert.equal(last('copied').root,'/repository/a');
  console.log('PASS: output copy accepts only verified existing directory paths in the current repository snapshot');

  const view = {action:'saveView',id:'v:one',name:'Baseline',query:'direction',collectionId:'c:paper',tag:'baseline',sortBy:'name',onlyRepresentatives:false,visibilityFilter:'active'};
  await send(view);
  await commands.get('experimentExplorer.refresh')();
  assert.equal(last('snapshot').organization.groups.g.name,'Direction experiment');
  assert.equal(last('snapshot').organization.savedViews[0].name,'Baseline');
  vscode.workspace.workspaceFolders=[{uri:uri('/repository/b')}];
  await commands.get('experimentExplorer.refresh')();
  assert.deepEqual(last('snapshot').organization,o.sanitize());
  await onMessage({type:'organization',root:'/repository/b',action:'updateItem',kind:'group',id:'g',patch:{name:'Other repository'}});
  vscode.workspace.workspaceFolders=[{uri:uri('/repository/a')}];
  await commands.get('experimentExplorer.refresh')();
  assert.equal(last('snapshot').organization.groups.g.name,'Direction experiment');
  assert.equal(last('snapshot').organization.savedViews[0].query,'direction');
  assert.equal(storage.get(o.storageKey('/repository/b')).groups.g.name,'Other repository');
  assert.equal(source('/repository/a').groups[0].label,'src/train.py');
  console.log('PASS: rescanning restores edits and saved views without leaking metadata across repositories');
  console.log('6 organization-host checks passed.');
})().catch(error=>{console.error(error);process.exitCode=1;});
