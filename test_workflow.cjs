'use strict';
const assert = require('assert/strict');
const workflow = require('./media/workflow.js');
const tests = [];
const test = (name, fn) => tests.push([name,fn]);
const location = (path,line=1) => ({path,line});
const declaration = (run,value='results/shared') => ({flag:'output-dir',value,status:'literal',source:location(run,8)});
function folder(run, overrides={}) {
  const path=overrides.path === undefined ? 'results/shared' : overrides.path;
  return {path,display:path,exists:true,source:path === null ? undefined : {path,kind:'directory'},
    declarations:[declaration(run)],sampled_results:4,explicit_records:1,association:'possible',
    reason:'A sampled record names this launcher.',...overrides};
}
function fixture() {
  const a = {id:'a.sh',path:'a.sh',source:location('a.sh'),commands:[{},{}],result_folders:[folder('a.sh')]};
  const b = {id:'b.sh',path:'b.sh',source:location('b.sh'),commands:[{},{}],result_folders:[folder('b.sh')]};
  const group = {id:'family',members:['a.sh','b.sh'],command_count:4,stages:[{entry:'src.run_experiment',module:true,
    entry_source:location('src/run_experiment.py'),command_count:4,
    parameters:[{name:'dataset',varies:true,options:[['cora'],['citeseer']]},{name:'seed',varies:true,options:[['0'],['1']]}]}]};
  const snapshot = {traces:{'src/run_experiment.py':{steps:[{title:'Loading data',description:'Call names suggest loading data.',
    evidence:[{name:'load_dataset',source:location('src/run_experiment.py',20),target:location('src/data.py',7)}]},
    {title:'Training',evidence:[{name:'train_model',source:location('src/run_experiment.py',30),target:location('src/train.py',9)}]}],
    code:{warnings:['Inspection is bounded.']}}}};
  return {snapshot,group,runs:[a,b]};
}
function connectedFixture() {
  const model = fixture();
  const call = (name,line) => ({name,source:location('src/run_experiment.py',line),target:location('src/operations.py',line+10)});
  const operation = (id,title,line,options={}) => ({id,title,description:'Static call-site operation.',
    source:location('src/run_experiment.py',line),target:location('src/operations.py',line+10),
    evidence:[call(title,line)],category:title,basis:'inferred',writer:false,output_flags:[],...options});
  model.snapshot.traces['src/run_experiment.py'].code.workflow={nodes:[
    operation('flow:load','Loading data',10,{output_flags:['output-dir']}),
    operation('flow:train','Training',20),
    operation('flow:save','Save metrics',30,{writer:true,output_flags:['--output_dir']})],edges:[
    {from:'flow:load',to:'flow:train',label:'source statements; branches unresolved',basis:'inferred',evidence:[call('load_dataset',10),call('train_model',20)]},
    {from:'flow:train',to:'flow:save',label:'returned result passed to writer',basis:'inferred',evidence:[call('save_results',30)]}]};
  return model;
}
function deepFreeze(value) {
  if (value && typeof value === 'object') { Object.freeze(value); Object.values(value).forEach(deepFreeze); }
  return value;
}

test('shared output directory is one folder with distinct launcher evidence and no double-counted files',()=>{
  const {runs} = fixture();
  runs.push({...runs[0]});
  const folders = workflow.foldersFor(runs);
  assert.equal(folders.length,1);
  assert.equal(folders[0].declared_runs,2);
  assert.equal(folders[0].matched_runs,2);
  assert.equal(folders[0].explicit_runs,2);
  assert.equal(folders[0].sampled_results,4);
  assert.equal(folders[0].explicit_records,1);
  assert.equal(folders[0].declarations.length,2);
  assert.match(folders[0].uncertainty,/maximum.*not a sum/);
});
test('record provenance never confirms a whole folder and conflicting association stays possible',()=>{
  const {runs} = fixture();
  runs[0].result_folders[0].association='linked';
  runs[1].result_folders[0].association='declared';
  const [summary] = workflow.foldersFor(runs);
  assert.equal(summary.association,'possible');
  assert.match(summary.reason,/does not confirm the whole folder/);
  assert.equal(summary.reasons.length,1);
});
test('candidate directories stay inferred and visibility does not reassign total invocations',()=>{
  const {snapshot,group,runs} = fixture();
  runs[0].result_folders[0].sampled_results=0;
  runs[0].result_folders[0].explicit_records=0;
  runs[0].result_folders[0].association='declared';
  runs[0].result_folders[0].declarations[0].status='candidate';
  const graph=workflow.graphFor(snapshot,group,[runs[0]]);
  assert.equal(graph.nodes.find(node=>node.kind==='output').basis,'inferred');
  assert.match(graph.explanation,/2 launchers contain 4 extracted invocations/);
  assert.match(graph.explanation,/1 launchers are in the current visibility view/);
  assert.equal(graph.nodes.find(node=>node.id==='launchers').title,'1 launchers');
});
test('unverified declarations never become reported folders or workflow output nodes',()=>{
  const runs = [{id:'a',result_folders:[folder('a',{path:null,display:'$RESULTS',source:null,sampled_results:0,explicit_records:0,association:'declared'})]},
    {id:'b',result_folders:[folder('b',{path:null,display:'$RESULTS',source:{path:'elsewhere',kind:'directory'},sampled_results:0,explicit_records:0,association:'declared'})]}];
  assert.deepEqual(workflow.foldersFor(runs),[]);
  const {snapshot,group}=fixture();
  runs[0].result_folders.push(folder('a',{path:'&'}),folder('a',{path:'results/missing',exists:false}),
    folder('a',{path:'results/old-snapshot',exists:undefined}),
    folder('a',{path:'results/wrong-source',source:{path:'results/different',kind:'directory'}}));
  group.members=['a','b'];
  assert.deepEqual(workflow.foldersFor(runs),[]);
  assert.equal(workflow.graphFor(snapshot,group,runs).nodes.filter(node=>node.kind==='output').length,0);
});
test('generated plots and embeddings stay separate from reference paths and Slurm logs',()=>{
  const {snapshot,group,runs} = fixture();
  runs[0].result_folders=[
    folder('a.sh',{role:'reference',path:'results/input',display:'results/input',declarations:[{...declaration('a.sh'),flag:'results-dir',role:'reference'}]}),
    folder('a.sh',{role:'generated',path:'results/plots',display:'results/plots',declarations:[{...declaration('a.sh'),flag:'output-dir',role:'generated'}]}),
    folder('a.sh',{role:'generated',path:'results/embeddings',display:'results/embeddings',declarations:[{...declaration('a.sh'),flag:'output-root',role:'generated'}]})];
  runs[1].result_folders=[];
  runs[0].log_folders=[{path:'logs/job',display:'logs/job',source:{path:'logs/job',kind:'directory'}}];
  const original=JSON.stringify(runs);
  assert.deepEqual(workflow.foldersFor(runs).map(item=>item.path),['results/embeddings','results/plots']);
  assert.deepEqual(workflow.foldersFor(runs,{referencesOnly:true}).map(item=>item.path),['results/input']);
  const outputs=workflow.graphFor(snapshot,group,runs).nodes.filter(node=>node.kind==='output');
  assert.equal(outputs.length,2);
  assert.ok(outputs.every(node=>node.folder.path.startsWith('results/')));
  assert.ok(!outputs.some(node=>node.folder.path==='results/input'));
  assert.equal(JSON.stringify(runs),original);
});
test('shared multi-script launchers expose only the selected script output declarations',()=>{
  const {snapshot,group,runs} = fixture();
  runs.splice(1);
  group.members=['a.sh'];
  group.occurrences=[{run:'a.sh',command:0}];
  runs[0].commands=[{source:location('a.sh',4)},{source:location('a.sh',9)}];
  const output=(path,index)=>folder('a.sh',{role:'generated',path,display:path,
    declarations:[{...declaration('a.sh',path),role:'generated',command_index:index,source:location('a.sh',index ? 9 : 4)}]});
  runs[0].result_folders=[output('results/first',0),output('results/second',1),
    folder('a.sh',{role:'evidence',path:'results/whole-launcher',display:'results/whole-launcher',declarations:[]})];
  const before=JSON.stringify(runs);
  const scoped=workflow.scopedRuns(group,runs);
  assert.deepEqual(workflow.foldersFor(scoped).map(item=>item.path),['results/first']);
  assert.equal(scoped[0].commands.length,2,'original command indices remain valid for authoring');
  const graph=workflow.graphFor(snapshot,group,runs);
  assert.deepEqual(graph.nodes.filter(node=>node.kind==='output').map(node=>node.folder.path),['results/first']);
  group.occurrences=[{run:'a.sh',command:1}];
  assert.deepEqual(workflow.foldersFor(workflow.scopedRuns(group,runs)).map(item=>item.path),['results/second']);
  delete runs[0].result_folders[1].declarations[0].command_index;
  assert.deepEqual(workflow.foldersFor(workflow.scopedRuns(group,runs)).map(item=>item.path),['results/second'],'older descriptors can match source locations');
  runs[0].result_folders[1].declarations[0].command_index=1;
  assert.equal(JSON.stringify(runs),before);
});
test('Python fallback declarations retain source provenance without claiming a launcher argument or runtime output',()=>{
  const {runs}=fixture();
  runs.splice(1);
  const pythonDefault={flag:'output-dir',value:'results/shared',role:'generated',status:'candidate',
    origin:'python-default',basis:'inferred',command_index:0,source:location('src/run_experiment.py',12),
    notes:['Argparse fallback; runtime values may differ.']};
  const pythonWriter={flag:'output',value:'results/shared',role:'generated',status:'candidate',
    origin:'python-writer',basis:'inferred',command_index:1,source:location('src/write.py',25),
    producer_source:location('src/write.py',25),notes:['Static writer destination.']};
  runs[0].result_folders=[folder('a.sh',{sampled_results:0,explicit_records:0,association:'declared',
    declarations:[pythonDefault,pythonWriter]})];
  deepFreeze(runs);
  const original=JSON.stringify(runs);
  const [summary]=workflow.foldersFor(runs);
  assert.deepEqual(summary.declarations,[pythonDefault,pythonWriter]);
  assert.notEqual(summary.declarations[0],pythonDefault);
  assert.notEqual(summary.declarations[0].source,pythonDefault.source);
  assert.notEqual(summary.declarations[0].notes,pythonDefault.notes);
  assert.notEqual(summary.declarations[1].producer_source,pythonWriter.producer_source);
  assert.equal(summary.basis,'inferred');
  assert.match(summary.reason,/Python defaults, Python writer destinations/);
  assert.doesNotMatch(summary.reason,/launcher arguments/);
  assert.match(summary.reason,/fallback candidates.*overridden at runtime/);
  assert.match(summary.reason,/execution.*unconfirmed/);
  assert.equal(JSON.stringify(runs),original);
});
test('shared folders retain mixed runfile and Python origins and scope defaults by command index',()=>{
  const {runs,group}=fixture();
  runs.splice(1);
  group.members=['a.sh'];
  group.occurrences=[{run:'a.sh',command:0}];
  runs[0].commands=[{source:location('a.sh',4)},{source:location('a.sh',9)}];
  const runfile={...declaration('a.sh'),role:'generated',command_index:0};
  const pythonDefault={...declaration('a.sh'),source:location('src/run_experiment.py',12),
    origin:'python-default',basis:'inferred',status:'candidate',role:'generated',command_index:1};
  runs[0].result_folders=[folder('a.sh',{sampled_results:0,explicit_records:0,association:'declared',
    declarations:[runfile,pythonDefault]})];
  const original=JSON.stringify(runs);
  const [shared]=workflow.foldersFor(runs);
  assert.match(shared.reason,/launcher arguments, Python defaults/);
  assert.equal(shared.declarations.length,2);
  let [scoped]=workflow.foldersFor(workflow.scopedRuns(group,runs));
  assert.deepEqual(scoped.declarations,[runfile]);
  assert.equal(scoped.basis,'fact');
  group.occurrences=[{run:'a.sh',command:1}];
  [scoped]=workflow.foldersFor(workflow.scopedRuns(group,runs));
  assert.deepEqual(scoped.declarations,[pythonDefault]);
  assert.equal(scoped.basis,'inferred');
  assert.doesNotMatch(scoped.reason,/launcher arguments/);
  assert.equal(JSON.stringify(runs),original);
});
test('Python writer destinations attach only to their exact call-site evidence, while defaults retain flag flow',()=>{
  const {snapshot,group,runs}=connectedFixture();
  const sourceWorkflow=snapshot.traces['src/run_experiment.py'].code.workflow;
  sourceWorkflow.nodes.push({id:'flow:hardcoded',title:'Hardcoded plot destination',writer:true,output_flags:[],
    evidence:[{name:'savefig',source:location('src/plots.py',18)}]});
  sourceWorkflow.nodes.push({id:'flow:unrelated',title:'Unrelated generic writer',writer:true,output_flags:['output'],
    evidence:[{name:'savefig',source:location('src/plots.py',19)}]});
  for (const run of runs) run.result_folders=[folder(run.id,{path:'results/hardcoded',display:'results/hardcoded',
    declarations:[{flag:'output',value:'results/hardcoded',role:'generated',status:'candidate',origin:'python-writer',
      source:location('src/plots.py',18),producer_source:location('src/plots.py',18),command_index:0}]}),
    folder(run.id,{declarations:[{...declaration(run.id),source:location('src/run_experiment.py',5),
      status:'candidate',origin:'python-default',basis:'inferred',role:'generated',command_index:0}]})];
  const graph=workflow.graphFor(snapshot,group,runs);
  const output=path=>graph.nodes.find(node=>node.folder?.path===path).id;
  const title=id=>graph.nodes.find(node=>node.id===id)?.title;
  const writers=path=>graph.edges.filter(edge=>edge.to===output(path)).map(edge=>title(edge.from));
  assert.deepEqual(writers('results/hardcoded'),['Hardcoded plot destination']);
  assert.deepEqual(writers('results/shared'),['Save metrics']);
  assert.ok(graph.warnings.some(warning=>/Python defaults and writer destinations.*fallback candidates/.test(warning)));
  sourceWorkflow.nodes.find(node=>node.id==='flow:hardcoded').evidence[0].source.line=20;
  const unresolved=workflow.graphFor(snapshot,group,runs);
  const hardcodedOutput=unresolved.nodes.find(node=>node.folder?.path==='results/hardcoded');
  const edge=unresolved.edges.find(edge=>edge.to===hardcodedOutput.id);
  assert.equal(edge.from,'producer:unknown');
});
test('declared entry remains visible as obsolete when source is absent; no guessed operations',()=>{
  const {snapshot,group,runs} = fixture();
  group.stages[0].entry_source=null;
  group.obsolete=true;
  const graph = workflow.graphFor(snapshot,group,runs);
  const entry = graph.nodes.find(node=>node.id==='entry');
  assert.equal(entry.title,'src.run_experiment');
  assert.equal(entry.kind,'unavailable');
  assert.equal(entry.basis,'unavailable');
  assert.equal(entry.source,undefined);
  assert.match(entry.description,/Obsolete.*removed or unavailable/);
  assert.match(graph.explanation,/Obsolete/);
  assert.equal(graph.nodes.filter(node=>node.kind==='operation').length,0);
  assert.ok(graph.nodes.some(node=>node.kind==='output'));
  group.stages[0].entry_source=location('src/run_experiment.py');
  group.stages[0].entry_available=false;
  assert.equal(workflow.graphFor(snapshot,group,runs).nodes.find(node=>node.id==='entry').kind,'unavailable');
});
test('older category trace connects only common-source call locations and leaves producers unknown',()=>{
  const {snapshot,group,runs} = fixture();
  const graph = workflow.graphFor(snapshot,group,runs);
  const operations = graph.nodes.filter(node=>node.kind==='operation');
  assert.equal(operations.length,2);
  assert.ok(operations.every(node=>node.basis==='inferred'));
  assert.deepEqual(operations[0].source,location('src/run_experiment.py',20));
  assert.deepEqual(operations[0].evidence[0].target,location('src/data.py',7));
  assert.ok(graph.edges.some(edge=>edge.from==='entry'&&edge.to==='operation:0'));
  assert.ok(graph.edges.some(edge=>edge.from==='operation:0'&&edge.to==='operation:1'&&/source order/.test(edge.label)));
  assert.ok(graph.edges.filter(edge=>edge.to.startsWith('output:')).every(edge=>edge.from==='producer:unknown'));
  assert.ok(graph.warnings.some(warning=>/Older trace: category connections/.test(warning)));
  assert.ok(graph.warnings.some(warning=>/not a conceptual experiment pipeline or runtime order/.test(warning)));
  assert.ok(graph.warnings.some(warning=>/Branches and stage arguments are not evaluated/.test(warning)));
  assert.ok(graph.warnings.includes('Inspection is bounded.'));
  assert.match(graph.explanation,/2 launchers contain 4 extracted invocations/);
  assert.match(graph.explanation,/dataset: cora \/ citeseer/);
});
test('workflow retains scanner relationships and ties output only to the matching writer',()=>{
  const {snapshot,group,runs}=connectedFixture();
  const graph=workflow.graphFor(snapshot,group,runs);
  const load=graph.nodes.find(node=>node.title==='Loading data');
  const train=graph.nodes.find(node=>node.title==='Training');
  const save=graph.nodes.find(node=>node.title==='Save metrics');
  assert.ok(graph.edges.some(edge=>edge.from===load.id&&edge.to===train.id&&/source statements/.test(edge.label)));
  assert.ok(graph.edges.some(edge=>edge.from===train.id&&edge.to===save.id&&/returned result/.test(edge.label)));
  assert.ok(graph.edges.some(edge=>edge.from===save.id&&edge.to==='output:0'&&/inferred output-path flow/.test(edge.label)));
  assert.ok(!graph.edges.some(edge=>(edge.from===load.id||edge.from===train.id||edge.from==='entry'||edge.from==='launchers')&&edge.to==='output:0'));
  assert.ok(!graph.nodes.some(node=>node.role==='unknown-producer'));
  assert.deepEqual(save.target,location('src/operations.py',40));
  assert.equal(save.writer,true);
  assert.deepEqual(save.output_flags,['--output_dir']);
  assert.equal(graph.edges.find(edge=>edge.from===train.id&&edge.to===save.id).evidence[0].name,'save_results');
  assert.ok(graph.warnings.some(warning=>/not proof that files were generated/.test(warning)));
});
test('different output flags lead to their own writers and multiple plausible writers remain inferred',()=>{
  const {snapshot,group,runs}=connectedFixture();
  const sourceWorkflow=snapshot.traces['src/run_experiment.py'].code.workflow;
  sourceWorkflow.nodes.push({id:'flow:plots',title:'Plot results',writer:true,output_flags:['plot_dir'],
    evidence:[{name:'plot_results',source:location('src/plot.py',8)}]});
  sourceWorkflow.nodes.push({id:'flow:save-alternative',title:'Alternative metrics writer',writer:true,output_flags:['output-dir'],
    evidence:[{name:'save_alternative',source:location('src/write.py',9)}]});
  for (const run of runs) run.result_folders.push(folder(run.id,{path:'results/plots',display:'results/plots',
    declarations:[{...declaration(run.id,'results/plots'),flag:'--plot-dir'}]}));
  const graph=workflow.graphFor(snapshot,group,runs);
  const outputId=path=>graph.nodes.find(node=>node.folder?.path===path).id;
  const titleOf=id=>graph.nodes.find(node=>node.id===id)?.title;
  const producers=path=>graph.edges.filter(edge=>edge.to===outputId(path)).map(edge=>titleOf(edge.from)).sort();
  assert.deepEqual(producers('results/shared'),['Alternative metrics writer','Save metrics']);
  assert.deepEqual(producers('results/plots'),['Plot results']);
  assert.ok(graph.edges.filter(edge=>edge.to.startsWith('output:')).every(edge=>edge.basis==='inferred'));
});
test('unknown output producer is explicit when flag propagation is absent, regardless of writer title',()=>{
  const {snapshot,group,runs}=connectedFixture();
  const sourceWorkflow=snapshot.traces['src/run_experiment.py'].code.workflow;
  sourceWorkflow.nodes.find(node=>node.writer).output_flags=['a-different-output'];
  const graph=workflow.graphFor(snapshot,group,runs);
  const unknown=graph.nodes.find(node=>node.role==='unknown-producer');
  assert.equal(unknown.title,'Output producer unknown');
  assert.equal(unknown.basis,'unavailable');
  assert.ok(graph.edges.some(edge=>edge.from===unknown.id&&edge.to==='output:0'));
  assert.ok(!graph.edges.some(edge=>edge.to===unknown.id),'unknown producer is not attached to an arbitrary preceding operation');
  assert.ok(!graph.edges.some(edge=>edge.from.startsWith('operation:')&&edge.to.startsWith('output:')));
});
test('fallback category order is not inferred across unrelated source files',()=>{
  const {snapshot,group,runs}=fixture();
  snapshot.traces['src/run_experiment.py'].steps[1].evidence[0].source=location('src/train.py',30);
  const graph=workflow.graphFor(snapshot,group,runs);
  assert.ok(!graph.edges.some(edge=>edge.from.startsWith('operation:')&&edge.to.startsWith('operation:')));
});
test('graph caps nodes, output folders and evidence while retaining valid edge references',()=>{
  const {snapshot,group,runs} = fixture();
  runs[0].result_folders = Array.from({length:30},(_,i)=>folder('a.sh',{path:'results/'+i,display:'results/'+i}));
  const evidence = Array.from({length:50},(_,i)=>({name:'train_'+i,source:location('src/entry.py',i+1)}));
  snapshot.traces['src/run_experiment.py'].steps=Array.from({length:40},(_,i)=>({title:'Operation '+i,evidence}));
  const graph=workflow.graphFor(snapshot,group,runs);
  assert.ok(graph.nodes.length<=16);
  assert.equal(graph.nodes.filter(node=>node.kind==='output').length,4);
  assert.ok(graph.nodes.every(node=>!node.evidence || node.evidence.length<=3));
  const ids = new Set(graph.nodes.map(node=>node.id));
  assert.ok(graph.edges.every(edge=>ids.has(edge.from)&&ids.has(edge.to)));
  assert.ok(graph.warnings.some(warning=>/Graph shows 4 of/.test(warning)));
  assert.ok(graph.warnings.some(warning=>/Operation nodes are capped/.test(warning)));
});
test('selected stage controls the literal entry and operation source; unrelated runs stay excluded',()=>{
  const {snapshot,group,runs} = fixture();
  group.stages.push({entry:'src.evaluate',entry_source:location('src/evaluate.py'),command_count:2,parameters:[]});
  snapshot.traces['src/evaluate.py']={steps:[{title:'Evaluation',evidence:[{name:'evaluate',source:location('src/evaluate.py',5)}]}]};
  runs.push({id:'unrelated',commands:[{},{}],result_folders:[folder('unrelated',{path:'unrelated',display:'unrelated'})]});
  const graph=workflow.graphFor(snapshot,group,runs,1);
  assert.equal(graph.nodes.find(node=>node.id==='entry').title,'src.evaluate');
  assert.equal(graph.nodes.find(node=>node.kind==='operation').title,'Evaluation');
  assert.ok(!graph.nodes.some(node=>node.folder?.path==='unrelated'));
  assert.equal(graph.nodes.find(node=>node.id==='launchers').title,'2 launchers');
});
test('workflow cap retains relevant writers without inventing shortcuts through omitted nodes',()=>{
  const {snapshot,group,runs}=connectedFixture();
  const sourceWorkflow=snapshot.traces['src/run_experiment.py'].code.workflow;
  const calls=Array.from({length:40},(_,index)=>({name:'call_'+index,source:location('src/entry.py',index+1)}));
  sourceWorkflow.nodes=Array.from({length:40},(_,index)=>({id:'flow:'+index,title:'Operation '+index,evidence:calls,
    writer:index===39,output_flags:index===39 ? ['output-dir'] : []}));
  sourceWorkflow.edges=sourceWorkflow.nodes.slice(1).map((node,index)=>({from:'flow:'+index,to:node.id,label:'static source connection',evidence:calls}));
  const graph=workflow.graphFor(snapshot,group,runs);
  const writer=graph.nodes.find(node=>node.title==='Operation 39');
  assert.ok(writer,'a relevant writer is retained under the visual cap');
  assert.ok(graph.edges.some(edge=>edge.from===writer.id&&edge.to==='output:0'));
  assert.ok(!graph.edges.some(edge=>edge.from==='entry'&&edge.to===writer.id),'omitted predecessors do not turn into a guessed entry shortcut');
  assert.ok(graph.nodes.length<=16);
  assert.ok(graph.nodes.every(node=>!node.evidence || node.evidence.length<=3));
  assert.ok(graph.edges.every(edge=>!edge.evidence || edge.evidence.length<=3));
  assert.ok(graph.warnings.some(warning=>/compress an existing scanner path/.test(warning)));
});
test('late training and preferred dataset loading survive repeated early writer variations',()=>{
  const {snapshot,group,runs}=connectedFixture();
  const sourceWorkflow=snapshot.traces['src/run_experiment.py'].code.workflow;
  sourceWorkflow.nodes=Array.from({length:15},(_,index)=>({id:'flow:'+index,title:'save_variant_'+index,
    category:'Results / plotting',writer:true,output_flags:['output-dir'],
    evidence:[{name:'save_variant_'+index,source:location('src/entry.py',index+1)}]}));
  Object.assign(sourceWorkflow.nodes[0],{title:'load_embeddings',category:'Loading data',writer:false,output_flags:[]});
  Object.assign(sourceWorkflow.nodes[11],{title:'train_model',category:'Training',writer:false,output_flags:[]});
  Object.assign(sourceWorkflow.nodes[12],{title:'evaluate',category:'Evaluation',writer:false,output_flags:[]});
  Object.assign(sourceWorkflow.nodes[13],{title:'rewire',category:'Rewiring / graph preparation',writer:false,output_flags:[]});
  Object.assign(sourceWorkflow.nodes[14],{title:'load_graph_dataset',category:'Loading data',writer:false,output_flags:[]});
  sourceWorkflow.edges=sourceWorkflow.nodes.slice(1).map((node,index)=>({from:'flow:'+index,to:node.id,label:'static source flow',
    evidence:[{name:'before',source:location('src/entry.py',index+1)},{name:'after',source:location('src/entry.py',index+2)}]}));
  for (const run of runs) run.result_folders.push(...[1,2,3].map(index=>folder(run.id,{path:'results/'+index,display:'results/'+index})));
  const graph=workflow.graphFor(snapshot,group,runs);
  const operation=title=>graph.nodes.find(node=>node.title===title);
  assert.ok(operation('train_model'),'late training is represented before redundant writer detail');
  assert.ok(operation('load_graph_dataset'),'loading representative prefers a dataset loader');
  assert.ok(operation('evaluate'));
  assert.ok(operation('rewire'));
  assert.equal(graph.nodes.filter(node=>node.kind==='output').length,4);
  assert.ok(graph.nodes.length<=16);
  const bridge=graph.edges.find(edge=>edge.to===operation('save_variant_10').id && edge.label==='source flow via omitted operations');
  assert.ok(bridge,'a capped source-flow path connects the retained writer');
  assert.equal(bridge.label,'source flow via omitted operations');
  assert.equal(bridge.basis,'inferred');
  assert.ok(bridge.evidence.length>0&&bridge.evidence.length<=3);
  assert.ok(bridge.evidence[0].source.line<11);
  assert.equal(bridge.evidence.at(-1).source.line,11);
});
test('training-branch writer survives early-return reports and a later unrelated writer under cap pressure',()=>{
  const {snapshot,group,runs}=connectedFixture();
  const sourceWorkflow=snapshot.traces['src/run_experiment.py'].code.workflow;
  sourceWorkflow.nodes=Array.from({length:20},(_,index)=>({id:'flow:'+index,title:'report_variant_'+index,
    category:'Results / plotting',writer:true,output_flags:['output-dir'],
    evidence:[{name:'report_variant_'+index,source:location('src/entry.py',index+1)}]}));
  const change=(index,title,category,writer=false)=>Object.assign(sourceWorkflow.nodes[index],{title,category,writer,output_flags:writer?['output-dir']:[]});
  change(0,'early_return_report','Results / plotting',true);
  change(1,'load_dataset','Loading data');
  change(11,'train_model','Training');
  change(12,'save_json_after_training','Results / plotting',true);
  change(13,'evaluate','Evaluation');
  change(14,'rewire','Rewiring / graph preparation');
  change(15,'compute_metrics','Analysis / metrics');
  change(19,'later_unrelated_report','Results / plotting',true);
  sourceWorkflow.edges=[{from:'flow:1',to:'flow:11',label:'load to training',evidence:sourceWorkflow.nodes[11].evidence},
    {from:'flow:11',to:'flow:12',label:'training branch to result writer',evidence:sourceWorkflow.nodes[12].evidence}];
  for(const run of runs)run.result_folders.push(...[1,2,3].map(index=>folder(run.id,{path:'results/'+index,display:'results/'+index})));
  let graph=workflow.graphFor(snapshot,group,runs);
  const late=graph.nodes.find(node=>node.title==='save_json_after_training');
  assert.ok(late,'writer on the training path is reserved before report-only branch variants');
  assert.ok(graph.edges.some(edge=>edge.from===late.id&&edge.to.startsWith('output:')));
  assert.ok(graph.nodes.some(node=>node.title==='train_model'));
  assert.ok(graph.nodes.some(node=>node.title==='early_return_report'),'early report remains when space allows');
  assert.ok(!graph.nodes.some(node=>node.title==='later_unrelated_report'),'a later unrelated branch does not outrank a known training path');
  assert.ok(graph.nodes.length<=16);
  sourceWorkflow.edges=sourceWorkflow.edges.filter(edge=>edge.to!=='flow:12');
  graph=workflow.graphFor(snapshot,group,runs);
  const last=graph.nodes.find(node=>node.title==='later_unrelated_report');
  assert.ok(last,'without a training path the last matching source writer is reserved');
  assert.ok(graph.edges.some(edge=>edge.from===last.id&&edge.to.startsWith('output:')));
});
test('compression does not connect unrelated branches and cyclic source evidence cannot create graph cycles',()=>{
  const {snapshot,group,runs}=connectedFixture();
  const sourceWorkflow=snapshot.traces['src/run_experiment.py'].code.workflow;
  sourceWorkflow.nodes=Array.from({length:18},(_,index)=>({id:'flow:'+index,title:'Operation '+index,
    category:index===17?'Training':'Results / plotting',writer:index===17,output_flags:index===17?['output-dir']:[],
    evidence:[{name:'operation_'+index,source:location('src/entry.py',index+1)}]}));
  sourceWorkflow.edges=sourceWorkflow.nodes.slice(1).map((node,index)=>({from:'flow:'+index,to:node.id,label:'static flow',
    evidence:[{name:'operation_'+index,source:location('src/entry.py',index+1)}]}));
  sourceWorkflow.edges.push({from:'flow:17',to:'flow:0',label:'cyclic candidate',evidence:[]});
  sourceWorkflow.nodes.push({id:'unrelated',title:'Separate branch',category:'Evaluation',evidence:[{name:'evaluate',source:location('src/other.py',1)}]});
  const graph=workflow.graphFor(snapshot,group,runs);
  const unrelated=graph.nodes.find(node=>node.title==='Separate branch');
  assert.ok(unrelated);
  assert.ok(!graph.edges.some(edge=>edge.label==='source flow via omitted operations'&&(edge.from===unrelated.id||edge.to===unrelated.id)));
  const adjacency=new Map(graph.nodes.map(node=>[node.id,graph.edges.filter(edge=>edge.from===node.id).map(edge=>edge.to)]));
  const active=new Set(),done=new Set();
  const visit=id=>{
    assert.ok(!active.has(id),'the bounded overview stays acyclic');
    if(done.has(id))return;
    active.add(id);
    for(const next of adjacency.get(id)||[])visit(next);
    active.delete(id);done.add(id);
  };
  graph.nodes.forEach(node=>visit(node.id));
  assert.ok(graph.warnings.some(warning=>/Cyclic source relationships/.test(warning)));
});
test('pure model tolerates missing fields and never mutates scanned evidence',()=>{
  assert.deepEqual(workflow.foldersFor(undefined),[]);
  const empty=workflow.graphFor({}, {}, []);
  assert.ok(empty.nodes.some(node=>node.kind==='unavailable'));
  const model=deepFreeze(fixture());
  const before=JSON.stringify(model);
  const graph=workflow.graphFor(model.snapshot,model.group,model.runs);
  const folders=workflow.foldersFor(model.runs);
  graph.nodes.find(node=>node.kind==='operation').evidence[0].source.line=999;
  folders[0].declarations[0].source.line=999;
  assert.equal(JSON.stringify(model),before);
});
test('connected workflow nodes, edge evidence and output flags are copied without mutating inputs',()=>{
  const model=deepFreeze(connectedFixture());
  const before=JSON.stringify(model);
  const graph=workflow.graphFor(model.snapshot,model.group,model.runs);
  graph.nodes.find(node=>node.writer).output_flags.push('mutated');
  graph.nodes.find(node=>node.writer).target.line=999;
  graph.edges.find(edge=>edge.evidence?.length).evidence[0].source.line=999;
  assert.equal(JSON.stringify(model),before);
});

for (const [name,fn] of tests) { fn(); console.log('PASS:',name); }
console.log(`${tests.length} workflow-model checks passed.`);
