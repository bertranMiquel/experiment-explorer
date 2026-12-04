'use strict';
// Isolated host checks: only temporary fixture files are written. No real scan,
// source-file content read, Slurm job, training process, or saved UI edit occurs.
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const clone = value=>JSON.parse(JSON.stringify(value));
const disposable = {dispose(){}};
const temporary = fs.mkdtempSync(path.join(os.tmpdir(),'experiment-launch-links-host-'));
const rootA=path.join(temporary,'repository-a'),rootB=path.join(temporary,'repository-b');
const outside=path.join(temporary,'outside');
const SH='runfiles/train.sh',SOURCE_SH='runfiles/source.sh',LOG='logs/train_123.out';
const LARGE='logs/large.out',SOURCE_LOG='logs/source.log',TEMPLATE='logs/train_%j.out';
const LONG='logs/'+ 'x'.repeat(4097);
const EXACT_LIMIT='logs/'+ 'y'.repeat(4091);
const src=(file,line=1)=>({path:file,line});
function write(root,file,text='Test fixture.\n') {
  const target=path.join(root,file);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,text);
}
for(const root of [rootA,rootB]) {
  fs.mkdirSync(root,{recursive:true});
  write(root,'src/train.py');write(root,'results/train/plot.png');
}
fs.mkdirSync(outside,{recursive:true});
write(outside,'escape.sh');write(outside,'escape.out');
for(const file of [SH,SOURCE_SH,LOG,SOURCE_LOG,'logs/indexed.log','logs/punctuation;$(no-command).out']) write(rootA,file);
write(rootB,'runfiles/other.sh');write(rootB,'logs/other.out');
const largeFd=fs.openSync(path.join(rootA,LARGE),'w');
fs.ftruncateSync(largeFd,2_500_000);fs.closeSync(largeFd);
fs.symlinkSync(path.join(outside,'escape.sh'),path.join(rootA,'runfiles/escape.sh'));
fs.symlinkSync(path.join(outside,'escape.out'),path.join(rootA,'logs/escape.out'));
fs.symlinkSync(outside,path.join(rootA,'results/escape'));
write(rootA,'results/not-directory');
fs.mkdirSync(path.join(rootA,'results/deleted-after-scan'));
fs.mkdirSync(path.join(rootA,'runfiles/directory.sh'));
let revision=0;
function fixture(root) {
  const primary=root===rootA ? (revision ? 'runfiles/replacement.sh' : SH) : 'runfiles/other.sh';
  const shellPaths=root===rootA ? [primary,'runfiles/escape.sh','runfiles/directory.sh'] : [primary];
  const artifacts=root===rootA ? [LOG,LARGE,'logs/escape.out','logs/missing.out','logs/indexed.log','logs/punctuation;$(no-command).out'] : ['logs/other.out'];
  const runs=shellPaths.map((id,index)=>({id,path:id,source:src(root===rootA && index===0 ? SOURCE_SH : id),
    experiment:'train',experiments:['train'],modified:Date.now()/1000,job:{},
    commands:[{entry:'src/train.py',entry_source:src('src/train.py'),source:src(id,8),raw:'python src/train.py',arguments:{},positionals:[],datasets:[]}],
    logs:index ? [] : [{kind:'stdout',value:TEMPLATE},{kind:'stderr',value:'logs/with space_%j.err'},
      {kind:'stdout',value:LONG},{kind:'stdout',value:EXACT_LIMIT}],
    log_folders:index ? [] : [{path:'logs',display:'logs/$PROJECT',copy_path:'/expected/external/logs',source:{path:'logs',kind:'directory'}}],
    result_folders:['results/train',...(root===rootA ? ['results/escape','results/not-directory','results/deleted-after-scan'] : [])]
      .map(folder=>({path:folder,display:folder,exists:true,source:{path:folder,kind:'directory'}})),
    artifact_counts:{possible:0}}));
  return {schema:1,root,scan:{seconds:0.01},runs,groups:[{id:'train',label:'src/train.py',entry_path:'src/train.py',
    members:runs.map(run=>run.id),modified:Date.now()/1000,basis:'Same canonical Python entry file.',folders:['runfiles'],
    stages:[{entry_source:src('src/train.py')}],occurrences:runs.map(run=>({run:run.id,command:0}))}],
    traces:{},artifacts:[...artifacts.map(file=>({path:file,kind:'log',source:src(file==='logs/indexed.log' ? SOURCE_LOG : file)})),
      {path:'results/train/plot.png',kind:'plot',source:src('results/train/plot.png')}],
    // An unrelated source location is intentionally not eligible for a shortcut.
    evidence:src('src/train.py')};
}
const uri=file=>({scheme:'file',fsPath:file,path:file,toString:()=> 'file:'+file});
const commands=new Map(),storage=new Map(),posted=[],errors=[],infos=[],executed=[],copied=[],opened=[];
let receive,scanCount=0,writeCount=0,contentReads=0,clipboardFailure=false,realpathPause;
const contentAccess=name=>(...args)=>{contentReads++;throw new Error('Unexpected file-content read via '+name);};
const guardedPromises=new Proxy(fs.promises,{get(target,key){
  if(['readFile','open'].includes(key)) return contentAccess('fs.promises.'+key);
  if(key==='realpath') return async file=>{
    if(realpathPause && file===realpathPause.path) {
      const pause=realpathPause;realpathPause=undefined;pause.entered();await pause.pending;
    }
    return target.realpath(file);
  };
  const value=target[key];return typeof value==='function' ? value.bind(target) : value;
}});
const guardedFs=new Proxy(fs,{get(target,key){
  if(key==='promises') return guardedPromises;
  if(['readFile','readFileSync','open','openSync','createReadStream'].includes(key)) return contentAccess('fs.'+key);
  return target[key];
}});
const vscode={
  EventEmitter:class {event=()=>disposable;fire(){}dispose(){}},
  TreeItem:class {constructor(label){this.label=label;}},
  TreeItemCollapsibleState:{None:0,Collapsed:1,Expanded:2},
  ThemeIcon:class {constructor(id){this.id=id;}},ThemeColor:class {constructor(id){this.id=id;}},
  DataTransferItem:class {constructor(value){this.value=value;}async asString(){return this.value;}},
  Uri:{file:uri,joinPath:(base,...parts)=>uri(path.join(base.fsPath,...parts))},
  ViewColumn:{Active:-1,Beside:-2},ProgressLocation:{Notification:15},
  Range:class {constructor(line,char,endLine,endChar){this.start={line,character:char};this.end={line:endLine,character:endChar};}},
  Selection:class {constructor(start,end){this.start=start;this.end=end;}},TextEditorRevealType:{InCenter:0},
  env:{clipboard:{async writeText(value){if(clipboardFailure) throw new Error('Clipboard unavailable');copied.push(value);}}},
  workspace:{workspaceFolders:[{uri:uri(rootA)}],registerTextDocumentContentProvider:()=>disposable,
    getConfiguration:()=>({get:()=> 'python3'}),
    async openTextDocument(resource){opened.push(resource);return {uri:resource,lineCount:20};}},
  commands:{registerCommand:(id,fn)=>{commands.set(id,fn);return disposable;},
    executeCommand:async(id,...args)=>{executed.push({id,args});return commands.get(id)?.(...args);}},
  window:{activeTextEditor:undefined,createOutputChannel:()=>({appendLine(){},dispose(){}}),
    registerWebviewViewProvider:()=>disposable,
    createTreeView:()=>({visible:false,onDidChangeVisibility:()=>disposable,dispose(){},async reveal(){}}),
    showErrorMessage:message=>errors.push(message),showInformationMessage:message=>infos.push(message),
    async showTextDocument(){return {revealRange(){}};},
    withProgress:(_,fn)=>fn({},{onCancellationRequested:()=>disposable}),
    createWebviewPanel:()=>({webview:{cspSource:'webview:',asWebviewUri:value=>value.toString(),
      postMessage:message=>posted.push(clone(message)),onDidReceiveMessage:fn=>{receive=fn;return disposable;}},
      reveal(){},onDidDispose:()=>disposable})}
};
const context={extensionUri:uri(__dirname),extensionPath:__dirname,subscriptions:[],workspaceState:{
  get:key=>storage.has(key) ? clone(storage.get(key)) : undefined,
  async update(key,value){writeCount++;storage.set(key,clone(value));}
}};
const originalLoad=Module._load;
Module._load=(name,...args)=>name==='vscode' ? vscode : name==='fs' ? guardedFs : name==='child_process' ? {
  execFile:(_python,args,options,callback)=>{
    assert.equal(options.shell,false);assert.ok(args.includes('scanner.py') || args.some(arg=>arg.endsWith('/scanner.py')));
    scanCount++;setImmediate(()=>callback(null,JSON.stringify(fixture(options.cwd)),''));return {kill(){}};
  }
} : originalLoad(name,...args);
try {require('./extension.js').activate(context);} finally {Module._load=originalLoad;}
const send=message=>receive({root:rootA,...message});
const copies=()=>copied.length, reveals=()=>executed.filter(item=>item.id==='revealInExplorer');
const lastPost=type=>posted.slice().reverse().find(item=>item.type===type);
let checks=0;
const passed=message=>{checks++;console.log('PASS:',message);};
function cleanup(){for(const subscription of context.subscriptions) subscription.dispose?.();fs.rmSync(temporary,{recursive:true,force:true});}
(async()=>{
  assert.equal(scanCount,0);
  await commands.get('experimentExplorer.openOverview')();
  assert.equal(scanCount,1);
  const initial={scans:scanCount,writes:writeCount,storage:JSON.stringify([...storage])};

  for(const file of [SH,TEMPLATE,'logs/with space_%j.err','logs','logs/$PROJECT','/expected/external/logs',LOG,EXACT_LIMIT]) {
    const before=copies();await send({type:'copyLaunchPath',path:file});assert.equal(copies(),before+1);assert.equal(copied.at(-1),file);
    assert.equal(lastPost('copied').path,file);
  }
  assert.equal(copied.find(file=>file===TEMPLATE),TEMPLATE,'Slurm placeholders remain literal');
  passed('launcher paths, literal Slurm log templates, and declared log-folder variants copy exactly');

  for(const candidate of [LONG,'runfiles/unknown.sh','logs/unknown_%j.out','src/train.py','results/train','results/train/plot.png',
    '../outside/escape.sh','logs/../logs/train_123.out',null,{},['logs'],42,'']) {
    const before=copies();await send({type:'copyLaunchPath',path:candidate});assert.equal(copies(),before,'reject '+String(candidate).slice(0,100));
  }
  passed('copy accepts only exact cached launch/log paths, with a 4096-character limit and no arbitrary source/output paths');

  for(const type of ['copyLaunchPath','revealFile']) {
    for(const root of [rootB,null,undefined,{},rootA+'/']) {
      const before={copies:copies(),reveals:reveals().length};await receive({type,root,path:SH});
      assert.deepEqual({copies:copies(),reveals:reveals().length},before);
    }
  }
  passed('missing, malformed, and stale repository roots cannot copy or reveal snapshot files');

  for(const file of [SH,SOURCE_SH,LOG,SOURCE_LOG,LARGE]) {
    const before=reveals().length;await send({type:'revealFile',path:file});assert.equal(reveals().length,before+1,file);
    assert.equal(reveals().at(-1).args[0].fsPath,fs.realpathSync(path.join(rootA,file)));
  }
  assert.equal(opened.length,0);assert.equal(contentReads,0);
  passed('shell paths and indexed log source/path locations reveal files, including large logs, without content reads');

  for(const candidate of ['src/train.py','results/train/plot.png','results/train','logs',TEMPLATE,
    'runfiles/unknown.sh','logs/unknown.out','../outside/escape.sh',null,{},[],42,'']) {
    const before=reveals().length;await send({type:'revealFile',path:candidate});assert.equal(reveals().length,before,String(candidate));
  }
  passed('file reveal rejects unrelated source/result locations, folders, unknown files, and unresolved templates');

  for(const candidate of ['runfiles/escape.sh','logs/escape.out','runfiles/directory.sh','logs/missing.out']) {
    const before=reveals().length;await send({type:'revealFile',path:candidate});assert.equal(reveals().length,before,candidate);
  }
  assert.equal(contentReads,0);
  passed('realpath containment rejects indexed symlink escapes and file checks reject directories or missing paths');

  const punctuation='logs/punctuation;$(no-command).out';
  await send({type:'copyLaunchPath',path:punctuation});assert.equal(copied.at(-1),punctuation);
  await send({type:'revealFile',path:punctuation});assert.equal(reveals().at(-1).args[0].fsPath,path.join(rootA,punctuation));
  assert.equal(scanCount,initial.scans,'path text cannot invoke child processes');
  passed('shell metacharacters in indexed filenames are passed as literal paths without shell execution');

  const beforeLarge=opened.length;
  await send({type:'open',path:LARGE,line:1});assert.equal(opened.length,beforeLarge);
  assert.ok(infos.some(message=>/Preview limited to 2 MB/.test(message)));
  const beforeLargeReveal=reveals().length;await send({type:'revealFile',path:LARGE});assert.equal(reveals().length,beforeLargeReveal+1);
  await send({type:'open',path:SH,line:8});assert.equal(opened.at(-1).fsPath,path.join(rootA,SH));
  assert.equal(contentReads,0);
  passed('source opening retains the 2 MB preview cap while large indexed logs remain revealable');

  const beforeFolder=reveals().length;await send({type:'revealFolder',path:'logs'});
  assert.equal(reveals().length,beforeFolder+1);assert.equal(reveals().at(-1).args[0].fsPath,path.join(rootA,'logs'));
  passed('declared log-folder directory sources reuse the existing safe Explorer folder shortcut');

  fs.rmdirSync(path.join(rootA,'results/deleted-after-scan'));
  for (const candidate of ['results/escape','results/not-directory','results/deleted-after-scan']) {
    const before=reveals().length;await send({type:'revealFolder',path:candidate});
    assert.equal(reveals().length,before,candidate);
  }
  assert.ok(errors.some(message=>/Cannot reveal folder:/.test(message)));
  await send({type:'revealFolder',path:'results/train'});
  assert.equal(reveals().at(-1).args[0].fsPath,path.join(rootA,'results/train'));
  passed('folder opening rechecks existence, directory type and realpath containment when the user clicks');

  clipboardFailure=true;
  const beforeFailure=copies();await send({type:'copyLaunchPath',path:SH});clipboardFailure=false;
  assert.equal(copies(),beforeFailure);assert.match(lastPost('error').message,/Clipboard unavailable/);
  assert.equal(writeCount,initial.writes);assert.equal(JSON.stringify([...storage]),initial.storage);
  assert.equal(scanCount,initial.scans);assert.equal(contentReads,0);
  passed('clipboard errors are reported without saving metadata, rescanning, or reading experiment contents');

  revision=1;write(rootA,'runfiles/replacement.sh');
  await commands.get('experimentExplorer.refresh')();
  const staleCopies=copies(),staleReveals=reveals().length;
  await send({type:'copyLaunchPath',path:SH});await send({type:'revealFile',path:SH});
  assert.equal(copies(),staleCopies);assert.equal(reveals().length,staleReveals);
  await send({type:'copyLaunchPath',path:'runfiles/replacement.sh'});assert.equal(copied.at(-1),'runfiles/replacement.sh');
  passed('rescan replaces shortcut allowlists rather than preserving launcher paths removed from the snapshot');

  let releasePendingFolder,notifyFolderPaused;
  const folderPaused=new Promise(resolve=>{notifyFolderPaused=resolve;});
  const folderPending=new Promise(resolve=>{releasePendingFolder=resolve;});
  realpathPause={path:path.join(rootA,'results/train'),entered:notifyFolderPaused,pending:folderPending};
  const beforePendingFolder=reveals().length;
  const pendingFolder=send({type:'revealFolder',path:'results/train'});
  await folderPaused;
  await commands.get('experimentExplorer.refresh')();
  releasePendingFolder();await pendingFolder;
  assert.equal(reveals().length,beforePendingFolder);
  passed('a rescan during folder validation cancels the stale shortcut even when the repository is unchanged');

  let releasePendingReveal,notifyRevealPaused;
  const paused=new Promise(resolve=>{notifyRevealPaused=resolve;});
  const pending=new Promise(resolve=>{releasePendingReveal=resolve;});
  realpathPause={path:path.join(rootA,SOURCE_SH),entered:notifyRevealPaused,pending};
  const beforePendingReveal=reveals().length;
  const pendingReveal=send({type:'revealFile',path:SOURCE_SH});
  await paused;
  vscode.workspace.workspaceFolders=[{uri:uri(rootB)}];
  await commands.get('experimentExplorer.refresh')();
  releasePendingReveal();await pendingReveal;
  assert.equal(reveals().length,beforePendingReveal);
  passed('a repository switch during asynchronous realpath validation cancels the old file reveal');

  const beforeSwitch={copies:copies(),reveals:reveals().length};
  await send({type:'copyLaunchPath',path:LOG});await send({type:'revealFile',path:LOG});
  await receive({type:'copyLaunchPath',root:rootB,path:LOG});await receive({type:'revealFile',root:rootB,path:LOG});
  assert.deepEqual({copies:copies(),reveals:reveals().length},beforeSwitch);
  await receive({type:'copyLaunchPath',root:rootB,path:'runfiles/other.sh'});assert.equal(copied.at(-1),'runfiles/other.sh');
  await receive({type:'revealFile',root:rootB,path:'logs/other.out'});assert.equal(reveals().at(-1).args[0].fsPath,path.join(rootB,'logs/other.out'));
  assert.equal(contentReads,0);
  passed('repository switches discard old path caches and permit only the new repository snapshot');

  cleanup();console.log(`${checks} launch-link host checks passed.`);
})().catch(error=>{cleanup();console.error(error);process.exitCode=1;});
