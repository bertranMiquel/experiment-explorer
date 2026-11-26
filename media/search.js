// Pure cached text search over a bounded scan. No code or regular expressions
// supplied by the user are evaluated, and visibility remains a caller concern.
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./organization.js'), require('./descriptions.js'));
  } else root.ExperimentSearch = factory(root.ExperimentOrganization, root.ExperimentDescriptions);
})(globalThis, function (organizationModel, descriptions) {
  'use strict';
  const list = value => Array.isArray(value) ? value : [];
  const text = value => typeof value === 'string' ? value : '';
  const idFor = value => text(value?.id) || text(value?.path);

  function normalize(query) {
    return text(query).replace(/\s+/g, ' ').trim().slice(0, 512).trimEnd();
  }

  // Only explicitly selected scan fields are traversed. The scanner already
  // bounds their size; a depth and cycle guard also tolerate incomplete fixtures.
  function searchable(values) {
    const result = [], seen = new Set();
    function add(value, depth) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        result.push(String(value));
      } else if (value && typeof value === 'object' && depth < 6 && !seen.has(value)) {
        seen.add(value);
        if (Array.isArray(value)) for (const item of value) add(item, depth + 1);
        else for (const [key, item] of Object.entries(value)) { result.push(key); add(item, depth + 1); }
      }
    }
    for (const value of values) add(value, 0);
    return result.join(' ').toLowerCase();
  }

  function createIndex(snapshot, organization) {
    const state = organizationModel.sanitize(organization);
    const collections = new Map(state.collections.map(collection => [collection.id, collection.name]));
    const runs = list(snapshot?.runs), groups = list(snapshot?.groups);
    const runsById = new Map(runs.filter(run => idFor(run)).map(run => [idFor(run), run]));
    const groupsById = new Map(groups.filter(group => idFor(group)).map(group => [idFor(group), group]));
    const groupText = new Map(), runText = new Map(), contextualText = new Map();
    const groupMembers = new Map();
    const metadataText = metadata => [metadata.name, metadata.description, metadata.tags,
      metadata.collectionIds.map(id => collections.get(id))];

    for (const group of groups) {
      groupText.set(group, searchable([
        group.label, group.entry_path, group.folder, group.folders,
        ...list(group.stages).map(stage => [stage?.entry, stage?.entry_source?.path,
          stage?.declared_entry_path, stage?.canonical_entry_path]),
        descriptions.forGroup(snapshot, group).text,
        ...metadataText(organizationModel.effective(state, 'group', idFor(group)))
      ]));
      // Preserve scan order, omit missing references and avoid duplicate rows.
      groupMembers.set(group, [...new Set(list(group.members))].filter(id => runsById.has(id)));
    }

    for (const run of runs) {
      runText.set(run, searchable([
        run.path, run.job?.['job-name']?.value ?? run.job?.['job-name'],
        descriptions.forRun(snapshot, run).text,
        ...list(run.commands).map(command => [command?.entry, command?.entry_source?.path,
          command?.declared_entry_path, command?.canonical_entry_path, command?.raw,
          command?.datasets, command?.arguments,
          ...list(command?.argument_items).map(argument => [argument?.name, argument?.values]), command?.positionals,
          command?.outputs, command?.output]),
        ...list(run.result_folders).map(folder => [folder?.path, folder?.display,
          ...list(folder?.declarations).map(declaration => declaration?.value)]),
        ...list(run.outputs).map(output => [output?.value, output?.path, output?.display]),
        ...metadataText(organizationModel.effective(state, 'run', idFor(run)))
      ]));
    }

    for (const group of groups) {
      const texts = new Map();
      for (const id of groupMembers.get(group)) {
        const run = runsById.get(id);
        texts.set(run, [groupText.get(group), runText.get(run),
          searchable(metadataText(organizationModel.effective(state, 'run', id, idFor(group))))].join(' '));
      }
      contextualText.set(group, texts);
    }

    const resolveGroup = group => typeof group === 'string' ? groupsById.get(group) :
      groupText.has(group) ? group : groupsById.get(idFor(group));
    const resolveRun = run => typeof run === 'string' ? runsById.get(run) :
      runText.has(run) ? run : runsById.get(idFor(run));
    const termsFor = query => normalize(query).toLowerCase().split(' ').filter(Boolean);
    const matches = (value, terms) => terms.every(term => (value || '').includes(term));

    function matchesRun(run, group, query) {
      const resolvedRun = resolveRun(run), resolvedGroup = resolveGroup(group);
      if (!resolvedRun || (group !== null && group !== undefined && !resolvedGroup)) return false;
      const value = resolvedGroup ? contextualText.get(resolvedGroup)?.get(resolvedRun) : runText.get(resolvedRun);
      return value !== undefined && matches(value, termsFor(query));
    }
    function members(group, query) {
      const resolvedGroup = resolveGroup(group);
      if (!resolvedGroup) return [];
      const terms = termsFor(query), ids = groupMembers.get(resolvedGroup);
      if (matches(groupText.get(resolvedGroup), terms)) return ids.slice();
      return ids.filter(id => matches(contextualText.get(resolvedGroup).get(runsById.get(id)), terms));
    }
    function matchesGroup(group, query) {
      const resolvedGroup = resolveGroup(group);
      return Boolean(resolvedGroup && (matches(groupText.get(resolvedGroup), termsFor(query)) || members(resolvedGroup, query).length));
    }
    return {members, matchesRun, matchesGroup};
  }
  return {normalize, createIndex};
});
