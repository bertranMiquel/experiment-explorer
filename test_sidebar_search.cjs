'use strict';
// Isolated host integration: scanner output and VS Code are stubbed. Search
// never executes a project command, writes a source file, or touches user state.
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const vm = require('vm');
const clone = value => JSON.parse(JSON.stringify(value));
const uri = file => ({fsPath:file,toString:()=>file});
const disposable = {dispose(){}};
const rootA = '/synthetic/repository-a', rootB = '/synthetic/repository-b';
const CORA='runfiles/late/cora.sh', PUBMED='runfiles/early/pubmed.sh', DIAGNOSTICS='z_runfiles/diagnostics.sh';

function fixture(root) {
  const run = (id,group,entry,dataset,folder) => ({
    id,path:id,experiment:group,experiments:[group],source:{path:id,line:1},
    modified:id===CORA ? 180 : id===PUBMED ? (root===rootB ? null : 120) : 300,
    job:{'job-name':{value:dataset+'-experiment'}},artifact_counts:{possible:0},
    commands:[{entry,trace:entry,module:false,source:{path:id,line:8},
      raw:'python '+entry+' --dataset '+dataset+' --output-dir '+folder,
      arguments:{dataset:[dataset],'output-dir':[folder]},positionals:[],
      datasets:[dataset],code:{calls:[]},steps:[]}],
    result_folders:[{path:folder,display:folder,role:'generated'}],logs:[]
  });
  const cora=run(CORA,'train','src/train.py','cora','results/figures');
  const pubmed=run(PUBMED,'train','src/train.py','pubmed','results/embeddings');
  // A launcher can perform preparation before its grouped training entry.
  pubmed.commands.unshift({entry:'z_prepare.py',trace:'z_prepare.py',module:false,
    source:{path:PUBMED,line:6},raw:'python z_prepare.py',arguments:{},positionals:[],datasets:[],code:{calls:[]},steps:[]});
  return {schema:1,root,scan:{seconds:0.01},groups:[
    {id:'train',label:'src/train.py',entry_path:'src/train.py',members:[CORA,PUBMED],command_count:3,
      modified:root===rootB ? null : 180,
      basis:'Same canonical Python entry file.',folders:['runfiles/late','runfiles/early'],stages:[]},
    {id:'analyze',label:'scripts/analyze.py',entry_path:'scripts/analyze.py',members:[DIAGNOSTICS],command_count:1,
      modified:300,
      basis:'Same canonical Python entry file.',folders:['z_runfiles'],stages:[]}
  ],runs:[cora,pubmed,run(DIAGNOSTICS,'analyze','scripts/analyze.py','diagnostics','results/diagnostics')],
  traces:{'src/train.py':{code:{summary:{text:'Trains graph representations and evaluates their predictive accuracy.',basis:'source documentation',source:{path:'src/train.py',line:1}}}},
    'scripts/analyze.py':{code:{summary:{text:'Creates graph diagnostic visualizations.',basis:'source documentation',source:{path:'scripts/analyze.py',line:1}}}}}};
}

const commands = new Map(), storage = new Map(), errors = [], panelMessages = [], sidebarMessages = [];
const views = new Map(), executedCommands = [];
let treeProvider, treeOptions, panelReceive, sidebarReceive, scanCount = 0, tree;
const webview = messages => ({
  cspSource:'webview:',options:{},html:'',
  asWebviewUri:value=>value.toString(),postMessage:message=>{messages.push(clone(message));return Promise.resolve(true);},
  onDidReceiveMessage(fn){if (messages===sidebarMessages) sidebarReceive=fn;else panelReceive=fn;return disposable;}
});
const vscode = {
  EventEmitter:class {event=()=>disposable;fire(){}dispose(){}},
  TreeItem:class {constructor(label){this.label=label;}},TreeItemCollapsibleState:{Collapsed:1},
  ThemeIcon:class {constructor(id){this.id=id;}},DataTransferItem:class {constructor(value){this.value=value;}async asString(){return this.value;}},
  Uri:{file:uri,joinPath:(base,...parts)=>uri(path.join(base.fsPath,...parts))},
  ViewColumn:{Active:-1},ProgressLocation:{Notification:15},
  workspace:{workspaceFolders:[{uri:uri(rootA)}],registerTextDocumentContentProvider:()=>disposable,
    getConfiguration:()=>({get:()=> 'python3'})},
  commands:{registerCommand:(id,fn)=>{commands.set(id,fn);return disposable;},
    executeCommand:async(id,...args)=>{executedCommands.push([id,...args]);return commands.get(id)?.(...args);}},
  window:{createOutputChannel:()=>({appendLine(){},dispose(){}}),
    registerWebviewViewProvider:(id,provider,options)=>{views.set(id,{provider,options});return disposable;},
    createTreeView:(id,options)=>{if (id==='experimentExplorer.current') return {visible:false,onDidChangeVisibility:()=>disposable,dispose(){}};assert.equal(id,'experimentExplorer.runs');treeProvider=options.treeDataProvider;treeOptions=options;
      return tree={visible:false,onDidChangeVisibility:()=>disposable,dispose(){}};},
    showErrorMessage:message=>errors.push(message),showInformationMessage(){},
    withProgress:(_,fn)=>fn({},{onCancellationRequested:()=>disposable}),
    createWebviewPanel:()=>({webview:webview(panelMessages),reveal(){},onDidDispose:()=>disposable})}
};
const context = {extensionUri:uri(__dirname),extensionPath:__dirname,subscriptions:[],workspaceState:{
  get:key=>storage.has(key) ? clone(storage.get(key)) : undefined,
  async update(key,value){storage.set(key,clone(value));}
}};
const originalLoad = Module._load;
Module._load = (name,...args)=>name==='vscode' ? vscode : name==='child_process' ? {execFile:(_python,_args,options,callback)=>{
  scanCount++;setImmediate(()=>callback(null,JSON.stringify(fixture(options.cwd)),''));return {kill(){}};
}} : originalLoad(name,...args);
try { require('./extension.js').activate(context); } finally { Module._load=originalLoad; }
const last = (messages,type)=>messages.slice().reverse().find(message=>message.type===type);
const state = ()=>last(sidebarMessages,'searchState');
const query = async value => sidebarReceive({type:'search',root:state()?.root || null,query:value});
const sort = async sortBy=>sidebarReceive({type:'sort',root:state()?.root || null,sortBy});
const groups = ()=>treeProvider.getChildren().filter(item=>item.groupId);
const members = group=>treeProvider.getChildren(group).map(item=>item.runId);
const organize = operation=>panelReceive({type:'organization',root:state().root,...operation});
let checks=0;
function passed(message) { checks++;console.log('PASS:',message); }

function checkSearchbar() {
  const posted=[],windowListeners={},elements=new Map(),timers=new Map();
  let nextTimer=0;
  const element = id=>{
    if (!elements.has(id)) elements.set(id,{id,value:'',textContent:'',listeners:{},focusCount:0,selectCount:0,
      addEventListener(type,fn){this.listeners[type]=fn;},focus(){this.focusCount++;},select(){this.selectCount++;}});
    return elements.get(id);
  };
  const input=element('experiment-search'), summary=element('search-summary'), sortControl=element('sidebar-sort');
  const browser=vm.createContext({
    document:{getElementById:element},window:{addEventListener:(type,fn)=>{windowListeners[type]=fn;}},
    acquireVsCodeApi:()=>({postMessage:message=>posted.push(clone(message))}),
    setTimeout:(fn,delay)=>{assert.equal(delay,150);const id=++nextTimer;timers.set(id,fn);return id;},
    clearTimeout:id=>timers.delete(id)
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname,'media','searchbar.js'),'utf8'),browser,{filename:'searchbar.js'});
  const deliver=message=>windowListeners.message({data:message});
  const flush=()=>{const active=[...timers.values()];timers.clear();active.forEach(fn=>fn());};
  const type=value=>{input.value=value;input.listeners.input({});};
  const lastQuery=()=>posted.filter(message=>message.type==='search').at(-1);
  assert.deepEqual(posted,[{type:'ready'}]);
  type('gra');type('graph');
  assert.equal(posted.length,1);assert.equal(timers.size,1);
  deliver({type:'searchState',root:rootA,query:'',sortBy:'entry',summary:'2 experiments · 3 launchers · active'});
  assert.equal(input.value,'graph','text typed during the initial scan is retained');
  assert.equal(sortControl.value,'entry');
  flush();
  assert.deepEqual(lastQuery(),{type:'search',root:rootA,query:'graph'});
  assert.equal(summary.textContent,'2 experiments · 3 launchers · active');
  type('  graph   direction ');flush();
  deliver({type:'searchState',root:rootA,query:'graph direction',summary:'1 experiment'});
  assert.equal(input.value,'  graph   direction ','equivalent normalization does not jump the cursor');
  passed('sidebar input coalesces typing and preserves in-progress text through the initial scan');

  type('pending sort query');
  const beforeSort=posted.length;
  sortControl.value='modified';sortControl.listeners.change({});
  assert.equal(posted.length,beforeSort+1);
  assert.deepEqual(posted.at(-1),{type:'sort',root:rootA,sortBy:'modified'});
  assert.equal(timers.size,1,'choosing an order preserves the pending search debounce');
  assert.equal(input.value,'pending sort query');
  deliver({type:'searchState',root:rootA,query:'graph direction',sortBy:'modified',summary:'1 experiment'});
  assert.equal(sortControl.value,'modified');
  assert.equal(input.value,'pending sort query','sort acknowledgments do not replace an in-progress query');
  flush();assert.equal(lastQuery().query,'pending sort query');
  passed('ordering dropdown sends immediately and keeps pending query text and debounce intact');

  type('queued');
  element('clear-search').listeners.click({});
  assert.equal(timers.size,0);assert.equal(input.value,'');assert.equal(lastQuery().query,'');
  assert.ok(input.focusCount);
  type('escape');let prevented=false;
  input.listeners.keydown({key:'Escape',isComposing:false,preventDefault(){prevented=true;}});
  assert.equal(prevented,true);assert.equal(lastQuery().query,'');assert.equal(timers.size,0);
  type('submit');let submitted=false;
  element('search-form').listeners.submit({preventDefault(){submitted=true;}});
  assert.equal(submitted,true);assert.equal(lastQuery().query,'submit');assert.equal(timers.size,0);
  const focusBefore=input.focusCount;
  deliver({type:'focusSearch'});
  assert.equal(input.focusCount,focusBefore+1);assert.equal(input.selectCount,1);
  passed('clear, Escape, Enter and focus actions work without waiting for debounce');

  const beforeComposition=posted.length;
  input.listeners.compositionstart({});type('图');
  assert.equal(timers.size,0);
  input.listeners.keydown({key:'Escape',isComposing:true,preventDefault(){throw new Error('IME Escape must stay with the composition');}});
  element('search-form').listeners.submit({preventDefault(){}});
  assert.equal(posted.length,beforeComposition,'incomplete IME text is not submitted');
  input.listeners.compositionend({});assert.equal(timers.size,1);flush();
  assert.equal(lastQuery().query,'图');
  type('x'.repeat(600));flush();assert.equal(lastQuery().query.length,512);
  type('pending old repository');
  deliver({type:'searchState',root:rootB,query:'',sortBy:'entry',summary:'<script>alert(1)</script>'});
  assert.equal(timers.size,0);assert.equal(input.value,'');
  assert.equal(sortControl.value,'entry','repository switch restores the host default ordering');
  assert.equal(summary.textContent,'<script>alert(1)</script>','summary uses textContent, not HTML');
  type('new repository');flush();assert.equal(lastQuery().root,rootB);
  passed('IME composition, query bounds and repository switches keep sidebar requests well scoped');
}

(async()=>{
  const manifest=JSON.parse(fs.readFileSync(path.join(__dirname,'package.json'),'utf8'));
  const contributed=manifest.contributes.views.experimentExplorer;
  assert.equal(contributed[0].id,'experimentExplorer.search');
  assert.equal(contributed[0].type,'webview');
  assert.ok(contributed.find(view=>view.id==='experimentExplorer.runs'));
  assert.ok(views.has('experimentExplorer.search'));
  assert.ok(treeOptions.dragAndDropController,'native collection drag/drop is retained');
  const sidebar={webview:webview(sidebarMessages),visible:true,show(){},onDidDispose:()=>disposable,onDidChangeVisibility:()=>disposable};
  await views.get('experimentExplorer.search').provider.resolveWebviewView(sidebar);
  assert.match(sidebar.webview.html,/searchbar\.js/);
  assert.match(sidebar.webview.html,/searchbar\.css/);
  assert.match(sidebar.webview.html,/Content-Security-Policy/);
  assert.match(sidebar.webview.html,/script-src 'nonce-/);
  assert.match(sidebar.webview.html,/id="sidebar-sort"/);
  for (const value of ['name','entry','folder','size','modified']) assert.ok(sidebar.webview.html.includes('value="'+value+'"'));
  assert.match(sidebar.webview.html,/Last modified \(newest\)/);
  assert.equal(sidebar.webview.options.enableScripts,true);
  await sidebarReceive({type:'ready'});
  assert.ok(state(),'sidebar obtains host state before a repository scan');
  await commands.get('experimentExplorer.openOverview')();
  assert.equal(state().root,rootA);
  assert.equal(state().query,'');
  assert.equal(state().matchedGroups,2);
  assert.equal(state().matchedRuns,3);
  assert.equal(state().sortBy,'entry');
  assert.equal(groups().length,2);
  assert.deepEqual(groups().map(group=>group.groupId),['analyze','train']);
  passed('search is contributed above the native tree and receives bounded initial scan state');

  await organize({action:'updateItem',kind:'group',id:'train',patch:{name:'Alpha training'}});
  await organize({action:'updateItem',kind:'group',id:'analyze',patch:{name:'Zulu analysis'}});
  await organize({action:'updateItem',kind:'run',id:CORA,patch:{name:'Zeta variant'}});
  await organize({action:'updateItem',kind:'run',id:PUBMED,patch:{name:'Alpha variant'}});
  const sortScans=scanCount, sortStorage=JSON.stringify([...storage]);
  await sort('name');
  assert.equal(state().sortBy,'name');
  assert.deepEqual(groups().map(group=>group.groupId),['train','analyze']);
  assert.deepEqual(members(groups().find(group=>group.groupId==='train')),[PUBMED,CORA]);
  await sort('entry');
  assert.deepEqual(groups().map(group=>group.groupId),['analyze','train']);
  assert.deepEqual(members(groups().find(group=>group.groupId==='train')),[CORA,PUBMED]);
  await sort('folder');
  assert.deepEqual(groups().map(group=>group.groupId),['train','analyze']);
  assert.deepEqual(members(groups().find(group=>group.groupId==='train')),[PUBMED,CORA]);
  await sort('size');
  assert.deepEqual(groups().map(group=>group.groupId),['train','analyze']);
  assert.deepEqual(members(groups().find(group=>group.groupId==='train')),[PUBMED,CORA]);
  assert.equal(scanCount,sortScans);assert.equal(JSON.stringify([...storage]),sortStorage);
  await sort('modified');
  assert.equal(state().sortBy,'modified');
  assert.deepEqual(groups().map(group=>group.groupId),['analyze','train']);
  assert.deepEqual(members(groups().find(group=>group.groupId==='train')),[CORA,PUBMED],
    'newer launchers sort before older ones, independently of folder and command counts');
  assert.equal(scanCount,sortScans);assert.equal(JSON.stringify([...storage]),sortStorage);
  await sort('entry');
  for (const [kind,id] of [['group','train'],['group','analyze'],['run',CORA],['run',PUBMED]]) {
    await organize({action:'updateItem',kind,id,patch:{name:null}});
  }
  passed('name, entry, folder, invocation and modified ordering affect both levels without scans or storage writes');

  await query('PuBmEd embeddings');
  assert.equal(groups().length,1);
  assert.equal(groups()[0].groupId,'train');
  assert.deepEqual(members(groups()[0]),[PUBMED]);
  assert.match(groups()[0].description,/1\/2 launchers/);
  assert.equal(state().matchedGroups,1);assert.equal(state().matchedRuns,1);
  await query('pubmed figures');
  assert.equal(groups().length,0,'all query words must match the same launcher or its inherited experiment');
  const empty=treeProvider.getChildren()[0];
  assert.equal(empty.label,'No experiments match your search');
  assert.equal(empty.command.command,'experimentExplorer.clearSearch');
  assert.equal(state().matchedGroups,0);assert.equal(state().matchedRuns,0);
  passed('case-insensitive AND searches include command arguments and output folders with exact member counts');

  await query('src/train.py');
  assert.deepEqual(members(groups()[0]),[CORA,PUBMED]);
  await query(DIAGNOSTICS);
  assert.equal(groups()[0].groupId,'analyze');
  await query('cora-experiment');
  assert.deepEqual(members(groups()[0]),[CORA]);
  await query('predictive accuracy');
  assert.equal(groups()[0].groupId,'train');
  assert.equal(members(groups()[0]).length,2);
  passed('source identities, job names and script behavior descriptions are searchable');

  await commands.get('experimentExplorer.clearSearch')();
  assert.equal(state().query,'');assert.equal(groups().length,2);
  await organize({action:'updateItem',kind:'group',id:'train',patch:{name:'Direction sensitivity',description:'Measures robustness after modifying graph connectivity.',tags:['baseline']}});
  await query('direction sensitivity');
  assert.equal(groups()[0].groupId,'train');assert.equal(members(groups()[0]).length,2);
  await query('baseline robustness');
  assert.equal(members(groups()[0]).length,2);
  await organize({action:'updateItem',kind:'run',id:PUBMED,patch:{name:'Embedding sweep',tags:['paper-ready']}});
  await query('embedding sweep paper-ready');
  assert.deepEqual(members(groups()[0]),[PUBMED]);
  await organize({action:'updateItem',kind:'run',id:PUBMED,patch:{name:'Revised variant'}});
  assert.equal(state().matchedRuns,0,'metadata changes immediately invalidate the search index');
  await query('revised variant');
  assert.deepEqual(members(groups()[0]),[PUBMED]);
  passed('display names, edited descriptions and inherited tags refresh without another scan');

  await organize({action:'createCollection',id:'paper',name:'Paper experiments'});
  await organize({action:'createCollection',id:'later',name:'Later work'});
  await organize({action:'updateItem',kind:'group',id:'train',patch:{collectionIds:['paper']}});
  await query('paper experiments pubmed');
  let collections=treeProvider.getChildren();
  assert.equal(collections.length,1,'nonmatching empty collections are omitted while searching');
  assert.equal(collections[0].label,'Paper experiments');
  let grouped=treeProvider.getChildren(collections[0]);
  assert.equal(grouped.length,1);assert.match(grouped[0].description,/1\/2 launchers/);
  assert.deepEqual(members(grouped[0]),[PUBMED]);
  await commands.get('experimentExplorer.clearSearch')();
  assert.deepEqual(treeProvider.getChildren().map(item=>item.label),['Later work','Paper experiments','Unfiled']);
  await sort('size');
  assert.deepEqual(treeProvider.getChildren().map(item=>item.label),['Later work','Paper experiments','Unfiled'],
    'collections remain alphabetical with Unfiled last regardless of experiment ordering');
  await sort('entry');
  await organize({action:'updateItem',kind:'group',id:'train',patch:{collectionIds:[]}});
  await organize({action:'updateItem',kind:'run',id:PUBMED,patch:{collectionIds:['paper']}});
  await query('pubmed');
  collections=treeProvider.getChildren();
  assert.deepEqual(collections.map(item=>item.label),['Paper experiments']);
  grouped=treeProvider.getChildren(collections[0]);
  assert.match(grouped[0].description,/1\/2 launchers/);
  assert.deepEqual(members(grouped[0]),[PUBMED]);
  passed('collection names are inherited for search and collection counts match filtered children');

  await panelReceive({type:'visibility',root:rootA,kind:'run',id:PUBMED,groupId:'train',status:'hidden'});
  assert.equal(state().matchedRuns,0);
  await panelReceive({type:'visibilityFilter',root:rootA,filter:'all'});
  assert.equal(state().matchedRuns,1);
  assert.equal(state().visibility,'all');
  await panelReceive({type:'visibility',root:rootA,kind:'run',id:PUBMED,groupId:'train',status:'active'});
  await panelReceive({type:'visibilityFilter',root:rootA,filter:'active'});
  assert.equal(state().matchedRuns,1);
  passed('search respects the existing active, hidden and archived visibility filter');

  const scansBefore=scanCount, writesBefore=JSON.stringify([...storage]), messagesBefore=sidebarMessages.length;
  for (const message of [null,{}, {type:'search',root:rootA,query:7},
    {type:'search',root:rootA,query:'x'.repeat(513)}, {type:'search',root:rootB,query:'diagnostics'},
    {type:'sort',root:rootA,sortBy:'unknown'}, {type:'sort',root:rootA,sortBy:7},
    {type:'sort',root:rootB,sortBy:'name'}]) await sidebarReceive(message);
  assert.equal(state().query,'pubmed');
  assert.equal(state().sortBy,'entry');
  assert.equal(sidebarMessages.length,messagesBefore);
  assert.equal(JSON.stringify([...storage]),writesBefore,'search does not persist or modify organization state');
  assert.equal(scanCount,scansBefore,'search does not invoke the scanner or a shell');
  await query('$(touch impossible) <script>');
  assert.equal(scanCount,scansBefore);
  assert.ok(!sidebar.webview.html.includes('$(touch impossible)'),'query data is never interpolated into host HTML');
  passed('invalid, oversized and cross-repository messages are ignored and query text stays inert');

  await query('pubmed');
  await sort('modified');
  await commands.get('experimentExplorer.refresh')();
  assert.equal(state().query,'pubmed');assert.equal(state().matchedRuns,1);
  assert.equal(state().sortBy,'modified','same-repository rescans retain the chosen order');
  vscode.workspace.workspaceFolders=[{uri:uri(rootB)}];
  await commands.get('experimentExplorer.refresh')();
  assert.equal(state().root,rootB);assert.equal(state().query,'');assert.equal(state().matchedRuns,3);
  assert.equal(state().sortBy,'entry','switching repositories resets to entry ordering');
  const unknownScans=scanCount,unknownStorage=JSON.stringify([...storage]);
  await sort('size');
  assert.deepEqual(groups().map(group=>group.groupId),['train','analyze']);
  await sort('modified');
  assert.deepEqual(groups().map(group=>group.groupId),['analyze','train'],
    'groups with unknown modification times follow groups with known times');
  assert.deepEqual(members(groups().find(group=>group.groupId==='train')),[CORA,PUBMED],
    'launchers with unknown modification times follow known times');
  assert.equal(scanCount,unknownScans);assert.equal(JSON.stringify([...storage]),unknownStorage);
  await sort('entry');
  passed('unknown modification times sort last without another scan or metadata write');
  await sidebarReceive({type:'search',root:rootA,query:'cora'});
  await sidebarReceive({type:'sort',root:rootA,sortBy:'folder'});
  assert.equal(state().query,'');
  assert.equal(state().sortBy,'entry');
  await commands.get('experimentExplorer.search')();
  assert.ok(executedCommands.some(([id])=>id==='experimentExplorer.search.focus') || sidebarMessages.some(message=>message.type==='focusSearch'),
    'focus command reveals/focuses the sidebar input');
  assert.equal(errors.length,0,errors.join('\n'));
  passed('same-repository rescans retain the query, repository switches clear it and focus is available');
  checkSearchbar();
  console.log(checks+' sidebar-search integration checks passed.');
})().catch(error=>{console.error(error);process.exitCode=1;});
