'use strict';
// Isolated VS Code host harness. Scanner output, editor events and clipboard/UI
// APIs are mocked; no project commands or source/output writes are performed.
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const visibilityModel = require('./media/visibility.js');
const organizationModel = require('./media/organization.js');
const clone = value=>JSON.parse(JSON.stringify(value));
const disposable = {dispose(){}};
const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'experiment-related-host-'));
const rootA=path.join(temporary,'repository-a'), rootB=path.join(temporary,'repository-b');
const uri=(file,scheme='file')=>({scheme,fsPath:file,path:file,toString:()=>scheme+':'+file});
const source=(file,line=1)=>({path:file,line});
const RUN_A='runfiles/train/cora.sh',RUN_B='runfiles/train/pubmed.sh',RUN_C='runfiles/analyze.sh',RUN_OLD='runfiles/old.sh';
for(const root of [rootA,rootB]) {
  for(const file of [RUN_A,RUN_B,RUN_C,RUN_OLD,'src/train.py','src/ops.py','scripts/analyze.py','unrelated.txt',
    'results/cora/plot.png','results/pubmed/embeddings.npy','results/shared/accuracy.csv','results/old/result.csv']) {
    const full=path.join(root,file);fs.mkdirSync(path.dirname(full),{recursive:true});fs.writeFileSync(full,'fixture\n');
  }
}
const outside=path.join(temporary,'outside.py');fs.writeFileSync(outside,'fixture\n');
fs.symlinkSync(outside,path.join(rootA,'src','outside.py'));

function fixture(root) {
  const runs=[
    {id:RUN_A,group:'train',entry:'src/train.py',folder:'results/cora'},
    {id:RUN_B,group:'train',entry:'src/train.py',folder:'results/pubmed'},
    {id:RUN_C,group:'analyze',entry:'scripts/analyze.py',folder:'results/shared'},
    {id:RUN_OLD,group:'old',entry:'src/removed.py',folder:'results/old'}
  ].map(item=>({id:item.id,path:item.id,experiment:item.group,experiments:[item.group],
    source:source(item.id),job:{},artifact_counts:{possible:0},logs:[],
    commands:[{entry:item.entry,entry_source:source(item.entry),trace:item.entry,module:false,source:source(item.id,8),
      raw:'python '+item.entry+' --output-dir '+item.folder,arguments:{'output-dir':[item.folder]},positionals:[],datasets:[]}],
    result_folders:[{path:item.folder,display:item.folder,role:'generated',origin:'runfile',
      source:{path:item.folder,kind:'directory'},declarations:[{role:'generated',command_index:0,
        source:source(item.id,8),reason:'Declared output directory.'}]}]
  }));
  runs.find(run=>run.id===RUN_B).result_folders.push({path:'results/shared',display:'results/shared',role:'generated',
    source:{path:'results/shared',kind:'directory'},declarations:[{role:'generated',command_index:0,source:source(RUN_B,8)}]});
  return {schema:1,root,scan:{seconds:0.01},groups:[
    {id:'train',label:'src/train.py',entry_path:'src/train.py',members:[RUN_A,RUN_B],obsolete:false,command_count:2},
    {id:'analyze',label:'scripts/analyze.py',entry_path:'scripts/analyze.py',members:[RUN_C],obsolete:false,command_count:1},
    {id:'old',label:'src/removed.py',entry_path:'src/removed.py',members:[RUN_OLD],obsolete:true,command_count:1}
  ].map(group=>({...group,basis:'Same canonical Python entry file.',folders:['runfiles'],
    occurrences:group.members.map(run=>({run,command:0})),stages:[{entry_source:source(group.entry_path)}]})),runs,
  traces:{
    'src/train.py':{code:{entry:source('src/train.py'),modules:['src/train.py','src/ops.py'],
      calls:[{name:'train',source:source('src/train.py',20),target:source('src/ops.py',20)}]}},
    'scripts/analyze.py':{code:{entry:source('scripts/analyze.py'),modules:['scripts/analyze.py','src/ops.py'],
      calls:[{name:'evaluate',source:source('scripts/analyze.py',20),target:source('src/ops.py',45)}]}},
    'src/removed.py':{code:{entry:source('src/removed.py'),calls:[]}}
  }};
}

const commands=new Map(),storage=new Map(),errors=[],executed=[],posted=[],views=new Map();
const editorListeners=[],tabListeners=[];
let provider,tree,receive,sidebarReceive,scanCount=0,panelCount=0,changeCount=0,storageCount=0;
const vscode={
  EventEmitter:class {event=()=>disposable;fire(){changeCount++;}dispose(){}},
  TreeItem:class {constructor(label){this.label=label;}},
  TreeItemCollapsibleState:{None:0,Collapsed:1,Expanded:2},
  ThemeIcon:class {constructor(id,color){this.id=id;this.color=color;}},
  ThemeColor:class {constructor(id){this.id=id;}},
  DataTransferItem:class {constructor(value){this.value=value;}async asString(){return this.value;}},
  Uri:{file:uri,joinPath:(base,...parts)=>uri(path.join(base.fsPath,...parts))},
  ViewColumn:{Active:-1},ProgressLocation:{Notification:15},
  workspace:{workspaceFolders:[{uri:uri(rootA)}],registerTextDocumentContentProvider:()=>disposable,
    getConfiguration:()=>({get:()=> 'python3'})},
  commands:{registerCommand:(id,fn)=>{commands.set(id,fn);return disposable;},
    executeCommand:async(id,...args)=>{executed.push([id,...args]);return commands.get(id)?.(...args);}},
  window:{activeTextEditor:{document:{uri:uri(path.join(rootA,RUN_A))}},
    tabGroups:{activeTabGroup:{activeTab:null},onDidChangeTabs:fn=>{tabListeners.push(fn);return disposable;},
      onDidChangeTabGroups:fn=>{tabListeners.push(fn);return disposable;}},
    onDidChangeActiveTextEditor:fn=>{editorListeners.push(fn);return disposable;},
    createOutputChannel:()=>({appendLine(){},dispose(){}}),
    registerWebviewViewProvider:(id,view)=>{views.set(id,view);return disposable;},
    createTreeView:(id,options)=>{if (id==='experimentExplorer.current') return {visible:false,onDidChangeVisibility:()=>disposable,dispose(){}};provider=options.treeDataProvider;return tree={visible:false,
      onDidChangeVisibility:()=>disposable,reveals:[],async reveal(item,options){this.reveals.push({item,options});},dispose(){}};},
    showErrorMessage:message=>errors.push(message),showInformationMessage(){},
    withProgress:(_,fn)=>fn({},{onCancellationRequested:()=>disposable}),
    createWebviewPanel:()=>{panelCount++;const webview={cspSource:'webview:',asWebviewUri:value=>value.toString(),
      postMessage:message=>posted.push(clone(message)),onDidReceiveMessage:fn=>{receive=fn;return disposable;}};
      return {webview,reveal(){},onDidDispose:()=>disposable};}
  }
};
const context={extensionUri:uri(__dirname),extensionPath:__dirname,subscriptions:[],workspaceState:{
  get:key=>storage.has(key)?clone(storage.get(key)):undefined,
  async update(key,value){storageCount++;storage.set(key,clone(value));}
}};
const originalLoad=Module._load;
Module._load=(name,...args)=>name==='vscode'?vscode:name==='child_process'?{execFile:(_python,_args,options,callback)=>{
  scanCount++;setImmediate(()=>callback(null,JSON.stringify(fixture(options.cwd)),''));return {kill(){}};
}}:originalLoad(name,...args);
try {require('./extension.js').activate(context);} finally {Module._load=originalLoad;}
const last=type=>posted.slice().reverse().find(message=>message.type===type);
const settle=()=>new Promise(resolve=>setImmediate(resolve));
async function changedSince(previousChanges,message='editor context eventually refreshes the tree') {
  const deadline=Date.now()+1500;
  while(changeCount===previousChanges&&Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,2));
  assert.ok(changeCount>previousChanges,message);await settle();
}
async function active(file,scheme='file') {
  const previousChanges=changeCount;
  vscode.window.tabGroups.activeTabGroup.activeTab=null;
  vscode.window.activeTextEditor=file?{document:{uri:uri(file,scheme)}}:undefined;
  for(const listener of editorListeners) await listener(vscode.window.activeTextEditor);
  if(file) await changedSince(previousChanges);
  await settle();
}
async function activeTab(input,{expectChange=true,staleText}={}) {
  const previousChanges=changeCount;
  vscode.window.activeTextEditor=staleText?{document:{uri:uri(staleText)}}:undefined;
  vscode.window.tabGroups.activeTabGroup={activeTab:{input}};
  for(const listener of editorListeners) listener(vscode.window.activeTextEditor);
  for(const listener of tabListeners) listener({changed:[vscode.window.tabGroups.activeTabGroup.activeTab],opened:[],closed:[]});
  if(expectChange) await changedSince(previousChanges,'custom/diff editor tab eventually refreshes the tree');
  else await new Promise(resolve=>setTimeout(resolve,10));
}
let checks=0;
function passed(message){checks++;console.log('PASS:',message);}

const pinned=()=>provider.getChildren().find(item=>item.relatedRoot);
const relatedGroups=()=>pinned()?provider.getChildren(pinned()):[];
const groupIds=()=>relatedGroups().map(item=>item.groupId).sort();
const relatedRuns=id=>{
  const group=relatedGroups().find(item=>item.groupId===id);
  return group?provider.getChildren(group).map(item=>item.runId).sort():[];
};
const ordinaryGroups=()=>provider.getChildren().filter(item=>item.groupId&&!item.relatedContext);
const requirePinned=()=>{
  const item=pinned();assert.ok(item,'matching context gets a pinned related section');
  assert.equal(item.repositoryRoot,rootA);assert.equal(item.id,'related:'+rootA);return item;
};

(async()=>{
  assert.ok(editorListeners.length,'host listens to editor changes');
  assert.ok(commands.has('experimentExplorer.highlightRelated'));
  assert.ok(commands.has('experimentExplorer.clearRelated'));
  await commands.get('experimentExplorer.openOverview')();
  assert.equal(scanCount,1);
  const initial=last('snapshot');
  assert.equal(visibilityModel.ownStatus(initial.visibility,'group','old'),'archived');
  requirePinned();
  assert.deepEqual(groupIds(),['train']);assert.deepEqual(relatedRuns('train'),[RUN_A]);
  const selected=relatedGroups()[0];
  assert.equal(selected.relatedContext,true);assert.ok(selected.relatedMatch);
  assert.equal(selected.relatedMatch.kind,'launcher');assert.equal(selected.relatedMatch.basis,'fact');
  assert.equal(provider.getParent(selected).id,pinned().id);
  assert.ok(ordinaryGroups().find(item=>item.groupId==='train').relatedMatch);
  passed('the initially open runfile highlights its experiment after the first scan');

  const beforeScans=scanCount,beforePanels=panelCount,beforeStorage=storageCount;
  await active(path.join(rootA,'src/train.py'));
  assert.deepEqual(groupIds(),['train']);assert.deepEqual(relatedRuns('train'),[RUN_A,RUN_B].sort());
  assert.equal(relatedGroups()[0].relatedMatch.kind,'entry');assert.equal(relatedGroups()[0].relatedMatch.basis,'fact');
  await active(path.join(rootA,'src/ops.py'));
  assert.deepEqual(groupIds(),['analyze','train']);
  assert.deepEqual(relatedRuns('train'),[RUN_A,RUN_B].sort());assert.deepEqual(relatedRuns('analyze'),[RUN_C]);
  assert.ok(relatedGroups().every(item=>item.relatedMatch.basis==='possible'));
  assert.equal(scanCount,beforeScans);assert.equal(panelCount,beforePanels);assert.equal(storageCount,beforeStorage);
  passed('entry points and shared traced Python modules highlight all related experiments without scans or writes');

  await active(path.join(rootA,'results/cora/plot.png'));
  assert.deepEqual(groupIds(),['train']);assert.deepEqual(relatedRuns('train'),[RUN_A]);
  assert.match(pinned().label,/plot\.png/);
  const contextMatch=relatedGroups()[0].relatedMatch;
  assert.equal(contextMatch.basis,'possible','output containment preserves uncertainty about run ownership');
  await active(path.join(rootA,'results/shared/accuracy.csv'));
  assert.deepEqual(groupIds(),['analyze','train']);assert.deepEqual(relatedRuns('train'),[RUN_B]);
  assert.ok(relatedGroups().every(item=>item.relatedMatch.basis==='possible'));
  await commands.get('experimentExplorer.highlightRelated')(uri(path.join(rootA,'results/pubmed')));
  assert.deepEqual(groupIds(),['train']);assert.deepEqual(relatedRuns('train'),[RUN_B]);
  assert.equal(tree.reveals.at(-1).item.groupId,'train');
  assert.equal(tree.reveals.at(-1).options.select,true);assert.equal(tree.reveals.at(-1).options.focus,false);
  assert.equal(scanCount,beforeScans);assert.equal(storageCount,beforeStorage);
  passed('opened generated files and the Explorer folder command match the declared destination and reveal the experiment');

  assert.ok(tabListeners.length>=2,'host follows active tab and editor-group changes');
  await activeTab({uri:uri(path.join(rootA,'results/pubmed')),viewType:'test.resultsFolder'});
  assert.deepEqual(groupIds(),['train']);assert.deepEqual(relatedRuns('train'),[RUN_B]);
  assert.equal(vscode.window.activeTextEditor,undefined);
  assert.match(pinned().label,/pubmed/);
  await activeTab({uri:uri(path.join(rootA,'results/cora/plot.png')),viewType:'imagePreview.previewEditor'});
  assert.deepEqual(groupIds(),['train']);assert.deepEqual(relatedRuns('train'),[RUN_A]);
  assert.equal(relatedGroups()[0].relatedMatch.basis,'possible');
  assert.equal(scanCount,beforeScans);assert.equal(storageCount,beforeStorage);assert.equal(panelCount,beforePanels);
  passed('folder and image tabs automatically highlight their output experiments without a text editor or context command');

  await activeTab({original:uri(path.join(rootA,'unrelated.txt')),modified:uri(path.join(rootA,'src/ops.py'))});
  assert.deepEqual(groupIds(),['analyze','train']);
  await activeTab({uri:uri(path.join(rootA,'results/shared')),viewType:'test.resultsFolder'},
    {staleText:path.join(rootA,'unrelated.txt')});
  assert.deepEqual(groupIds(),['analyze','train']);
  assert.ok(relatedGroups().every(item=>item.relatedMatch.kind==='output'),
    'the active split editor tab takes precedence over a stale text-editor object');
  const beforeBackground=changeCount;
  for(const listener of tabListeners) listener({changed:[{input:{uri:uri(path.join(rootA,RUN_OLD))},isActive:false}],opened:[],closed:[]});
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(changeCount,beforeBackground,'background tab updates do not recompute an unchanged active resource');
  passed('diff and split editor groups follow the active resource while background tab changes are ignored');

  const opaqueBefore=pinned().id,opaqueRuns=relatedRuns('train');
  await activeTab({viewType:'test.opaqueWebview'},{expectChange:false});
  assert.equal(pinned().id,opaqueBefore);assert.deepEqual(relatedRuns('train'),opaqueRuns);
  vscode.window.tabGroups.activeTabGroup={activeTab:{input:{uri:uri(path.join(rootA,'results/pubmed')),viewType:'test.resultsFolder'}}};
  for(const listener of tabListeners) listener({changed:[vscode.window.tabGroups.activeTabGroup.activeTab],opened:[],closed:[]});
  await commands.get('experimentExplorer.clearRelated')();
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(pinned(),undefined,'clearing a queued tab update cannot immediately restore the same highlight');
  passed('opaque webviews retain the last known resource and Clear cancels a queued tab follow');

  const noAutoReveal=tree.reveals.length;
  await active(path.join(rootA,RUN_A));
  assert.equal(tree.reveals.length,noAutoReveal,'a hidden sidebar is not revealed automatically');
  tree.visible=true;
  await active(path.join(rootA,'src/ops.py'));
  assert.equal(tree.reveals.at(-1).item.relatedRoot,true,'ambiguous source keeps every related experiment visible');
  assert.equal(tree.reveals.at(-1).options.focus,false);
  tree.visible=false;
  const relatedBefore=pinned();
  await active(null);
  assert.equal(pinned().id,relatedBefore.id,'moving focus to a webview retains the last resource context');
  passed('automatic reveal is limited to a visible sidebar and preserves editor focus and webview context');

  await active(path.join(rootA,'unrelated.txt'));
  assert.equal(pinned(),undefined);
  assert.ok(ordinaryGroups().every(item=>!item.relatedMatch));
  await active(path.join(rootA,RUN_A));requirePinned();
  await active(path.join(rootA,'src/train.py'),'untitled');assert.equal(pinned(),undefined);
  await active(path.join(rootA,'src/outside.py'));assert.equal(pinned(),undefined);
  await active(outside);assert.equal(pinned(),undefined);
  await active(path.join(rootA,'results/cora-missing/plot.png'));assert.equal(pinned(),undefined);
  await active(path.join(rootA,RUN_A));requirePinned();
  await commands.get('experimentExplorer.clearRelated')();assert.equal(pinned(),undefined);
  passed('unrelated, non-file, escaping and missing paths clear highlights; a manual reset also clears them');

  // The normal search/status view remains intact; the pinned section is a
  // temporary navigation aid and explicitly retains the stored status.
  const sidebarMessages=[];
  const sidebar={webview:{cspSource:'webview:',asWebviewUri:value=>value.toString(),
    postMessage:message=>sidebarMessages.push(clone(message)),onDidReceiveMessage:fn=>{sidebarReceive=fn;return disposable;}},
    onDidDispose:()=>disposable};
  views.get('experimentExplorer.search').resolveWebviewView(sidebar);
  await sidebarReceive({type:'ready'});
  await sidebarReceive({type:'search',root:rootA,query:'no-matching-query'});
  const serialized=JSON.stringify([...storage]),writes=storageCount;
  await active(path.join(rootA,RUN_OLD));
  assert.deepEqual(groupIds(),['old']);assert.deepEqual(relatedRuns('old'),[RUN_OLD]);
  assert.match(relatedGroups()[0].description,/archived/);
  assert.match(relatedGroups()[0].contextValue,/Archived/);
  assert.equal(ordinaryGroups().length,0,'ordinary tree continues to honor the search and Active view');
  const state=sidebarMessages.filter(message=>message.type==='searchState').at(-1);
  assert.equal(state.query,'no-matching-query');assert.equal(state.visibility,'active');
  assert.equal(JSON.stringify([...storage]),serialized);assert.equal(storageCount,writes);
  assert.equal(visibilityModel.ownStatus(storage.get(visibilityModel.storageKey(rootA)),'group','old'),'archived');
  await commands.get('experimentExplorer.clearRelated')();assert.equal(pinned(),undefined);
  passed('archived/search-excluded matches get temporary shortcuts without restoring or changing user filters');

  await receive({type:'visibility',root:rootA,kind:'run',id:RUN_A,status:'hidden',groupId:'train'});
  await receive({type:'organization',root:rootA,action:'createCollection',id:'collection:paper',name:'Paper'});
  await receive({type:'organization',root:rootA,action:'updateItem',kind:'group',id:'train',patch:{collectionIds:['collection:paper']}});
  const hiddenStorage=JSON.stringify([...storage]);
  await active(path.join(rootA,RUN_A));
  assert.deepEqual(groupIds(),['train']);assert.deepEqual(relatedRuns('train'),[RUN_A]);
  assert.match(provider.getChildren(relatedGroups()[0])[0].description,/hidden/);
  assert.deepEqual(organizationModel.item(storage.get(organizationModel.storageKey(rootA)),'group','train').collectionIds,['collection:paper']);
  assert.equal(JSON.stringify([...storage]),hiddenStorage);
  passed('hidden launchers remain discoverable through context without changing their status or collection assignments');

  const slowFile=path.join(rootA,RUN_B), realpath=fs.promises.realpath;
  let unblock,started;
  const gate=new Promise(resolve=>{unblock=resolve;}), begun=new Promise(resolve=>{started=resolve;});
  fs.promises.realpath=async file=>{
    if(file===slowFile){started();await gate;}
    return realpath(file);
  };
  try {
    vscode.window.activeTextEditor={document:{uri:uri(slowFile)}};
    for(const listener of editorListeners) listener(vscode.window.activeTextEditor);
    await begun;
    await active(path.join(rootA,'unrelated.txt'));
    unblock();await settle();await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(pinned(),undefined,'a slow previous resource must not replace the newer unrelated editor');
  } finally {unblock();fs.promises.realpath=realpath;}
  passed('a delayed prior editor resolution cannot overwrite a newer context');

  await active(path.join(rootA,RUN_A));
  vscode.workspace.workspaceFolders=[{uri:uri(rootB)}];
  await commands.get('experimentExplorer.refresh')();
  assert.equal(last('snapshot').snapshot.root,rootB);assert.equal(pinned(),undefined);
  await active(path.join(rootB,RUN_B));
  assert.equal(pinned().repositoryRoot,rootB);assert.deepEqual(groupIds(),['train']);
  assert.deepEqual(relatedRuns('train'),[RUN_B]);
  assert.ok(relatedGroups().every(item=>item.repositoryRoot===rootB));
  assert.equal(errors.length,0);assert.equal(panelCount,beforePanels);
  assert.equal(organizationModel.item(organizationModel.sanitize(storage.get(organizationModel.storageKey(rootA))),'group','train').name,undefined);
  passed('repository switches discard old path associations and rebuild context for the current repository');
  console.log(checks+' related-context host checks passed.');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{
  fs.rmSync(temporary,{recursive:true,force:true});
});
