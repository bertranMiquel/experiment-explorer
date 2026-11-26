'use strict';
const assert = require('assert/strict');
const o = require('./media/organization.js');
const tests = [];
const test = (name,fn)=>tests.push([name,fn]);
const action = (state,kind,id,patch)=>o.apply(state,{action:'updateItem',kind,id,patch});
const collection = state=>o.apply(state,{action:'createCollection',id:'collection:paper',name:'Paper'});
const saved = {action:'saveView',id:'view:paper',name:'Paper baseline',query:'baseline',collectionId:'collection:paper',tag:'baseline',sortBy:'name',onlyRepresentatives:true,visibilityFilter:'all'};

test('malformed data is bounded and prototype keys cannot enter metadata maps',()=>{
  const state = o.sanitize(JSON.parse('{"groups":{"__proto__":{"name":"polluted"},"constructor":{"name":"bad"},"valid":{"name":"  Friendly  ","description":7,"tags":[" GCN ","gcn",{},"baseline"],"collectionIds":["missing"]}},"collections":[{"id":"__proto__","name":"bad"}],"savedViews":[null]}'));
  assert.equal(state.groups.valid.name,'Friendly');
  assert.equal(state.groups.valid.description,undefined);
  assert.deepEqual(state.groups.valid.tags,['GCN','baseline']);
  assert.deepEqual(state.groups.valid.collectionIds,[]);
  assert.deepEqual(Object.keys(state.groups),['valid']);
  assert.equal({}.polluted,undefined);
  assert.throws(()=>action(state,'group','__proto__',{name:'bad'}));
  assert.deepEqual(o.sanitize(null),o.sanitize());
});
test('description overrides survive regeneration and explicit reset restores inheritance',()=>{
  let state = action(o.sanitize(),'group','g',{name:'Direction study',description:'Measures how edge direction changes learned representations.',tags:['GCN']});
  state = action(state,'run','r',{description:'Train on the reversed graph.',tags:['ablation']});
  assert.equal(o.effective(state,'run','r','g').description,'Train on the reversed graph.');
  assert.equal(o.effective(state,'run','r','g').descriptionEdited,true);
  assert.deepEqual(o.effective(state,'run','r','g').tags,['GCN','ablation']);
  state = action(state,'group','g',{description:'Updated group explanation.'});
  assert.equal(o.effective(state,'run','r','g').description,'Train on the reversed graph.');
  state = action(state,'run','r',{description:null});
  assert.equal(o.effective(state,'run','r','g').description,'Updated group explanation.');
  assert.equal(o.effective(state,'run','r','g').descriptionInherited,true);
  state = action(state,'run','r',{description:''});
  assert.equal(o.effective(state,'run','r','g').description,'');
  assert.equal(o.effective(state,'run','r','g').descriptionEdited,true);
});
test('shared launcher inheritance is scoped to the selected script group',()=>{
  let state = collection(o.sanitize());
  state = action(state,'group','a',{name:'Study A',tags:['A'],collectionIds:['collection:paper']});
  state = action(state,'group','b',{name:'Study B',tags:['B']});
  assert.equal(o.effective(state,'run','r','a').name,'Study A');
  assert.equal(o.effective(state,'run','r','b').name,'Study B');
  assert.deepEqual(o.effective(state,'run','r','b').tags,['B']);
  assert.deepEqual(o.effective(state,'run','r','a').collectionIds,['collection:paper']);
  assert.deepEqual(o.effective(state,'run','r','b').collectionIds,[]);
  assert.deepEqual(o.effective(state,'run','r').collectionIds,[]);
});
test('metadata changes are immutable and do not depend on scanner summaries',()=>{
  const before = collection(o.sanitize()), copy = JSON.stringify(before);
  const next = action(before,'group','g',{name:'Friendly',description:'Operation summary',collectionIds:['collection:paper']});
  assert.equal(JSON.stringify(before),copy);
  assert.equal(o.item(next,'group','g').name,'Friendly');
  assert.deepEqual(o.sanitize(JSON.parse(JSON.stringify(next))),next);
  assert.notEqual(o.storageKey('/repo/one'),o.storageKey('/repo/two'));
});
test('collections can be renamed and deleted without deleting experiments or descriptions',()=>{
  let state = collection(o.sanitize());
  state = action(state,'group','g',{description:'Keep this explanation.',collectionIds:['collection:paper']});
  state = action(state,'run','r',{collectionIds:['collection:paper']});
  state = o.apply(state,saved);
  state = o.apply(state,{action:'renameCollection',id:'collection:paper',name:'Paper submission'});
  assert.equal(state.collections[0].name,'Paper submission');
  state = o.apply(state,{action:'deleteCollection',id:'collection:paper'});
  assert.deepEqual(state.collections,[]);
  assert.deepEqual(state.groups.g.collectionIds,[]);
  assert.deepEqual(state.runs.r.collectionIds,[]);
  assert.equal(state.groups.g.description,'Keep this explanation.');
  assert.equal(state.savedViews[0].collectionId,'');
});
test('saved views retain all filters and update their identity in place',()=>{
  let state = o.apply(collection(o.sanitize()),saved);
  assert.equal(state.savedViews.length,1);
  assert.equal(state.savedViews[0].visibilityFilter,'all');
  state = o.apply(state,{...saved,name:'Updated view',sortBy:'entry'});
  assert.equal(state.savedViews.length,1);
  assert.equal(state.savedViews[0].name,'Updated view');
  assert.equal(state.savedViews[0].sortBy,'entry');
  state = o.apply(state,{...saved,sortBy:'modified'});
  assert.equal(o.sanitize(JSON.parse(JSON.stringify(state))).savedViews[0].sortBy,'modified');
  state = o.apply(state,{action:'deleteView',id:saved.id});
  assert.deepEqual(state.savedViews,[]);
  state = o.apply(state,{...saved,collectionId:'unfiled'});
  assert.equal(state.savedViews[0].collectionId,'unfiled');
  assert.equal(o.sanitize(JSON.parse(JSON.stringify(state))).savedViews[0].collectionId,'unfiled');
  assert.throws(()=>o.apply(state,{action:'createCollection',id:'unfiled',name:'Reserved'}));
});
test('invalid operations are rejected before storage rather than silently coerced',()=>{
  const state = collection(o.sanitize());
  for (const patch of [{name:''},{name:3},{description:{}},{tags:'GCN'},{tags:['']},{collectionIds:['missing']},{path:'run.sh'},{description:'x'.repeat(o.limits.description+1)}]) {
    assert.throws(()=>action(state,'group','g',patch));
  }
  assert.throws(()=>o.apply(state,{action:'bad',id:'g'}));
  assert.throws(()=>o.apply(state,{...saved,onlyRepresentatives:'true'}));
  assert.throws(()=>o.apply(state,{...saved,collectionId:'missing'}));
  assert.throws(()=>o.apply(state,{action:'createCollection',id:'collection:paper',name:'Duplicate'}));
  assert.throws(()=>o.apply(state,{action:'deleteCollection',id:'missing'}));
});
test('loaded metadata limits apply to text, tags, collections and saved views',()=>{
  const state = o.sanitize({collections:Array.from({length:250},(_,i)=>({id:'c:'+i,name:'n'.repeat(200)})),
    groups:{g:{name:'n'.repeat(500),description:'x'.repeat(10000),tags:Array.from({length:80},(_,i)=>'tag'+i+'a'.repeat(80))}},
    savedViews:Array.from({length:150},(_,i)=>({...saved,id:'v:'+i,name:'View '+i}))});
  assert.equal(state.collections.length,o.limits.collections);
  assert.equal(state.collections[0].name.length,o.limits.name);
  assert.equal(state.groups.g.name.length,o.limits.name);
  assert.equal(state.groups.g.description.length,o.limits.description);
  assert.equal(state.groups.g.tags.length,o.limits.tags);
  assert.ok(state.groups.g.tags.every(value=>value.length <= o.limits.tag));
  assert.equal(state.savedViews.length,o.limits.savedViews);
});
test('hitting the metadata item limit rejects the edit without evicting existing notes',()=>{
  const state = o.sanitize({runs:Object.fromEntries(Array.from({length:o.limits.items},(_,i)=>['run:'+i,{description:'Keep this note.'}]))});
  assert.equal(Object.keys(state.runs).length,o.limits.items);
  assert.throws(()=>action(state,'group','new',{description:'New summary.'}),/storage limit/);
  assert.equal(state.runs['run:9999'].description,'Keep this note.');
});
for (const [name,fn] of tests) { fn(); console.log('PASS:',name); }
console.log(`${tests.length} organization-model checks passed.`);
