'use strict';
// Isolated host regression harness. No scanner process, source writes or user settings.
const assert = require('assert/strict');
const path = require('path');
const Module = require('module');
const visibility = require('./media/visibility.js');
const storage = new Map(), fixtures = new Map();
let activating, failVisibilityWrites = false;
const disposable = {dispose(){}};
const clone = value => JSON.parse(JSON.stringify(value));
const uri = file => ({fsPath:file,toString:()=>file});
function fixture(root, revision=1) {
  const groups = [
    {id:'healthy',label:'src/train.py',members:['shared.sh','healthy.sh'],obsolete:false},
    {id:'obsolete',label:'src/removed.py',members:['shared.sh','old.sh'],obsolete:revision < 3},
    {id:'automatic',label:'src/returning.py',members:['returning.sh'],obsolete:revision < 3},
    {id:'hidden',label:'src/hidden.py',members:['hidden.sh'],obsolete:revision < 3},
    {id:'explicit',label:'src/explicit.py',members:['explicit.sh'],obsolete:revision < 3},
    {id:'unresolved',label:'Unresolved launcher',members:['unknown.sh'],entry_path:null},
  ].map(group=>({...group,basis:'Fixture entry point',folders:['runfiles']}));
  const runIds = [...new Set(groups.flatMap(group=>group.members))];
  return {schema:1,root,scan:{seconds:0.01,revision},groups,
    runs:runIds.map(id=>{const experiments=groups.filter(group=>group.members.includes(id)).map(group=>group.id);return {
      id,path:id,experiment:experiments[0],experiments,source:{path:id,line:1},job:{},commands:[],artifact_counts:{possible:0},result_folders:[]
    };}),traces:{}};
}
const vscode = {
  EventEmitter:class {event=()=>disposable;fire(){}dispose(){}},
  TreeItem:class {constructor(label){this.label=label;}},TreeItemCollapsibleState:{Collapsed:1},ThemeIcon:class {constructor(id){this.id=id;}},
  Uri:{file:uri,joinPath:(base,...parts)=>uri(path.join(base.fsPath,...parts))},ViewColumn:{Active:-1},ProgressLocation:{Notification:15},
  workspace:{workspaceFolders:[{uri:uri('/repository/a')}],registerTextDocumentContentProvider:()=>disposable,getConfiguration:()=>({get:()=> 'python3'})},
  commands:{registerCommand:(id,fn)=>{activating.commands.set(id,fn);return disposable;}},
  window:{createOutputChannel:()=>({appendLine(){},dispose(){}}),registerWebviewViewProvider:()=>disposable,
    createTreeView:(id,options)=>{if (id==='experimentExplorer.runs') activating.provider=options.treeDataProvider;return {visible:false,onDidChangeVisibility:()=>disposable,dispose(){}};},
    showErrorMessage:message=>activating.errors.push(message),showInformationMessage(){},
    withProgress:(_,fn)=>fn({},{onCancellationRequested:()=>disposable}),
    createWebviewPanel:()=>{const host=activating;const webview={cspSource:'webview:',asWebviewUri:value=>value.toString(),postMessage:message=>host.posted.push(message),onDidReceiveMessage:fn=>{host.receive=fn;return disposable;}};return {webview,reveal(){},onDidDispose:()=>disposable};}}
};
const originalLoad = Module._load;
Module._load = (name,...args)=>name === 'vscode' ? vscode : name === 'child_process' ? {execFile:(_python,_args,options,callback)=>{
  const next=clone(fixtures.get(options.cwd));
  setImmediate(()=>callback(null,JSON.stringify(next),''));return {kill(){}};
}} : originalLoad(name,...args);
const extension = require('./extension.js');
Module._load = originalLoad;
function activate() {
  const host={commands:new Map(),posted:[],errors:[]};activating=host;
  extension.activate({extensionUri:uri(__dirname),extensionPath:__dirname,subscriptions:[],workspaceState:{
    get:key=>storage.has(key) ? clone(storage.get(key)) : undefined,
    async update(key,value){
      if (key.startsWith('experimentExplorer.visibility.') && failVisibilityWrites) throw new Error('Storage full');
      storage.set(key,clone(value));
    }
  }});
  host.last=type=>host.posted.filter(message=>message.type === type).at(-1);
  host.send=message=>{activating=host;return host.receive(message);};
  host.command=async(id,...args)=>{activating=host;return host.commands.get('experimentExplorer.'+id)(...args);};
  return host;
}
const own = (snapshot,id)=>visibility.ownStatus(snapshot.visibility,'group',id);
const ids = host=>host.provider.getChildren().map(item=>item.groupId).filter(Boolean).sort();
const sendStatus=(host,root,id,status)=>host.send({type:'visibility',root,kind:'group',id,status});
const filter=(host,root,value)=>host.send({type:'visibilityFilter',root,filter:value});
(async()=>{
  const root='/repository/a', rootB='/repository/b';
  fixtures.set(root,fixture(root));fixtures.set(rootB,fixture(rootB));
  let seeded=visibility.sanitize();
  seeded=visibility.setStatus(seeded,'group','hidden','hidden');
  seeded=visibility.setStatus(seeded,'group','explicit','archived');
  seeded=visibility.setStatus(seeded,'run','healthy.sh','hidden');
  storage.set(visibility.storageKey(root),seeded);
  const host=activate();
  await host.command('openOverview');
  let snapshot=host.last('snapshot');
  assert.equal(own(snapshot,'obsolete'),'archived');
  assert.equal(own(snapshot,'automatic'),'archived');
  assert.equal(own(snapshot,'healthy'),'active');
  assert.equal(own(snapshot,'unresolved'),'active','unresolved alone is not evidence of an obsolete script');
  assert.equal(own(snapshot,'hidden'),'hidden');
  assert.equal(own(snapshot,'explicit'),'archived');
  assert.deepEqual(ids(host),['healthy','unresolved']);
  assert.equal(visibility.ownStatus(visibility.sanitize(storage.get(visibility.storageKey(root))),'group','obsolete'),'archived');
  assert.equal(snapshot.snapshot.groups.find(group=>group.id === 'obsolete').obsolete,true,'visibility does not rewrite scanner evidence');
  console.log('PASS: obsolete experiments start in Archived; healthy and unresolved experiments stay Active');

  const shared=snapshot.snapshot.runs.find(run=>run.id === 'shared.sh');
  assert.equal(visibility.runStatus(snapshot.visibility,shared,'healthy'),'active');
  assert.equal(visibility.runStatus(snapshot.visibility,shared,'obsolete'),'archived');
  assert.equal(visibility.ownStatus(snapshot.visibility,'run','healthy.sh'),'hidden');
  await filter(host,root,'archived');
  assert.deepEqual(ids(host),['automatic','explicit','obsolete']);
  const obsolete=host.provider.getChildren().find(item=>item.groupId === 'obsolete');
  assert.equal(host.provider.getChildren(obsolete).find(item=>item.runId === 'shared.sh').contextValue,'experimentRunInherited');
  console.log('PASS: shared launcher visibility follows its selected group and explicit user preferences survive');

  await sendStatus(host,root,'obsolete','active');
  await filter(host,root,'active');
  assert.ok(ids(host).includes('obsolete'));
  fixtures.set(root,fixture(root,2));
  await host.command('refresh');
  snapshot=host.last('snapshot');
  assert.equal(own(snapshot,'obsolete'),'active','explicit Restore is retained even while the script is absent');
  assert.ok(ids(host).includes('obsolete'));
  const reloaded=activate();
  await reloaded.command('openOverview');
  assert.equal(own(reloaded.last('snapshot'),'obsolete'),'active','Restore survives a new extension activation');
  console.log('PASS: Restore overrides the obsolete default through rescans and extension reloads');

  await sendStatus(reloaded,root,'obsolete','archived');
  fixtures.set(root,fixture(root,3));
  await reloaded.command('refresh');
  snapshot=reloaded.last('snapshot');
  assert.equal(own(snapshot,'automatic'),'active','the automatic archive clears when the source returns');
  assert.equal(own(snapshot,'obsolete'),'archived','an explicit archive remains after the source returns');
  assert.equal(own(snapshot,'explicit'),'archived');
  assert.equal(own(snapshot,'hidden'),'hidden');
  console.log('PASS: returning source clears only automatic archival, preserving explicit hide/archive choices');

  const before=clone(snapshot), published=reloaded.posted.filter(message=>message.type === 'snapshot').length;
  vscode.workspace.workspaceFolders=[{uri:uri(rootB)}];
  failVisibilityWrites=true;
  await reloaded.command('refresh');
  failVisibilityWrites=false;
  assert.equal(reloaded.posted.filter(message=>message.type === 'snapshot').length,published,'failed persistence cannot publish a partial new snapshot');
  assert.deepEqual(reloaded.last('snapshot'),before);
  assert.match(reloaded.last('error').message,/Storage full/);
  assert.equal(storage.has(visibility.storageKey(rootB)),false);
  await reloaded.command('refresh');
  snapshot=reloaded.last('snapshot');
  assert.equal(snapshot.snapshot.root,rootB);
  assert.equal(own(snapshot,'obsolete'),'archived');
  assert.equal(own(snapshot,'hidden'),'archived','root A hide preferences are not reused in root B');
  assert.equal(visibility.ownStatus(snapshot.visibility,'run','healthy.sh'),'active');
  await sendStatus(reloaded,rootB,'obsolete','active');
  vscode.workspace.workspaceFolders=[{uri:uri(root)}];
  await reloaded.command('refresh');
  assert.equal(reloaded.last('snapshot').snapshot.root,root);
  assert.equal(own(reloaded.last('snapshot'),'obsolete'),'archived');
  assert.equal(own(reloaded.last('snapshot'),'hidden'),'hidden');
  console.log('PASS: defaults and overrides stay repository-local and failed storage leaves the prior snapshot intact');
  console.log('5 obsolete-archive host checks passed.');
})().catch(error=>{console.error(error);process.exitCode=1;});
