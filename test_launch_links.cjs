'use strict';
const assert = require('assert/strict');
const vm = require('vm');
const fs = require('fs');
const model = require('./media/launch_links.js');
const tests = [];
const test = (name,fn) => tests.push([name,fn]);
const esc = value => String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const freeze = value => {
  if (value && typeof value === 'object') { Object.freeze(value); Object.values(value).forEach(freeze); }
  return value;
};
function run(path='runfiles/train.sh',overrides={}) {
  return {id:path,path,source:{path,line:1},job:{'job-name':{value:'train'}},
    logs:[{kind:'output',value:'logs/train-%j.out',source:{path,line:3},basis:'literal SBATCH template'},
      {kind:'error',value:'logs/train-%j.err',source:{path,line:4},basis:'literal SBATCH template'}],
    log_folders:[{path:'logs',display:'logs',source:{path:'logs',kind:'directory'},
      reason:'Declared SBATCH log folder; this does not establish job execution.'}],...overrides};
}
function log(path='logs/train-123.out',overrides={}) {
  return {path,kind:'log',source:{path,line:1},size:1024,modified:10,
    matches:[{run:'runfiles/train.sh',status:'possible',reason:'Filename matches declared Slurm log template; job identity is unknown'}],...overrides};
}
function render(runs=[run()],artifacts=[log()],options={}) {
  const sources=[],folders=[],paths=[];
  const html=model.render(runs,model.createIndex(artifacts),{
    source:(location,label)=>{ sources.push(location); return `<button data-source="${sources.length-1}">${esc(label)}</button>`; },
    registerFolder:folder=>folders.push(folder)-1,
    registerPath:path=>paths.push(path)-1,
    ...options
  });
  return {html,sources,folders,paths};
}

test('available .sh and matched log files are direct source links with Explorer actions',()=>{
  const {html,sources,folders,paths}=render();
  assert.match(html,/aria-label="Launchers and logs"/);
  assert.match(html,/>Open \.sh<\/button>/);
  assert.match(html,/>train-123\.out<\/button>/);
  assert.match(html,/data-reveal-file=/);
  assert.match(html,/data-folder="0"[^>]*>Open log folder<\/button>/);
  assert.ok(sources.some(source=>source.path==='runfiles/train.sh'&&source.line===1));
  assert.ok(sources.some(source=>source.path==='logs/train-123.out'));
  assert.equal(folders[0].source.kind,'directory');
  assert.ok(paths.includes('runfiles/train.sh'));
  assert.ok(paths.includes('logs/train-123.out'));
  assert.ok(paths.includes('logs'));
});

test('only exact indexed run associations contribute log links, with no filename guessing',()=>{
  const index=model.createIndex([
    log('logs/train-123.out',{matches:[{run:'runfiles/another.sh',status:'possible',reason:'Other run only'}]}),
    log('logs/train-124.out',{matches:[]}),
    log('results/score.json',{kind:'result'}),
    log('logs/shared.log',{matches:[{run:'runfiles/train.sh',status:'possible',reason:'Shared declared template'}]})
  ]);
  assert.deepEqual(model.prepare([run()],index).launchers[0].logs.map(item=>item.path),['logs/shared.log']);
  const html=model.render([run()],index);
  assert.doesNotMatch(html,/train-123\.out|train-124\.out|score\.json/);
  assert.match(html,/shared\.log/);
});

test('possible template matches retain uncertainty beside the file link',()=>{
  const {html}=render();
  assert.match(html,/Possible match/);
  assert.match(html,/job identity is unknown/);
  assert.match(html,/template match does not confirm which job produced it/);
  assert.doesNotMatch(html,/job succeeded|job completed|running job|produced results/i);
});

test('explicit references and possible matches stay distinct and explicit evidence is shown first',()=>{
  const artifacts=[log(),log('logs/provenance.log',{matches:[{run:'runfiles/train.sh',status:'linked',
    reason:'JSON launcher field explicitly names runfiles/train.sh; self-reported provenance'}]})];
  const row=model.prepare([run()],model.createIndex(artifacts)).launchers[0];
  assert.deepEqual(row.logs.map(item=>item.status),['linked','possible']);
  const {html}=render([run()],artifacts);
  assert.match(html,/Explicit launcher reference/);
  assert.match(html,/self-reported provenance/);
  assert.match(html,/Possible match/);
});

test('duplicate stdout/stderr files and repeated artifacts render one actual file',()=>{
  const artifacts=[log(),log(),log('logs/train-123.out',{matches:[{run:'runfiles/train.sh',status:'linked',reason:'Explicit launcher metadata'}]})];
  const prepared=model.prepare([run()],model.createIndex(artifacts));
  assert.equal(prepared.launchers[0].logs.length,1);
  assert.equal(prepared.launchers[0].logs[0].status,'linked');
  assert.equal(prepared.launchers[0].logs[0].reason,'Explicit launcher metadata');
  assert.equal((render([run()],artifacts).html.match(/class="launch-links-log"/g)||[]).length,1);
});

test('shared files remain associated separately with each supplied launcher',()=>{
  const runs=[run(),run('runfiles/test.sh')];
  const artifacts=[log('logs/shared.log',{matches:runs.map(item=>({run:item.id,status:'possible',reason:'Shared log template'}))})];
  const rows=model.prepare(runs,model.createIndex(artifacts)).launchers;
  assert.deepEqual(rows.map(item=>item.logs.length),[1,1]);
  assert.equal(model.prepare([runs[1]],model.createIndex(artifacts)).launchers.length,1);
  assert.equal((render([runs[1]],artifacts).html.match(/class="launch-links-launcher"/g)||[]).length,1);
});

test('declared stdout/stderr templates are source evidence and copy actions, not file navigation',()=>{
  const r=run();
  r.logs[1]={...r.logs[1],value:r.logs[0].value};
  const {html,sources,paths}=render([r],[]);
  assert.match(html,/stdout \/ stderr · declared template/);
  assert.match(html,/Open log declaration/);
  assert.match(html,/Copy template/);
  assert.match(html,/Templates describe configuration, not existing files/);
  assert.equal(paths.filter(path=>path==='logs/train-%j.out').length,1);
  assert.ok(sources.some(source=>source.path===r.path&&source.line===3));
  assert.ok(!sources.some(source=>source.path==='logs/train-%j.out'));
});

test('Slurm default assumptions remain explicit',()=>{
  const r=run(undefined,{logs:[{kind:'output',value:'slurm-%j.out',source:{path:'runfiles/train.sh',line:1},
    basis:'Slurm default; assumes no submission override'}]});
  const {html}=render([r],[]);
  assert.match(html,/stdout · Slurm default template/);
  assert.match(html,/assumes no submission override/);
  assert.match(html,/submission overrides may change the actual path/);
});

test('unresolved and unindexed log folders can be copied without navigation',()=>{
  const r=run(undefined,{log_folders:[{path:null,display:'${LOG_ROOT}/%x',source:null},
    {path:'logs/new',display:'logs/new',source:{path:'logs/wrong',kind:'directory'}}]});
  const {html,folders,paths}=render([r],[]);
  assert.equal(folders.length,0);
  assert.doesNotMatch(html,/data-folder=/);
  assert.match(html,/Not indexed/);
  assert.ok(paths.includes('${LOG_ROOT}/%x'));
  assert.ok(paths.includes('logs/new'));
});

test('mismatched and directory file sources never become source links',()=>{
  const {sources}=render([run(undefined,{source:{path:'unrelated.sh',line:1}})],[
    log('logs/train-123.out',{source:{path:'logs/another.log'}}),
    log('logs/train-124.out',{source:{path:'logs/train-124.out',kind:'directory'}})
  ]);
  assert.ok(!sources.some(source=>source.path==='unrelated.sh'));
  assert.ok(!sources.some(source=>source.path==='logs/another.log'));
  assert.ok(!sources.some(source=>source.path==='logs/train-124.out'));
});

test('unknown scan results explain bounded uncertainty without claiming files are missing',()=>{
  const {html}=render([run()],[]);
  assert.match(html,/No matching log files in the bounded index/);
  assert.match(html,/An unlisted file may still exist/);
  assert.doesNotMatch(html,/no logs exist|log files? (?:is|are) missing|job never ran/i);
});

test('repeated launchers merge declarations and folders without mutating input or index',()=>{
  const first=run(),second=run(undefined,{logs:[{kind:'error',value:'other/%j.err',source:{path:'runfiles/train.sh',line:8}}]});
  const artifacts=[log()];
  const before=JSON.stringify({runs:[first,second],artifacts});
  freeze(first);freeze(second);freeze(artifacts);
  const index=model.createIndex(artifacts);
  const rows=model.prepare([first,second],index).launchers;
  assert.equal(rows.length,1);
  assert.equal(rows[0].declarations.length,3);
  assert.equal(rows[0].folders.length,1);
  rows[0].logs[0].reasons.push('External alteration');
  assert.ok(!index.byRun.get(first.id).get(artifacts[0].path).reasons.includes('External alteration'));
  render([first,second],artifacts);
  assert.equal(JSON.stringify({runs:[first,second],artifacts}),before);
});

test('compact launcher disclosure starts at one row and detail disclosure starts at three',()=>{
  const runs=Array.from({length:5},(_,i)=>run('runfiles/run'+i+'.sh'));
  const compact=render(runs,[],{compact:true}).html,detail=render(runs,[]).html;
  assert.match(compact,/launch-links-compact/);
  assert.match(compact,/4 more launchers/);
  assert.ok(compact.indexOf('class="launch-links-more"')<compact.indexOf('Launcher runfiles/run1.sh'));
  assert.match(detail,/2 more launchers/);
  assert.ok(detail.indexOf('class="launch-links-more"')>detail.indexOf('Launcher runfiles/run2.sh'));
  assert.ok(detail.indexOf('class="launch-links-more"')<detail.indexOf('Launcher runfiles/run3.sh'));
});

test('compact cards bound DOM to eight launchers and three log links per launcher',()=>{
  const runs=Array.from({length:12},(_,i)=>run('runfiles/run'+i+'.sh'));
  const artifacts=Array.from({length:40},(_,i)=>log('logs/job-'+i+'.log',{
    matches:runs.map(r=>({run:r.id,status:'possible',reason:'Template match'}))}));
  const {html}=render(runs,artifacts,{compact:true});
  assert.equal((html.match(/class="launch-links-launcher"/g)||[]).length,8);
  assert.equal((html.match(/class="launch-links-log"/g)||[]).length,24);
  assert.match(html,/37 more indexed log associations omitted/);
  assert.match(html,/first 8 unique launchers/);
  assert.match(html,/Open experiment details for more launcher links/);
});

test('detail log samples show three before disclosure, capped at thirty with omissions explained',()=>{
  const artifacts=Array.from({length:35},(_,i)=>log('logs/job-'+i+'.log'));
  const {html}=render([run()],artifacts);
  assert.equal((html.match(/class="launch-links-log"/g)||[]).length,30);
  assert.match(html,/27 more indexed log files/);
  assert.match(html,/5 more indexed log associations omitted/);
  assert.doesNotMatch(html,/logs\/job-34\.log/);
});

test('launcher, template and folder bounds are announced',()=>{
  const runs=Array.from({length:105},(_,i)=>run('runfiles/run'+i+'.sh',{
    logs:Array.from({length:10},(_,j)=>({value:'logs/'+j+'.out',kind:'output'})),
    log_folders:Array.from({length:7},(_,j)=>({path:'logs/'+j,display:'logs/'+j}))}));
  const prepared=model.prepare(runs,model.createIndex([]));
  assert.equal(prepared.launchers.length,100);
  assert.equal(prepared.skipped,5);
  assert.deepEqual(prepared.launchers[0].skipped,{declarations:4,folders:3,logs:0});
  const html=model.render(runs,model.createIndex([]));
  assert.equal((html.match(/class="launch-links-launcher"/g)||[]).length,100);
  assert.match(html,/first 100 unique launchers/);
  assert.match(html,/limited to 6 log templates and 4 log folders/);
});

test('unsafe labels, templates and evidence are escaped in all HTML contexts',()=>{
  const path='runfiles/<img src=x onerror="bad()">.sh';
  const r=run(path,{job:{'job-name':{value:'<svg onload=bad()>'}},logs:[{kind:'<iframe>',value:'logs/<script>%j.out',basis:'<script>bad()</script>'}],
    log_folders:[{path:null,display:'logs/<img>'}]});
  const {html}=render([r],[log('logs/<iframe>.out',{matches:[{run:path,status:'possible',reason:'<script>bad()</script>'}]})]);
  assert.doesNotMatch(html,/<img|<svg|<script|<iframe/);
  assert.match(html,/&lt;img/);
  assert.match(html,/&lt;script&gt;/);
  assert.match(html,/&quot;bad\(\)&quot;/);
});

test('invalid action registrations cannot create links or inject attributes',()=>{
  for (const value of [undefined,'0" onclick="bad()',-1,1.2,Infinity]) {
    const {html}=render(undefined,undefined,{registerFolder:()=>value,registerPath:()=>value});
    assert.doesNotMatch(html,/data-folder=|data-copy-path=|data-reveal-file=|onclick=/);
  }
});

test('empty and malformed scanner inputs are tolerated',()=>{
  const index=model.createIndex([null,{},log('a',{matches:[null,{}, {run:null}]}),log('b',{kind:'result'})]);
  assert.equal(index.byRun.size,0);
  assert.deepEqual(model.prepare([null,{}, {id:'missing'}],index),{launchers:[],skipped:0});
  const html=model.render(null,null);
  assert.match(html,/No launcher links available/);
  assert.match(html,/Generated outputs are listed separately/);
});

test('unknown match status remains a candidate without inventing evidence',()=>{
  const artifact=log('logs/unknown.log',{matches:[{run:'runfiles/train.sh',status:'success'}]});
  const row=model.prepare([run()],model.createIndex([artifact])).launchers[0].logs[0];
  assert.equal(row.status,'possible');
  assert.match(row.reason,/producing job is unconfirmed/);
});

test('browser global exports the same API without requiring Node functionality',()=>{
  const context={};vm.runInNewContext(fs.readFileSync(require.resolve('./media/launch_links.js'),'utf8'),context);
  assert.equal(typeof context.ExperimentLaunchLinks.createIndex,'function');
  assert.equal(typeof context.ExperimentLaunchLinks.prepare,'function');
  assert.equal(typeof context.ExperimentLaunchLinks.render,'function');
  assert.match(context.ExperimentLaunchLinks.render([],null),/Launchers and logs/);
});

let failed=0;
for (const [name,fn] of tests) {
  try { fn(); process.stdout.write('PASS: '+name+'\n'); }
  catch(error) { failed++; process.stderr.write('FAIL: '+name+'\n'+error.stack+'\n'); }
}
if (failed) process.exit(1);
process.stdout.write(`PASS: ${tests.length} launcher/log model checks\n`);
