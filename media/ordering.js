// Shared ordering for scanned experiments. Sorting never changes scan or user metadata.
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ExperimentOrdering = factory();
})(globalThis, function () {
  'use strict';
  const options = Object.freeze([
    {value:'name', label:'Name (A–Z)'},
    {value:'entry', label:'Python script'},
    {value:'folder', label:'Source folder'},
    {value:'size', label:'Most invocations'},
    {value:'modified', label:'Last modified (newest)'}
  ].map(Object.freeze));
  const collator = new Intl.Collator('en', {numeric:true, sensitivity:'base'});
  const text = value => typeof value === 'string' ? value : '';
  const list = value => Array.isArray(value) ? value : [];
  const compare = (left, right) => collator.compare(left, right);
  const exact = (left, right) => left < right ? -1 : left > right ? 1 : 0;
  const own = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);

  function normalize(value) {
    return options.some(option => option.value === value) ? value : 'entry';
  }
  function ownName(organization, kind, id) {
    const entries = organization?.[kind];
    return own(entries, id) ? text(entries[id]?.name).trim() : '';
  }
  function entry(command) {
    return text(command?.canonical_entry_path) || text(command?.entry_source?.path) || text(command?.entry);
  }
  function basename(path) {
    return text(path).split('/').filter(Boolean).pop() || '';
  }
  function dirname(path) {
    const value = text(path).replace(/\/+$/, ''), slash = value.lastIndexOf('/');
    return slash < 0 ? '.' : slash === 0 ? '/' : value.slice(0, slash);
  }
  function groupFolder(group) {
    const folders = list(group?.folders).filter(value => typeof value === 'string' && value);
    return folders.length ? folders.reduce((first, next) => compare(first, next) <= 0 ? first : next) : text(group?.folder);
  }
  function groupKeys(group, organization) {
    const id = text(group?.id), source = text(group?.entry_path) || entry(list(group?.stages)[0]);
    return {name:ownName(organization, 'groups', id) || text(group?.label),
      entry:source, folder:groupFolder(group), path:source || text(group?.path), id,
      size:Number.isFinite(group?.command_count) ? Math.max(0, group.command_count) : 0,
      modified:Number.isFinite(group?.modified) ? group.modified : null};
  }
  function runKeys(run, organization) {
    const id = text(run?.id), path = text(run?.path), job = run?.job?.['job-name'];
    return {name:ownName(organization, 'runs', id) || text(job?.value) || text(job) || basename(path),
      entry:entry(list(run?.commands)[0]), folder:dirname(path), path, id,
      size:list(run?.commands).length,
      modified:Number.isFinite(run?.modified) ? run.modified : null};
  }
  function sorted(items, organization, sortBy, keysFor) {
    const mode = normalize(sortBy);
    // Decorate once so comparator work stays small for bounded, large snapshots.
    return list(items).map((item, index) => ({item, index, keys:keysFor(item, organization)}))
      .sort((left, right) => {
        const a = left.keys, b = right.keys;
        let primary;
        if (mode === 'modified') {
          // Unknown dates follow all finite timestamps, including zero and dates before 1970.
          primary = a.modified === b.modified ? 0 : a.modified === null ? 1 :
            b.modified === null || a.modified > b.modified ? -1 : 1;
        } else primary = mode === 'size' ? b.size - a.size : compare(a[mode], b[mode]);
        return primary || compare(a.name, b.name) || compare(a.path, b.path) || compare(a.id, b.id) ||
          exact(a.id, b.id) || exact(a.path, b.path) || exact(a.name, b.name) || left.index - right.index;
      }).map(value => value.item);
  }
  function groups(items, organization, sortBy) {
    return sorted(items, organization, sortBy, groupKeys);
  }
  function runs(items, organization, sortBy) {
    return sorted(items, organization, sortBy, runKeys);
  }
  function collections(items) {
    return list(items).map((item, index) => ({item, index}))
      .sort((left, right) => {
        const a = left.item, b = right.item;
        const unfiled = Number(a?.id === '') - Number(b?.id === '');
        return unfiled || compare(text(a?.name), text(b?.name)) || compare(text(a?.id), text(b?.id)) ||
          exact(text(a?.id), text(b?.id)) || exact(text(a?.name), text(b?.name)) || left.index - right.index;
      }).map(value => value.item);
  }
  return {options, normalize, groups, runs, collections};
});
