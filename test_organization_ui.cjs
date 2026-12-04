// Synthetic webview integration checks. No scanner, project imports, filesystem
// writes, jobs or training are involved; a VM DOM stub exercises real UI events.
'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const organizationModel = require('./media/organization.js');
const visibilityModel = require('./media/visibility.js');
const clone = value => JSON.parse(JSON.stringify(value));
const location = (path,line=1) => ({path,line});

function fixture() {
  const run = (name,group,entry,seed,output,cpus) => {
    const id='runfiles/'+name+'.sh', source=location(id,8), arguments_={seed:[String(seed)],'output-dir':[output]};
    return {id,path:id,source:location(id),experiments:[group],experiment:group,
      representative:seed===1,job:{'job-name':{value:'shared-job',source:location(id,2)},
        'cpus-per-task':{value:String(cpus),source:location(id,3)}},
      commands:[{source,raw:'python '+entry+' --seed '+seed+' --output-dir '+output,
        interpreter:'python',module:false,entry,entry_source:location(entry),trace:entry,cwd:'.',
        arguments:arguments_,positionals:[],argument_items:[
          {id:'seed:0',name:'seed',occurrence:0,values:[String(seed)]},
          {id:'output-dir:0',name:'output-dir',occurrence:0,values:[output]}],
        argument_evidence:{},datasets:['dataset-'+seed],notes:[],steps:[],code:{calls:[]}}],
      result_folders:[{path:output.startsWith('$') ? null : output,display:output,role:'generated',exists:!output.startsWith('$'),
        source:output.startsWith('$') ? undefined : {path:output,kind:'directory'},association:'declared',
        sampled_results:0,explicit_records:0,declarations:[{flag:'output-dir',value:output,
          status:output.startsWith('$') ? 'candidate' : 'literal',role:'generated',command_index:0,source}]}],
      outputs:[],logs:[],log_folders:[],warnings:[],wrappers:[],variables:[],working_directory_note:'Repository root'};
  };
  const runs=[run('alpha-one','group-alpha','scripts/alpha.py',1,'results/alpha/one',8),
    run('alpha-two','group-alpha','scripts/alpha.py',2,'results/alpha/two',16),
    run('beta','group-beta','scripts/beta.py',1,'${OUTPUT_ROOT}/figures',4)];
  const group = (id,entry,members) => {
    const selected=runs.filter(run=>members.includes(run.id));
    const parameters=['seed','output-dir'].map(name=>({id:name+':0',name,occurrence:0,
      options:selected.map(run=>run.commands[0].arguments[name]),varies:selected.length>1}));
    const occurrences=selected.map(run=>({run:run.id,command:0}));
    return {id,label:entry,entry_path:entry,members,folder:'runfiles',folders:['runfiles'],
      command_count:selected.length,occurrences,basis:'Same canonical Python entry file.',warnings:[],
      stages:[{entry,module:false,entry_source:location(entry),source_available:true,
        command_count:selected.length,parameters,combinations:selected.map(run=>({
          values:Object.fromEntries(parameters.map(parameter=>[parameter.id,run.commands[0].arguments[parameter.name]])),
          order:parameters.map(parameter=>parameter.id),positionals:[],occurrences:[{run:run.id,command:0}]}))}]};
  };
  const trace = (entry,text) => ({steps:[],code:{modules:[entry],calls:[],warnings:[],
    summary:{text,basis:'source documentation',source:location(entry,1)},workflow:{nodes:[],edges:[]}}});
  return {root:'/synthetic/experiment-repository',runs,groups:[
    group('group-alpha','scripts/alpha.py',runs.slice(0,2).map(run=>run.id)),
    group('group-beta','scripts/beta.py',[runs[2].id])],
    traces:{'scripts/alpha.py':trace('scripts/alpha.py','Measures how edge direction affects representation geometry.'),
      'scripts/beta.py':trace('scripts/beta.py','Creates figures comparing graph diagnostics.')},
    artifacts:[],unassigned_result_folders:[],scan:{seconds:0.01,safety:'Static synthetic scan.',warnings:[],limits:{},
      discovery:{warnings:[],excluded:[]},artifacts:{entries:0,directories:0,metadata_bytes:0,note:'Bounded sample.',warnings:[],truncated:false}}};
}

function deepFreeze(value) {
  if (value && typeof value === 'object') { Object.freeze(value); Object.values(value).forEach(deepFreeze); }
  return value;
}

function harness(snapshot) {
  const listeners={}, windowListeners={}, messages=[], elements=new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id,{id,textContent:'',focus(){},setSelectionRange(){},
      setAttribute(name,value){this[name]=value;},getBoundingClientRect(){return {left:0,top:0,width:900,height:560};}});
    return elements.get(id);
  };
  const app={innerHTML:'',addEventListener(type,listener){listeners[type]=listener;},
    insertAdjacentHTML(_,html){this.innerHTML=html+this.innerHTML;}};
  let savedState, organization=organizationModel.sanitize(), currentSnapshot=snapshot;
  const browser=vm.createContext({console,
    document:{getElementById:id=>id==='app' ? app : element(id)},
    window:{addEventListener(type,listener){windowListeners[type]=listener;},scrollTo(){}},
    acquireVsCodeApi:()=>({getState:()=>({}),setState:value=>{savedState=clone(value);},postMessage:value=>messages.push(clone(value))})});
  for (const asset of ['visibility.js','workflow.js','canvas.js','organization.js','descriptions.js','outputs.js','comparison.js','coverage.js','launch_links.js','app.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname,'media',asset),'utf8'),browser,{filename:asset});
  }
  const send = message => windowListeners.message({data:message});
  const snapshotMessage = (next=currentSnapshot) => {
    currentSnapshot=next;
    send({type:'snapshot',snapshot:next,organization:clone(organization),visibility:visibilityModel.sanitize()});
  };
  const target = dataset => ({dataset,closest:selector=>selector==='button' ? {dataset} : null});
  const click = dataset => listeners.click({target:target(dataset),preventDefault(){}});
  const input = (id,value,dataset={}) => listeners.input({target:{id,value,dataset,selectionStart:value.length}});
  const change = (id,value,dataset={},checked) => listeners.change({target:{id,value,dataset,checked}});
  const last = type => messages.slice().reverse().find(message=>message.type===type);
  const ack = (message=last('organization')) => {
    assert.ok(message,'a UI organization request was sent');
    organization=organizationModel.apply(organization,message);
    send({type:'organization',root:currentSnapshot.root,requestId:message.requestId,organization:clone(organization)});
    return message;
  };
  snapshotMessage();
  return {app,messages,listeners,element,send,click,input,change,last,ack,snapshotMessage,
    get organization(){return organization;},get savedState(){return savedState;},get snapshot(){return currentSnapshot;}};
}

const snapshot=deepFreeze(fixture()), immutable=JSON.stringify(snapshot), ui=harness(snapshot);
const checks=[];
function check(name,fn) { fn();checks.push(name);console.log('PASS:',name); }
const shown = id => ui.app.innerHTML.includes('data-group="'+id+'"');
let collectionId, savedViewId;
const customDescription='Studies adversarial drift by transforming graph edges and measuring representation collapse.';

check('initial cards describe script behavior and source identity without requiring a repository scan',()=>{
  assert.ok(shown('group-alpha') && shown('group-beta'));
  assert.match(ui.app.innerHTML,/Measures how edge direction affects representation geometry/);
  assert.match(ui.app.innerHTML,/Creates figures comparing graph diagnostics/);
  assert.match(ui.app.innerHTML,/From script documentation/);
  assert.match(ui.app.innerHTML,/data-org-drag-kind="group"/);
});

check('overview modification ordering is available and survives a saved-view round trip',()=>{
  ui.change('sort-by','modified');
  assert.match(ui.app.innerHTML,/<option value="modified" selected>Last modified \(newest\)/);
  assert.match(ui.app.innerHTML,/Modification time unknown/,'old snapshots do not invent an edit date');
  ui.input('saved-view-name','Recently edited');ui.click({action:'save-view'});ui.ack();
  const id=ui.organization.savedViews[0].id;
  assert.equal(ui.organization.savedViews[0].sortBy,'modified');
  ui.change('sort-by','entry');ui.change('saved-view',id);
  assert.match(ui.app.innerHTML,/<option value="modified" selected>Last modified \(newest\)/);
  ui.click({action:'delete-view'});ui.ack();ui.change('sort-by','entry');
});

check('create collection waits for host persistence acknowledgment',()=>{
  ui.input('collection-name','Paper experiments');ui.click({action:'collection-create'});
  const request=ui.last('organization');
  assert.equal(request.action,'createCollection');assert.equal(request.name,'Paper experiments');
  assert.equal(ui.organization.collections.length,0);
  assert.match(ui.app.innerHTML,/Saving…/);
  ui.ack(request);collectionId=request.id;
  assert.match(ui.app.innerHTML,/Paper experiments/);
  assert.equal(ui.organization.collections[0].id,collectionId);
});

check('friendly names, behavioral descriptions, tags and collection assignments persist together',()=>{
  ui.click({editKind:'group',editId:'group-alpha'});
  ui.input('meta-name','Direction sensitivity study',{metaField:'name'});
  ui.input('meta-description',customDescription,{metaField:'description'});
  ui.input('meta-tags','baseline, geometry',{metaField:'tags'});
  ui.change('',undefined,{metaCollection:collectionId},true);
  ui.click({action:'metadata-save'});
  const request=ui.last('organization');
  assert.equal(request.patch.description,customDescription);
  assert.deepEqual(request.patch.tags,['baseline','geometry']);
  assert.deepEqual(request.patch.collectionIds,[collectionId]);
  assert.match(ui.app.innerHTML,/aria-label="Edit experiment information"/,'editor stays until successful save');
  ui.ack(request);
  assert.match(ui.app.innerHTML,/data-group="group-alpha">Direction sensitivity study/);
  assert.match(ui.app.innerHTML,/Your description/);
  assert.doesNotMatch(ui.app.innerHTML,/aria-label="Edit experiment information"/);
});

check('a rescan updates generated evidence while preserving user descriptions',()=>{
  const rescanned=clone(snapshot);
  rescanned.traces['scripts/alpha.py'].code.summary.text='A changed generated summary from the latest source.';
  deepFreeze(rescanned);ui.snapshotMessage(rescanned);
  assert.match(ui.app.innerHTML,new RegExp(customDescription.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
  assert.match(ui.app.innerHTML,/Your description/);
  assert.equal(ui.organization.groups['group-alpha'].description,customDescription);
  assert.match(ui.app.innerHTML,/Direction sensitivity study/);
});

check('tags and edited behavior descriptions filter experiment cards',()=>{
  ui.change('tag-filter','baseline');
  assert.ok(shown('group-alpha'));assert.ok(!shown('group-beta'));
  ui.change('tag-filter','');
  ui.input('search','adversarial drift');
  assert.ok(shown('group-alpha'));assert.ok(!shown('group-beta'));
  ui.input('search','');
  assert.ok(shown('group-alpha') && shown('group-beta'));
});

check('run descriptions inherit from their selected experiment and allow independent overrides and resets',()=>{
  ui.click({group:'group-alpha'});ui.click({run:'runfiles/alpha-one.sh'});
  assert.equal(ui.savedState.runGroupId,'group-alpha');
  assert.match(ui.app.innerHTML,/description-label">Inherited description/);
  assert.match(ui.app.innerHTML,/Studies adversarial drift/);
  ui.click({editKind:'run',editId:'runfiles/alpha-one.sh',editContext:'group-alpha'});
  ui.input('meta-name','Single-seed baseline',{metaField:'name'});
  ui.click({action:'metadata-save'});ui.ack();
  assert.equal(ui.organization.runs['runfiles/alpha-one.sh'].description,undefined,'renaming alone does not freeze inherited text');
  assert.match(ui.app.innerHTML,/description-label">Inherited description/);
  ui.click({editKind:'run',editId:'runfiles/alpha-one.sh',editContext:'group-alpha'});
  ui.input('meta-description','Examines the first perturbation branch in detail.',{metaField:'description'});
  ui.input('meta-tags','BASELINE, detail',{metaField:'tags'});
  ui.click({action:'metadata-save'});ui.ack();
  assert.match(ui.app.innerHTML,/description-label">Your description/);
  assert.match(ui.app.innerHTML,/Examines the first perturbation branch in detail/);
  ui.snapshotMessage();
  assert.match(ui.app.innerHTML,/Examines the first perturbation branch in detail/);
  ui.click({editKind:'run',editId:'runfiles/alpha-one.sh',editContext:'group-alpha'});
  ui.input('meta-name','Reviewed single-seed baseline',{metaField:'name'});
  ui.input('meta-tags','BASELINE, detail, checked',{metaField:'tags'});
  const beforeReset=ui.messages.length;
  ui.click({action:'description-reset'});
  assert.equal(ui.messages.length,beforeReset,'reset is staged until Save information is selected');
  assert.match(ui.app.innerHTML,/aria-label="Edit experiment information"/);
  assert.match(ui.app.innerHTML,/id="meta-name"[^>]*value="Reviewed single-seed baseline"/);
  assert.match(ui.app.innerHTML,/id="meta-tags"[^>]*value="BASELINE, detail, checked"/);
  assert.equal(ui.organization.runs['runfiles/alpha-one.sh'].description,'Examines the first perturbation branch in detail.');
  ui.click({action:'metadata-save'});
  assert.equal(ui.last('organization').patch.description,null);
  assert.equal(ui.last('organization').patch.name,'Reviewed single-seed baseline');
  assert.deepEqual(ui.last('organization').patch.tags,['BASELINE','detail','checked']);
  ui.ack();
  assert.match(ui.app.innerHTML,/description-label">Inherited description/);
  assert.equal(ui.organization.groups['group-alpha'].description,customDescription);
});

check('inherited tags filter case-insensitively across all launchers in a group',()=>{
  ui.click({action:'overview'});ui.change('tag-filter','BASELINE');
  assert.ok(shown('group-alpha'));assert.ok(!shown('group-beta'));
  assert.match(ui.app.innerHTML,/2 source launchers match the filter/,'the launcher inheriting lowercase baseline remains included');
  assert.match(ui.app.innerHTML,/2\/2 launchers/);
  ui.change('tag-filter','');
});

check('draggable launcher rows expose collection drop targets and explain inherited Unfiled assignments',()=>{
  ui.click({group:'group-alpha'});
  assert.match(ui.app.innerHTML,/data-drop-collection="unfiled"/);
  assert.ok(ui.app.innerHTML.includes('data-drop-collection="'+collectionId+'"'));
  assert.match(ui.app.innerHTML,/data-org-drag-kind="run" data-org-drag-id="runfiles\/alpha-one\.sh"/);
  const values=new Map(), transfer={setData:(type,value)=>values.set(type,value),getData:type=>values.get(type)};
  ui.listeners.dragstart({target:{closest:selector=>selector==='[data-org-drag-kind]' ?
    {dataset:{orgDragKind:'run',orgDragId:'runfiles/alpha-one.sh'}} : null},dataTransfer:transfer,preventDefault(){}});
  assert.equal(JSON.parse(values.get('application/vnd.experiment-explorer.item')).groupId,'group-alpha');
  const before=ui.messages.length;
  ui.listeners.drop({target:{closest:selector=>selector==='[data-drop-collection]' ?
    {dataset:{dropCollection:'unfiled'}} : null},dataTransfer:transfer,preventDefault(){}});
  assert.equal(ui.messages.length,before,'moving a run cannot remove an inherited parent assignment');
  assert.match(ui.app.innerHTML,/inherits its experiment.*collections/i);
  assert.match(ui.app.innerHTML,/Move the (?:parent )?experiment to Unfiled/);
  ui.click({run:'runfiles/alpha-one.sh'});
  assert.match(ui.app.innerHTML,/data-detail-section="organization"/);
  assert.match(ui.app.innerHTML,/data-drop-collection="unfiled"/);
  assert.match(ui.app.innerHTML,/data-org-drag-kind="run" data-org-drag-id="runfiles\/alpha-one\.sh"/);
  const fromRunPage=ui.messages.length;
  values.set('application/vnd.experiment-explorer.item',JSON.stringify({root:snapshot.root,kind:'run',id:'runfiles/alpha-one.sh'}));
  ui.listeners.drop({target:{closest:selector=>selector==='[data-drop-collection]' ?
    {dataset:{dropCollection:'unfiled'}} : null},dataTransfer:transfer,preventDefault(){}});
  assert.equal(ui.messages.length,fromRunPage,'run-detail inheritance guard also handles payloads without groupId');
  assert.match(ui.app.innerHTML,/Move the (?:parent )?experiment to Unfiled/);
  ui.click({action:'overview'});
});

check('pending metadata saves disable fields and ignore subsequent edit events',()=>{
  ui.click({editKind:'group',editId:'group-alpha'});
  ui.input('meta-name','Direction sensitivity study',{metaField:'name'});
  ui.click({action:'metadata-save'});
  const request=ui.last('organization'), editor=ui.app.innerHTML.split('aria-label="Edit experiment information"')[1].split('</section>')[0];
  const disabledFieldset=/<fieldset\b[^>]*\bdisabled\b/.test(editor);
  for (const id of ['meta-name','meta-description','meta-tags']) {
    const control=editor.match(new RegExp('<(?:input|textarea)\\b[^>]*\\bid="'+id+'"[^>]*>'))?.[0];
    assert.ok(control,'pending editor still has '+id);
    assert.ok(disabledFieldset || /\bdisabled\b/.test(control),id+' is disabled during persistence');
  }
  ui.input('meta-name','This change must be ignored',{metaField:'name'});
  ui.input('meta-description','This change must also be ignored.',{metaField:'description'});
  ui.input('meta-tags','ignore-me',{metaField:'tags'});
  ui.change('',undefined,{metaCollection:collectionId},false);
  ui.click({descriptionToggle:'group:group-alpha'});
  assert.match(ui.app.innerHTML,/id="meta-name"[^>]*value="Direction sensitivity study"/);
  assert.doesNotMatch(ui.app.innerHTML,/This change must|ignore-me/);
  ui.ack(request);
  assert.equal(ui.organization.groups['group-alpha'].name,'Direction sensitivity study');
  assert.equal(ui.organization.groups['group-alpha'].description,customDescription);
  assert.deepEqual(ui.organization.groups['group-alpha'].tags,['baseline','geometry']);
  assert.deepEqual(ui.organization.groups['group-alpha'].collectionIds,[collectionId]);
});

check('failed metadata storage preserves unsaved text and saved metadata',()=>{
  ui.click({action:'overview'});ui.click({editKind:'group',editId:'group-alpha'});
  const draft='Keep this unsaved behavioral explanation after storage fails.';
  ui.input('meta-description',draft,{metaField:'description'});ui.click({action:'metadata-save'});
  const request=ui.last('organization');
  ui.send({type:'error',root:snapshot.root,requestId:request.requestId,message:'Simulated metadata storage failure'});
  assert.match(ui.app.innerHTML,/id="meta-description"[^>]*>Keep this unsaved behavioral explanation after storage fails\.<\/textarea>/);
  assert.match(ui.app.innerHTML,/Simulated metadata storage failure/);
  assert.equal(ui.organization.groups['group-alpha'].description,customDescription);
  ui.click({action:'metadata-cancel'});
});

check('deleting a collection removes stale draft assignments without losing unsaved text',()=>{
  ui.input('collection-name','Temporary classification');ui.click({action:'collection-create'});
  const create=ui.last('organization');ui.ack(create);
  ui.click({editKind:'group',editId:'group-alpha'});
  ui.change('',undefined,{metaCollection:create.id},true);
  ui.input('meta-name','Direction sensitivity study',{metaField:'name'});
  ui.click({collectionDelete:create.id});ui.ack();
  assert.match(ui.app.innerHTML,/aria-label="Edit experiment information"/);
  assert.doesNotMatch(ui.app.innerHTML,new RegExp('data-meta-collection="'+create.id+'"'));
  ui.click({action:'metadata-save'});
  const request=ui.last('organization');
  assert.deepEqual(request.patch.collectionIds,[collectionId]);
  assert.equal(request.patch.name,'Direction sensitivity study');
  ui.ack(request);
});

check('saved views retain and restore the Unfiled collection filter',()=>{
  ui.change('collection-filter','unfiled');
  assert.ok(!shown('group-alpha'));assert.ok(shown('group-beta'));
  ui.input('saved-view-name','Unclassified experiments');ui.click({action:'save-view'});
  const request=ui.last('organization');
  assert.equal(request.collectionId,'unfiled');
  ui.ack(request);savedViewId=request.id;
  assert.equal(ui.organization.savedViews[0].collectionId,'unfiled');
  ui.change('collection-filter','');
  assert.ok(shown('group-alpha') && shown('group-beta'));
  ui.change('saved-view',savedViewId);
  assert.match(ui.app.innerHTML,/<option value="unfiled" selected>Unfiled/);
  assert.ok(!shown('group-alpha'));assert.ok(shown('group-beta'));
});

check('dragging a card assigns a virtual collection and ignores foreign drag payloads',()=>{
  const values=new Map(), transfer={setData:(type,value)=>values.set(type,value),getData:type=>values.get(type)};
  ui.listeners.dragstart({target:{closest:selector=>selector==='[data-org-drag-kind]' ?
    {dataset:{orgDragKind:'group',orgDragId:'group-beta'}} : null},dataTransfer:transfer,preventDefault(){}});
  const payload=JSON.parse(values.get('application/vnd.experiment-explorer.item'));
  assert.deepEqual(payload,{root:snapshot.root,kind:'group',id:'group-beta',groupId:null});
  let prevented=false;
  const dropTarget={closest:selector=>selector==='[data-drop-collection]' ? {dataset:{dropCollection:collectionId}} : null};
  ui.listeners.dragover({target:dropTarget,dataTransfer:transfer,preventDefault(){prevented=true;}});
  assert.equal(prevented,true);assert.equal(transfer.dropEffect,'move');
  ui.listeners.drop({target:dropTarget,dataTransfer:transfer,preventDefault(){}});
  const request=ui.last('organization');
  assert.equal(request.id,'group-beta');assert.deepEqual(request.patch.collectionIds,[collectionId]);
  ui.ack(request);
  assert.ok(!shown('group-beta'),'assigned experiment disappears from Unfiled');
  ui.change('collection-filter',collectionId);
  assert.ok(shown('group-alpha') && shown('group-beta'));
  const before=ui.messages.length;
  values.set('application/vnd.experiment-explorer.item',JSON.stringify({...payload,root:'/another/repository'}));
  ui.listeners.drop({target:dropTarget,dataTransfer:transfer,preventDefault(){}});
  assert.equal(ui.messages.length,before,'cross-repository drag does not issue a write request');
});

check('comparison selectors show exact launcher choices and keep changed results available',()=>{
  ui.click({group:'group-alpha'});
  assert.match(ui.app.innerHTML,/Compare two parameter variants/);
  assert.match(ui.app.innerHTML,/runfiles\/alpha-one\.sh:8/);
  assert.match(ui.app.innerHTML,/runfiles\/alpha-two\.sh:8/);
  assert.match(ui.app.innerHTML,/Changed field/);assert.match(ui.app.innerHTML,/cpus-per-task/);
  ui.change('','0',{compareSide:'1'});
  assert.match(ui.app.innerHTML,/selected invocations have the same extracted/);
  assert.match(ui.app.innerHTML,/<details class="variant-comparison"[^>]*\bopen\b/,'changing a comparison must not collapse its result');
  ui.change('','1',{compareSide:'1'});
  assert.match(ui.app.innerHTML,/Changed field/);
  const right=ui.app.innerHTML.match(/data-compare-side="1">([\s\S]*?)<\/select>/)[1];
  assert.match(right,/<option value="1" selected>/);
});

check('unresolved paths remain source declarations rather than generated folder shortcuts',()=>{
  ui.click({action:'overview'});ui.click({group:'group-beta'});
  assert.doesNotMatch(ui.app.innerHTML,/data-copy-folder=|class="outputs-open"/);
  assert.match(ui.app.innerHTML,/No existing output folder verified in this scan/);
  assert.match(ui.app.innerHTML,/Missing, unresolved and outside-workspace destinations are omitted/);
});

check('verified output folder paths can be copied and announce host acknowledgment',()=>{
  ui.click({action:'overview'});ui.click({group:'group-alpha'});
  const index=ui.app.innerHTML.match(/data-copy-folder="(\d+)"/)[1];
  ui.click({copyFolder:index});
  const message=ui.last('copyFolder');
  assert.deepEqual(message,{type:'copyFolder',root:snapshot.root,path:'results/alpha/one'});
  assert.match(ui.app.innerHTML,/class="outputs-open"/);
  ui.send({type:'copied',root:snapshot.root,path:message.path});
  assert.equal(ui.element('output-copy-status').textContent,'Path copied.');
});

check('all organization, comparison and output interactions preserve scan facts',()=>{
  assert.equal(JSON.stringify(snapshot),immutable);
  assert.equal(ui.snapshot.traces['scripts/alpha.py'].code.summary.text,'A changed generated summary from the latest source.');
  assert.equal(JSON.stringify(ui.snapshot.runs),JSON.stringify(snapshot.runs));
  assert.equal(JSON.stringify(ui.snapshot.groups),JSON.stringify(snapshot.groups));
  assert.equal(ui.messages.some(message=>['authorPrepare','authorSaveNew','authorApply'].includes(message.type)),false);
});

console.log(checks.length+' organization webview integration checks passed.');
