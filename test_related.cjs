'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const related = require('./media/related.js');
const source = (path,line=1) => ({path,line});
const command = (path,launcher,line) => ({entry_source:source(path),canonical_entry_path:path,declared_entry_path:path,source:source(launcher,line),trace:path});
const folder = (path,index,launcher='runfiles/a.sh',more={}) => ({path,display:path,role:'generated',source:{path,kind:'directory'},declarations:[{role:'generated',command_index:index,source:source(launcher,4),origin:'runfile'}],...more});
function fixture() {
  const a = {id:'a',path:'runfiles/a.sh',source:source('runfiles/a.sh'),commands:[command('src/a.py','runfiles/a.sh',4)],result_folders:[folder('results/shared',0),folder('results/a',0)]};
  const b = {id:'b',path:'runfiles/b.sh',source:source('runfiles/b.sh'),commands:[command('src/b.py','runfiles/b.sh',4)],result_folders:[folder('results/shared',0,'runfiles/b.sh')]};
  const groups = [a,b].map(run => ({id:'group:'+run.id,entry_path:run.commands[0].entry_source.path,members:[run.id],occurrences:[{run:run.id,command:0}],stages:[{entry_source:run.commands[0].entry_source}]}));
  const traces = Object.fromEntries([a,b].map(run => [run.commands[0].trace,{code:{modules:[run.commands[0].trace,'src/helper.py'],calls:[{source:source(run.commands[0].trace,8),target:source('src/helper.py',10)}],workflow:{nodes:[{source:source('src/workflow.py',4),evidence:[{source:source('src/evidence.py',5),target:source('src/target.py',6)}]}]}},steps:[]}]));
  return {runs:[a,b],groups,traces};
}
let checks = 0;
function test(name,action) { action(); checks++; }
test('literal launcher membership is factual and exact',() => {
  const index=related.createIndex(fixture());
  assert.deepEqual(index.find('runfiles/a.sh').map(item => [item.groupId,item.kind,item.basis,item.runIds]),[['group:a','launcher','fact',['a']]]);
  assert.deepEqual(index.find('elsewhere/a.sh'),[]);
});
test('canonical entry paths are factual declared relationships',() => {
  const found=related.createIndex(fixture()).find('./src//a.py')[0];
  assert.equal(found.kind,'entry'); assert.equal(found.basis,'fact');
  assert.ok(found.reasons.every(reason => !reason.includes('job completed')));
});
test('shared source navigation returns every matching experiment as possible',() => {
  const found=related.createIndex(fixture()).find('src/helper.py');
  assert.equal(found.length,2); assert.ok(found.every(item => item.kind==='project-source' && item.basis==='possible'));
  assert.ok(found.every(item => item.reasons.some(reason => reason.includes('Static') && reason.includes('runtime'))));
});
test('workflow source, target and evidence paths are navigable',() => {
  const snapshot=fixture(); snapshot.traces['src/a.py'].steps=[{evidence:[{source:source('src/step.py',7),target:source('src/step_target.py',9)}]}];
  const index=related.createIndex(snapshot);
  for (const path of ['src/workflow.py','src/evidence.py','src/target.py','src/step.py','src/step_target.py']) assert.ok(index.find(path).some(item => item.groupId==='group:a'),path);
});
test('module names do not become guessed filesystem paths',() => {
  const snapshot=fixture(); snapshot.traces['src/a.py'].code.modules.push('src.not_a_path','/outside/module.py','../outside.py');
  const index=related.createIndex(snapshot);
  for (const path of ['src/not_a_path.py','outside/module.py','outside.py']) assert.deepEqual(index.find(path),[]);
});
test('shared output folder remains possible even with explicit records',() => {
  const snapshot=fixture(); snapshot.runs[0].result_folders[0].association='linked'; snapshot.runs[0].result_folders[0].explicit_records=9;
  const found=related.createIndex(snapshot).find('results/shared/embeddings/seed1.npy');
  assert.equal(found.length,2); assert.ok(found.every(item => item.kind==='output' && item.basis==='possible'));
  assert.ok(found.every(item => item.reasons.some(reason => /unconfirmed|does not prove/.test(reason))));
});
test('output paths use slash boundaries and do not infer a parent container',() => {
  const index=related.createIndex(fixture());
  assert.equal(index.find('results/a').length,1);
  assert.equal(index.find('results/a/plot.png').length,1);
  for (const path of ['results','results/a_other/plot.png','results/other/plot.png']) assert.deepEqual(index.find(path),[]);
});
test('explicitly configured broad folder is allowed literally',() => {
  const snapshot=fixture(); snapshot.runs[0].result_folders.push(folder('results',0));
  assert.equal(related.createIndex(snapshot).find('results/other/plot.png')[0].groupId,'group:a');
});
test('unresolved, reference, log and evidence-only folders never associate',() => {
  const snapshot=fixture(); snapshot.runs[0].result_folders.push(
    folder(null,0,'runfiles/a.sh',{display:'$RESULTS'}),folder('$RESULTS',0),folder('results/ref',0,'runfiles/a.sh',{role:'reference'}),
    folder('logs',0,'runfiles/a.sh',{role:'log'}),folder('results/unproven',0,'runfiles/a.sh',{role:'evidence'}));
  const index=related.createIndex(snapshot);
  for (const path of ['RESULTS','results/ref/plot.png','logs/job.log','results/unproven']) assert.deepEqual(index.find(path),[]);
});
test('Python defaults and writer candidates preserve qualifications',() => {
  const snapshot=fixture();
  snapshot.runs[0].result_folders.push(folder('results/default',0,'runfiles/a.sh',{declarations:[{role:'generated',command_index:0,origin:'python-default',source:source('src/a.py',3)}]}),folder('results/writer',0,'runfiles/a.sh',{declarations:[{role:'generated',command_index:0,origin:'python-writer',source:source('src/a.py',3),producer_source:source('src/writer.py',8)}]}));
  const index=related.createIndex(snapshot);
  assert.match(index.find('results/default')[0].reasons.join(' '),/default.*runtime/i);
  assert.match(index.find('results/writer')[0].reasons.join(' '),/writer.*unconfirmed/i);
});
test('one launcher invoking two entry files belongs to both groups',() => {
  const snapshot=fixture(),run=snapshot.runs[0];
  run.commands.push(command('src/b.py',run.path,9));
  snapshot.groups[1].members.push(run.id); snapshot.groups[1].occurrences.push({run:run.id,command:1});
  assert.deepEqual(related.createIndex(snapshot).find(run.path).map(item => item.groupId),['group:a','group:b']);
});
test('multi-script command-index output evidence remains scoped',() => {
  const snapshot=fixture(),run=snapshot.runs[0];
  run.commands.push(command('src/b.py',run.path,9));
  snapshot.groups[1].members.push(run.id); snapshot.groups[1].occurrences.push({run:run.id,command:1});
  run.result_folders.push(folder('results/only-b',1),folder('results/ambiguous',0,run.path,{declarations:[]}));
  const index=related.createIndex(snapshot);
  assert.deepEqual(index.find('results/a/plot.png').map(item => item.groupId),['group:a']);
  assert.deepEqual(index.find('results/only-b/plot.png').map(item => item.groupId),['group:b']);
  assert.deepEqual(index.find('results/ambiguous/plot.png'),[]);
});
test('legacy declaration source matches only an unambiguous command line',() => {
  const snapshot=fixture(),run=snapshot.runs[0];
  run.commands.push(command('src/b.py',run.path,9)); snapshot.groups[1].members.push(run.id); snapshot.groups[1].occurrences.push({run:run.id,command:1});
  run.result_folders=[folder('results/legacy',0,run.path,{declarations:[{role:'generated',source:source(run.path,9)}]})];
  assert.deepEqual(related.createIndex(snapshot).find('results/legacy').map(item => item.groupId),['group:b']);
  run.commands[0].source.line=9;
  assert.deepEqual(related.createIndex(snapshot).find('results/legacy'),[]);
});
test('more specific nested folder evidence wins within a group',() => {
  const snapshot=fixture(),a=snapshot.runs[0];
  const c={...a,id:'c',path:'runfiles/c.sh',source:source('runfiles/c.sh'),commands:[command('src/a.py','runfiles/c.sh',4)],result_folders:[folder('results/a/nested',0,'runfiles/c.sh')]};
  snapshot.runs.push(c); snapshot.groups[0].members.push('c'); snapshot.groups[0].occurrences.push({run:'c',command:0});
  assert.deepEqual(related.createIndex(snapshot).find('results/a/nested/plot.png')[0].runIds,['c']);
});
test('direct entry relationship outranks a weaker shared source relation',() => {
  const snapshot=fixture(); snapshot.traces['src/b.py'].code.modules.push('src/a.py');
  const found=related.createIndex(snapshot).find('src/a.py');
  assert.deepEqual(found.map(item => [item.groupId,item.kind,item.basis]),[['group:a','entry','fact'],['group:b','project-source','possible']]);
});
test('unsafe and nonliteral paths are ignored without fuzzy guesses',() => {
  const index=related.createIndex(fixture());
  for (const path of ['/src/a.py','../src/a.py','src/../src/a.py','src\\a.py','C:/src/a.py','src/$NAME.py','src/*.py','src/a.py\u0000','']) assert.deepEqual(index.find(path),[],path);
});
test('prototype-like group IDs are handled safely',() => {
  const snapshot=fixture(); snapshot.groups[0].id='__proto__';
  assert.equal(related.createIndex(snapshot).find('src/a.py')[0].groupId,'__proto__');
});
test('returned evidence is bounded and callers cannot mutate the index',() => {
  const snapshot=fixture(); snapshot.traces['src/a.py'].code.calls=Array.from({length:100},(_,line) => ({target:source('src/helper.py',line+1)}));
  const index=related.createIndex(snapshot),found=index.find('src/helper.py');
  assert.ok(found.every(item => item.sources.length<=8 && item.reasons.length<=8));
  found[0].sources[0].path='changed'; found[0].runIds.push('changed'); found[0].reasons.push('changed');
  assert.ok(!JSON.stringify(index.find('src/helper.py')).includes('changed'));
});
test('creating and querying the index does not mutate a snapshot',() => {
  const snapshot=fixture(),before=JSON.stringify(snapshot),index=related.createIndex(snapshot);
  index.find('src/helper.py');index.find('results/shared/a.npy');
  assert.equal(JSON.stringify(snapshot),before);
});
test('browser UMD exposes the same pure API',() => {
  const context=vm.createContext({ExperimentWorkflow:require('./media/workflow.js')});
  vm.runInContext(fs.readFileSync(require.resolve('./media/related.js'),'utf8'),context);
  assert.equal(typeof context.ExperimentRelated.createIndex,'function');
  assert.equal(context.ExperimentRelated.createIndex(fixture()).find('src/a.py')[0].groupId,'group:a');
});
console.log(`${checks} related-context checks passed.`);
