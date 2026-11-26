'use strict';
const assert = require('assert/strict');
const descriptions = require('./media/descriptions.js');
const tests = [];
const test = (name, fn) => tests.push([name,fn]);
const source = (path='script.py',line=2) => ({path,line});
function fixture() {
  const summary = {text:'Add missing reverse arcs and compare model accuracy.',basis:'source documentation',source:source(),
    evidence:[{name:'Module purpose documentation',source:source()}]};
  const snapshot = {traces:{'script.py':{code:{summary}}}};
  const group = {stages:[{entry:'script.py',entry_source:source(),source_available:true,
    parameters:[{name:'dataset',options:[['cora']]}]}]};
  const run = {commands:[{entry_source:source(),trace:'script.py',arguments:{dataset:['cora'],output:['results/x']}}]};
  return {snapshot,group,run};
}
function deepFreeze(value) {
  if (value && typeof value === 'object') { Object.freeze(value); Object.values(value).forEach(deepFreeze); }
  return value;
}
test('group and run descriptions explain behavior, not launcher inputs or output locations',()=>{
  const {snapshot,group,run} = fixture();
  const expected = 'Add missing reverse arcs and compare model accuracy.';
  assert.equal(descriptions.forGroup(snapshot,group).text,expected);
  assert.equal(descriptions.forRun(snapshot,run).text,expected);
  assert.doesNotMatch(expected,/cora|results\//);
  assert.equal(descriptions.forGroup(snapshot,group).basis,'source documentation');
});
test('documentation retains copied clickable evidence without mutable snapshot references',()=>{
  const fixtureModel = deepFreeze(fixture());
  const result = descriptions.forGroup(fixtureModel.snapshot,fixtureModel.group);
  assert.equal(result.generated,true);
  assert.deepEqual(result.evidence,[{name:'Module purpose documentation',source:source()}]);
  result.evidence[0].source.path='changed';
  assert.equal(fixtureModel.snapshot.traces['script.py'].code.summary.evidence[0].source.path,'script.py');
});
test('old traces infer operations without claiming conceptual or runtime ordering',()=>{
  const {snapshot,group} = fixture();
  snapshot.traces['script.py']={steps:[
    {title:'Rewiring / graph preparation',evidence:[{name:'rewire_graph',source:source('graph.py',20),target:source('helper.py',8)}]},
    {title:'Training',evidence:[{name:'train_model',source:source('script.py',30)}]},
    {title:'Results / plotting',evidence:[{name:'save_results',source:source('script.py',40)}]}]};
  const result = descriptions.forGroup(snapshot,group);
  assert.equal(result.basis,'inferred');
  assert.match(result.text,/Static call names suggest operations for/);
  assert.match(result.text,/transforming graph structure/);
  assert.match(result.text,/fitting or tuning models/);
  assert.doesNotMatch(result.text,/then|followed by|pipeline order/);
  assert.equal(result.evidence[0].target.path,'helper.py');
});
test('obsolete missing entry never borrows behavior from a different existing script',()=>{
  const {snapshot,group,run} = fixture();
  group.obsolete=true;
  group.stages=[{entry:'src.run_homo_dir',declared_entry_path:'src/run_homo_dir.py',entry_source:null,source_available:false}];
  const result = descriptions.forGroup(snapshot,group);
  assert.equal(result.basis,'unavailable');
  assert.match(result.text,/Obsolete.*internal behavior cannot be described/);
  assert.doesNotMatch(result.text,/reverse arcs/);
  assert.deepEqual(result.evidence,[]);
  run.commands=[{entry_source:null,declared_entry_path:'src/run_homo_dir.py'}];
  assert.match(descriptions.forRun(snapshot,run).text,/Obsolete/);
});
test('unresolved launcher and uninspected source have candid unavailable summaries',()=>{
  assert.match(descriptions.forRun({}, {commands:[]}).text,/No Python entry point could be resolved/);
  const result = descriptions.forGroup({}, {stages:[{entry_source:source()}]});
  assert.equal(result.basis,'unavailable');
  assert.deepEqual(result.evidence,[]);
});
test('repeated invocation forms do not duplicate the same script purpose',()=>{
  const {snapshot,group} = fixture();
  group.stages.push({...group.stages[0],module:true});
  assert.equal(descriptions.forGroup(snapshot,group).text,'Add missing reverse arcs and compare model accuracy.');
});
test('multiple inspected entries retain behavior evidence and label combined summaries inferred',()=>{
  const {snapshot,run} = fixture();
  snapshot.traces['report.py']={code:{summary:{text:'Render graph diagnostic figures.',basis:'source documentation',source:source('report.py',3)}}};
  run.commands.push({entry_source:source('report.py'),trace:'report.py'});
  const result = descriptions.forRun(snapshot,run);
  assert.match(result.text,/reverse arcs/);
  assert.match(result.text,/diagnostic figures/);
  assert.equal(result.basis,'inferred');
  assert.equal(result.evidence.length,2);
});
test('long summaries stay bounded and partial inspection is visible',()=>{
  const {snapshot,group} = fixture();
  snapshot.traces['script.py'].code.summary.text='Analyze graph behavior and diagnostics. '.repeat(30);
  group.stages.push({entry_source:null,source_available:false});
  const result=descriptions.forGroup(snapshot,group);
  assert.ok(result.text.length<=400);
  assert.match(result.text,/Some entry sources or behavior evidence are unavailable/);
  assert.equal(result.basis,'inferred');
});
for (const [name,fn] of tests) { fn(); process.stdout.write('ok - '+name+'\n'); }
process.stdout.write(tests.length+' description checks passed.\n');
