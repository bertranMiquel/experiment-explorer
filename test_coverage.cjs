'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const coverage = require('./media/coverage.js');
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const item = (name, values, occurrence = 0) => ({id:name + ':' + occurrence,name,occurrence,values});
const command = items => ({argument_items:items,positionals:[],argument_evidence:{},notes:[]});
const run = (id, commands) => ({id,commands});
const groupFor = runs => ({occurrences:runs.flatMap(run => run.commands.map((_,command) => ({run:run.id,command})))});
const build = (commands, options) => { const runs = commands.map((c,i) => run('r' + i,[c])); return coverage.build(groupFor(runs),runs,options); };
const populated = model => model.cells.filter(cell => cell.count);
const freeze = object => { if (object && typeof object === 'object') { Object.freeze(object); Object.values(object).forEach(freeze); } return object; };

test('only the selected group command indices contribute, including shared launchers', () => {
  const runs = [run('shared',[command([item('dataset',['a'])]),command([item('foreign',['contamination'])])]),run('other',[command([item('foreign',['b'])])])];
  const model = coverage.build({occurrences:[{run:'shared',command:0}]},runs);
  assert.equal(model.total,1);
  assert.deepEqual(model.parameters.map(p => p.id),['dataset:0']);
  assert.deepEqual(populated(model)[0].refs,[{run:'shared',command:0}]);
});
test('supplied visible runs bound membership even when the group includes archived members', () => {
  const runs = [run('visible',[command([item('dataset',['shown'])])]),run('hidden',[command([item('dataset',['hidden'])])])];
  const model = coverage.build(groupFor(runs),runs.slice(0,1));
  assert.equal(model.total,1);
  assert.equal(model.rows[0].label,'shown');
  assert.ok(!JSON.stringify(model).includes('hidden'));
});
test('source counts retain multiple exact global command indices rather than deduplicating values', () => {
  const runs = [run('a',[command([item('dataset',['same'])]),command([item('dataset',['same'])])])];
  const model = coverage.build(groupFor(runs),runs);
  assert.equal(model.total,2);
  assert.equal(populated(model)[0].count,2);
  assert.deepEqual(populated(model)[0].refs,[{run:'a',command:0},{run:'a',command:1}]);
});
test('omitted options, valueless flags, empty string tokens and multivalue arrays stay distinct', () => {
  const model = build([command([]),command([item('a',[])]),command([item('a',[''])]),command([item('a',['x','y'])]),command([item('a',['x y'])])]);
  assert.equal(model.rows.length,5);
  assert.deepEqual(model.rows.map(row => row.label),['(omitted)','(flag, no value)','(empty string)','["x","y"]','x y']);
  assert.equal(populated(model).length,5);
  assert.deepEqual(model.rows.map(row => row.key),['null','[]','[""]','["x","y"]','["x y"]']);
});
test('scanner occurrence IDs keep repeated flags as separate useful axes', () => {
  const model = build([command([item('seed',['1']),item('seed',['2'],1)]),command([item('seed',['1']),item('seed',['3'],1)])]);
  assert.equal(model.rowKey,'seed:1');
  assert.equal(model.columnKey,'seed:0');
  assert.deepEqual(model.parameters.map(p => p.label),['--seed (occurrence 2)','--seed (occurrence 1)']);
});
test('repeated malformed duplicate IDs are kept separately instead of overwriting values', () => {
  const model = build([command([item('a',['first']),item('a',['second'])])]);
  assert.deepEqual(model.parameters.map(p => p.id),['a:0','a:0:repeat:1']);
  assert.equal(model.rows[0].label,'first');
  assert.equal(model.columns[0].label,'second');
});
test('legacy argument maps are supported with scanner-compatible IDs', () => {
  const model = build([{arguments:{dataset:['cora'],enabled:[]},positionals:[]}]);
  assert.equal(model.rowKey,'dataset:0');
  assert.deepEqual(model.parameters.map(p => p.id),['dataset:0','enabled:0']);
});
test('an explicit empty argument_items array is authoritative over a legacy argument map', () => {
  const model = build([{argument_items:[],arguments:{stale:['never']}}]);
  assert.deepEqual(model.parameters,[]);
  assert.equal(populated(model)[0].count,1);
});
test('varying dataset/model aliases become defaults before other varying parameters', () => {
  const model = build([command([item('seed',['1']),item('model_name',['m1']),item('dataset-name',['d1']),item('constant',['x'])]),command([item('seed',['2']),item('model_name',['m2']),item('dataset-name',['d2']),item('constant',['x'])])]);
  assert.equal(model.rowKey,'dataset-name:0');
  assert.equal(model.columnKey,'model_name:0');
  assert.equal(model.parameters[3].varies,false);
});
test('a varying seed takes precedence over a constant dataset by default', () => {
  const model = build([command([item('dataset',['fixed']),item('seed',['1'])]),command([item('dataset',['fixed']),item('seed',['2'])])]);
  assert.equal(model.rowKey,'seed:0');
  assert.equal(model.columnKey,'dataset:0');
});
test('explicit axes work and duplicate axes fall back to a distinct parameter', () => {
  const commands = [command([item('dataset',['a']),item('seed',['1']),item('model',['m'])])];
  assert.equal(build(commands,{rowKey:'seed:0',columnKey:'model:0'}).columnKey,'model:0');
  const same = build(commands,{rowKey:'seed:0',columnKey:'seed:0'});
  assert.equal(same.rowKey,'seed:0');
  assert.notEqual(same.columnKey,'seed:0');
  assert.equal(build(commands,{rowKey:'not-real'}).rowKey,'dataset:0');
});
test('zero or one parameter yields a one-column aggregate instead of repeating the same axis', () => {
  const none = build([command([]),command([])]), one = build([command([item('a',['x'])])]);
  assert.equal(none.rowKey,null);
  assert.equal(none.columnKey,null);
  assert.equal(none.rows[0].label,'All source invocations');
  assert.equal(populated(none)[0].count,2);
  assert.equal(one.columnKey,null);
  assert.equal(one.columns.length,1);
});
test('positionals provide an optional axis and omitted positional invocations are preserved', () => {
  const first = command([]); first.positionals = ['input.csv','out'];
  const model = build([first,command([])]);
  assert.equal(model.rowKey,coverage.POSITIONALS);
  assert.equal(model.parameters[0].label,'Positional arguments');
  assert.deepEqual(model.rows.map(row => row.label),['["input.csv","out"]','(omitted)']);
});
test('symbolic argument evidence and shell control flow are warned without expanding jobs', () => {
  const symbolic = command([item('dataset',['$DATASET'])]);
  const loop = command([item('dataset',['literal'])]); loop.conditional = true;
  const evidence = command([item('dataset',['candidate'])]); evidence.argument_evidence.dataset = {status:'candidate'};
  const model = build([symbolic,loop,evidence]);
  assert.equal(model.total,3);
  assert.equal(model.candidates,3);
  assert.equal(model.parameters[0].candidate,true);
  assert.ok(model.warnings.some(warning => /multiplicity are unknown/.test(warning)));
  assert.ok(model.warnings.some(warning => /not submitted or completed/.test(warning)));
});
test('unobserved cells carry zero references and do not invent a sweep', () => {
  const model = build([command([item('dataset',['a']),item('model',['x'])]),command([item('dataset',['b']),item('model',['y'])])]);
  assert.equal(model.cells.length,4);
  assert.equal(model.cells.filter(cell => !cell.count).length,2);
  assert.equal(model.cells.flatMap(cell => cell.refs).length,2);
  assert.ok(model.warnings.some(warning => /Empty cells do not establish/.test(warning)));
});
test('invalid indices are rejected, exact duplicate references count once, missing visible runs are ignored', () => {
  const runs = [run('a',[command([])])];
  const model = coverage.build({occurrences:[{run:'a',command:0},{run:'a',command:0},{run:'a',command:-1},{run:'a',command:99},{run:'a',command:'0'},{run:'gone',command:0},null]},runs);
  assert.equal(model.total,1);
  assert.ok(model.warnings.includes('3 invalid source reference(s) skipped.'));
  assert.ok(model.warnings.includes('1 duplicate source reference(s) counted once.'));
});
test('the 2,000 reference cap reports exact omitted counts and retains source counts', () => {
  const commands = Array.from({length:2025},() => command([item('a',['same'])]));
  const model = coverage.build(groupFor([run('many',commands)]),[run('many',commands)]);
  assert.equal(model.total,2025);
  assert.equal(model.considered,2000);
  assert.equal(model.truncation.invocations,25);
  assert.equal(populated(model)[0].count,2000);
  assert.equal(populated(model)[0].refs.at(-1).command,1999);
  assert.ok(model.warnings.some(warning => warning.startsWith('25 additional source')));
});
test('the 50-parameter cap reports omitted axes and retains explicit requested keys', () => {
  const options = Array.from({length:75},(_,i) => item('p' + i,['x']));
  const model = build([command(options)],{rowKey:'p74:0',columnKey:'p73:0'});
  assert.equal(model.parameters.length,50);
  assert.equal(model.truncation.parameters,25);
  assert.equal(model.rowKey,'p74:0');
  assert.equal(model.columnKey,'p73:0');
  assert.ok(model.warnings.some(warning => warning.startsWith('25 additional parameter')));
});
test('the 24-value row and column caps report distinct omitted values and affected occurrences', () => {
  const model = build(Array.from({length:30},(_,i) => command([item('dataset',[String(i)]),item('model',[String(i)])])));
  assert.equal(model.rows.length,24);
  assert.equal(model.columns.length,24);
  assert.equal(model.truncation.rows,6);
  assert.equal(model.truncation.columns,6);
  assert.equal(model.truncation.outsideMatrix,6);
  assert.equal(model.cells.reduce((count,cell) => count+cell.count,0),24);
  assert.ok(model.warnings.some(warning => /6 considered occurrence/.test(warning)));
});
test('frozen group, run, command and options inputs are not changed', () => {
  const runs = freeze([run('a',[command([item('dataset',['b','a']),item('seed',[])])])]);
  const group = freeze(groupFor(runs)), options = freeze({rowKey:'seed:0',columnKey:'dataset:0'});
  const before = JSON.stringify({group,runs,options});
  const model = coverage.build(group,runs,options);
  coverage.render(model);
  assert.equal(JSON.stringify({group,runs,options}),before);
  model.cells[0].refs[0].command = 99;
  assert.equal(group.occurrences[0].command,0);
});
test('malformed and empty inputs return safe models without filesystem or clock access', () => {
  for (const group of [null,undefined,{},false]) {
    const model = coverage.build(group,undefined,null);
    assert.equal(model.total,0);
    assert.equal(model.considered,0);
    assert.deepEqual(model.parameters,[]);
  }
  const model = build([{argument_items:[null,{},item('good',['x'])],positionals:[]}]);
  assert.equal(model.parameters[0].id,'good:0');
});
test('accessible renderer exposes numeric populated-cell selectors and source evidence language', () => {
  const model = build([command([item('dataset',['a']),item('model',['x'])]),command([item('dataset',['b']),item('model',['y'])])]);
  const html = coverage.render(model);
  assert.ok(html.includes('data-coverage-axis="row"'));
  assert.ok(html.includes('data-coverage-axis="column"'));
  assert.ok(html.includes('data-coverage-row="0" data-coverage-column="0"'));
  assert.equal((html.match(/data-coverage-row=/g) || []).length,2);
  assert.ok(html.includes('scope="row"'));
  assert.ok(html.includes('aria-label="Parameter source coverage"'));
  assert.ok(html.includes('No source invocation'));
  assert.ok(html.includes('2 of 2 source occurrence(s) considered'));
  assert.ok(html.includes('not submitted or completed jobs'));
  assert.ok(!html.includes('<details'));
});
test('renderer escapes names, values and warning text, including injected attribute syntax', () => {
  const c = command([item('bad\"<img>',['<script>"&'])]);
  const model = build([c]); model.warnings.push('<svg onload="bad">');
  const html = coverage.render(model);
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<svg'));
  assert.ok(!html.includes('<img>'));
  assert.ok(html.includes('&lt;script&gt;&quot;&amp;'));
  assert.ok(html.includes('bad&quot;&lt;img&gt;'));
  assert.ok(html.includes('&lt;svg onload=&quot;bad&quot;&gt;'));
});
test('browser UMD exposes the same pure API without imports, timers, network or filesystem', () => {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'media/coverage.js'),'utf8'),context);
  assert.equal(typeof context.ExperimentCoverage.build,'function');
  const model = context.ExperimentCoverage.build({occurrences:[{run:'a',command:0}]},[run('a',[command([item('a',['x'])])])]);
  assert.equal(model.considered,1);
  assert.equal(typeof context.ExperimentCoverage.render(model),'string');
});

let failed = 0;
for (const [name,fn] of tests) {
  try { fn(); console.log('PASS:',name); }
  catch (error) { failed++; console.error('FAIL:',name); console.error(error.stack); }
}
console.log(`${tests.length-failed}/${tests.length} parameter coverage checks passed.`);
if (failed) process.exitCode = 1;
