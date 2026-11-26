'use strict';
const assert = require('assert/strict');
const o = require('./media/organization.js');
const tests = [];
const test = (name,fn)=>tests.push([name,fn]);
const edit = (state,kind,id,patch)=>o.apply(state,{action:'updateItem',kind,id,patch});

test('pinning is opt-in and keeps legacy metadata defaults unchanged',()=>{
  assert.deepEqual(o.item(o.sanitize(),'group','g'),{tags:[],collectionIds:[]});
  const state = edit(o.sanitize(),'group','g',{pinned:true});
  assert.equal(o.item(state,'group','g').pinned,true);
  assert.equal(o.effective(state,'group','g').pinned,true);
  assert.equal(state.version,1);
});
test('pin metadata survives serialization and equivalent experiment IDs after a rescan',()=>{
  const state = edit(o.sanitize(),'group','entry:src.train',{pinned:true,name:'Train models'});
  const restored = o.sanitize(JSON.parse(JSON.stringify(state)));
  const rescannedGroup = {id:'entry:src.train',name:'Scanner summary',run_ids:['new-run']};
  assert.equal(o.item(restored,'group',rescannedGroup.id).pinned,true);
  assert.equal(o.item(restored,'group',rescannedGroup.id).name,'Train models');
  assert.equal(o.item(restored,'group','entry:src.other').pinned,undefined);
});
test('only literal true from stored group metadata restores a pin',()=>{
  const values = [true,false,'true',1,null,[],{},undefined];
  const state = o.sanitize({groups:Object.fromEntries(values.map((pinned,i)=>['g'+i,{pinned}]))});
  assert.equal(state.groups.g0.pinned,true);
  for (let i=1;i<values.length;i++) assert.equal(Object.hasOwn(state.groups['g'+i],'pinned'),false);
});
test('pin toggles preserve descriptions, names, tags, collections, and saved views',()=>{
  let state = o.apply(o.sanitize(),{action:'createCollection',id:'paper',name:'Paper'});
  state = edit(state,'group','g',{name:'Study',description:'Evaluate reversal.',tags:['paper'],collectionIds:['paper']});
  state = o.apply(state,{action:'saveView',id:'view',name:'Paper view',query:'reversal',collectionId:'paper',tag:'paper',sortBy:'modified',onlyRepresentatives:false,visibilityFilter:'active'});
  const before = JSON.parse(JSON.stringify(state));
  state = edit(state,'group','g',{pinned:true});
  assert.deepEqual(state,{...before,groups:{g:{...before.groups.g,pinned:true}}});
  state = edit(state,'group','g',{description:'Compare reversal accuracy.'});
  assert.equal(state.groups.g.pinned,true);
  state = edit(state,'group','g',{pinned:false});
  assert.equal(Object.hasOwn(state.groups.g,'pinned'),false);
  assert.deepEqual(state.groups.g,{...before.groups.g,description:'Compare reversal accuracy.'});
  assert.deepEqual(state.savedViews,before.savedViews);
});
test('unpin removes the stored flag instead of storing false',()=>{
  const pinned = edit(o.sanitize(),'group','g',{pinned:true});
  const unpinned = edit(pinned,'group','g',{pinned:false});
  assert.deepEqual(unpinned.groups.g,{tags:[],collectionIds:[]});
  assert.deepEqual(o.sanitize(unpinned),unpinned);
});
test('pins belong to experiments and never inherit onto launcher variants',()=>{
  let state = edit(o.sanitize(),'group','g',{pinned:true,tags:['shared'],description:'Shared summary.'});
  state = edit(state,'run','r',{name:'Dataset A'});
  const run = o.effective(state,'run','r','g');
  assert.equal(Object.hasOwn(run,'pinned'),false);
  assert.deepEqual(run.tags,['shared']);
  assert.equal(run.description,'Shared summary.');
  assert.equal(o.effective(state,'group','g').pinned,true);
  const loaded = o.sanitize({groups:{g:{pinned:true}},runs:{r:{pinned:true}}});
  assert.equal(Object.hasOwn(loaded.runs.r,'pinned'),false);
  assert.equal(Object.hasOwn(o.effective({groups:{g:{pinned:true}},runs:{r:{pinned:true}}},'run','r','g'),'pinned'),false);
});
test('invalid pin writes and launcher pins are rejected without changing state',()=>{
  const state = edit(o.sanitize(),'group','g',{pinned:true,name:'Keep'}), before = JSON.stringify(state);
  for (const pinned of [undefined,null,0,1,'true',[],{}]) assert.throws(()=>edit(state,'group','g',{pinned}));
  for (const pinned of [true,false]) assert.throws(()=>edit(state,'run','r',{pinned}));
  assert.throws(()=>edit(state,'group','g',{name:'Changed',pinned:'true'}));
  assert.equal(JSON.stringify(state),before);
});
test('pin edits do not mutate their input state or patch',()=>{
  const state = edit(o.sanitize(),'group','g',{tags:['baseline']});
  const patch = {pinned:true}, before = JSON.stringify(state);
  const next = edit(state,'group','g',patch);
  assert.equal(JSON.stringify(state),before);
  assert.deepEqual(patch,{pinned:true});
  assert.notEqual(next,state);
  assert.notEqual(next.groups.g,state.groups.g);
});
test('pin state remains isolated by experiment and repository storage key',()=>{
  let state = edit(o.sanitize(),'group','a',{pinned:true});
  state = edit(state,'group','b',{pinned:true});
  state = edit(state,'group','a',{pinned:false});
  assert.equal(o.item(state,'group','a').pinned,undefined);
  assert.equal(o.item(state,'group','b').pinned,true);
  assert.notEqual(o.storageKey('/repo/a'),o.storageKey('/repo/b'));
});
test('deleting a collection preserves its experiments and pins',()=>{
  let state = o.apply(o.sanitize(),{action:'createCollection',id:'paper',name:'Paper'});
  state = edit(state,'group','g',{pinned:true,description:'Keep',collectionIds:['paper']});
  state = o.apply(state,{action:'deleteCollection',id:'paper'});
  assert.equal(state.groups.g.pinned,true);
  assert.equal(state.groups.g.description,'Keep');
  assert.deepEqual(state.groups.g.collectionIds,[]);
});

for (const [name,fn] of tests) { fn(); console.log('PASS:',name); }
console.log(`${tests.length} experiment pin model checks passed.`);
