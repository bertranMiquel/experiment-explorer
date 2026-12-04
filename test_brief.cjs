'use strict';
const assert=require('assert/strict');
const {build,limits}=require('./brief.js');
const visibility=require('./media/visibility.js');
const source=(path,line=1)=>({path,line});
const call=(run,line,args={})=>({entry:'src/train.py',entry_source:source('src/train.py'),trace:'src/train.py',
  interpreter:'python3',module:false,source:source(run,line),arguments:args,positionals:[],notes:[],argument_evidence:{},
  raw:'SECRET_SETUP=never-exported python src/train.py'});
const folder=(path,run,index,line,extra={})=>({path,display:path,role:'generated',exists:true,source:{path,kind:'directory'},association:'declared',
  declarations:[{flag:'output-dir',value:path,status:'literal',role:'generated',command_index:index,source:source(run,line)}],...extra});
function fixture() {
  const a='runfiles/a.sh', b='runfiles/b.sh', hidden='runfiles/hidden.sh';
  const first=call(a,8,{seed:['1'],normalize:[],alpha:['0.5']});
  const other={...call(a,15,{private:['other-script']}),entry:'src/other.py',entry_source:source('src/other.py')};
  const second=call(b,9,{seed:['2'],alpha:[]});
  const runs=[
    {id:a,path:a,source:source(a),experiments:['train','other'],job:{'job-name':{value:'Training A'},'cpus-per-task':{value:'8'},output:{value:'logs/not-output.log'},export:{value:'TOKEN=not-exported'}},
      commands:[first,other],variables:[{name:'TOKEN',values:['secret-never-exported']}],warnings:['Conditional shell arguments.'],
      result_folders:[folder('results/train',a,0,8),folder('results/other',a,1,15),{path:'results/uncertain',display:'results/uncertain',role:'generated',declarations:[]},
        {...folder('inputs/graphs',a,0,8),role:'reference',declarations:[{role:'reference',command_index:0}]}]},
    {id:b,path:b,source:source(b),experiments:['train'],job:{'cpus-per-task':{value:'16'}},commands:[second],warnings:[],
      result_folders:[folder('results/train',b,0,9,{sampled_results:10,explicit_records:1,association:'possible'}),
        {...folder('logs/training',b,0,9),role:'log'}]},
    {id:hidden,path:hidden,source:source(hidden),experiments:['train'],job:{'cpus-per-task':{value:'99'}},commands:[call(hidden,3,{seed:['999']})],warnings:[],result_folders:[folder('results/hidden',hidden,0,3)]}
  ];
  const group={id:'train',label:'src/train.py',entry_path:'src/train.py',basis:'Common canonical Python entry file.',members:[a,b,hidden],
    occurrences:[{run:a,command:0},{run:b,command:0},{run:hidden,command:0}],warnings:['Runtime branches are unknown.'],
    stages:[{entry:'src/train.py',entry_source:source('src/train.py'),source_available:true}]};
  return {schema:1,root:'/secret/absolute/repository',groups:[group],runs,traces:{'src/train.py':{code:{summary:{
    text:'Trains graph models and evaluates predictions.',basis:'source documentation',source:source('src/train.py',2)},warnings:['Dynamic dispatch unresolved.']}}},
    artifacts:[{path:'results/train/embedding.npy',kind:'result'}],scan:{artifacts:{truncated:true}}};
}
const preferences=visibility.sanitize({runs:{'runfiles/hidden.sh':'hidden'}});
const initial=fixture(), original=JSON.stringify(initial);
let checks=0;
const check=(label,fn)=>{fn();checks++;console.log('PASS:',label);};
const markdown=build(initial,initial.groups[0],{visibility:preferences,now:Date.UTC(2026,10,25,12,0,0)});

check('snapshot-only brief includes purpose evidence and a deterministic supplied timestamp',()=>{
  assert.match(markdown,/Fact: source documentation/);
  assert.match(markdown,/Trains graph models/);
  assert.match(markdown,/src\/train\.py#L2/);
  assert.match(markdown,/2026-11-25T12:00:00\.000Z/);
  assert.doesNotMatch(markdown,/secret\/absolute/);
});
check('visibility and multiscript membership scope launchers, commands and generated outputs',()=>{
  assert.match(markdown,/2 of 3 launchers; 2 observed invocation declarations/);
  assert.match(markdown,/results\/train/);
  assert.doesNotMatch(markdown,/results\/other|results\/uncertain|results\/hidden|inputs\/graphs|runfiles\/hidden/);
  assert.doesNotMatch(markdown,/other-script|src\/other\.py|999/);
});
check('only output folders are reported, with confidence and sampling limits',()=>{
  assert.doesNotMatch(markdown,/embedding\.npy|logs\/training|logs\/not-output/);
  assert.match(markdown,/Inferred\/candidate destination or possible association/);
  assert.match(markdown,/does not establish which job produced the whole folder/);
  assert.match(markdown,/artifact index reached its scan limits/);
});
check('argument omissions, empty flags and explicit values remain distinct',()=>{
  assert.match(markdown,/omitted; Python default unknown/);
  assert.match(markdown,/present flag; no values/);
  assert.match(markdown,/\["0\.5"\]/);
  assert.match(markdown,/Cartesian sweep/);
});
check('resource profiles stay distinct and omit shell setup and environment blocks',()=>{
  assert.match(markdown,/cpus-per-task=8/);
  assert.match(markdown,/cpus-per-task=16/);
  assert.doesNotMatch(markdown,/cpus-per-task=99|TOKEN|never-exported|SECRET_SETUP|not-exported/);
  assert.match(markdown,/SBATCH values are literal/);
});
check('user and inferred descriptions have separate evidence labels',()=>{
  const user=build(initial,initial.groups[0],{visibility:preferences,organization:{groups:{train:{description:'Compares training stability.',name:'Paper baseline',tags:['paper']}}}});
  assert.match(user,/# Paper baseline/);
  assert.match(user,/\*\*User description:\*\* Compares training stability/);
  assert.doesNotMatch(user,/Fact: source documentation/);
  const inferred=fixture(); inferred.traces['src/train.py'].code.summary.basis='inferred';
  assert.match(build(inferred,inferred.groups[0],{visibility:preferences}),/Inferred from static source clues/);
});
check('obsolete and empty scopes explain unavailable evidence without inventing operations or activity',()=>{
  const absent=fixture(); absent.groups[0].obsolete=true; absent.groups[0].stages[0].source_available=false;
  const report=build(absent,absent.groups[0],{visibility:visibility.sanitize({groups:{train:'archived'}})});
  assert.match(report,/Obsolete warning/);
  assert.match(report,/0 of 3 launchers; 0 observed invocation declarations/);
  assert.match(report,/No launchers are visible/);
  assert.match(report,/No existing generated-output folder was verified/);
  assert.match(report,/conceptual experiment pipeline/);
  assert.doesNotMatch(report,/Trains graph models|training completed|job failed/i);
});
check('archived view can deliberately include an archived group without modifying preferences',()=>{
  const state=visibility.sanitize({groups:{train:'archived'},filter:'archived'}), before=JSON.stringify(state);
  const report=build(initial,initial.groups[0],{visibility:state});
  assert.match(report,/3 of 3 launchers; 3 observed invocation declarations/);
  assert.equal(JSON.stringify(state),before);
});
check('unverified, missing and shell-operator destinations never become output folder reports',()=>{
  const invalid=fixture();
  invalid.runs[0].result_folders=[folder('results/missing','runfiles/a.sh',0,8,{exists:false}),
    folder('&','runfiles/a.sh',0,8),folder('results/unverified','runfiles/a.sh',0,8,{exists:undefined})];
  invalid.runs[1].result_folders=[];
  const report=build(invalid,invalid.groups[0],{visibility:preferences});
  assert.match(report,/No existing generated-output folder was verified/);
  assert.doesNotMatch(report,/results\/missing|results\/unverified|`&`/);
  assert.match(report,/Only directories verified to exist during the scan are listed/);
});
check('repeated flags retain distinct occurrence numbers and older snapshots remain supported',()=>{
  const older=fixture(); delete older.groups[0].occurrences;
  older.runs[0].commands[0].argument_items=[{id:'seed:0',name:'seed',values:['1']},{id:'seed:1',name:'seed',occurrence:1,values:['2']}];
  older.runs[1].commands[0].argument_items=[{id:'seed:0',name:'seed',values:['1']}];
  const report=build(older,older.groups[0],{visibility:preferences});
  assert.match(report,/occurrence 2/);
  assert.match(report,/2 observed invocation declarations/);
  assert.doesNotMatch(report,/other-script/);
});
check('Markdown, HTML and control characters are escaped and unsafe source paths are never linked',()=>{
  const unsafe=fixture(); unsafe.groups[0].label='<script>**title**\u0000';
  unsafe.groups[0].entry_path='../outside.py'; unsafe.runs[0].commands[0].source=source('javascript:alert(1)',9);
  unsafe.runs[1].source=source('runfiles/a (copy).sh',2);
  unsafe.traces['src/train.py'].code.summary.text='[Click](javascript:alert(1)) <img src=x>\u202e';
  const report=build(unsafe,unsafe.groups[0],{visibility:preferences});
  assert.doesNotMatch(report,/<script>|<img|\u0000|\u202e|\]\(<javascript:|\]\(<\.\.\//);
  assert.match(report,/&lt;script&gt;/);
  assert.match(report,/\\\[Click\\\]/);
});
check('long lists and strings are bounded and truncation is reported',()=>{
  const many=fixture(), group=many.groups[0];
  for(let index=0;index<60;index++) {
    const id='runfiles/extra-'+index+'.sh', command=call(id,8,{alpha:[String(index)]});
    many.runs.push({id,path:id,source:source(id),experiments:['train'],commands:[command],job:{'cpus-per-task':{value:String(index)}},
      result_folders:[folder('results/extra-'+index,id,0,8)],warnings:Array.from({length:40},(_,n)=>'Warning '+n)});
    group.members.push(id); group.occurrences.push({run:id,command:0});
  }
  group.label='X'.repeat(2000);
  const report=build(many,group,{visibility:preferences});
  assert.ok(report.length<=limits.report);
  assert.match(report,/Launchers: showing 20 of 62/);
  assert.match(report,/Output folders: showing 10 of 61/);
  assert.match(report,/Invocation declarations: showing 12 of 62/);
  assert.match(report,/Long field values were shortened/);
  assert.match(report,/more observed values/);
});
check('pure operation never mutates inputs, consults Date.now or fills in the current time',()=>{
  const now=Date.now; Date.now=()=>{throw new Error('Unexpected clock read');};
  try {
    const report=build(initial,initial.groups[0],{visibility:preferences});
    assert.doesNotMatch(report,/Brief generated:/);
    assert.equal(JSON.stringify(initial),original);
  } finally { Date.now=now; }
});
check('invalid group requests are rejected rather than producing a misleading brief',()=>{
  assert.throws(()=>build(initial,{id:'missing'}),/current snapshot/);
  assert.throws(()=>build(null,initial.groups[0]),/current snapshot/);
});
console.log(`${checks} experiment brief checks passed.`);
