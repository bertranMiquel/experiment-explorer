// Shared by the extension host and webview. Visibility never mutates scanned data.
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ExperimentVisibility = factory();
})(globalThis, function () {
  'use strict';
  const statuses = ['active', 'hidden', 'archived'];
  const filters = [...statuses, 'all'];
  const maxIds = 10000;
  const own = (object, key) => Object.prototype.hasOwnProperty.call(object || {}, key);
  const safePreferenceId = id => typeof id === 'string' && id.length > 0 && !['__proto__','constructor','prototype'].includes(id);
  const safeId = id => safePreferenceId(id) && id.length <= 256;
  const idList = value => Array.isArray(value) ? [...new Set(value.filter(safeId))].slice(0,maxIds) : [];
  function sanitize(value) {
    const result = { groups: {}, runs: {}, filter: filters.includes(value?.filter) ? value.filter : 'active', migratedGroups: [], defaultArchivedGroups: [] };
    for (const kind of ['groups', 'runs']) {
      const map = value?.[kind];
      if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
      let count = 0;
      for (const [id,status] of Object.entries(map)) {
        if (safePreferenceId(id) && (status === 'hidden' || status === 'archived' || (kind === 'groups' && status === 'active'))) {
          result[kind][id] = status;
          if (++count >= maxIds) break;
        }
      }
    }
    result.migratedGroups = idList(value?.migratedGroups);
    result.defaultArchivedGroups = idList(value?.defaultArchivedGroups).sort();
    return result;
  }
  function ownStatus(state, kind, id) {
    const map = state[kind === 'group' ? 'groups' : 'runs'];
    if (own(map,id)) return map[id];
    return kind === 'group' && state.defaultArchivedGroups?.includes(id) ? 'archived' : 'active';
  }
  function memberships(run) {
    const ids = Array.isArray(run.experiments) ? run.experiments : [run.experiment];
    return [...new Set(ids.filter(id=>typeof id === 'string' && id.length))];
  }
  function parentGroupId(state, run, groupId) {
    const ids = memberships(run);
    if (groupId !== undefined && groupId !== null) return ids.includes(groupId) ? groupId : null;
    return ids.find(id=>ownStatus(state,'group',id) === 'active') || ids[0] || null;
  }
  function parentStatus(state, run, groupId) { return ownStatus(state,'group',parentGroupId(state,run,groupId)); }
  function runStatus(state, run, groupId) {
    const parent = parentStatus(state,run,groupId);
    return parent === 'active' ? ownStatus(state,'run',run.id) : parent;
  }
  function matches(state, run, filter = state.filter, groupId) {
    if (filter === 'all') return true;
    if (groupId !== undefined && groupId !== null) return memberships(run).includes(groupId) && runStatus(state,run,groupId) === filter;
    const ids = memberships(run);
    return ids.length ? ids.some(id=>runStatus(state,run,id) === filter) : runStatus(state,run) === filter;
  }
  function memberIds(group, runsById, state) {
    return group.members.filter(id => runsById.has(id) && matches(state,runsById.get(id),state.filter,group.id));
  }
  function setStatus(state, kind, id, status) {
    if (!['group','run'].includes(kind) || !safePreferenceId(id) || !statuses.includes(status)) throw new Error('Invalid visibility preference');
    const next = sanitize(state), map = next[kind === 'group' ? 'groups' : 'runs'];
    // Group restoration is an explicit choice, including for obsolete groups.
    // Child restoration still removes its preference so it inherits its parent.
    if (status === 'active' && kind === 'run') delete map[id];
    else Object.defineProperty(map,id,{value:status,enumerable:true,configurable:true,writable:true});
    return next;
  }
  function applyDefaults(value, groups) {
    const state = sanitize(value);
    const next = idList(Array.isArray(groups) ? groups.filter(group=>group?.obsolete === true).map(group=>group.id) : []).sort();
    const changed = state.defaultArchivedGroups.length !== next.length || state.defaultArchivedGroups.some((id,index)=>id !== next[index]);
    state.defaultArchivedGroups = next;
    return {state,changed};
  }
  function migrate(value, runs) {
    const state = sanitize(value), migrated = new Set(state.migratedGroups);
    const pending = new Map();
    for (const run of runs) {
      const id = run.legacy_experiment;
      if (!safeId(id) || migrated.has(id)) continue;
      if (!pending.has(id)) pending.set(id,[]);
      pending.get(id).push(run);
    }
    let changed = false;
    for (const [id,members] of pending) {
      if (migrated.size >= maxIds) break;
      const status = ownStatus(state,'group',id);
      if (status !== 'active') {
        for (const run of members) {
          // Unresolved launcher groups keep their old identity and existing
          // parent mask; converting it would create a new child preference.
          if (!memberships(run).includes(id)) Object.defineProperty(state.runs,run.id,{value:status,enumerable:true,configurable:true,writable:true});
        }
      }
      migrated.add(id);
      changed = true;
    }
    state.migratedGroups = [...migrated];
    return {state,changed};
  }
  const storageKey = root => 'experimentExplorer.visibility.v1:' + root;
  return { statuses, filters, sanitize, ownStatus, memberships, parentGroupId, parentStatus, runStatus, matches, memberIds, setStatus, migrate, applyDefaults, storageKey };
});
