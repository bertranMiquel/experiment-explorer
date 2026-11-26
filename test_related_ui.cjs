// Related-resource messages annotate existing cards without changing navigation,
// organization or visibility. Synthetic DOM only; no project code is executed.
'use strict';
const assert=require('assert/strict'), fs=require('fs'), path=require('path'), vm=require('vm');
const visibility=require('./media/visibility.js');
const clone=value=>JSON.parse(JSON.stringify(value));
function fixture(root='/synthetic/repository') {
  const runs=['alpha','beta'].map(name=>({id:'runfiles/'+name+'.sh',path:'runfiles/'+name+'.sh',
    source:{path:'runfiles/'+name+'.sh',line:1},experiments:['group-'+name],representative:true,
    job:{},result_folders:[],commands:[{entry:'scripts/'+name+'.py',entry_source:{path:'scripts/'+name+'.py',line:1},
      source:{path:'runfiles/'+name+'.sh',line:4},arguments:{},datasets:[],code:{calls:[]}}]}));
  return {root,runs,groups:runs.map((run,index)=>({id:'group-'+['alpha','beta'][index],label:run.commands[0].entry,
    entry_path:run.commands[0].entry,members:[run.id],folder:'runfiles',folders:['runfiles'],command_count:1,
    stages:[{entry:run.commands[0].entry,parameters:[]}]})),traces:{},artifacts:[],scan:{seconds:0,
      safety:'Synthetic static scan',warnings:[],limits:{},discovery:{warnings:[],excluded:[]},
      artifacts:{warnings:[],entries:0,directories:0,metadata_bytes:0,note:'Bounded'}}};
}
function harness() {
  const listeners={}, windowListeners={}, messages=[], elements=new Map();
  const app={innerHTML:'',addEventListener(type,listener){listeners[type]=listener;},insertAdjacentHTML(_,html){this.innerHTML=html+this.innerHTML;},contains(element){return elements.get(element?.id)===element;}};
  const document={getElementById(id){if(id==='app') return app;if(!elements.has(id)) elements.set(id,{id,tagName:'INPUT',focus(){this.focused=true;document.activeElement=this;},setSelectionRange(start,end,direction){this.range=[start,end,direction];}});return elements.get(id);}};
  const context=vm.createContext({console,document,window:{addEventListener(type,listener){windowListeners[type]=listener;},scrollTo(){}},
    acquireVsCodeApi:()=>({getState:()=>({}),setState(){},postMessage(message){messages.push(clone(message));}})});
  for (const file of ['visibility.js','workflow.js','canvas.js','organization.js','descriptions.js','outputs.js','comparison.js','coverage.js','launch_links.js','app.js'])
    vm.runInContext(fs.readFileSync(path.join(__dirname,'media',file),'utf8'),context,{filename:file});
  const send=message=>windowListeners.message({data:message});
  messages.length=0; // The initial ready handshake is outside these update checks.
  return {app,messages,send,document,
    snapshot(snapshot,related,preferences){send({type:'snapshot',snapshot,related,visibility:visibility.sanitize(preferences)});},
    related(related,root='/synthetic/repository'){send({type:'related',root,related});},
    input(value){listeners.input({target:{id:'search',value,selectionStart:value.length}});},
    change(id,value){listeners.change({target:{id,value}});}};
}
const snapshot=fixture(), before=JSON.stringify(snapshot), ui=harness();
const match=(groupId,basis='fact',reasons=['Exact launcher or project source from this experiment.'])=>({groupId,basis,kind:'python',reasons,runIds:[]});
const card=id=>ui.app.innerHTML.match(new RegExp('<article class="([^"]*)"[^>]*data-org-drag-id="'+id+'"'))?.[1] || '';
let checks=0;
function check(label,fn){fn();checks++;console.log('PASS:',label);}

check('snapshot resource highlights its existing experiment card',()=>{
  ui.snapshot(snapshot,{path:'scripts/alpha.py',matches:[match('group-alpha')]});
  assert.match(card('group-alpha'),/related-experiment/);
  assert.doesNotMatch(card('group-beta'),/related-experiment/);
  assert.match(ui.app.innerHTML,/1 related experiment/);
  assert.match(ui.app.innerHTML,/1 shown in this view/);
});
check('one resource can highlight multiple groups without navigation or a host mutation',()=>{
  ui.related({path:'scripts/shared.py',matches:[match('group-alpha'),match('group-beta')]});
  assert.match(card('group-alpha'),/related-experiment/);assert.match(card('group-beta'),/related-experiment/);
  assert.match(ui.app.innerHTML,/2 related experiments/);
  assert.equal(ui.messages.length,0);
});
check('possible output association uses a warning badge and explains uncertainty',()=>{
  ui.related({path:'results/shared',matches:[match('group-beta','possible',['Declared output overlaps this folder.'])]});
  assert.match(card('group-beta'),/related-possible/);assert.match(ui.app.innerHTML,/>Possible relation</);
  assert.match(ui.app.innerHTML,/does not establish which run produced these outputs/);
  assert.match(ui.app.innerHTML,/Declared output overlaps this folder/);
});
check('all resource paths and evidence text are escaped',()=>{
  ui.related({path:'results/<img src=x onerror="x">',matches:[match('group-alpha','fact',['<script>attack()</script>','" & other evidence'])]});
  assert.match(ui.app.innerHTML,/results\/&lt;img src=x onerror=&quot;x&quot;&gt;/);
  assert.match(ui.app.innerHTML,/&lt;script&gt;attack\(\)&lt;\/script&gt;/);
  assert.doesNotMatch(ui.app.innerHTML,/<script>attack|<img src=x/);
});
check('untrusted unknown IDs and oversized text cannot add cards or unbounded evidence',()=>{
  ui.related({path:'results/a',matches:[match('unknown'),match('group-alpha','fact',['a'.repeat(900)+'UNBOUNDED_TAIL'])]});
  assert.match(ui.app.innerHTML,/1 related experiment/);assert.doesNotMatch(ui.app.innerHTML,/UNBOUNDED_TAIL/);
  assert.doesNotMatch(ui.app.innerHTML,/data-org-drag-id="unknown"/);
  ui.related({path:'results/a',matches:[...Array.from({length:1000},()=>match('unknown')),match('group-alpha')]});
  assert.doesNotMatch(card('group-alpha'),/related-experiment/);
});
check('repeated group evidence is combined as one relation with fact preferred',()=>{
  ui.related({path:'scripts/alpha.py',matches:[match('group-alpha','possible'),match('group-alpha','fact')]});
  assert.match(ui.app.innerHTML,/1 related experiment/);assert.doesNotMatch(card('group-alpha'),/related-possible/);
});
check('relation updates preserve search and explain matches outside current filters',()=>{
  ui.input('alpha');ui.related({path:'scripts/beta.py',matches:[match('group-beta')]});
  assert.match(ui.app.innerHTML,/id="search"[^>]*value="alpha"/);
  assert.ok(card('group-alpha'));assert.equal(card('group-beta'),'');
  assert.match(ui.app.innerHTML,/0 shown in this view/);assert.match(ui.app.innerHTML,/1 outside the current filters/);
  assert.equal(ui.messages.length,0);ui.input('');
});
check('related updates preserve a focused query and cursor without stealing outside focus',()=>{
  ui.input('alpha');
  const input=ui.document.getElementById('search');
  Object.assign(input,{focused:false,selectionStart:1,selectionEnd:3,selectionDirection:'backward'});
  ui.document.activeElement=input;
  ui.related({path:'scripts/alpha.py',matches:[match('group-alpha')]});
  assert.equal(input.focused,true);assert.deepEqual(input.range,[1,3,'backward']);
  assert.match(ui.app.innerHTML,/id="search"[^>]*value="alpha"/);
  const outside={id:'outside',tagName:'INPUT',focus(){throw Error('Outside focus must stay untouched');}};
  ui.document.activeElement=outside;input.focused=false;
  ui.related({path:'scripts/beta.py',matches:[match('group-beta')]});
  assert.equal(ui.document.activeElement,outside);assert.equal(input.focused,false);
  ui.document.activeElement=undefined;ui.input('');
});
check('archive preferences remain in force when an archived experiment is related',()=>{
  ui.snapshot(snapshot,undefined,{groups:{'group-beta':'archived'},filter:'active'});
  ui.related({path:'scripts/beta.py',matches:[match('group-beta')]});
  assert.equal(card('group-beta'),'');assert.match(ui.app.innerHTML,/1 outside the current filters/);
  ui.send({type:'visibility',root:snapshot.root,visibility:visibility.sanitize({groups:{'group-beta':'archived'},filter:'archived'})});
  assert.match(card('group-beta'),/related-experiment/);assert.equal(card('group-alpha'),'');
});
check('other repository relation updates are ignored',()=>{
  const html=ui.app.innerHTML;ui.related({path:'wrong-repo.py',matches:[match('group-alpha')]},'/different/repository');
  assert.equal(ui.app.innerHTML,html);
});
check('switching roots or snapshots without related state clears previous highlights',()=>{
  const next=fixture('/another/repository');ui.snapshot(next);
  assert.doesNotMatch(ui.app.innerHTML,/class="experiment-card[^\"]*related-experiment/);
  assert.doesNotMatch(ui.app.innerHTML,/aria-label="Experiments related/);
  const html=ui.app.innerHTML;ui.related({path:'old.py',matches:[match('group-alpha')]});assert.equal(ui.app.innerHTML,html);
  ui.related({path:'scripts/beta.py',matches:[match('group-beta')]},next.root);assert.match(card('group-beta'),/related-experiment/);
  ui.snapshot(next);assert.doesNotMatch(card('group-beta'),/related-experiment/);
});
check('no match and malformed updates clear highlights without modifying scan evidence',()=>{
  ui.related({path:'unrelated.txt',matches:[]},'/another/repository');
  assert.match(ui.app.innerHTML,/No related experiments indexed/);
  ui.related(null,'/another/repository');assert.doesNotMatch(ui.app.innerHTML,/aria-label="Experiments related/);
  assert.equal(JSON.stringify(snapshot),before);assert.equal(ui.messages.length,0);
});
console.log(`${checks} related-resource UI checks passed.`);
