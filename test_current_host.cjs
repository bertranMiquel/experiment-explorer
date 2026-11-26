'use strict';
// Isolated VS Code host: scanner responses, storage and editor events are mocked.
// A fake clock advances the seven-day window without waiting or running jobs.
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const visibilityModel = require('./media/visibility.js');
const organizationModel = require('./media/organization.js');
const clone = value => JSON.parse(JSON.stringify(value));
const disposable = {dispose(){}};
const NativeDate = Date, nativeSetTimeout = setTimeout, nativeClearTimeout = clearTimeout;
const initialNow = NativeDate.UTC(2026,10,25,12,0,0), DAY = 86400000, WEEK = 7*DAY;
let now = initialNow, timerId = 0;
const timers = new Map();
class FakeDate extends NativeDate {
  constructor(...args) { super(...(args.length ? args : [now])); }
  static now() { return now; }
}
global.Date = FakeDate;
global.setTimeout = (callback,delay=0,...args) => {
  const timer = {id:++timerId,unref(){return this;}};
  timers.set(timer.id,{timer,callback:()=>callback(...args),due:now+Math.max(0,Number(delay)||0)});
  return timer;
};
global.clearTimeout = timer => timers.delete(timer?.id ?? timer);
const settle = () => new Promise(resolve=>setImmediate(resolve));
async function advance(milliseconds) {
  const target = now+milliseconds;
  for (let count=0;count<1000;count++) {
    const next = [...timers.values()].filter(timer=>timer.due<=target).sort((a,b)=>a.due-b.due)[0];
    if (!next) { now=target; await settle(); return; }
    timers.delete(next.timer.id); now=next.due;
    await next.callback(); await settle();
  }
  throw new Error('The fake clock detected a non-terminating refresh timer.');
}
const temporary = fs.mkdtempSync(path.join(os.tmpdir(),'experiment-current-host-'));
const rootA = path.join(temporary,'repository-a'), rootB = path.join(temporary,'repository-b');
const NEW = 'runfiles/train/recent.sh', OLD_MEMBER = 'runfiles/train/older.sh';
const HIDDEN_MEMBER = 'runfiles/train/hidden.sh', ARCHIVED_MEMBER = 'runfiles/train/archived.sh';
const EXPIRING = 'runfiles/rewire.sh';
for (const root of [rootA,rootB]) {
  fs.mkdirSync(path.join(root,'src'),{recursive:true});
  fs.writeFileSync(path.join(root,'src/train.py'),'# Read-only test fixture.\n');
}
const uri = file => ({scheme:'file',fsPath:file,path:file,toString:()=> 'file:'+file});
const src = (file,line=1) => ({path:file,line});
let revised = false;
function fixture(root) {
  const definitions = [
    ['new','src/train.py',initialNow-DAY,[NEW,OLD_MEMBER,HIDDEN_MEMBER,ARCHIVED_MEMBER]],
    ['expiring','src/rewire.py',initialNow-WEEK+60000,[EXPIRING]],
    ['boundary','src/boundary.py',initialNow-WEEK,['runfiles/boundary.sh']],
    ['stale','src/stale.py',revised ? now-30000 : initialNow-WEEK-DAY,['runfiles/stale.sh']],
    ['future','src/future.py',initialNow+DAY,['runfiles/future.sh']],
    ['unknown','src/unknown.py',null,['runfiles/unknown.sh']],
    ['archived','src/archive.py',initialNow-1000,['runfiles/archive.sh']],
    ['hidden','src/hidden.py',initialNow-1000,['runfiles/hidden.sh']],
    ['no-active-members','src/no-active.py',initialNow-1000,['runfiles/no-active.sh']],
    ['obsolete','src/deleted.py',initialNow-1000,['runfiles/obsolete.sh']]
  ];
  const groups = definitions.map(([id,entry,modified,members])=>({id,label:entry,entry_path:entry,
    modified:modified===null ? null : modified/1000,members,basis:'Same canonical Python entry file.',
    folders:['runfiles'],command_count:members.length,obsolete:id==='obsolete',
    occurrences:members.map(run=>({run,command:0})),stages:[{entry_source:src(entry)}]}));
  const runs = groups.flatMap(group=>group.members.map(id=>({id,path:id,experiment:group.id,experiments:[group.id],
    modified:id===OLD_MEMBER ? (initialNow-30*DAY)/1000 : group.modified,source:src(id),job:{},
    commands:[{entry:group.entry_path,entry_source:src(group.entry_path),trace:group.entry_path,
      raw:'python '+group.entry_path,source:src(id,8),arguments:{},positionals:[],datasets:[]}],
    logs:[],result_folders:[],artifact_counts:{possible:0}})));
  return {schema:1,root,scan:{seconds:0.01},groups,runs,traces:{
    'src/train.py':{code:{entry:src('src/train.py'),modules:['src/train.py'],calls:[]}}
  }};
}
const commands = new Map(), storage = new Map(), errors = [], posted = [], views = new Map(), executed=[];
const trees = new Map(), providers = new Map(), changes = new Map();
const editorListeners = [], saveListeners = [];
let receive, sidebarReceive, scanCount=0, storageCount=0, emitterId=0;
let initialVisibility = visibilityModel.sanitize({groups:{archived:'archived',hidden:'hidden'},
  runs:{[HIDDEN_MEMBER]:'hidden',[ARCHIVED_MEMBER]:'archived','runfiles/no-active.sh':'hidden'}});
storage.set(visibilityModel.storageKey(rootA),initialVisibility);
storage.set(organizationModel.storageKey(rootA),organizationModel.sanitize({
  groups:{new:{name:'Z Training',description:'Trains and evaluates graph direction variants.',tags:['paper']}},
  runs:{[OLD_MEMBER]:{name:'Old baseline'}},
  collections:[{id:'paper',name:'Paper'}]
}));
const vscode = {
  EventEmitter:class {
    constructor(){this.id=++emitterId;changes.set(this.id,0);}
    event=()=>disposable;
    fire(){changes.set(this.id,changes.get(this.id)+1);}
    dispose(){}
  },
  TreeItem:class {constructor(label){this.label=label;}},
  TreeItemCollapsibleState:{None:0,Collapsed:1,Expanded:2},
  ThemeIcon:class {constructor(id,color){this.id=id;this.color=color;}},
  ThemeColor:class {constructor(id){this.id=id;}},
  DataTransferItem:class {constructor(value){this.value=value;}async asString(){return this.value;}},
  Uri:{file:uri,joinPath:(base,...parts)=>uri(path.join(base.fsPath,...parts))},
  ViewColumn:{Active:-1},ProgressLocation:{Notification:15},
  workspace:{workspaceFolders:[{uri:uri(rootA)}],registerTextDocumentContentProvider:()=>disposable,
    getConfiguration:()=>({get:()=> 'python3'}),onDidSaveTextDocument:fn=>{saveListeners.push(fn);return disposable;}},
  commands:{registerCommand:(id,fn)=>{commands.set(id,fn);return disposable;},
    executeCommand:async(id,...args)=>{executed.push(id);return commands.get(id)?.(...args);}},
  window:{activeTextEditor:undefined,
    onDidChangeActiveTextEditor:fn=>{editorListeners.push(fn);return disposable;},
    createOutputChannel:()=>({appendLine(){},dispose(){}}),
    registerWebviewViewProvider:(id,view)=>{views.set(id,view);return disposable;},
    createTreeView:(id,options)=>{
      providers.set(id,options.treeDataProvider);
      const tree={visible:false,options,visibilityListeners:[],reveals:[],
        onDidChangeVisibility(fn){this.visibilityListeners.push(fn);return disposable;},
        async reveal(item,options){this.reveals.push({item,options});},dispose(){}};
      trees.set(id,tree);return tree;
    },
    showErrorMessage:message=>errors.push(message),showInformationMessage(){},
    withProgress:(_,fn)=>fn({},{onCancellationRequested:()=>disposable}),
    createWebviewPanel:()=>({webview:{cspSource:'webview:',asWebviewUri:value=>value.toString(),
      postMessage:message=>posted.push(clone(message)),onDidReceiveMessage:fn=>{receive=fn;return disposable;}},
      reveal(){},onDidDispose:()=>disposable})
  }
};
const context = {extensionUri:uri(__dirname),extensionPath:__dirname,subscriptions:[],workspaceState:{
  get:key=>storage.has(key) ? clone(storage.get(key)) : undefined,
  async update(key,value){storageCount++;storage.set(key,clone(value));}
}};
const originalLoad = Module._load;
Module._load=(name,...args)=>name==='vscode' ? vscode : name==='child_process' ? {
  execFile:(_python,_args,options,callback)=>{
    scanCount++;setImmediate(()=>callback(null,JSON.stringify(fixture(options.cwd)),''));return {kill(){}};
  }
} : originalLoad(name,...args);
try { require('./extension.js').activate(context); } finally { Module._load=originalLoad; }
const last = type=>posted.slice().reverse().find(message=>message.type===type);
const current = ()=>providers.get('experimentExplorer.current');
const currentRows = ()=>current().getChildren().filter(item=>item.groupId);
const ids = ()=>currentRows().map(item=>item.groupId);
const row = id=>currentRows().find(item=>item.groupId===id);
const members = id=>current().getChildren(row(id));
const send = message=>receive({root:rootA,...message});
const status = (kind,id,value,groupId)=>send({type:'visibility',kind,id,status:value,groupId});
const organization = operation=>send({type:'organization',...operation});
let checks=0;
function passed(message){checks++;console.log('PASS:',message);}

(async()=>{
  assert.ok(current(),'a separate native Current experiments section is registered');
  assert.equal(scanCount,0,'activation alone does not scan');
  assert.match(current().getChildren()[0].label,/Scan repository/);
  await commands.get('experimentExplorer.openCurrent')();
  assert.ok(executed.includes('experimentExplorer.current.focus'));
  assert.equal(scanCount,1,'opening Current performs the initial lazy scan');
  await commands.get('experimentExplorer.openOverview')();
  assert.equal(scanCount,1,'Current and overview share the same scan snapshot');
  assert.deepEqual(ids(),['new','expiring']);
  assert.ok(currentRows().every(item=>item.currentContext && item.repositoryRoot===rootA));
  assert.ok(!ids().includes('boundary'),'exactly seven days is outside the strict window');
  assert.ok(!ids().includes('future'),'future timestamps are not current activity');
  assert.ok(!ids().includes('unknown'),'unknown timestamps cannot establish recent activity');
  passed('Current is separate, lazy, and includes only active experiments strictly younger than seven days');

  assert.equal(row('new').label,'Z Training');
  assert.match(row('new').description,/2026-11-24/);
  assert.match(row('new').tooltip,/Newest member runfile modification/);
  assert.deepEqual(members('new').map(item=>item.runId),[NEW,OLD_MEMBER]);
  assert.equal(members('new')[1].label,'Old baseline');
  assert.ok(members('new').every(item=>item.currentContext));
  assert.equal(current().getParent(members('new')[0]).groupId,'new');
  assert.deepEqual(current().getChildren(members('new')[0]),[],'run rows are leaves');
  assert.match(members('new')[1].description,/2026-10-26/);
  assert.ok(!members('new').some(item=>[HIDDEN_MEMBER,ARCHIVED_MEMBER].includes(item.runId)));
  passed('recent groups show all active members with friendly names and dates, including older launchers');

  const treeState = JSON.stringify([...storage]);
  assert.equal(currentRows().some(item=>Object.hasOwn(item,'collectionId')),false);
  assert.equal(currentRows().filter(item=>item.groupId==='new').length,1);
  const controller=trees.get('experimentExplorer.current').options.dragAndDropController;
  if(controller) {
    const transfer=new Map();
    controller.handleDrag([row('new')],transfer);
    await controller.handleDrop(row('expiring'),transfer);
  }
  assert.equal(JSON.stringify([...storage]),treeState,'reading Current does not mutate collections or visibility');
  for(const item of [row('new'),members('new')[0]]) {
    await commands.get(item.command.command)(...item.command.arguments);
    const selected = last('snapshot');
    if(item.runId) { assert.equal(selected.runId,item.runId);assert.equal(selected.runGroupId,'new'); }
    else assert.equal(selected.groupId,'new');
  }
  passed('Current avoids collection duplication and uses the existing group/run detail navigation');

  await send({type:'visibilityFilter',filter:'archived'});
  assert.deepEqual(ids(),['new','expiring'],'main Archive view does not redefine Current');
  const statusesBeforeNavigation=visibilityModel.sanitize(storage.get(visibilityModel.storageKey(rootA)));
  for(const item of [row('new'),members('new')[0]]) {
    await send({type:'visibilityFilter',filter:'archived'});
    await commands.get(item.command.command)(...item.command.arguments);
    assert.equal(last('visibility').visibility.filter,'active',
      'an explicit Current selection opens Active details rather than an empty archived scope');
    assert.equal(last('snapshot').visibility.filter,'active');
    if(item.runId) { assert.equal(last('snapshot').runId,item.runId);assert.equal(last('snapshot').runGroupId,'new'); }
    else assert.equal(last('snapshot').groupId,'new');
    const after=visibilityModel.sanitize(storage.get(visibilityModel.storageKey(rootA)));
    assert.deepEqual(after.groups,statusesBeforeNavigation.groups,'opening Current never restores or archives groups');
    assert.deepEqual(after.runs,statusesBeforeNavigation.runs,'opening Current never restores or hides launchers');
  }
  await send({type:'visibilityFilter',filter:'archived'});
  passed('clicking Current opens its active details even from Archive without changing saved item statuses');
  const sidebarMessages=[];
  views.get('experimentExplorer.search').resolveWebviewView({webview:{cspSource:'webview:',
    asWebviewUri:value=>value.toString(),postMessage:message=>sidebarMessages.push(clone(message)),
    onDidReceiveMessage:fn=>{sidebarReceive=fn;return disposable;}},onDidDispose:()=>disposable});
  await sidebarReceive({type:'ready'});
  await sidebarReceive({type:'sort',root:rootA,sortBy:'name'});
  assert.deepEqual(ids(),['new','expiring'],'Current always uses newest member first');
  await sidebarReceive({type:'search',root:rootA,query:'Old baseline'});
  assert.deepEqual(ids(),['new']);assert.deepEqual(members('new').map(item=>item.runId),[OLD_MEMBER]);
  await sidebarReceive({type:'search',root:rootA,query:'nothing-matches'});
  assert.deepEqual(ids(),[]);
  assert.ok(current().getChildren().some(item=>/search/i.test(item.label)),
    'an empty filtered section explains the search');
  await commands.get('experimentExplorer.clearSearch')();
  assert.deepEqual(ids(),['new','expiring']);
  passed('sidebar search applies to Current while the main visibility filter and sort leave its recent active scope intact');

  await organization({action:'updateItem',kind:'group',id:'new',patch:{name:'Direction study',tags:['updated']}});
  assert.equal(row('new').label,'Direction study');
  await sidebarReceive({type:'search',root:rootA,query:'updated'});
  assert.deepEqual(ids(),['new']);
  await commands.get('experimentExplorer.clearSearch')();
  await status('group','new','archived');assert.deepEqual(ids(),['expiring']);
  await status('group','new','active');assert.deepEqual(ids(),['new','expiring']);
  await status('run',NEW,'hidden','new');assert.deepEqual(members('new').map(item=>item.runId),[OLD_MEMBER]);
  await status('run',OLD_MEMBER,'hidden','new');assert.deepEqual(ids(),['expiring']);
  await status('run',NEW,'active','new');assert.deepEqual(ids(),['new','expiring']);
  assert.deepEqual(members('new').map(item=>item.runId),[NEW]);
  passed('metadata, tags, archive, restore and hidden-member changes refresh Current immediately');

  await commands.get('experimentExplorer.highlightRelated')(uri(path.join(rootA,'src/train.py')));
  assert.equal(typeof row('new').label,'object');
  assert.equal(row('new').label.label,'Direction study');
  assert.ok(row('new').label.highlights.length);
  assert.match(row('new').description,/Related/);
  assert.match(members('new')[0].description,/Related/);
  await commands.get('experimentExplorer.clearRelated')();
  assert.equal(row('new').label,'Direction study');
  passed('editor-context highlights and clearing are reused in Current without altering its scope');

  const beforeExpiry={scans:scanCount,writes:storageCount,state:JSON.stringify([...storage]),
    changes:[...changes.values()].reduce((sum,value)=>sum+value,0)};
  assert.ok([...timers.values()].some(timer=>timer.due===initialNow+60000),
    'the next activity expiration has a scheduled refresh');
  await advance(59999);assert.deepEqual(ids(),['new','expiring']);
  await advance(1);assert.deepEqual(ids(),['new']);
  assert.equal(scanCount,beforeExpiry.scans);assert.equal(storageCount,beforeExpiry.writes);
  assert.equal(JSON.stringify([...storage]),beforeExpiry.state);
  assert.ok([...changes.values()].reduce((sum,value)=>sum+value,0)>beforeExpiry.changes,
    'expiry notifies the native view without a rescan');
  passed('the nearest seven-day expiry updates automatically without scanner processes or storage writes');

  revised=true;
  const beforeRescan=scanCount;
  await commands.get('experimentExplorer.refresh')();
  assert.equal(scanCount,beforeRescan+1);
  assert.deepEqual(ids(),['stale','new']);
  assert.equal(row('new').label,'Direction study');
  assert.match(row('stale').description,/2026-11-25/);
  passed('an explicit rescan refreshes modification dates while preserving organization and visibility choices');

  const oldTimerIds=new Set([...timers.keys()]);
  vscode.workspace.workspaceFolders=[{uri:uri(rootB)}];
  await commands.get('experimentExplorer.refresh')();
  assert.ok(currentRows().every(item=>item.repositoryRoot===rootB));
  assert.equal(row('new').label,'src/train.py','repository-specific names do not leak');
  assert.ok([...timers.keys()].every(id=>!oldTimerIds.has(id)),
    'switching repository replaces the prior expiry schedule');
  assert.equal(errors.length,0);
  passed('repository switches discard the previous expiry schedule and metadata context');

  for(const subscription of context.subscriptions) subscription.dispose?.();
  assert.equal(timers.size,0,'disposing the extension cancels pending timers');
  passed('extension disposal cancels automatic Current refreshes');
  console.log(checks+' Current experiments host checks passed.');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{
  global.Date=NativeDate;global.setTimeout=nativeSetTimeout;global.clearTimeout=nativeClearTimeout;
  fs.rmSync(temporary,{recursive:true,force:true});
});
