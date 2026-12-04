'use strict';
const assert = require('assert/strict');
const outputs = require('./media/outputs.js');
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const escape = value => String(value).replace(/[&<>"']/g, character => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
}[character]));
function folder(overrides={}) {
  const path=overrides.path === undefined ? 'results/plots' : overrides.path;
  return {path, display:path, role:'generated', exists:true,
    source:path === null ? undefined : {path,kind:'directory'}, association:'declared', sampled_results:0,
    declarations:[{flag:'output-dir',value:'results/plots',status:'literal',source:{path:'runfiles/plot.sh',line:8}}],
    declared_runs:1,...overrides};
}
function render(folders, options={}) {
  const registered = [], sources = [];
  const html = outputs.render(folders, {
    registerFolder:folder => registered.push(folder)-1,
    source:(location,label) => {
      sources.push(location);
      return `<button data-source="${sources.length-1}">${escape(label)}</button>`;
    },...options
  });
  return {html,registered,sources};
}
function deepFreeze(value) {
  if (value && typeof value === 'object') { Object.freeze(value); Object.values(value).forEach(deepFreeze); }
  return value;
}

test('verified existing destinations show a clear folder action, short name and secondary full path',()=>{
  const {html,registered} = render([folder()]);
  assert.match(html,/outputs-folder-name[^>]*>[\s\S]*?plots<\/h4>/);
  assert.match(html,/outputs-folder-path">results\/plots<\/code>/);
  assert.match(html,/data-folder="0"[^>]*>Open folder<\/button>/);
  assert.match(html,/data-copy-folder="0"[^>]*>Copy path<\/button>/);
  assert.match(html,/Existing folder/);
  assert.match(html,/Configured destination/);
  assert.equal(registered[0].copy_path,'results/plots');
});

test('unresolved destination text is never presented as an existing output folder',()=>{
  const {html,registered} = render([folder({path:null,display:'${OUTPUT_ROOT}/plots',source:undefined,
    declarations:[{flag:'output-dir',value:'${OUTPUT_ROOT}/plots',status:'candidate'}]})]);
  assert.doesNotMatch(html,/data-folder=/);
  assert.doesNotMatch(html,/data-copy-folder=|\$\{OUTPUT_ROOT\}/);
  assert.deepEqual(registered,[]);
  assert.match(html,/No existing output folder verified/);
  assert.match(html,/Declared paths remain/);
});

test('unverified, missing and mismatching sources are omitted from generated folder cards',()=>{
  for (const source of [undefined,{path:'results/plots'},{path:'results/another',kind:'directory'}]) {
    const {html,registered}=render([folder({source})]);
    assert.doesNotMatch(html,/data-folder=|outputs-folder-path/);
    assert.match(html,/No existing output folder verified/);
    assert.deepEqual(registered,[]);
  }
  for (const exists of [undefined,false,'true']) assert.deepEqual(render([folder({exists})]).registered,[]);
  for (const path of ['&','&&','||',';','>','<&']) assert.deepEqual(render([folder({path})]).registered,[]);
});

test('mixed Python origins preserve clickable evidence and runtime qualifications in an expander',()=>{
  const {html,sources} = render([folder({declarations:[
    {flag:'output-dir',origin:'python-default',status:'candidate',source:{path:'scripts/plot.py',line:10}},
    {flag:'output',origin:'python-writer',status:'candidate',source:{path:'scripts/plot.py',line:30}}
  ]})]);
  assert.match(html,/outputs-origin">Python default/);
  assert.match(html,/outputs-origin">Python writer/);
  assert.match(html,/<details class="outputs-evidence"><summary>Why this folder\?<\/summary>/);
  assert.match(html,/Output default in Python/);
  assert.match(html,/Output writer in Python/);
  assert.match(html,/defaults may be overridden at runtime/);
  assert.match(html,/execution are unconfirmed/);
  assert.deepEqual(sources,[{path:'scripts/plot.py',line:10},{path:'scripts/plot.py',line:30}]);
});

test('shared directories render once without adding repeated evidence counts',()=>{
  const a=folder({sampled_results:4,explicit_records:1,association:'possible'});
  const b=folder({sampled_results:4,explicit_records:1,association:'possible',declarations:[
    {flag:'output-dir',value:'results/plots',source:{path:'runfiles/plot2.sh',line:9}}
  ]});
  const before=JSON.stringify([a,b]);
  deepFreeze(a);deepFreeze(b);
  const {html,registered}=render([a,b,a]);
  assert.equal(registered.length,1);
  assert.equal((html.match(/<article /g)||[]).length,1);
  assert.equal(registered[0].sampled_results,4);
  assert.equal(registered[0].explicit_records,1);
  assert.equal(registered[0].declarations.length,2);
  assert.match(html,/Possible run association/);
  assert.match(html,/does not confirm the producer of every result/);
  assert.equal(JSON.stringify([a,b]),before);
});

test('reference paths and log-role rows never appear as generated outputs',()=>{
  const {html,registered}=render([
    folder({path:'logs/slurm',display:'logs/slurm',role:'log'}),
    folder({path:'results/input',display:'results/input',role:'reference'}),
    folder({path:'logs/other',display:'logs/other',kind:'log'}),folder()
  ]);
  assert.equal(registered.length,1);
  assert.doesNotMatch(html,/logs\/slurm|results\/input|logs\/other/);
});

test('compact cards foreground one folder and keep remaining folders behind native disclosure',()=>{
  const folders=Array.from({length:3},(_,index)=>folder({path:'results/plot'+index}));
  const {html}=render(folders,{compact:true});
  assert.match(html,/outputs-compact/);
  assert.match(html,/2 more output folders/);
  const disclosure=html.indexOf('<details class="outputs-more">');
  assert.ok(disclosure>html.indexOf('results/plot0'));
  assert.ok(disclosure<html.indexOf('results/plot1'));
  assert.doesNotMatch(html,/<details class="outputs-more" open/);
});

test('full details show four destinations before disclosing remaining folders',()=>{
  const folders=Array.from({length:6},(_,index)=>folder({path:'results/plot'+index}));
  const {html}=render(folders);
  assert.match(html,/2 more output folders/);
  const disclosure=html.indexOf('<details class="outputs-more">');
  assert.ok(disclosure>html.indexOf('results/plot3'));
  assert.ok(disclosure<html.indexOf('results/plot4'));
});

test('empty sections explain destination uncertainty and offer source inspection when available',()=>{
  const {html,sources}=render([],{inspectSource:{path:'scripts/experiment.py',line:1}});
  assert.match(html,/No existing output folder verified/);
  assert.match(html,/Missing, unresolved and outside-workspace destinations are omitted/);
  assert.match(html,/Rescan after outputs are created/);
  assert.match(html,/>Inspect script<\/button>/);
  assert.deepEqual(sources,[{path:'scripts/experiment.py',line:1}]);
  assert.doesNotMatch(html,/data-folder=|data-copy-folder=/);
});

test('untrusted names, paths and extraction notes remain escaped text',()=>{
  const dangerous='results/<img src=x onerror="alert(1)">';
  const {html}=render([folder({path:dangerous,display:dangerous,source:{path:dangerous,kind:'directory'},
    declarations:[{origin:'python-default',flag:'<script>',notes:['<iframe src="x">'],
      source:{path:'scripts/experiment.py',line:7}}],reason:'<script>alert(1)</script>'})],{title:'<svg onload=alert(1)>'});
  assert.doesNotMatch(html,/<img|<iframe|<script|<svg/);
  assert.match(html,/&lt;img/);
  assert.match(html,/&lt;iframe/);
  assert.match(html,/&lt;script&gt;/);
  assert.match(html,/aria-label="Open folder results\/&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;"/);
});

test('bounded folder rendering announces truncation instead of silently losing paths',()=>{
  const folders=Array.from({length:240},(_,index)=>folder({path:'results/'+index}));
  const {html,registered}=render(folders);
  assert.equal(registered.length,200);
  assert.match(html,/200\+ folders/);
  assert.match(html,/Showing the first 200 unique folders/);
  assert.doesNotMatch(html,/results\/239/);
});

test('invalid action registration cannot inject an attribute or produce a broken button',()=>{
  for (const index of [undefined,'0" onclick="bad()',-1,1.2,Infinity]) {
    const {html}=render([folder()],{registerFolder:()=>index});
    assert.doesNotMatch(html,/data-folder=|data-copy-folder=|onclick/);
  }
});

test('file-shaped destinations remain folder shortcuts with the file distinction in evidence',()=>{
  const {html}=render([folder({declarations:[{flag:'output-csv',value:'results/plots/metrics.csv',
    file_shaped_output:true,source:{path:'runfiles/plot.sh',line:8}}]})]);
  assert.match(html,/shortcut opens its containing folder/);
  assert.match(html,/outputs-folder-path">results\/plots<\/code>/);
  assert.doesNotMatch(html,/outputs-folder-path">[^<]*metrics\.csv/);
});

for (const [name,fn] of tests) {
  fn();
  console.log('ok - '+name);
}
console.log(tests.length+' output presentation checks passed.');
