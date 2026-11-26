'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const search = require('./media/search.js');
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const source = path => ({path, line:1});
function fixture() {
  const command = (dataset, seed) => ({entry:'scripts/rewire.py',entry_source:source('scripts/rewire.py'),
    raw:'srun python scripts/rewire.py --dataset '+dataset+' --seed '+seed,
    trace:'scripts/rewire.py',datasets:[dataset],arguments:{dataset:[dataset],seed:[String(seed)]},
    positionals:['literal[a+b].csv'],outputs:[{value:'results/command-output-'+dataset}]});
  const runs = [
    {id:'run-a',path:'runfiles/rewiring/cora.sh',job:{'job-name':{value:'reverse-arc-job'}},commands:[command('Cora',1)],
      outputs:[{value:'results/declared-output'}],result_folders:[{path:'results/reverse-arcs',display:'Sweep figures',declarations:[{value:'${ROOT}/plots'}]}]},
    {id:'run-b',path:'runfiles/rewiring/citeseer.sh',commands:[command('Citeseer',2)]},
    {id:'run-c',path:'runfiles/metrics.sh',commands:[{entry:'scripts/metrics.py',entry_source:source('scripts/metrics.py'),trace:'scripts/metrics.py',arguments:{dataset:['PubMed']}}]}
  ];
  const groups = [
    {id:'rewire',label:'Rewiring script',entry_path:'scripts/rewire.py',folders:['runfiles/rewiring'],members:['run-a','run-b'],stages:[{entry_source:source('scripts/rewire.py')}]},
    {id:'metrics',label:'Diagnostic script',members:['run-c','run-a'],stages:[{entry_source:source('scripts/metrics.py')}]}
  ];
  const snapshot = {runs,groups,traces:{
    'scripts/rewire.py':{code:{summary:{text:'Add missing reverse arcs and evaluate model accuracy.',basis:'source documentation',source:source('scripts/rewire.py')}}},
    'scripts/metrics.py':{steps:[{title:'Analysis / metrics'}]}
  }};
  const organization = {version:1,collections:[{id:'paper',name:'Paper figures'},{id:'explore',name:'Exploration'}],
    groups:{rewire:{name:'Direction study',description:'Investigates graph representation sensitivity.',tags:['directionality'],collectionIds:['paper']},
      metrics:{name:'Geometry analysis',tags:['geometry'],collectionIds:['explore']}},
    runs:{'run-b':{name:'Citation network variant',description:'Checks a second graph.',tags:['draft'],collectionIds:[]}},savedViews:[]};
  return {snapshot,organization};
}
function frozen(value) {
  if (value && typeof value === 'object') { Object.freeze(value); Object.values(value).forEach(frozen); }
  return value;
}
test('normalization collapses whitespace and caps the query at 512 characters', () => {
  assert.equal(search.normalize('  Direction\n\t Study  '),'Direction Study');
  assert.equal(search.normalize('x'.repeat(600)).length,512);
  assert.equal(search.normalize(null),'');
  assert.equal(search.normalize({toString(){throw new Error('not text');}}),'');
});
test('empty query returns every existing member once in scan order without visibility filtering', () => {
  const {snapshot,organization} = fixture();
  snapshot.groups[0].members.push('run-a','missing');
  snapshot.runs[0].visibility='archived';
  const index=search.createIndex(snapshot,organization);
  assert.deepEqual(index.members(snapshot.groups[0],'  '),['run-a','run-b']);
  assert.equal(index.matchesRun('run-a','rewire',''),true);
});
test('group names, purpose descriptions, generated behavior, source folders and tags match all members', () => {
  const {snapshot,organization}=fixture(), index=search.createIndex(snapshot,organization);
  for (const query of ['Direction study','graph representation sensitivity','missing reverse arcs','runfiles/rewiring','directionality']) {
    assert.deepEqual(index.members('rewire',query),['run-a','run-b'],query);
  }
  assert.deepEqual(index.members('metrics','computing diagnostics'),['run-c','run-a']);
});
test('case insensitive AND terms span group purpose and individual command parameters', () => {
  const {snapshot,organization}=fixture(), index=search.createIndex(snapshot,organization);
  assert.deepEqual(index.members('rewire','SENSITIVITY cOrA'),['run-a']);
  assert.deepEqual(index.members('rewire','directionality CITESEER 2'),['run-b']);
  assert.deepEqual(index.members('rewire','cora citeseer'),[]);
  assert.equal(index.matchesGroup('rewire','directionality cora'),true);
  assert.equal(index.matchesGroup('rewire','directionality pubmed'),false);
});
test('run names, descriptions, raw commands, dataset arguments, positionals and Slurm job names are searchable', () => {
  const {snapshot,organization}=fixture(), index=search.createIndex(snapshot,organization);
  for (const query of ['Citation network variant','Checks a second graph','draft','Citeseer']) assert.deepEqual(index.members('rewire',query),['run-b'],query);
  for (const query of ['srun','literal[a+b].csv','reverse-arc-job','cora.sh']) assert.equal(index.matchesRun('run-a','rewire',query),true,query);
});
test('generated output folders, declarations and command/run output values are searchable', () => {
  const {snapshot,organization}=fixture(), index=search.createIndex(snapshot,organization);
  for (const query of ['results/reverse-arcs','Sweep figures','${ROOT}/plots','results/command-output-Cora','results/declared-output']) {
    assert.deepEqual(index.members('rewire',query),['run-a'],query);
  }
});
test('collection names and shared-launcher group inheritance stay scoped to the selected group', () => {
  const {snapshot,organization}=fixture(), index=search.createIndex(snapshot,organization);
  assert.deepEqual(index.members('rewire','paper figures cora'),['run-a']);
  assert.deepEqual(index.members('metrics','exploration cora'),['run-a']);
  assert.equal(index.matchesRun('run-a','metrics','directionality'),false);
  assert.equal(index.matchesRun('run-a','rewire','geometry'),false);
  assert.equal(index.matchesRun('run-a',undefined,'paper figures'),false);
});
test('literal special characters never become regular expressions or execute code', () => {
  const {snapshot,organization}=fixture(), index=search.createIndex(snapshot,organization);
  assert.equal(index.matchesRun('run-a','rewire','[a+b]'),true);
  assert.equal(index.matchesRun('run-a','rewire','.*'),false);
  assert.equal(index.matchesRun('run-a','rewire','('),false);
  assert.equal(index.matchesRun('run-a','rewire','${ROOT}'),true);
});
test('incomplete snapshots, missing fields, invalid references and prototype-like IDs are safe', () => {
  const empty=search.createIndex();
  assert.deepEqual(empty.members({},''),[]);
  assert.equal(empty.matchesRun({},null,''),false);
  assert.equal(empty.matchesGroup('missing',''),false);
  const snapshot={groups:[{id:'constructor',members:['__proto__']}],runs:[{id:'__proto__'}]};
  const index=search.createIndex(snapshot);
  assert.deepEqual(index.members('constructor',''),['__proto__']);
  assert.equal(index.matchesRun('__proto__','constructor',''),true);
  assert.equal(index.matchesRun('__proto__','missing',''),false);
  assert.equal(index.matchesRun('__proto__','missing','anything'),false);
});
test('creation and search do not mutate a frozen snapshot or organization state', () => {
  const {snapshot,organization}=frozen(fixture()), before=JSON.stringify({snapshot,organization});
  const index=search.createIndex(snapshot,organization);
  const ids=index.members(snapshot.groups[0],''); ids.pop();
  assert.deepEqual(index.members(snapshot.groups[0],''),['run-a','run-b']);
  assert.equal(index.matchesRun(snapshot.runs[1],snapshot.groups[0],'draft'),true);
  assert.equal(JSON.stringify({snapshot,organization}),before);
});
test('cached text remains stable until a new index is created', () => {
  const {snapshot,organization}=fixture(), index=search.createIndex(snapshot,organization);
  snapshot.runs[0].commands[0].arguments.dataset=['ChangedData'];
  organization.groups.rewire.name='Renamed experiment';
  assert.equal(index.matchesRun('run-a','rewire','ChangedData'),false);
  assert.equal(index.matchesGroup('rewire','Renamed experiment'),false);
  assert.equal(search.createIndex(snapshot,organization).matchesGroup('rewire','Renamed experiment'),true);
});
test('the browser UMD model uses the same search behavior as CommonJS', () => {
  const browser=vm.createContext({});
  for (const file of ['organization.js','descriptions.js','search.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname,'media',file),'utf8'),browser,{filename:file});
  }
  const {snapshot,organization}=fixture(), index=browser.ExperimentSearch.createIndex(snapshot,organization);
  assert.deepEqual(Array.from(index.members('rewire','CORA directionality')),['run-a']);
});
for (const [name,fn] of tests) { fn(); process.stdout.write('ok - '+name+'\n'); }
process.stdout.write(tests.length+' search checks passed.\n');
