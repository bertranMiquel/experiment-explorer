'use strict';
// Isolated VS Code host: scans and editor buffers are mocked; no jobs or source writes.
const assert = require('assert/strict');
const path = require('path');
const Module = require('module');
const organizationModel = require('./media/organization.js');
const visibilityModel = require('./media/visibility.js');
const clone = value=>JSON.parse(JSON.stringify(value));
const disposable = {dispose(){}};
const ROOT_A='/repository/usability-a', ROOT_B='/repository/usability-b';
const uri = file=>({scheme:'file',fsPath:file,path:file,toString:()=> 'file:'+file});
const source = (file,line=1)=>({path:file,line});
function fixture(root) {
  const groups=[['train','src/train.py',['runfiles/train-a.sh','runfiles/train-b.sh']],
    ['rewire','src/rewire.py',['runfiles/rewire.sh']],['obsolete','src/deleted.py',['runfiles/deleted.sh']]]
    .map(([id,entry,members])=>({id,label:entry,entry_path:entry,members,modified:Date.now()/1000-86400,
      basis:'Same canonical Python entry file.',folders:['runfiles'],obsolete:id==='obsolete',
      stages:[{entry_source:source(entry)}],occurrences:members.map(run=>({run,command:0}))}));
  const runs=groups.flatMap(group=>group.members.map(id=>({id,path:id,experiment:group.id,experiments:[group.id],
    modified:group.modified,source:source(id),job:{},logs:[],artifact_counts:{possible:0},
    result_folders:[{path:'results/'+group.id,display:'results/'+group.id,evidence:'Declared output argument',basis:'fact'}],
    commands:[{raw:'python '+group.entry_path+' --output results/'+group.id,entry:group.entry_path,
      entry_source:source(group.entry_path),source:source(id,8),trace:group.entry_path,
      arguments:{output:['results/'+group.id]},positionals:[],datasets:[]}]})));
  return {schema:1,root,scan:{seconds:0.01},groups,runs,traces:{
    'src/train.py':{code:{entry:source('src/train.py'),modules:['src/train.py'],calls:[]}}
  }};
}
const commands=new Map(),storage=new Map(),posted=[],errors=[],infos=[],opened=[],shown=[],quickPicks=[],executed=[];
const trees=new Map(),providers=new Map(),views=new Map();
let receive,sidebarReceive,scanCount=0,writeCount=0,rejectWrites=false,quickChoice;
const vscode={
  EventEmitter:class {event=()=>disposable;fire(){}dispose(){}},
  TreeItem:class {constructor(label){this.label=label;}},
  TreeItemCollapsibleState:{None:0,Collapsed:1,Expanded:2},
  ThemeIcon:class {constructor(id){this.id=id;}},ThemeColor:class {constructor(id){this.id=id;}},
  DataTransferItem:class {constructor(value){this.value=value;}async asString(){return this.value;}},
  Uri:{file:uri,joinPath:(base,...parts)=>uri(path.join(base.fsPath,...parts))},
  ViewColumn:{Active:-1,Beside:-2},ProgressLocation:{Notification:15},
  workspace:{workspaceFolders:[{uri:uri(ROOT_A)}],getConfiguration:()=>({get:()=> 'python3'}),
    registerTextDocumentContentProvider:()=>disposable,
    async openTextDocument(options){
      assert.equal(typeof options,'object');
      assert.equal(Object.hasOwn(options,'uri'),false,'brief opens without a disk URI');
      opened.push(clone(options));
      return {isUntitled:true,languageId:options.language,getText:()=>options.content};
    }},
  commands:{registerCommand:(id,fn)=>{commands.set(id,fn);return disposable;},
    executeCommand:async(id,...args)=>{executed.push(id);return commands.get(id)?.(...args);}},
  window:{activeTextEditor:undefined,
    createOutputChannel:()=>({appendLine(){},dispose(){}}),
    registerWebviewViewProvider:(id,view)=>{views.set(id,view);return disposable;},
    createTreeView:(id,options)=>{
      providers.set(id,options.treeDataProvider);
      const tree={visible:false,options,reveals:[],onDidChangeVisibility:()=>disposable,
        async reveal(item,options){this.reveals.push({item,options});},dispose(){}};
      trees.set(id,tree);return tree;
    },
    showErrorMessage:message=>errors.push(message),showInformationMessage:message=>infos.push(message),
    async showQuickPick(items,options){
      quickPicks.push({items,options});
      const choice=quickChoice;quickChoice=undefined;
      return typeof choice==='function' ? choice(items) : items.find(item=>item.groupId===choice);
    },
    async showTextDocument(document,options){shown.push({document,options});},
    withProgress:(_,fn)=>fn({},{onCancellationRequested:()=>disposable}),
    createWebviewPanel:()=>({webview:{cspSource:'webview:',asWebviewUri:value=>value.toString(),
      postMessage:message=>posted.push(clone(message)),onDidReceiveMessage:fn=>{receive=fn;return disposable;}},
      reveal(){},onDidDispose:()=>disposable})
  }
};
const context={extensionUri:uri(__dirname),extensionPath:__dirname,subscriptions:[],workspaceState:{
  get:key=>storage.has(key) ? clone(storage.get(key)) : undefined,
  async update(key,value){
    if(rejectWrites && key.startsWith('experimentExplorer.organization.')) throw new Error('Storage full');
    writeCount++;storage.set(key,clone(value));
  }
}};
const originalLoad=Module._load;
Module._load=(name,...args)=>name==='vscode' ? vscode : name==='child_process' ? {
  execFile:(_python,_args,options,callback)=>{
    scanCount++;setImmediate(()=>callback(null,JSON.stringify(fixture(options.cwd)),''));return {kill(){}};
  }
} : originalLoad(name,...args);
try {require('./extension.js').activate(context);} finally {Module._load=originalLoad;}
const provider=()=>providers.get('experimentExplorer.runs');
const pinnedRoot=()=>provider().getChildren().find(item=>item.pinnedRoot);
const pinnedRows=()=>pinnedRoot() ? provider().getChildren(pinnedRoot()) : [];
const pinnedIds=()=>pinnedRows().map(item=>item.groupId);
const item=(groupId,root=ROOT_A)=>({groupId,repositoryRoot:root});
const send=message=>receive({root:ROOT_A,...message});
const organization=operation=>send({type:'organization',...operation});
const edit=(id,patch)=>organization({action:'updateItem',kind:'group',id,patch});
const pin=(groupId,root=ROOT_A)=>commands.get('experimentExplorer.togglePin')(item(groupId,root));
const filter=value=>send({type:'visibilityFilter',filter:value});
const status=(kind,id,value,groupId)=>send({type:'visibility',kind,id,status:value,groupId});
const state=(root=ROOT_A)=>storage.get(organizationModel.storageKey(root));
let checks=0;
const passed=message=>{checks++;console.log('PASS:',message);};

(async()=>{
  assert.equal(scanCount,0,'activation does not run a scanner');
  await commands.get('experimentExplorer.openOverview')();
  assert.equal(scanCount,1);
  assert.equal(pinnedRoot(),undefined);
  await pin('train');
  assert.deepEqual(pinnedIds(),['train']);
  assert.equal(state().groups.train.pinned,true);
  assert.equal(scanCount,1,'pinning uses the cached snapshot');
  const root=pinnedRoot(),row=pinnedRows()[0],children=provider().getChildren(row);
  assert.match(root.label,/Pinned/);
  assert.equal(root.repositoryRoot,ROOT_A);
  assert.equal(row.pinnedContext,true);
  assert.equal(provider().getParent(row).id,root.id);
  assert.equal(row.id,'pinned-group:'+ROOT_A+':train');
  assert.ok(children.every(child=>child.pinnedContext && child.id.startsWith('pinned-run:'+ROOT_A+':train:')));
  assert.equal(new Set(children.map(child=>child.id)).size,2);
  assert.equal(pinnedRows()[0].id,row.id,'rebuilding the tree keeps native item identity stable');
  passed('pinning adds a stable Active shortlist with stable launcher children and no rescan');

  await organization({action:'createCollection',id:'paper',name:'Paper'});
  await organization({action:'createCollection',id:'baseline',name:'Baseline'});
  await edit('train',{name:'Direction training',description:'Train and evaluate graph-direction variants.',tags:['paper'],collectionIds:['paper','baseline']});
  assert.equal(pinnedRows()[0].label,'Direction training');
  assert.equal(pinnedIds().filter(id=>id==='train').length,1,'an experiment appears once in the shortlist despite multiple collections');
  assert.equal(Object.hasOwn(pinnedRows()[0],'collectionId'),false);
  assert.equal(provider().getChildren(pinnedRows()[0]).length,2);
  assert.deepEqual(state().groups.train.collectionIds,['paper','baseline']);
  await organization({action:'deleteCollection',id:'baseline'});
  assert.equal(state().groups.train.pinned,true);
  assert.equal(state().groups.train.description,'Train and evaluate graph-direction variants.');
  passed('pins reuse edited names and remain independent of virtual collections and descriptions');

  await commands.get('experimentExplorer.refresh')();
  assert.equal(scanCount,2);
  assert.deepEqual(pinnedIds(),['train']);
  assert.equal(pinnedRows()[0].label,'Direction training');
  vscode.workspace.workspaceFolders=[{uri:uri(ROOT_B)}];
  await commands.get('experimentExplorer.refresh')();
  assert.equal(pinnedRoot(),undefined,'pins do not leak to another repository with identical group IDs');
  await pin('rewire',ROOT_B);
  assert.deepEqual(pinnedIds(),['rewire']);
  vscode.workspace.workspaceFolders=[{uri:uri(ROOT_A)}];
  await commands.get('experimentExplorer.refresh')();
  assert.deepEqual(pinnedIds(),['train']);
  assert.equal(state(ROOT_B).groups.rewire.pinned,true);
  passed('rescans and repository reloads preserve pins with repository-specific storage');

  const scansBeforeActions=scanCount;
  await status('group','train','archived');
  assert.equal(pinnedRoot(),undefined);
  assert.equal(state().groups.train.pinned,true,'archive preserves pin preference');
  await filter('all');
  assert.equal(pinnedRoot(),undefined,'the shortlist belongs to the Active view');
  await filter('active');
  await status('group','train','active');
  assert.deepEqual(pinnedIds(),['train']);
  await status('run','runfiles/train-a.sh','hidden','train');
  assert.deepEqual(provider().getChildren(pinnedRows()[0]).map(child=>child.runId),['runfiles/train-b.sh']);
  await status('run','runfiles/train-b.sh','hidden','train');
  assert.equal(pinnedRoot(),undefined,'a pinned group with no Active launchers is not shown');
  await status('run','runfiles/train-a.sh','active','train');
  await status('run','runfiles/train-b.sh','active','train');
  assert.deepEqual(pinnedIds(),['train']);
  assert.equal(scanCount,scansBeforeActions);
  passed('archive, restore, and hidden launchers update the shortlist without discarding pin choices');

  views.get('experimentExplorer.search').resolveWebviewView({webview:{cspSource:'webview:',
    asWebviewUri:value=>value.toString(),postMessage(){},onDidReceiveMessage:fn=>{sidebarReceive=fn;return disposable;}},onDidDispose:()=>disposable});
  await sidebarReceive({type:'ready'});
  await sidebarReceive({type:'search',root:ROOT_A,query:'runfiles/train-b.sh'});
  assert.deepEqual(pinnedIds(),['train']);
  assert.deepEqual(provider().getChildren(pinnedRows()[0]).map(child=>child.runId),['runfiles/train-b.sh']);
  await sidebarReceive({type:'search',root:ROOT_A,query:'no-experiment-matches'});
  assert.equal(pinnedRoot(),undefined);
  await commands.get('experimentExplorer.clearSearch')();
  await filter('archived');
  await commands.get('experimentExplorer.showPinned')();
  assert.equal(storage.get(visibilityModel.storageKey(ROOT_A)).filter,'active');
  const reveals=trees.get('experimentExplorer.runs').reveals;
  assert.equal(reveals.at(-1).item.pinnedRoot,true);
  assert.equal(reveals.at(-1).item.repositoryRoot,ROOT_A);
  assert.equal(scanCount,scansBeforeActions);
  passed('sidebar search scopes pinned groups and Show pinned reveals the Active shortlist');

  const beforeInvalid=JSON.stringify([...storage]),beforeScans=scanCount,beforePicks=quickPicks.length;
  await pin('train',ROOT_B);
  await pin('missing');
  await commands.get('experimentExplorer.togglePin')({...item('train'),runId:'runfiles/train-a.sh'});
  await send({type:'organization',root:ROOT_B,action:'updateItem',kind:'group',id:'train',patch:{pinned:false}});
  await organization({action:'updateItem',kind:'run',id:'runfiles/train-a.sh',patch:{pinned:true}});
  assert.equal(JSON.stringify([...storage]),beforeInvalid);
  assert.equal(scanCount,beforeScans);
  assert.equal(quickPicks.length,beforePicks,'invalid context is ignored rather than opening an unrelated chooser');
  passed('stale roots, unknown groups, launcher pins, and invalid webview writes cannot change pin state');

  const beforeFailure=JSON.stringify([...storage]);
  rejectWrites=true;
  await pin('train');
  rejectWrites=false;
  assert.equal(JSON.stringify([...storage]),beforeFailure);
  assert.deepEqual(pinnedIds(),['train']);
  assert.ok(errors.some(message=>/Storage full/.test(message)));
  quickChoice='rewire';
  await commands.get('experimentExplorer.togglePin')();
  assert.deepEqual(new Set(pinnedIds()),new Set(['train','rewire']));
  assert.equal(quickPicks.at(-1).items.find(choice=>choice.groupId==='train').label,'Direction training');
  const beforeCancel=JSON.stringify([...storage]);
  await commands.get('experimentExplorer.togglePin')();
  assert.equal(JSON.stringify([...storage]),beforeCancel);
  await pin('rewire');
  assert.equal(Object.hasOwn(state().groups.rewire,'pinned'),false);
  assert.deepEqual(pinnedIds(),['train']);
  passed('failed pin saves leave the view unchanged and QuickPick supports pinning, cancellation, and unpinning');

  const beforeDoublePin=writeCount;
  await Promise.all([pin('train'),pin('train')]);
  assert.equal(state().groups.train.pinned,true,'two rapid toggles return to the original preference');
  assert.deepEqual(pinnedIds(),['train']);
  assert.equal(writeCount,beforeDoublePin+2);
  passed('rapid pin toggles serialize their decisions against the latest saved preference');

  const beforeBrief={scans:scanCount,writes:writeCount,state:JSON.stringify([...storage])};
  await commands.get('experimentExplorer.openBrief')(item('train'));
  assert.equal(opened.length,1);
  assert.equal(opened[0].language,'markdown');
  assert.match(opened[0].content,/Direction training/);
  assert.match(opened[0].content,/Train and evaluate graph\\?-direction variants\\?\./);
  assert.match(opened[0].content,/results\/train/);
  assert.equal(shown[0].document.isUntitled,true);
  assert.deepEqual(shown[0].options,{viewColumn:vscode.ViewColumn.Beside,preview:false});
  assert.equal(scanCount,beforeBrief.scans);
  assert.equal(writeCount,beforeBrief.writes);
  assert.equal(JSON.stringify([...storage]),beforeBrief.state);
  passed('an experiment brief opens as an unsaved Markdown buffer beside the editor without scanning or saving');

  const briefCount=opened.length;
  await commands.get('experimentExplorer.openBrief')(item('train',ROOT_B));
  await commands.get('experimentExplorer.openBrief')(item('missing'));
  await send({type:'openBrief',root:ROOT_B,groupId:'train'});
  await send({type:'openBrief',groupId:'missing'});
  assert.equal(opened.length,briefCount);
  await send({type:'openBrief',groupId:'train'});
  assert.equal(opened.length,briefCount+1);
  quickChoice='rewire';
  await commands.get('experimentExplorer.openBrief')();
  assert.equal(opened.length,briefCount+2);
  assert.match(opened.at(-1).content,/rewire/);
  await commands.get('experimentExplorer.openBrief')();
  assert.equal(opened.length,briefCount+2);
  assert.equal(writeCount,beforeBrief.writes);
  assert.equal(scanCount,beforeBrief.scans);
  passed('brief commands and webview requests validate roots and IDs, with QuickPick cancellation producing no document');

  await status('run','runfiles/train-a.sh','hidden','train');
  await filter('hidden');
  await commands.get('experimentExplorer.openBrief')(item('train'));
  const scoped=opened.at(-1).content;
  assert.match(scoped,/\*\*Scope:\*\* hidden view; 1 of 2 launchers/);
  assert.ok(scoped.includes('runfiles/train-a.sh'));
  assert.equal(scoped.includes('runfiles/train-b.sh'),false,'brief follows the selected view without silently including unrelated visible states');
  await filter('active');
  await status('run','runfiles/train-a.sh','active','train');
  passed('brief generation follows the current visibility scope rather than silently exporting all launchers');

  const beforeRootRace=JSON.stringify([...storage]),beforeRootRaceBriefs=opened.length;
  quickChoice=async()=>{
    vscode.workspace.workspaceFolders=[{uri:uri(ROOT_B)}];
    await commands.get('experimentExplorer.refresh')();
    return {groupId:'train'};
  };
  await commands.get('experimentExplorer.openBrief')();
  assert.equal(opened.length,beforeRootRaceBriefs,'a chooser resolved after the repository changes cannot open a brief for its old selection');
  assert.equal(JSON.stringify([...storage]),beforeRootRace);
  vscode.workspace.workspaceFolders=[{uri:uri(ROOT_A)}];
  await commands.get('experimentExplorer.refresh')();
  assert.deepEqual(pinnedIds(),['train']);
  passed('a repository switch while a chooser is open invalidates the pending selection');

  for(const subscription of context.subscriptions) subscription.dispose?.();
  console.log(`${checks} usability-host checks passed.`);
})().catch(error=>{for(const subscription of context.subscriptions) subscription.dispose?.();console.error(error);process.exitCode=1;});
