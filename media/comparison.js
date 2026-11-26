(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./workflow.js'));
  else root.ExperimentComparison = factory(root.ExperimentWorkflow);
})(globalThis, function (workflow) {
  'use strict';
  const list = value => Array.isArray(value) ? value : [];
  const same = (left,right) => JSON.stringify(left) === JSON.stringify(right);
  function argumentsFor(command) {
    const values = new Map();
    if (list(command.argument_items).length) {
      for (const item of command.argument_items) values.set(item.id || item.name, {name:item.name, values:list(item.values).slice()});
    } else {
      for (const [name,value] of Object.entries(command.arguments || {})) values.set(name,{name,values:list(value).slice()});
    }
    return values;
  }
  function compare(leftRun,leftIndex,rightRun,rightIndex) {
    const left=leftRun?.commands?.[leftIndex], right=rightRun?.commands?.[rightIndex];
    if (!left || !right) return {valid:false,arguments:[],resources:[],paths:[],warnings:['Choose two indexed source invocations.']};
    const a=argumentsFor(left), b=argumentsFor(right), argumentRows=[];
    const ids=[...new Set([...a.keys(),...b.keys()])];
    for (const id of ids.slice(0,300)) {
      const l=a.get(id),r=b.get(id);
      if (!same(l?.values ?? null,r?.values ?? null)) argumentRows.push({field:'--'+(l?.name || r?.name || id),left:l?.values ?? null,right:r?.values ?? null});
    }
    if (!same(left.positionals || [],right.positionals || [])) argumentRows.push({field:'Positional arguments',left:list(left.positionals),right:list(right.positionals)});
    const aOrder=list(left.argument_items).map(item=>item.id || item.name), bOrder=list(right.argument_items).map(item=>item.id || item.name);
    if (aOrder.length && bOrder.length && !same(aOrder,bOrder)) argumentRows.push({field:'Option order',left:aOrder,right:bOrder});
    const resources=[];
    for (const key of [...new Set([...Object.keys(leftRun.job || {}),...Object.keys(rightRun.job || {})])].slice(0,100)) {
      const l=leftRun.job?.[key]?.value ?? null,r=rightRun.job?.[key]?.value ?? null;
      if (!same(l,r)) resources.push({field:key,left:l,right:r});
    }
    const paths=[];
    for (const field of ['interpreter','cwd']) if (!same(left[field] ?? null,right[field] ?? null)) paths.push({field:field==='cwd'?'Working directory':'Python interpreter',left:left[field] ?? null,right:right[field] ?? null});
    const folders=(run,index)=>workflow.foldersFor(workflow.scopedRuns({occurrences:[{run:run.id,command:index}]},[run])).map(folder=>folder.display);
    const lFolders=folders(leftRun,leftIndex), rFolders=folders(rightRun,rightIndex);
    if (!same(lFolders,rFolders)) paths.push({field:'Generated output folders',left:lFolders,right:rFolders});
    return {valid:true,arguments:argumentRows,resources,paths,warnings:[
      'Comparison uses extracted source configuration. It does not establish that either invocation ran or that results are comparable.',
      ...(ids.length>300 ? ['Argument comparison capped at 300 options.'] : [])]};
  }
  return {compare};
});
