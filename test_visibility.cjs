'use strict';
const assert = require('assert/strict');
const v = require('./media/visibility.js');
const family = {id:'experiment:family',members:['a.sh','b.sh']};
const a = {id:'a.sh',experiment:family.id}, b = {id:'b.sh',experiment:family.id};
const runs = new Map([[a.id,a],[b.id,b]]);
const tests = [];
function test(name,fn) { tests.push([name,fn]); }

test('default active and malformed persisted values',()=>{
  const state = v.sanitize({groups:{bad:'deleted'},runs:{'a.sh':'active'},filter:'unknown'});
  assert.equal(state.filter,'active');
  assert.equal(v.runStatus(state,a),'active');
  assert.deepEqual(v.memberIds(family,runs,state),['a.sh','b.sh']);
});
test('hidden child remains discoverable under its active family',()=>{
  const state = v.setStatus(v.sanitize(),'run',a.id,'hidden');
  assert.equal(v.ownStatus(state,'group',family.id),'active');
  assert.deepEqual(v.memberIds(family,runs,state),['b.sh']);
  assert.deepEqual(v.memberIds(family,runs,{...state,filter:'hidden'}),['a.sh']);
  assert.deepEqual(v.memberIds(family,runs,{...state,filter:'all'}),['a.sh','b.sh']);
});
test('family mask covers existing and newly discovered members',()=>{
  const state = v.setStatus(v.sanitize(),'group',family.id,'archived');
  assert.equal(v.runStatus(state,a),'archived');
  assert.equal(v.runStatus(state,{id:'new.sh',experiment:family.id}),'archived');
  assert.deepEqual(v.memberIds(family,runs,state),[]);
  assert.deepEqual(v.memberIds(family,runs,{...state,filter:'archived'}),['a.sh','b.sh']);
});
test('restoring family preserves individual preferences',()=>{
  let state = v.setStatus(v.sanitize(),'run',a.id,'hidden');
  state = v.setStatus(state,'run',b.id,'archived');
  state = v.setStatus(state,'group',family.id,'archived');
  assert.equal(v.runStatus(state,a),'archived');
  state = v.setStatus(state,'group',family.id,'active');
  assert.equal(v.runStatus(state,a),'hidden');
  assert.equal(v.runStatus(state,b),'archived');
});
test('one status per item and restore removes its own preference',()=>{
  let state = v.setStatus(v.sanitize(),'run',a.id,'hidden');
  state = v.setStatus(state,'run',a.id,'archived');
  assert.equal(v.runStatus(state,a),'archived');
  state = v.setStatus(state,'run',a.id,'active');
  assert.equal(v.runStatus(state,a),'active');
  assert.ok(!Object.hasOwn(state.runs,a.id));
});
test('save/reload, stale IDs and per-repository storage identity',()=>{
  const state = v.setStatus(v.sanitize(),'run','temporarily-missing.sh','hidden');
  state.filter = 'all';
  const stored = new Map([[v.storageKey('/repo/one'),JSON.parse(JSON.stringify(state))]]);
  assert.notEqual(v.storageKey('/repo/one'),v.storageKey('/repo/two'));
  assert.equal(v.sanitize(stored.get(v.storageKey('/repo/one'))).runs['temporarily-missing.sh'],'hidden');
  assert.equal(v.sanitize(stored.get(v.storageKey('/repo/two'))).filter,'active');
  assert.deepEqual(v.memberIds(family,runs,v.sanitize(state)),['a.sh','b.sh']);
});
test('visibility operations leave extracted models untouched',()=>{
  const source = JSON.stringify({family,runs:[...runs.values()]});
  const state = v.sanitize();
  const copy = v.setStatus(state,'group',family.id,'hidden');
  assert.deepEqual(state,v.sanitize());
  assert.equal(v.runStatus(copy,a),'hidden');
  assert.equal(JSON.stringify({family,runs:[...runs.values()]}),source);
});
test('shared launcher inherits only the experiment being viewed',()=>{
  const first = {id:'script:a',members:['shared.sh']}, second = {id:'script:b',members:['shared.sh']};
  const shared = {id:'shared.sh',experiment:first.id,experiments:[first.id,second.id]};
  const byId = new Map([[shared.id,shared]]);
  const state = v.setStatus(v.sanitize(),'group',first.id,'hidden');
  assert.equal(v.runStatus(state,shared,first.id),'hidden');
  assert.equal(v.runStatus(state,shared,second.id),'active');
  assert.equal(v.runStatus(state,shared),'active');
  assert.equal(v.parentGroupId(state,shared),second.id);
  assert.equal(v.parentGroupId(state,shared,first.id),first.id);
  assert.equal(v.parentGroupId(state,shared,'unrelated'),null);
  assert.deepEqual(v.memberIds(first,byId,state),[]);
  assert.deepEqual(v.memberIds(second,byId,state),[shared.id]);
  assert.deepEqual(v.memberIds(first,byId,{...state,filter:'hidden'}),[shared.id]);
  assert.deepEqual(v.memberIds(second,byId,{...state,filter:'hidden'}),[]);
  assert.equal(v.matches(state,shared,'active'),true);
  assert.equal(v.matches(state,shared,'hidden'),true);
  assert.equal(v.matches(state,shared,'archived'),false);
  assert.equal(v.matches(state,shared,'active','unrelated'),false);
});
test('launcher preference is global while experiment masks remain scoped',()=>{
  const shared = {id:'shared.sh',experiments:['script:a','script:b']};
  let state = v.setStatus(v.sanitize(),'run',shared.id,'hidden');
  state = v.setStatus(state,'group','script:a','archived');
  assert.equal(v.runStatus(state,shared,'script:a'),'archived');
  assert.equal(v.runStatus(state,shared,'script:b'),'hidden');
  state = v.setStatus(state,'run',shared.id,'active');
  assert.equal(v.runStatus(state,shared,'script:a'),'archived');
  assert.equal(v.runStatus(state,shared,'script:b'),'active');
});
test('legacy parent preferences migrate once to only their original launchers',()=>{
  const original = {id:'original.sh',experiments:['script:shared'],legacy_experiment:'legacy:first'};
  const unrelated = {id:'unrelated.sh',experiments:['script:shared'],legacy_experiment:'legacy:other'};
  let old = v.setStatus(v.sanitize(),'group','legacy:first','archived');
  old = v.setStatus(old,'run',original.id,'hidden');
  const originalJSON = JSON.stringify({old,original,unrelated});
  const migration = v.migrate(old,[original,unrelated]);
  assert.equal(migration.changed,true);
  assert.equal(v.runStatus(migration.state,original),'archived');
  assert.equal(v.runStatus(migration.state,unrelated),'active');
  assert.equal(v.ownStatus(migration.state,'group','script:shared'),'active');
  assert.equal(JSON.stringify({old,original,unrelated}),originalJSON);
  const restored = v.setStatus(migration.state,'run',original.id,'active');
  const repeat = v.migrate(JSON.parse(JSON.stringify(restored)),[original,unrelated]);
  assert.equal(repeat.changed,false);
  assert.equal(v.runStatus(repeat.state,original),'active');
});
test('migration retains child preferences under an active legacy parent',()=>{
  const source = {id:'hidden.sh',experiments:['script:new'],legacy_experiment:'legacy:active'};
  const old = v.setStatus(v.sanitize(),'run',source.id,'hidden');
  const migration = v.migrate(old,[source]);
  assert.equal(v.runStatus(migration.state,source),'hidden');
  assert.deepEqual(migration.state.migratedGroups,['legacy:active']);
  assert.equal(v.migrate(migration.state,[source]).changed,false);
});
test('unchanged fallback groups retain parent restore behavior after migration',()=>{
  const unresolved = {id:'unresolved.sh',experiments:['fallback:one'],legacy_experiment:'fallback:one'};
  const hidden = {id:'hidden.sh',experiments:['fallback:one'],legacy_experiment:'fallback:one'};
  let old = v.setStatus(v.sanitize(),'group','fallback:one','archived');
  old = v.setStatus(old,'run',hidden.id,'hidden');
  const migration = v.migrate(old,[unresolved,hidden]);
  assert.equal(v.runStatus(migration.state,unresolved),'archived');
  assert.equal(v.runStatus(migration.state,hidden),'archived');
  assert.equal(Object.hasOwn(migration.state.runs,unresolved.id),false);
  const restored = v.setStatus(migration.state,'group','fallback:one','active');
  assert.equal(v.runStatus(restored,unresolved),'active');
  assert.equal(v.runStatus(restored,hidden),'hidden');
  assert.equal(v.migrate(restored,[unresolved,hidden]).changed,false);
});
test('migration metadata is sanitized and unrelated snapshots do not change it',()=>{
  const state = v.sanitize({migratedGroups:['legacy:a','legacy:a',null,{},'__proto__','x'.repeat(257)]});
  assert.deepEqual(state.migratedGroups,['legacy:a']);
  const migration = v.migrate(state,[{id:'old-model.sh',experiment:'group:a'}]);
  assert.equal(migration.changed,false);
  assert.deepEqual(migration.state,state);
});
test('obsolete experiments default to archive without changing healthy or unknown groups',()=>{
  const obsolete = {...family,obsolete:true};
  const applied = v.applyDefaults(undefined,[obsolete,{id:'healthy',obsolete:false},{id:'unknown'},{id:'truthy',obsolete:'true'}]);
  assert.equal(applied.changed,true);
  assert.deepEqual(applied.state.defaultArchivedGroups,[family.id]);
  assert.equal(v.ownStatus(applied.state,'group',family.id),'archived');
  assert.equal(v.runStatus(applied.state,a),'archived');
  for (const id of ['healthy','unknown','truthy','absent']) assert.equal(v.ownStatus(applied.state,'group',id),'active');
  assert.deepEqual(v.memberIds(family,runs,applied.state),[]);
  assert.deepEqual(v.memberIds(family,runs,{...applied.state,filter:'archived'}),['a.sh','b.sh']);
  assert.deepEqual(v.memberIds(family,runs,{...applied.state,filter:'all'}),['a.sh','b.sh']);
  assert.equal(v.applyDefaults(applied.state,[obsolete]).changed,false);
});
test('manual active hidden and archive preferences override obsolete defaults',()=>{
  const groups = ['restored','hidden','archived'].map(id=>({id,obsolete:true}));
  let state = v.applyDefaults(undefined,groups).state;
  state = v.setStatus(state,'group','restored','active');
  state = v.setStatus(state,'group','hidden','hidden');
  state = v.setStatus(state,'group','archived','archived');
  const applied = v.applyDefaults(state,groups);
  assert.equal(applied.changed,false);
  assert.equal(v.ownStatus(applied.state,'group','restored'),'active');
  assert.equal(v.ownStatus(applied.state,'group','hidden'),'hidden');
  assert.equal(v.ownStatus(applied.state,'group','archived'),'archived');
  assert.equal(applied.state.groups.restored,'active');
});
test('restoring obsolete experiments survives storage migration and future scans',()=>{
  const group = {id:'script:old',obsolete:true};
  const run = {id:'old.sh',experiments:[group.id],legacy_experiment:'legacy:old'};
  let state = v.applyDefaults(undefined,[group]).state;
  state = v.setStatus(state,'group',group.id,'active');
  const saved = JSON.parse(JSON.stringify(state));
  state = v.migrate(saved,[run]).state;
  state = v.applyDefaults(state,[group]).state;
  assert.equal(v.runStatus(state,run),'active');
  assert.equal(state.groups[group.id],'active');
  assert.deepEqual(saved.groups,{[group.id]:'active'});
  assert.deepEqual(v.applyDefaults(state,[group]).state,state);
});
test('source repair clears default archive but keeps explicit archives and hidden preferences',()=>{
  const groups = ['default','manual','hidden'].map(id=>({id,obsolete:true}));
  let state = v.applyDefaults(undefined,groups).state;
  state = v.setStatus(state,'group','manual','archived');
  state = v.setStatus(state,'group','hidden','hidden');
  const repaired = v.applyDefaults(state,groups.map(group=>({...group,obsolete:false})));
  assert.equal(repaired.changed,true);
  assert.deepEqual(repaired.state.defaultArchivedGroups,[]);
  assert.equal(v.ownStatus(repaired.state,'group','default'),'active');
  assert.equal(v.ownStatus(repaired.state,'group','manual'),'archived');
  assert.equal(v.ownStatus(repaired.state,'group','hidden'),'hidden');
  assert.equal(v.applyDefaults(repaired.state,[]).changed,false);
  assert.deepEqual(v.applyDefaults(state,[]).state.defaultArchivedGroups,[]);
});
test('shared launchers remain active through healthy memberships',()=>{
  const obsolete = {id:'script:removed',members:['shared.sh'],obsolete:true};
  const healthy = {id:'script:current',members:['shared.sh']};
  const run = {id:'shared.sh',experiments:[obsolete.id,healthy.id]};
  const byId = new Map([[run.id,run]]);
  const state = v.applyDefaults(undefined,[obsolete,healthy]).state;
  assert.equal(v.runStatus(state,run,obsolete.id),'archived');
  assert.equal(v.runStatus(state,run,healthy.id),'active');
  assert.equal(v.runStatus(state,run),'active');
  assert.equal(v.parentGroupId(state,run),healthy.id);
  assert.deepEqual(v.memberIds(obsolete,byId,state),[]);
  assert.deepEqual(v.memberIds(healthy,byId,state),[run.id]);
  assert.deepEqual(v.memberIds(obsolete,byId,{...state,filter:'archived'}),[run.id]);
  assert.deepEqual(v.memberIds(healthy,byId,{...state,filter:'archived'}),[]);
  assert.equal(v.matches(state,run,'active'),true);
  assert.equal(v.matches(state,run,'archived'),true);
});
test('default application and sanitization are immutable bounded and prototype safe',()=>{
  const ids = ['b','a','a','',null,{},'__proto__','constructor','prototype','x'.repeat(257)];
  const value = JSON.parse('{"groups":{"__proto__":"active","constructor":"hidden","prototype":"archived","healthy":"active"},"runs":{"healthy":"active"}}');
  value.defaultArchivedGroups = ids;
  const groups = ids.map(id=>({id,obsolete:true}));
  groups.push(null,{id:'not-obsolete'});
  const original = JSON.stringify({value,groups});
  const state = v.sanitize(value);
  assert.deepEqual(state.defaultArchivedGroups,['a','b']);
  assert.deepEqual(state.groups,{healthy:'active'});
  assert.deepEqual(state.runs,{});
  assert.equal(v.applyDefaults(value,groups).changed,false);
  assert.equal(JSON.stringify({value,groups}),original);
  assert.deepEqual(v.applyDefaults(state,null).state.defaultArchivedGroups,[]);
  const many = Array.from({length:10020},(_,index)=>({id:`group:${index}`,obsolete:true}));
  assert.equal(v.applyDefaults(undefined,many).state.defaultArchivedGroups.length,10000);
  assert.equal(v.sanitize({defaultArchivedGroups:many.map(group=>group.id)}).defaultArchivedGroups.length,10000);
  for (const id of ['__proto__','constructor','prototype','',null]) assert.throws(()=>v.setStatus(state,'group',id,'active'),/Invalid visibility/);
});
test('long launcher paths retain their existing visibility choices',()=>{
  const id='runfiles/'+('nested-directory/'.repeat(20))+'run.sh';
  assert.ok(id.length>256);
  const hidden=v.setStatus(v.sanitize(),'run',id,'hidden');
  const applied=v.applyDefaults(JSON.parse(JSON.stringify(hidden)),[{id:family.id,obsolete:true}]);
  assert.equal(v.ownStatus(applied.state,'run',id),'hidden');
  assert.equal(v.ownStatus(v.setStatus(applied.state,'run',id,'active'),'run',id),'active');
});

for (const [name,fn] of tests) { fn(); console.log('PASS:',name); }
console.log(`${tests.length} visibility-model checks passed.`);
