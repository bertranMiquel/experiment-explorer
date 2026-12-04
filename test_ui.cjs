// Portable smoke test: a real bounded scanner plus small VS Code/DOM stubs.
// No project import, launcher, training or Slurm job is executed. This verifies
// messages and rendering, not a graphical VS Code session or runtime pipeline.
'use strict';
const assert=require('assert/strict'),fs=require('fs'),path=require('path'),vm=require('vm');
const Module=require('module'),os=require('os'),crypto=require('crypto'),childProcess=require('child_process');
const visibilityModel=require('./media/visibility.js'),organizationModel=require('./media/organization.js');
const currentModel=require('./media/current.js'),workflowModel=require('./media/workflow.js');
const coverageModel=require('./media/coverage.js'),launchLinksModel=require('./media/launch_links.js');
const relatedModel=require('./media/related.js'),briefModel=require('./brief.js');
const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'experiment-public-demo-'));
const demo=path.join(__dirname,'examples','demo'),root=path.join(temporary,'demo');
fs.cpSync(demo,root,{recursive:true});
const relativeFiles=directory=>fs.readdirSync(directory,{withFileTypes:true}).flatMap(entry=>
  entry.isDirectory() ? relativeFiles(path.join(directory,entry.name)).map(name=>path.join(entry.name,name)) : [entry.name]);
const digest=directory=>Object.fromEntries(relativeFiles(directory).map(name=>[name,
  crypto.createHash('sha256').update(fs.readFileSync(path.join(directory,name))).digest('hex')]));
const originalDemo=digest(demo),recent=Date.now()/1000-3600;
for(const name of relativeFiles(root).filter(name=>name.endsWith('.sh'))){
  const modified=name==='runfiles/train_alias.sh' ? recent-8*86400 : recent;
  fs.utimesSync(path.join(root,name),modified,modified);
}
// Importing or executing project code would fail. AST navigation still works.
for(const name of ['demo_project/experiment.py','demo_project/operations.py'])
  fs.appendFileSync(path.join(root,name),'\nraise RuntimeError("Static demo source must never be imported or executed by this test")\n');
// Empty but existing destinations must remain accessible without result files.
fs.mkdirSync(path.join(root,'results','demo-default'),{recursive:true});
const beforeScan=digest(root),commands=new Map(),storage=new Map(),providers=new Map();
const errors=[],information=[],scans=[],uri=file=>({scheme:'file',fsPath:file,path:file,toString:()=> 'file:'+file});
const disposable={dispose(){}},clone=value=>JSON.parse(JSON.stringify(value));
let onMessage,webview,opened,revealed;
class Point{constructor(line,character){Object.assign(this,{line,character});}}
class Range{constructor(line,col,endLine,endCol){this.start=new Point(line,col);this.end=new Point(endLine,endCol);}}
const vscode={
  EventEmitter:class{event=()=>disposable;fire(){}dispose(){}},TreeItem:class{constructor(label){this.label=label;}},
  TreeItemCollapsibleState:{None:0,Collapsed:1,Expanded:2},ThemeIcon:class{constructor(id){this.id=id;}},ThemeColor:class{constructor(id){this.id=id;}},
  Uri:{file:uri,joinPath:(base,...parts)=>uri(path.join(base.fsPath,...parts))},ViewColumn:{Active:-1,Beside:-2},ProgressLocation:{Notification:15},
  Range,Selection:class{constructor(start,end){Object.assign(this,{start,end});}},TextEditorRevealType:{InCenter:0},env:{clipboard:{async writeText(){}}},
  workspace:{workspaceFolders:[{uri:uri(root)}],registerTextDocumentContentProvider:()=>disposable,
    getConfiguration:()=>({get:()=>process.env.EXPLORER_TEST_PYTHON || 'python3'}),
    openTextDocument:async target=>{opened=target.fsPath;return {lineCount:200,isUntitled:!target.fsPath,getText:()=>target.content || ''};}},
  commands:{registerCommand:(name,fn)=>{commands.set(name,fn);return disposable;},
    executeCommand:async(name,...args)=>{if(name==='revealInExplorer')revealed=args[0].fsPath;else return commands.get(name)?.(...args);}},
  window:{registerWebviewViewProvider:()=>disposable,createOutputChannel:()=>({appendLine(){},dispose(){}}),
    createTreeView:(id,options)=>{providers.set(id,options.treeDataProvider);return {visible:false,onDidChangeVisibility:()=>disposable,dispose(){}};},
    showInformationMessage:message=>information.push(message),showErrorMessage:message=>errors.push(message),
    withProgress:async(_,fn)=>fn({},{onCancellationRequested:()=>disposable}),showTextDocument:async()=>({revealRange(){}}),
    createWebviewPanel:()=>{webview={cspSource:'vscode-webview:',html:'',asWebviewUri:value=>value.toString(),
      postMessage(message){this.last=message;},onDidReceiveMessage(fn){onMessage=fn;return disposable;}};
      return {webview,reveal(){},onDidDispose:()=>disposable};}}
};
const context={extensionUri:uri(__dirname),extensionPath:__dirname,subscriptions:[],workspaceState:{
  get:(key,fallback)=>storage.has(key)?clone(storage.get(key)):fallback,async update(key,value){storage.set(key,clone(value));}}};
const originalLoad=Module._load;
Module._load=(name,...args)=>name==='vscode'?vscode:name==='child_process'?{
  execFile:(python,scannerArgs,options,callback)=>{
    assert.equal(scannerArgs[0],'-I');assert.ok(scannerArgs.includes(path.join(__dirname,'scanner.py')));assert.ok(scannerArgs.includes(root));
    scans.push({python,args:scannerArgs});return childProcess.execFile(python,scannerArgs,options,callback);
  }}:originalLoad(name,...args);
try{require('./extension.js').activate(context);}finally{Module._load=originalLoad;}
let checks=0;const passed=label=>{checks++;console.log('PASS:',label);};
(async()=>{
  assert.equal(scans.length,0,'activation is lazy');
  await commands.get('experimentExplorer.openOverview')();
  assert.deepEqual(errors,[]);assert.equal(scans.length,1,'only the isolated scanner process was launched');
  assert.match(webview.html,/default-src 'none'/);assert.match(webview.html,/script-src 'nonce-/);
  const payload=webview.last,snapshot=payload.snapshot;
  assert.equal(snapshot.root,fs.realpathSync(root));assert.equal(snapshot.runs.length,5);assert.equal(snapshot.groups.length,2);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot))<1024*1024);
  const family=snapshot.groups.find(group=>group.entry_path==='demo_project/experiment.py');
  const obsolete=snapshot.groups.find(group=>group.entry_path==='demo_project/removed_experiment.py');
  const selectedRun=snapshot.runs.find(run=>run.id==='runfiles/variants/tiny_a.sh');
  const defaultRun=snapshot.runs.find(run=>run.id==='runfiles/variants/tiny_b.sh');
  const wrapper=snapshot.runs.find(run=>run.id==='runfiles/wrapper.sh');
  assert.equal(family.members.length,4);assert.equal(family.command_count,7);assert.equal(family.stages.length,2);
  assert.equal(wrapper.commands.length,2);assert.ok(wrapper.commands.every(command=>command.delegated&&command.source.path===selectedRun.path));
  assert.equal(selectedRun.job['job-name'].value,'demo-tiny-a');assert.equal(selectedRun.job['cpus-per-task'].value,'2');
  assert.deepEqual(selectedRun.commands[0].arguments.dataset,['tiny_a']);
  assert.deepEqual(selectedRun.commands[0].arguments['output-dir'],['results/tiny-a']);
  assert.ok(selectedRun.variables.some(variable=>variable.name==='COMMON'&&variable.array));
  assert.ok(Math.abs(selectedRun.modified-fs.statSync(path.join(root,selectedRun.path)).mtimeMs/1000)<0.01);
  assert.equal(family.modified,Math.max(...snapshot.runs.filter(run=>family.members.includes(run.id)).map(run=>run.modified)));
  passed('five portable launchers group module/file invocation and shell delegation by shared Python source');

  const trace=snapshot.traces[selectedRun.commands[0].trace];
  for(const name of ['load_dataset','add_reverse_edges','train_model','evaluate','write_outputs'])
    assert.ok(trace.code.calls.some(call=>call.name===name&&call.target?.path==='demo_project/operations.py'));
  for(const title of ['Loading data','Training','Evaluation','Results / plotting'])assert.ok(trace.steps.some(step=>step.title===title));
  const graph=workflowModel.graphFor(snapshot,family,snapshot.runs);
  assert.ok(graph.edges.some(edge=>edge.from.startsWith('operation:')&&edge.to.startsWith('operation:')));
  const outputEdges=graph.edges.filter(edge=>edge.to.startsWith('output:'));assert.ok(outputEdges.length);
  for(const edge of outputEdges){const writer=graph.nodes.find(node=>node.id===edge.from);assert.equal(writer.writer,true);assert.notEqual(writer.category,'Loading data');}
  passed('static project calls and inferred workflow retain source evidence and connect output folders to writers');

  const matrix=coverageModel.build(family,snapshot.runs,{rowKey:'dataset:0',columnKey:'model:0'});
  assert.equal(matrix.total,7);assert.ok(matrix.rows.some(row=>row.label==='tiny_a'));assert.ok(matrix.rows.some(row=>row.label==='tiny_b'));
  assert.ok(matrix.columns.some(column=>column.label==='directed'));
  const links=launchLinksModel.prepare([selectedRun],launchLinksModel.createIndex(snapshot.artifacts));
  assert.equal(links.launchers[0].path,selectedRun.path);assert.equal(links.launchers[0].declarations.length,2);
  assert.ok(links.launchers[0].logs.some(log=>log.path==='logs/tiny-a-12345.out'));
  const explicit=snapshot.artifacts.find(artifact=>artifact.path==='results/tiny-a/summary.json');
  assert.equal(explicit.matches.find(match=>match.run===selectedRun.id).status,'linked');
  const plot=snapshot.artifacts.find(artifact=>artifact.path==='results/tiny-a/plot.svg');
  assert.ok(plot.matches.every(match=>match.status==='possible'));
  for(const artifact of snapshot.artifacts.filter(artifact=>artifact.kind==='log'))assert.ok(artifact.matches.every(match=>match.status==='possible'));
  const defaultFolder=defaultRun.result_folders.find(folder=>folder.path==='results/demo-default');
  assert.ok(defaultFolder.source);assert.equal(defaultFolder.exists,true);assert.ok(defaultFolder.declarations.some(declaration=>declaration.origin==='python-default'));
  const brief=briefModel.build(snapshot,family,{visibility:visibilityModel.sanitize({filter:'all'}),now:Date.now()});
  assert.match(brief,/## Generated output folders/);assert.match(brief,/results\/tiny-a/);assert.match(brief,/## Evidence limits and warnings/);
  assert.ok(brief.length<=briefModel.limits.report);
  const related=relatedModel.createIndex(snapshot);
  assert.ok(related.find(selectedRun.path).some(match=>match.runIds.includes(selectedRun.id)&&match.basis==='fact'));
  assert.ok(related.find('demo_project/operations.py').some(match=>match.groupId===family.id&&match.kind==='project-source'));
  passed('coverage, Python-default outputs, evidence-aware logs/results, related sources and brief use real scanner records');

  const tree=providers.get('experimentExplorer.runs'),current=providers.get('experimentExplorer.current');
  assert.equal(obsolete.obsolete,true);assert.equal(visibilityModel.ownStatus(payload.visibility,'group',obsolete.id),'archived');
  assert.ok(!tree.getChildren().some(item=>item.groupId===obsolete.id));
  assert.deepEqual(current.getChildren().filter(item=>item.groupId).map(item=>item.groupId),[family.id]);
  assert.equal(current.getChildren(current.getChildren()[0]).length,4,'recent group includes older members');
  assert.deepEqual(currentModel.select(snapshot.groups,Date.now()/1000).map(group=>group.id).sort(),snapshot.groups.map(group=>group.id).sort());
  await onMessage({type:'organization',root,action:'updateItem',kind:'group',id:family.id,
    patch:{name:'Toy graph direction comparison',description:'Compare toy direction models and write summaries.',tags:['demo','baseline']}});
  assert.equal(webview.last.type,'organization');
  await commands.get('experimentExplorer.togglePin')({groupId:family.id,repositoryRoot:root});
  const pinned=tree.getChildren().find(item=>item.pinnedRoot);assert.ok(pinned);
  assert.equal(tree.getChildren(pinned)[0].label,'Toy graph direction comparison');
  assert.equal(storage.get(organizationModel.storageKey(root)).groups[family.id].pinned,true);assert.equal(scans.length,1);
  passed('obsolete entries default to Archive; Current/Pinned retain shared groups and local editable metadata');

  await commands.get('experimentExplorer.openRun')(selectedRun.id);await onMessage({type:'ready'});
  assert.equal(webview.last.runId,selectedRun.id);
  await onMessage({type:'open',path:'../../etc/passwd',line:1});assert.equal(opened,undefined);
  await onMessage({type:'open',...selectedRun.source});assert.equal(opened,path.join(root,selectedRun.path));
  await onMessage({type:'open',path:'logs/tiny-a-12345.out',line:1});assert.equal(opened,path.join(root,'logs/tiny-a-12345.out'));
  await onMessage({type:'revealFolder',root,path:'../../etc'});assert.equal(revealed,undefined);
  await onMessage({type:'revealFolder',root,path:'results/tiny-a'});assert.equal(revealed,fs.realpathSync(path.join(root,'results/tiny-a')));
  passed('host source/log opening and output-folder reveal accept indexed resources and reject path escape');

  const listeners={},windowListeners={},messages=[];
  const svg={attributes:{},setAttribute(name,value){this.attributes[name]=value;},getAttribute(name){return this.attributes[name];},getBoundingClientRect(){return {left:0,top:0,width:900,height:560};}};
  const zoom={textContent:''},input={focus(){},setSelectionRange(){},setAttribute(){},scrollIntoView(){}};
  const app={_html:'',get innerHTML(){return this._html;},set innerHTML(value){this._html=value;svg.attributes.viewBox=value.match(/viewBox="([^"]+)"/)?.[1];},
    addEventListener(type,listener){listeners[type]=listener;},insertAdjacentHTML(_,html){this.innerHTML=html+this.innerHTML;}};
  let savedState;
  const browser=vm.createContext({console,document:{getElementById:id=>id==='app'?app:id==='workflow-svg'?svg:id==='workflow-zoom'?zoom:input},
    window:{addEventListener(type,listener){windowListeners[type]=listener;},scrollTo(){}},
    acquireVsCodeApi:()=>({getState:()=>({}),setState:value=>{savedState=value;},postMessage:message=>messages.push(clone(message))})});
  for(const asset of ['visibility.js','workflow.js','canvas.js','organization.js','descriptions.js','outputs.js','comparison.js','coverage.js','launch_links.js','app.js'])
    vm.runInContext(fs.readFileSync(path.join(__dirname,'media',asset),'utf8'),browser,{filename:asset});
  const send=message=>windowListeners.message({data:message});
  const click=dataset=>listeners.click({target:{dataset,closest:selector=>selector==='button' || (selector==='[data-workflow-node]' && dataset.workflowNode)?{dataset}:null},preventDefault(){}});
  const change=target=>listeners.change({target}),last=type=>messages.slice().reverse().find(message=>message.type===type);
  const evidence=JSON.stringify([snapshot.runs,snapshot.groups,snapshot.traces,snapshot.artifacts]);
  send({type:'snapshot',snapshot:{...snapshot,root:root+'<img src=x onerror=alert(1)>'},runId:null,groupId:null});
  assert.match(app.innerHTML,/&lt;img/);assert.doesNotMatch(app.innerHTML,/<img/);
  send({...payload,organization:storage.get(organizationModel.storageKey(root)),runId:null,groupId:null});
  assert.match(app.innerHTML,/Repository experiments/);assert.match(app.innerHTML,/Toy graph direction comparison/);
  assert.equal((app.innerHTML.match(new RegExp(`data-group="${obsolete.id}"`,'g'))||[]).length,0);
  listeners.input({target:{id:'search',value:selectedRun.id,selectionStart:0}});assert.match(app.innerHTML,/1 experiments shown/);
  listeners.input({target:{id:'search',value:'',selectionStart:0}});change({id:'sort-by',value:'modified'});assert.match(app.innerHTML,/Newest runfile edit:/);
  click({group:family.id});assert.equal(savedState.selectedGroup,family.id);
  assert.ok(app.innerHTML.indexOf('aria-label="Generated outputs"')<app.innerHTML.indexOf('aria-label="Launchers and logs"'));
  assert.match(app.innerHTML,/do not prove runtime order or the conceptual experiment pipeline/);
  const initialBox=svg.getAttribute('viewBox');click({action:'graph-in'});assert.equal(zoom.textContent,'125%');assert.notEqual(svg.getAttribute('viewBox'),initialBox);
  click({action:'graph-fit'});assert.equal(svg.getAttribute('viewBox'),initialBox);click({workflowNode:'entry'});
  const entryIndex=app.innerHTML.match(/data-source="(\d+)">Open source/)[1];click({source:entryIndex});assert.equal(last('open').path,'demo_project/experiment.py');
  click({run:selectedRun.id});const outputSection=app.innerHTML.split('aria-label="Generated outputs"')[1].split('</section>')[0];
  assert.match(outputSection,/results\/tiny-a/);assert.doesNotMatch(outputSection,/summary\.json|plot\.svg/);
  const linkSection=app.innerHTML.split('aria-label="Launchers and logs"')[1].split('</section>')[0];
  assert.match(linkSection,/Open \.sh/);assert.match(linkSection,/tiny-a-12345\.out/);assert.match(linkSection,/Possible match/);
  const locations=vm.runInContext('sourceLocations',browser),logIndex=locations.findIndex(source=>source.path==='logs/tiny-a-12345.out');
  assert.ok(logIndex>=0);click({source:String(logIndex)});assert.equal(last('open').path,'logs/tiny-a-12345.out');
  click({run:defaultRun.id});assert.match(app.innerHTML,/Python default/);
  passed('demo records render search, output folders, shell/log shortcuts, source blocks, zoom and inferred-evidence labels');

  click({group:family.id});const stageIndex=family.stages.findIndex(stage=>stage.module);change({id:'group-stage',value:String(stageIndex)});
  const stage=family.stages[stageIndex],alphaIndex=stage.parameters.findIndex(parameter=>parameter.name==='alpha');assert.ok(alphaIndex>=0);
  change({id:`param-${alphaIndex}`,dataset:{param:String(alphaIndex)},value:'custom'});
  listeners.input({target:{dataset:{customParam:String(alphaIndex)},value:'0.3',selectionStart:3}});
  assert.match(app.innerHTML,/Custom combination — no matching observed invocation/);assert.match(app.innerHTML,/--alpha 0.3/);
  click({action:'author-prepare'});const request=last('authorPrepare');assert.equal(request.root,root);assert.equal(request.groupId,family.id);
  assert.deepEqual(request.draft.values['alpha:0'],['0.3']);
  const plan={type:'authorPlan',root,requestId:request.requestId,id:'demo-ui-plan',runId:request.runId,commandIndex:request.commandIndex,
    text:'#!/bin/bash\n# <img src=x onerror=alert(1)>\nsrun python -m demo_project.experiment --alpha 0.3\n',warnings:['One selected invocation changes.']};
  send(plan);assert.match(app.innerHTML,/Complete .sh preview/);assert.doesNotMatch(app.innerHTML,/<img/);
  const beforeApply=messages.length;click({action:'author-apply'});assert.equal(messages.length,beforeApply);
  click({action:'author-diff'});assert.equal(last('authorDiff').id,plan.id);
  send({type:'authorReviewed',root,id:plan.id});click({action:'author-apply'});assert.equal(last('authorApply').id,plan.id);
  click({action:'author-save-new'});assert.equal(last('authorSaveNew').id,plan.id);
  change({id:'author-mode',value:'command'});assert.equal(last('authorDiscard').id,plan.id);
  send(plan);assert.doesNotMatch(app.innerHTML,/class="launcher-preview"/);
  const pasted='python -m demo_project.experiment --dataset tiny_b --alpha 0.4';
  listeners.input({target:{id:'author-command-text',value:pasted,selectionStart:pasted.length}});click({action:'author-prepare'});
  assert.equal(last('authorPrepare').commandText,pasted);assert.equal(last('authorPrepare').draft,undefined);
  assert.equal(JSON.stringify([snapshot.runs,snapshot.groups,snapshot.traces,snapshot.artifacts]),evidence);
  assert.deepEqual(digest(root),beforeScan,'read-only scan and UI edits leave every fixture byte unchanged');
  assert.deepEqual(digest(demo),originalDemo,'checked-in demo is never modified by tests');assert.equal(scans.length,1);
  passed('parameter/pasted-command authoring, preview escaping and diff-review gating preserve evidence and fixture bytes');
  const declaredSnapshot=clone(snapshot);
  declaredSnapshot.runs.find(run=>run.id===selectedRun.id).outputs.push({flag:'figure-dir',value:'results/not-created',
    cwd:'.',command_index:0,role:'generated',origin:'python-writer',status:'candidate',
    basis:'Static writer destination',source:{path:'demo_project/operations.py',line:1},notes:['Runtime path may change.']});
  send({...payload,snapshot:declaredSnapshot,runId:selectedRun.id,groupId:null});
  assert.match(app.innerHTML,/Declared output paths · source evidence/);
  assert.match(app.innerHTML,/<code>results\/not-created<\/code>/);
  assert.match(app.innerHTML,/Python writer candidate/);
  assert.match(app.innerHTML,/do not establish that a folder exists/);
  assert.doesNotMatch(app.innerHTML,/<code class="outputs-folder-path">results\/not-created<\/code>/);
  click({group:family.id});assert.match(app.innerHTML,/<code>results\/not-created<\/code>/,'shared source retains scoped declarations');
  send({...payload,runId:selectedRun.id,groupId:null});
  passed('unverified Python destinations remain source facts in collapsed details without becoming generated folders');
  const sectionTag=key=>app.innerHTML.match(new RegExp('<details\\b[^>]*data-detail-section="'+key+'"[^>]*>'))?.[0];
  const isOpen=tag=>/\sopen(?:\s|>|=)/.test(tag || '');
  const toggle=(key,open)=>listeners.toggle({target:{dataset:{disclosureKey:key,
    disclosureContext:savedState.selected ? 'run:'+savedState.selected : 'group:'+savedState.selectedGroup},open}});
  click({run:selectedRun.id});
  for(const key of ['description','outputs','links','organization','slurm','paths','shell','pipeline','artifacts'])
    assert.ok(sectionTag(key),`single-run ${key} is independently collapsible`);
  assert.ok(isOpen(sectionTag('outputs')));assert.ok(isOpen(sectionTag('links')));
  assert.ok(!isOpen(sectionTag('slurm')));toggle('slurm',true);
  click({group:family.id});
  for(const key of ['description','outputs','links','organization','workflow','parameters','authoring','matching','launchers','source'])
    assert.ok(sectionTag(key),`group ${key} is independently collapsible`);
  assert.ok(isOpen(sectionTag('workflow')));assert.ok(!isOpen(sectionTag('authoring')));
  const nestedKey='nested:Interpretation limits and scan warnings:0';
  toggle(nestedKey,true);toggle('workflow',false);click({workflowNode:'entry'});
  assert.ok(!isOpen(sectionTag('workflow')),'block inspection rerender preserves collapsed workflow');
  assert.ok(isOpen(app.innerHTML.match(new RegExp('<details\\b[^>]*data-disclosure-key="'+nestedKey+'"[^>]*>'))?.[0]));
  click({run:selectedRun.id});assert.ok(isOpen(sectionTag('slurm')),'single-run choices stay separate');
  click({group:family.id});assert.ok(!isOpen(sectionTag('workflow')),'navigation retains group choices');
  click({action:'collapse-sections'});
  assert.ok((app.innerHTML.match(/<details\b[^>]*>/g)||[]).every(tag=>!isOpen(tag)),'collapse all includes nested sections');
  const beforeCollapsedDraft=clone(savedState.drafts);
  click({action:'expand-sections'});
  assert.ok((app.innerHTML.match(/<details\b[^>]*>/g)||[]).every(isOpen),'expand all includes nested sections');
  assert.deepEqual(clone(savedState.drafts),beforeCollapsedDraft,'disclosure controls preserve parameter drafts');
  toggle('outputs',false);click({workflowNode:'entry'});assert.ok(!isOpen(sectionTag('outputs')));
  const restoredState=clone(savedState),reloadListeners={},reloadApp={innerHTML:'',addEventListener(){}};
  const reloaded=vm.createContext({console,document:{getElementById:id=>id==='app'?reloadApp:input},
    window:{addEventListener(type,listener){reloadListeners[type]=listener;},scrollTo(){}},
    acquireVsCodeApi:()=>({getState:()=>restoredState,setState(){},postMessage(){}})});
  for(const asset of ['visibility.js','workflow.js','canvas.js','organization.js','descriptions.js','outputs.js','comparison.js','coverage.js','launch_links.js','app.js'])
    vm.runInContext(fs.readFileSync(path.join(__dirname,'media',asset),'utf8'),reloaded,{filename:asset});
  reloadListeners.message({data:{...payload,runId:null,groupId:family.id}});
  assert.ok(!isOpen(reloadApp.innerHTML.match(/<details\b[^>]*data-detail-section="outputs"[^>]*>/)?.[0]),'webview restore preserves folder section choice');
  assert.ok(isOpen(reloadApp.innerHTML.match(/<details\b[^>]*data-detail-section="parameters"[^>]*>/)?.[0]));
  send({...payload,snapshot:{...snapshot,root:root+'-other'},runId:null,groupId:family.id});
  assert.ok(isOpen(sectionTag('outputs')),'repository switch clears disclosure preferences');
  assert.ok(!isOpen(sectionTag('authoring')),'repository switch restores sensible defaults');
  passed('all experiment/run sections collapse; nested choices persist through rerenders, navigation and webview restore without changing drafts');
  console.log(`PASS: ${checks} portable integration scenarios; ${snapshot.runs.length} launchers → ${snapshot.groups.length} groups. No graphical UI or runtime-pipeline claim.`);
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{
  for(const subscription of context.subscriptions)subscription?.dispose?.();
  fs.rmSync(temporary,{recursive:true,force:true});
});
