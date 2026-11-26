// Shared repository-scoped user metadata. This model never changes scanned code.
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ExperimentOrganization = factory();
})(globalThis, function () {
  'use strict';
  const limits = Object.freeze({items:10000, collections:200, savedViews:100, name:120, description:4000, tags:32, tag:48, id:256, text:2000000});
  const sorts = ['folder','entry','size','name','modified'];
  const own = (value,key) => Object.prototype.hasOwnProperty.call(value || {},key);
  const record = value => value && typeof value === 'object' && !Array.isArray(value);
  const safeId = value => typeof value === 'string' && value.length > 0 && value.length <= limits.id &&
    !['__proto__','prototype','constructor'].includes(value) && !/[\u0000-\u001f\u007f]/.test(value);
  const text = (value,maximum) => typeof value === 'string' ? value.replace(/\u0000/g,'').slice(0,maximum) : undefined;
  function unique(values,maximum,normalize = value=>value) {
    const seen = new Set(), result = [];
    for (const value of values || []) {
      const key = normalize(value);
      if (!seen.has(key)) { seen.add(key); result.push(value); }
      if (result.length >= maximum) break;
    }
    return result;
  }
  function tags(value) {
    return unique(Array.isArray(value) ? value.filter(value=>typeof value === 'string').map(value=>text(value,limits.tag).trim()).filter(Boolean) : [],limits.tags,value=>value.toLocaleLowerCase());
  }
  function metadata(value,collectionIds,allowPinned = false) {
    const result = {tags:tags(value?.tags),collectionIds:unique(Array.isArray(value?.collectionIds) ? value.collectionIds.filter(id=>safeId(id) && collectionIds.has(id)) : [],limits.collections)};
    const name = text(value?.name,limits.name)?.trim();
    if (name) result.name = name;
    const description = text(value?.description,limits.description);
    if (description !== undefined) result.description = description;
    if (allowPinned && value?.pinned === true) result.pinned = true;
    return result;
  }
  function view(value,collectionIds) {
    if (!record(value) || !safeId(value.id)) return null;
    const name = text(value.name,limits.name)?.trim();
    if (!name) return null;
    return {id:value.id,name,query:text(value.query,512) || '',
      collectionId:value.collectionId === 'unfiled' || collectionIds.has(value.collectionId) ? value.collectionId : '',
      tag:text(value.tag,limits.tag)?.trim() || '',
      sortBy:sorts.includes(value.sortBy) ? value.sortBy : 'entry',
      onlyRepresentatives:value.onlyRepresentatives === true,
      visibilityFilter:['active','hidden','archived','all'].includes(value.visibilityFilter) ? value.visibilityFilter : 'active'};
  }
  function sanitize(value) {
    const result = {version:1,groups:{},runs:{},collections:[],savedViews:[]};
    if (!record(value)) return result;
    const collectionIds = new Set();
    for (const collection of Array.isArray(value.collections) ? value.collections : []) {
      if (!record(collection) || !safeId(collection.id) || collection.id === 'unfiled' || collectionIds.has(collection.id)) continue;
      const name = text(collection.name,limits.name)?.trim();
      if (!name) continue;
      result.collections.push({id:collection.id,name}); collectionIds.add(collection.id);
      if (result.collections.length >= limits.collections) break;
    }
    let remaining = limits.text, count = 0;
    for (const kind of ['groups','runs']) {
      if (!record(value[kind])) continue;
      for (const [id,entry] of Object.entries(value[kind])) {
        if (!safeId(id) || !record(entry) || count >= limits.items) continue;
        const next = metadata(entry,collectionIds,kind === 'groups'), size = JSON.stringify(next).length + id.length;
        if (size > remaining) continue;
        result[kind][id] = next; remaining -= size; count++;
      }
    }
    const seen = new Set();
    for (const candidate of Array.isArray(value.savedViews) ? value.savedViews : []) {
      const next = view(candidate,collectionIds);
      if (!next || seen.has(next.id)) continue;
      result.savedViews.push(next); seen.add(next.id);
      if (result.savedViews.length >= limits.savedViews) break;
    }
    return result;
  }
  function item(state,kind,id) {
    const key = kind === 'group' ? 'groups' : kind === 'run' ? 'runs' : null;
    return key && safeId(id) && own(state?.[key],id) ? state[key][id] : {tags:[],collectionIds:[]};
  }
  function effective(state,kind,id,groupId) {
    const inherited = kind === 'run' && safeId(groupId) ? item(state,'group',groupId) : {tags:[],collectionIds:[]};
    const ownItem = item(state,kind,id);
    const result = {...inherited,...ownItem,
      tags:unique([...(inherited.tags || []),...(ownItem.tags || [])],limits.tags,value=>value.toLocaleLowerCase()),
      collectionIds:unique([...(inherited.collectionIds || []),...(ownItem.collectionIds || [])],limits.collections),
      nameEdited:own(ownItem,'name'),descriptionEdited:own(ownItem,'description'),
      descriptionInherited:!own(ownItem,'description') && own(inherited,'description')};
    if (kind !== 'group') delete result.pinned;
    return result;
  }
  function requireId(value) { if (!safeId(value)) throw new Error('Invalid organization item ID'); }
  function requireName(value) {
    if (typeof value !== 'string' || !value.trim() || value.length > limits.name || /\u0000/.test(value)) throw new Error(`Name must contain 1–${limits.name} characters`);
    return value.trim();
  }
  function apply(state,operation) {
    if (!record(operation) || typeof operation.action !== 'string') throw new Error('Invalid organization operation');
    const next = sanitize(state), collectionIds = new Set(next.collections.map(value=>value.id));
    requireId(operation.id);
    if (operation.action === 'updateItem') {
      if (!['group','run'].includes(operation.kind) || !record(operation.patch)) throw new Error('Invalid item metadata');
      const key = operation.kind === 'group' ? 'groups' : 'runs', entry = {...item(next,operation.kind,operation.id)};
      for (const [field,value] of Object.entries(operation.patch)) {
        if (!['name','description','tags','collectionIds','pinned'].includes(field)) throw new Error('Unknown metadata field');
        if (field === 'pinned') {
          if (operation.kind !== 'group' || typeof value !== 'boolean') throw new Error('Only experiments can be pinned with a boolean value');
          if (value) entry.pinned = true; else delete entry.pinned;
        }
        if (field === 'name') { if (value === null) delete entry.name; else entry.name = requireName(value); }
        if (field === 'description') {
          if (value === null) delete entry.description;
          else if (typeof value !== 'string' || value.length > limits.description || /\u0000/.test(value)) throw new Error(`Description must contain at most ${limits.description} characters`);
          else entry.description = value;
        }
        if (field === 'tags') {
          if (!Array.isArray(value) || value.length > limits.tags || value.some(tag=>typeof tag !== 'string' || !tag.trim() || tag.length > limits.tag || /\u0000/.test(tag))) throw new Error('Invalid tags');
          entry.tags = tags(value);
        }
        if (field === 'collectionIds') {
          if (!Array.isArray(value) || value.length > limits.collections || value.some(id=>!safeId(id) || !collectionIds.has(id))) throw new Error('Unknown collection');
          entry.collectionIds = unique(value,limits.collections);
        }
      }
      next[key][operation.id] = entry;
    } else if (operation.action === 'createCollection') {
      if (operation.id === 'unfiled' || collectionIds.has(operation.id) || next.collections.length >= limits.collections) throw new Error('Collection ID is reserved, already exists, or collection limit reached');
      next.collections.push({id:operation.id,name:requireName(operation.name)});
    } else if (operation.action === 'renameCollection') {
      const collection = next.collections.find(value=>value.id === operation.id);
      if (!collection) throw new Error('Unknown collection');
      collection.name = requireName(operation.name);
    } else if (operation.action === 'deleteCollection') {
      if (!collectionIds.has(operation.id)) throw new Error('Unknown collection');
      next.collections = next.collections.filter(value=>value.id !== operation.id);
      for (const key of ['groups','runs']) for (const entry of Object.values(next[key])) entry.collectionIds = entry.collectionIds.filter(id=>id !== operation.id);
      for (const saved of next.savedViews) if (saved.collectionId === operation.id) saved.collectionId = '';
    } else if (operation.action === 'saveView') {
      requireName(operation.name);
      if (typeof operation.query !== 'string' || operation.query.length > 512 || typeof operation.tag !== 'string' || operation.tag.length > limits.tag ||
          typeof operation.collectionId !== 'string' || (operation.collectionId && operation.collectionId !== 'unfiled' && !collectionIds.has(operation.collectionId)) ||
          !sorts.includes(operation.sortBy) || typeof operation.onlyRepresentatives !== 'boolean' ||
          !['active','hidden','archived','all'].includes(operation.visibilityFilter)) throw new Error('Invalid saved view');
      const index = next.savedViews.findIndex(value=>value.id === operation.id), entry = view(operation,collectionIds);
      if (index < 0 && next.savedViews.length >= limits.savedViews) throw new Error('Saved view limit reached');
      if (index < 0) next.savedViews.push(entry); else next.savedViews[index] = entry;
    } else if (operation.action === 'deleteView') {
      if (!next.savedViews.some(value=>value.id === operation.id)) throw new Error('Unknown saved view');
      next.savedViews = next.savedViews.filter(value=>value.id !== operation.id);
    } else throw new Error('Unknown organization operation');
    const clean = sanitize(next);
    if (['groups','runs'].some(key=>Object.keys(clean[key]).length !== Object.keys(next[key]).length)) throw new Error('Organization metadata storage limit reached');
    return clean;
  }
  const storageKey = root => 'experimentExplorer.organization.v1:' + root;
  return {limits,sorts,safeId,sanitize,item,effective,apply,storageKey};
});
