'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ordering = require('./media/ordering.js');
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const ids = values => Array.from(values, value => value?.id);
function frozen(value) {
  if (value && typeof value === 'object') { Object.freeze(value); Object.values(value).forEach(frozen); }
  return value;
}
function fixture() {
  return {
    groups:[
      {id:'experiment10', label:'Analysis 10', entry_path:'scripts/z10.py', folders:['runfiles/z','runfiles/a'], command_count:80, members:['one'], visible_command_count:1, modified:10},
      {id:'experiment2', label:'analysis 2', stages:[{canonical_entry_path:'scripts/a.py',entry:'scripts/z.py'}], folder:'runfiles/b', command_count:9, members:Array(100).fill('one'), visible_command_count:100, modified:20},
      {id:'experiment3', label:'Training', entry_path:'scripts/z2.py', folder:'runfiles/c', command_count:20, modified:30}
    ],
    runs:[
      {id:'run10', path:'runfiles/z/run10.sh', job:{'job-name':{value:'Run 10'}}, commands:[{canonical_entry_path:'scripts/z10.py'},{}], modified:10},
      {id:'run2', path:'runfiles/a/run2.sh', job:{'job-name':{value:'run 2'}}, commands:[{entry_source:{path:'scripts/a.py'}}], modified:20},
      {id:'run3', path:'runfiles/b/run3.sh', commands:[{entry:'scripts/z2.py'},{},{}], modified:30}
    ],
    organization:{groups:{experiment3:{name:'Analysis 1'}}, runs:{run3:{name:'Run 1'}}}
  };
}
test('sort choices are portable and invalid values default to Python script', () => {
  assert.deepEqual(ordering.options, [
    {value:'name',label:'Name (A–Z)'}, {value:'entry',label:'Python script'},
    {value:'folder',label:'Source folder'}, {value:'size',label:'Most invocations'},
    {value:'modified',label:'Last modified (newest)'}
  ]);
  for (const {value} of ordering.options) assert.equal(ordering.normalize(value), value);
  for (const value of [undefined,null,'NAME','constructor',{},42]) assert.equal(ordering.normalize(value),'entry');
  assert.equal(Object.isFrozen(ordering.options),true);
  assert.equal(Object.isFrozen(ordering.options[0]),true);
});
test('groups sort by friendly own names using case-insensitive numeric collation', () => {
  const {groups,organization}=fixture();
  assert.deepEqual(ids(ordering.groups(groups,organization,'name')),['experiment3','experiment2','experiment10']);
  assert.deepEqual(ids(ordering.groups(groups,undefined,'name')),['experiment2','experiment10','experiment3']);
});
test('Python ordering uses canonical paths before source locations and declared script names', () => {
  const {groups,runs,organization}=fixture();
  assert.deepEqual(ids(ordering.groups(groups,organization,'entry')),['experiment2','experiment3','experiment10']);
  assert.deepEqual(ids(ordering.groups(groups,organization,'invalid')),['experiment2','experiment3','experiment10']);
  runs[0].commands[0].entry_source={path:'scripts/0.py'};
  runs[1].commands[0].entry='scripts/z.py';
  assert.deepEqual(ids(ordering.runs(runs,organization,'entry')),['run2','run3','run10']);
});
test('groups choose the earliest source folder rather than a common ancestor or scan order', () => {
  const {groups,organization}=fixture();
  groups[0].folder='runfiles/z';
  assert.deepEqual(ids(ordering.groups(groups,organization,'folder')),['experiment10','experiment2','experiment3']);
});
test('most-invocations uses total extracted group counts instead of visible or member counts', () => {
  const {groups,organization}=fixture();
  assert.deepEqual(ids(ordering.groups(groups,organization,'size')),['experiment10','experiment3','experiment2']);
  assert.deepEqual(ids(ordering.groups([groups[1],groups[0]],organization,'size')),['experiment10','experiment2']);
});
test('run names honor own overrides, Slurm job names and launcher basenames', () => {
  const {runs,organization}=fixture();
  assert.deepEqual(ids(ordering.runs(runs,organization,'name')),['run3','run2','run10']);
  const directJobs=[{id:'b',path:'b.sh',job:{'job-name':'Job 10'}},{id:'a',path:'a.sh',job:{'job-name':{value:'job 2'}}}];
  assert.deepEqual(ids(ordering.runs(directJobs,undefined,'name')),['a','b']);
  assert.deepEqual(ids(ordering.runs([{id:'b',path:'where/Run10.sh'},{id:'a',path:'else/run2.sh'}],{},'name')),['a','b']);
});
test('runs use their own source directories and extracted command lengths', () => {
  const {runs,organization}=fixture();
  assert.deepEqual(ids(ordering.runs(runs,organization,'folder')),['run2','run3','run10']);
  assert.deepEqual(ids(ordering.runs(runs,organization,'size')),['run3','run10','run2']);
});
test('last-modified orders numeric timestamps newest first for groups and runs', () => {
  const {groups,runs,organization}=fixture();
  assert.deepEqual(ids(ordering.groups(groups,organization,'modified')),['experiment3','experiment2','experiment10']);
  assert.deepEqual(ids(ordering.runs(runs,organization,'modified')),['run3','run2','run10']);
});
test('known zero and negative timestamps precede every missing or invalid timestamp', () => {
  const values=[
    {id:'unknown 2',modified:undefined}, {id:'negative',modified:-500}, {id:'epoch',modified:0},
    {id:'recent',modified:100.25}, {id:'unknown 1',modified:null}, {id:'unknown 3',modified:NaN},
    {id:'unknown 4',modified:Infinity}, {id:'unknown 5',modified:-Infinity},
    {id:'unknown 6',modified:'2100-01-01T00:00:00Z'}, {id:'unknown 7',modified:'100000'},
    {id:'unknown 8',modified:new Date('2100-01-01T00:00:00Z')}
  ].map(item=>({...item,label:item.id,path:item.id+'.sh'}));
  const expected=['recent','epoch','negative','unknown 1','unknown 2','unknown 3','unknown 4','unknown 5','unknown 6','unknown 7','unknown 8'];
  assert.deepEqual(ids(ordering.groups(values,{},'modified')),expected);
  assert.deepEqual(ids(ordering.runs(values,{},'modified')),expected);
});
test('equal timestamps keep friendly-name and source-identity ties deterministic', () => {
  const {groups,runs,organization}=fixture();
  for (const value of [...groups,...runs]) value.modified=1234;
  assert.deepEqual(ids(ordering.groups(groups,organization,'modified')),ids(ordering.groups(groups,organization,'name')));
  assert.deepEqual(ids(ordering.runs(runs,organization,'modified')),ids(ordering.runs(runs,organization,'name')));
  const tied=[{id:'r2',path:'run10.sh',modified:0,job:{'job-name':'Same'}},
    {id:'r10',path:'run2.sh',modified:0,job:{'job-name':'same'}}];
  assert.deepEqual(ids(ordering.runs(tied,{},'modified')),['r10','r2']);
  assert.deepEqual(ids(ordering.runs(tied.slice().reverse(),{},'modified')),['r10','r2']);
});
test('ties use friendly names then source identity and remain deterministic across input order', () => {
  const groups=[{id:'g10',label:'same',entry_path:'same.py'}, {id:'g2',label:'SAME',entry_path:'same.py'},
    {id:'g1',label:'Same',entry_path:'other.py'}];
  assert.deepEqual(ids(ordering.groups(groups,{},'name')),['g1','g2','g10']);
  assert.deepEqual(ids(ordering.groups(groups.slice().reverse(),{},'name')),['g1','g2','g10']);
  const runs=[{id:'r2',path:'run10.sh',job:{'job-name':'Same'}},{id:'r10',path:'run2.sh',job:{'job-name':'same'}}];
  assert.deepEqual(ids(ordering.runs(runs,{},'name')),['r10','r2']);
  const exactIdentity=[{id:'a',label:'same',entry_path:'same.py'}, {id:'A',label:'same',entry_path:'same.py'}];
  assert.deepEqual(ids(ordering.groups(exactIdentity,{},'name')),['A','a']);
  assert.deepEqual(ids(ordering.groups(exactIdentity.slice().reverse(),{},'name')),['A','a']);
});
test('collections use friendly alphabetical numeric order with Unfiled always last', () => {
  const collections=[{id:'',name:'Unfiled'},{id:'z',name:'Study 10'},{id:'a',name:'study 2'}, {id:'b',name:'Ablations'}];
  assert.deepEqual(ids(ordering.collections(collections)),['b','a','z','']);
  assert.deepEqual(ids(ordering.collections(collections.slice().reverse())),['b','a','z','']);
});
test('sorting copied arrays preserves every input object and all metadata', () => {
  const {groups,runs,organization}=frozen(fixture()), collections=frozen([{id:'b',name:'Beta'},{id:'a',name:'Alpha'}]);
  const before=JSON.stringify({groups,runs,organization,collections});
  for (const {value} of ordering.options) {
    const sortedGroups=ordering.groups(groups,organization,value), sortedRuns=ordering.runs(runs,organization,value);
    assert.notEqual(sortedGroups,groups); assert.notEqual(sortedRuns,runs);
    assert.equal(sortedGroups.every(group=>groups.includes(group)),true);
    assert.equal(sortedRuns.every(run=>runs.includes(run)),true);
  }
  assert.notEqual(ordering.collections(collections),collections);
  assert.equal(JSON.stringify({groups,runs,organization,collections}),before);
});
test('missing fields, invalid counts and prototype-like metadata IDs remain safe', () => {
  for (const value of [undefined,null,{},'bad']) {
    assert.deepEqual(ordering.groups(value),[]); assert.deepEqual(ordering.runs(value),[]); assert.deepEqual(ordering.collections(value),[]);
  }
  assert.equal(ordering.groups([null,{}, {id:'x',folders:[null,{}],command_count:Infinity}],{},'size').length,3);
  assert.equal(ordering.runs([null,{}, {id:'x',path:'root.sh',commands:'bad'}],{},'folder').length,3);
  assert.deepEqual(ids(ordering.groups([{id:'constructor',label:'Z'},{id:'a',label:'A'}],{groups:{}},'name')),['a','constructor']);
  const inherited={groups:Object.create({a:{name:'Z'}})};
  assert.deepEqual(ids(ordering.groups([{id:'a',label:'A'},{id:'b',label:'B'}],inherited,'name')),['a','b']);
});
test('browser UMD and CommonJS share options and sort behavior without Node APIs', () => {
  const browser=vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'media','ordering.js'),'utf8'),browser,{filename:'ordering.js'});
  const {groups,runs,organization}=fixture();
  assert.deepEqual(JSON.parse(JSON.stringify(browser.ExperimentOrdering.options)),ordering.options);
  for (const {value} of ordering.options) {
    assert.deepEqual(ids(browser.ExperimentOrdering.groups(groups,organization,value)),ids(ordering.groups(groups,organization,value)));
    assert.deepEqual(ids(browser.ExperimentOrdering.runs(runs,organization,value)),ids(ordering.runs(runs,organization,value)));
  }
});
for (const [name,fn] of tests) { fn(); process.stdout.write('ok - '+name+'\n'); }
process.stdout.write(tests.length+' ordering checks passed.\n');
