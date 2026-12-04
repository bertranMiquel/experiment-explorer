'use strict';
const vscode = require('vscode');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const visibilityModel = require('./media/visibility.js');
const organizationModel = require('./media/organization.js');
const searchModel = require('./media/search.js');
const orderingModel = require('./media/ordering.js');
const relatedModel = require('./media/related.js');
const currentModel = require('./media/current.js');
const briefModel = require('./brief.js');
const {createAuthoring} = require('./authoring.js');

function activate(context) {
  let snapshot, panel, scanning, selectedRoot;
  let visibility = visibilityModel.sanitize(), visibilityQueue = Promise.resolve();
  let organization = organizationModel.sanitize(), organizationQueue = Promise.resolve();
  let pinQueue = Promise.resolve();
  let runsById = new Map();
  let searchQuery = '', searchIndex, searchView, focusSearchWhenReady = false;
  let sidebarSort = 'entry';
  let relatedIndex, relatedResource, relatedPath='', relatedMatches=new Map(), relatedRootItem, relatedGroupItems=[], relatedGeneration=0;
  let followTimer, lastEditorResource;
  let currentTimer, disposed=false;
  const changes = new vscode.EventEmitter();
  const output = vscode.window.createOutputChannel('Experiment Explorer');
  function modifiedTime(value,short=false) {
    if (!Number.isFinite(value)) return 'Modified time unknown';
    const date = new Date(value*1000);
    if (!Number.isFinite(date.getTime())) return 'Modified time unknown';
    return short ? date.toISOString().slice(0,10) : date.toISOString().replace('T',' ').replace('Z',' UTC');
  }
  function decorateRelated(item,match) {
    if (!match) return item;
    const label=typeof item.label==='string' ? item.label : item.label.label;
    item.label={label,highlights:[[0,label.length]]};
    item.relatedMatch=match;
    item.description=(match.basis==='fact' ? 'Related · ' : 'Possible relation · ')+(item.description || '');
    item.iconPath=new vscode.ThemeIcon(match.basis==='fact' ? 'target' : 'references');
    item.tooltip=(item.tooltip || '')+'\nRelated to '+relatedPath+'\n'+match.reasons.join('\n');
    return item;
  }
  function groupItem(group,parent,relatedContext=false,currentContext=false) {
    const item=new vscode.TreeItem(organizationModel.item(organization,'group',group.id).name || group.label,vscode.TreeItemCollapsibleState.Collapsed);
    const status=visibilityModel.ownStatus(visibility,'group',group.id), match=relatedMatches.get(group.id);
    const count=currentContext ? currentMemberIds(group).length : relatedContext ? match.runIds.length : visibleMemberIds(group).filter(id=>!parent || !Object.prototype.hasOwnProperty.call(parent,'collectionId') || itemInCollection('run',id,parent.collectionId,group.id)).length;
    item.groupId=group.id; item.parentItem=parent;
    if (parent && Object.prototype.hasOwnProperty.call(parent,'collectionId')) item.collectionId=parent.collectionId;
    if (relatedContext) { item.relatedContext=true; item.id='related-group:'+snapshot.root+':'+group.id; }
    if (currentContext) { item.currentContext=true; item.id='current-group:'+snapshot.root+':'+group.id; }
    if (parent?.pinnedRoot) { item.pinnedContext=true; item.id='pinned-group:'+snapshot.root+':'+group.id; }
    item.repositoryRoot=snapshot.root;
    item.contextValue='experimentGroup'+status[0].toUpperCase()+status.slice(1);
    item.description=`${group.obsolete ? '⚠ obsolete · ' : ''}${status} · ${count}/${group.members.length} launchers${sidebarSort==='modified' || currentContext ? ' · '+modifiedTime(group.modified,true) : ''}`;
    const metadata=organizationModel.item(organization,'group',group.id);
    if (metadata.pinned) item.description='Pinned · '+item.description;
    item.tooltip=`${group.entry_path || group.label}\n${status} in Explorer\nNewest member runfile modification: ${modifiedTime(group.modified)}\n${metadata.description ? metadata.description+'\n' : ''}${group.basis}\n${(group.folders || [group.folder]).filter(Boolean).join('\n')}`;
    item.iconPath=new vscode.ThemeIcon(status==='archived' ? 'archive' : status==='hidden' ? 'eye-closed' : metadata.pinned ? 'pinned' : 'library');
    item.command={command:'experimentExplorer.openGroup',title:'Open experiment',arguments:currentContext ? [group.id,'active'] : [group.id]};
    return decorateRelated(item,match);
  }
  const provider = {
    onDidChangeTreeData: changes.event,
    getTreeItem: item => item,
    getParent:item=>item.parentItem,
    getChildren: parent => {
      if (!snapshot) {
        const item = new vscode.TreeItem(scanning ? 'Scanning…' : 'Scan repository to discover runs');
        item.command = { command: 'experimentExplorer.refresh', title: 'Scan' };
        return [item];
      }
      if (parent?.relatedRoot) return relatedGroupItems;
      const prefix=!parent && relatedRootItem ? [relatedRootItem] : [];
      const visibleGroups = orderingModel.groups(snapshot.groups.filter(group => visibleMemberIds(group).length),organization,sidebarSort);
      const pinned=visibility.filter==='active' ? visibleGroups.filter(group=>organizationModel.item(organization,'group',group.id).pinned) : [];
      if (parent?.pinnedRoot) return parent.repositoryRoot===snapshot.root ? pinned.map(group=>groupItem(group,parent)) : [];
      if (!parent && pinned.length) {
        const item=new vscode.TreeItem('Pinned experiments',vscode.TreeItemCollapsibleState.Expanded);
        item.id='pinned:'+snapshot.root; item.pinnedRoot=true; item.repositoryRoot=snapshot.root;
        item.iconPath=new vscode.ThemeIcon('pinned'); item.description=String(pinned.length);
        item.tooltip='Your Active shortlist, independent of collections and modification dates. Sidebar search applies.';
        prefix.push(item);
      }
      if (!parent && searchQuery && !visibleGroups.length) {
        const item = new vscode.TreeItem('No experiments match your search');
        item.description = 'Clear search or change visibility';
        item.command = {command:'experimentExplorer.clearSearch',title:'Clear search'};
        return [...prefix,item];
      }
      if (!parent && organization.collections.length) {
        return [...prefix,...orderingModel.collections([...organization.collections,{id:'',name:'Unfiled'}]).filter(collection=>!searchQuery ||
          visibleGroups.some(group=>groupInCollection(group,collection.id))).map(collection=>{
          const item = new vscode.TreeItem(collection.name,vscode.TreeItemCollapsibleState.Collapsed);
          item.collectionId = collection.id;
          item.repositoryRoot = snapshot.root;
          item.contextValue = collection.id ? 'experimentCollection' : 'experimentUnfiled';
          item.iconPath = new vscode.ThemeIcon(collection.id ? 'folder' : 'folder-opened');
          item.description = `${visibleGroups.filter(group=>groupInCollection(group,collection.id)).length} experiments`;
          item.tooltip = 'Virtual collection; experiment files stay in place.';
          return item;
        })];
      }
      if (!parent || Object.prototype.hasOwnProperty.call(parent,'collectionId') && !parent.groupId) return [...prefix,...visibleGroups.filter(group=>!parent || groupInCollection(group,parent.collectionId)).map(group=>groupItem(group,parent))];
      const group = snapshot.groups.find(candidate => candidate.id === parent.groupId);
      const currentIds=parent.currentContext && group ? new Set(currentMemberIds(group)) : null;
      return orderingModel.runs(snapshot.runs.filter(run => group?.members.includes(run.id) && (parent.currentContext ? currentIds?.has(run.id) : parent.relatedContext ? relatedMatches.get(group.id)?.runIds.includes(run.id) : visibilityModel.matches(visibility,run,visibility.filter,group.id) &&
        (!searchQuery || searchIndex.matchesRun(run,group,searchQuery)) &&
        (!Object.prototype.hasOwnProperty.call(parent,'collectionId') || itemInCollection('run',run.id,parent.collectionId,group.id)))),organization,parent.currentContext ? 'modified' : sidebarSort).map(run => {
        const item = new vscode.TreeItem(organizationModel.item(organization,'run',run.id).name || run.job['job-name']?.value || path.basename(run.path));
        const status = visibilityModel.runStatus(visibility,run,group.id);
        item.runId = run.id;
        item.groupId = group.id;
        item.parentItem=parent;
        if (parent.relatedContext) item.relatedContext=true;
        if (parent.currentContext) { item.currentContext=true; item.id='current-run:'+snapshot.root+':'+group.id+':'+run.id; }
        if (parent.pinnedContext) { item.pinnedContext=true; item.id='pinned-run:'+snapshot.root+':'+group.id+':'+run.id; }
        if (Object.prototype.hasOwnProperty.call(parent,'collectionId')) item.collectionId = parent.collectionId;
        item.repositoryRoot = snapshot.root;
        item.contextValue = visibilityModel.parentStatus(visibility,run,group.id) === 'active' ?
          'experimentRun' + status[0].toUpperCase() + status.slice(1) : 'experimentRunInherited';
        item.description = `${status} · ${run.path}${sidebarSort==='modified' || parent.currentContext ? ' · '+modifiedTime(run.modified,true) : ''}`;
        const metadata = organizationModel.item(organization,'run',run.id);
        item.tooltip = `${run.path}\nRunfile modification: ${modifiedTime(run.modified)}\n${metadata.description ? metadata.description+'\n' : ''}${run.commands.length} static Python launches\n${run.artifact_counts.possible} possible artifacts`;
        item.iconPath = new vscode.ThemeIcon(status === 'archived' ? 'archive' : status === 'hidden' ? 'eye-closed' : 'file-code');
        item.command = { command: 'experimentExplorer.openRun', title: 'Open run', arguments: parent.currentContext ? [run.id,group.id,'active'] : [run.id,group.id] };
        const match=relatedMatches.get(group.id);
        return decorateRelated(item,match?.runIds.includes(run.id) ? match : null);
      });
    }
  };
  const dragMime = 'application/vnd.code.tree.experimentexplorer.runs';
  const dragAndDropController = {
    dragMimeTypes:[dragMime], dropMimeTypes:[dragMime],
    handleDrag(items,transfer) {
      if (!snapshot || !vscode.DataTransferItem) return;
      const selected = items.filter(item=>item.repositoryRoot === snapshot.root && (item.runId || item.groupId)).slice(0,100)
        .map(item=>({kind:item.runId ? 'run' : 'group',id:item.runId || item.groupId,groupId:item.groupId}));
      if (selected.length) transfer.set(dragMime,new vscode.DataTransferItem(JSON.stringify({root:snapshot.root,items:selected})));
    },
    async handleDrop(target,transfer) {
      if (!snapshot || target?.repositoryRoot !== snapshot.root || !Object.prototype.hasOwnProperty.call(target,'collectionId') || target.groupId) return;
      const payload = transfer.get(dragMime);
      if (!payload) return;
      try {
        const raw = await payload.asString();
        if (raw.length > 100000) return;
        const data = JSON.parse(raw);
        if (data.root !== snapshot.root || !Array.isArray(data.items) || data.items.length > 100) return;
        for (const item of data.items) {
          if (item.kind === 'run' && !target.collectionId && organizationModel.item(organization,'group',item.groupId).collectionIds.length) {
            vscode.window.showInformationMessage('This launcher inherits its experiment’s collections. Move the experiment to Unfiled to remove that inherited membership.');
            continue;
          }
          await changeOrganization({action:'updateItem',kind:item.kind,id:item.id,groupId:item.groupId,
            patch:{collectionIds:target.collectionId ? [target.collectionId] : []}});
        }
      } catch (error) { vscode.window.showErrorMessage(`Cannot organize Explorer items: ${error.message}`); }
    }
  };
  const tree = vscode.window.createTreeView('experimentExplorer.runs', { treeDataProvider: provider, dragAndDropController, showCollapseAll: false });
  tree.message = 'Grouped experiments • parameter previews and launcher drafts';
  context.subscriptions.push(tree, changes, output);
  const currentProvider={
    onDidChangeTreeData:changes.event,
    getTreeItem:item=>item,
    getParent:item=>item.parentItem,
    getChildren:parent=>{
      if (!snapshot) return provider.getChildren();
      if (parent) return !parent.runId && parent.currentContext && parent.repositoryRoot===snapshot.root ? provider.getChildren(parent) : [];
      const groups=currentGroups();
      if (groups.length) return groups.map(group=>groupItem(group,undefined,false,true));
      const item=new vscode.TreeItem(searchQuery ? 'No current experiments match your search' : 'No active experiments modified in the last 7 days');
      item.description='Rescan to refresh runfile dates';
      item.command={command:'experimentExplorer.refresh',title:'Rescan'};
      return [item];
    }
  };
  const currentTree=vscode.window.createTreeView('experimentExplorer.current',{
    treeDataProvider:currentProvider,dragAndDropController,showCollapseAll:true
  });
  currentTree.description='Last 7 days';
  currentTree.message='Scan repository to find recent experiments.';
  context.subscriptions.push(currentTree);

  function post(type, extra = {}) {
    if (panel) panel.webview.postMessage({ type, ...(type === 'snapshot' ? {snapshot, visibility, organization,related:relatedPayload()} : {}), ...extra });
  }
  const authoring = createAuthoring({vscode,getSnapshot:()=>snapshot,post:message=>post(message.type,message)});
  context.subscriptions.push(authoring);

  function relatedPayload() { return {path:relatedPath,matches:[...relatedMatches.values()]}; }
  function currentEditorResource() {
    const tab=vscode.window.tabGroups?.activeTabGroup?.activeTab;
    // Custom editors (including directory and image viewers) expose their URI
    // through tab input even when there is no active TextEditor.
    if (tab) return tab.input?.uri || tab.input?.modified;
    return vscode.window.activeTextEditor?.document.uri;
  }
  function resourceKey(uri) { return uri ? (uri.scheme || 'file')+':'+uri.fsPath : undefined; }
  function followEditor() {
    if (followTimer!==undefined) clearTimeout(followTimer);
    // Text-editor and tab events can arrive together. Read the settled active
    // tab once, rather than allowing an old tab event to replace newer context.
    followTimer=setTimeout(()=>{
      followTimer=undefined;
      const uri=currentEditorResource(), key=resourceKey(uri);
      if (!uri) { lastEditorResource=undefined; return; }
      if (key===lastEditorResource) return;
      lastEditorResource=key;
      highlightRelated(uri);
    },0);
  }
  function updateRelatedItems() {
    if (!snapshot || !relatedMatches.size) {
      relatedRootItem=undefined; relatedGroupItems=[]; tree.badge=undefined; return;
    }
    if (!relatedRootItem || relatedRootItem.repositoryRoot!==snapshot.root) {
      relatedRootItem=new vscode.TreeItem('',vscode.TreeItemCollapsibleState.Expanded);
      relatedRootItem.id='related:'+snapshot.root;
      relatedRootItem.relatedRoot=true; relatedRootItem.repositoryRoot=snapshot.root;
    }
    relatedRootItem.label='Related to '+path.posix.basename(relatedPath);
    relatedRootItem.description=relatedMatches.size+' experiments';
    relatedRootItem.tooltip=relatedPath+'\nContext shortcuts include matches outside search and visibility filters. Saved archive, hide and collection choices stay in effect. Output associations remain possible matches.';
    relatedRootItem.iconPath=new vscode.ThemeIcon('link');
    relatedGroupItems=orderingModel.groups(snapshot.groups.filter(group=>relatedMatches.has(group.id)),organization,sidebarSort)
      .map(group=>groupItem(group,relatedRootItem,true));
    tree.badge={value:relatedMatches.size,tooltip:'Experiments related to '+relatedPath};
  }
  async function revealRelated(explicit=false) {
    if (!relatedRootItem || (!tree.visible && !explicit)) return;
    if (explicit) await vscode.commands.executeCommand('experimentExplorer.runs.focus');
    const item=relatedGroupItems.length===1 ? relatedGroupItems[0] : relatedRootItem;
    try { await tree.reveal?.(item,{select:true,focus:false,expand:relatedGroupItems.length!==1}); }
    catch (error) { output.appendLine('Cannot reveal related experiment: '+error.message); }
  }
  function clearRelated() {
    if (followTimer!==undefined) clearTimeout(followTimer);
    followTimer=undefined; lastEditorResource=resourceKey(currentEditorResource());
    relatedGeneration++; relatedResource=undefined; relatedPath=''; relatedMatches=new Map();
    updateTreeMessage(); changes.fire();
    if (snapshot) post('related',{root:snapshot.root,related:relatedPayload()});
  }
  async function highlightRelated(uri,explicit=false) {
    const generation=++relatedGeneration, current=snapshot;
    relatedResource=uri;
    if (!current) return;
    let relative='', matches=[];
    if (uri && (uri.scheme===undefined || uri.scheme==='file') && typeof uri.fsPath==='string' && path.isAbsolute(uri.fsPath)) {
      try {
        const [root,target]=await Promise.all([fs.promises.realpath(current.root),fs.promises.realpath(uri.fsPath)]);
        const candidate=path.relative(root,target);
        if (candidate && candidate!=='..' && !candidate.startsWith('..'+path.sep) && !path.isAbsolute(candidate)) {
          relative=candidate.split(path.sep).join('/'); matches=relatedIndex.find(relative);
        }
      } catch (_) { /* Missing, virtual and external resources do not establish a relation. */ }
    }
    if (generation!==relatedGeneration || snapshot!==current) return;
    const previous=JSON.stringify(relatedPayload());
    relatedPath=relative; relatedMatches=new Map(matches.map(match=>[match.groupId,match]));
    updateTreeMessage(); changes.fire();
    if (JSON.stringify(relatedPayload())!==previous) post('related',{root:snapshot.root,related:relatedPayload()});
    if (explicit && !matches.length) vscode.window.showInformationMessage('No related experiment found in the current source and output index. Rescan if this resource was added recently.');
    if (matches.length) await revealRelated(explicit);
  }

  function visibleMemberIds(group) {
    return visibilityModel.memberIds(group,runsById,visibility).filter(id=>
      !searchQuery || searchIndex.matchesRun(runsById.get(id),group,searchQuery));
  }
  function currentMemberIds(group) {
    return visibilityModel.memberIds(group,runsById,{...visibility,filter:'active'}).filter(id=>
      !searchQuery || searchIndex.matchesRun(runsById.get(id),group,searchQuery));
  }
  function currentGroups() {
    return currentModel.select(snapshot.groups.filter(group=>
      visibilityModel.ownStatus(visibility,'group',group.id)==='active' && currentMemberIds(group).length),Date.now()/1000);
  }
  function updateCurrentView() {
    if (currentTimer!==undefined) clearTimeout(currentTimer);
    currentTimer=undefined;
    if (!snapshot || disposed) return;
    const count=currentGroups().length;
    currentTree.message=`${count} active experiments · runfiles edited within 7 days · dates from latest scan`;
    currentTree.badge=count ? {value:count,tooltip:'Active experiments with a runfile edit in the last 7 days'} : undefined;
    const now=Date.now()/1000, boundary=currentModel.nextExpiry(snapshot.groups,now);
    const delay=boundary===null ? 3600000 : Math.min(3600000,Math.max(1,Math.ceil((boundary-now)*1000)));
    currentTimer=setTimeout(()=>{
      currentTimer=undefined;
      if (!disposed) { updateCurrentView(); changes.fire(); }
    },delay);
    currentTimer?.unref?.();
  }
  function rebuildSearchIndex() {
    searchIndex = searchModel.createIndex(snapshot,organization);
  }
  function publishSearchState() {
    if (!searchView) return;
    const groups = snapshot ? snapshot.groups.filter(group=>visibleMemberIds(group).length) : [];
    const runs = new Set(groups.flatMap(group=>visibleMemberIds(group)));
    searchView.webview.postMessage({type:'searchState',root:snapshot?.root || null,query:searchQuery,sortBy:sidebarSort,
      matchedGroups:groups.length,matchedRuns:runs.size,totalGroups:snapshot?.groups.length || 0,totalRuns:snapshot?.runs.length || 0,
      visibility:visibility.filter,
      summary:snapshot ? `${groups.length} experiments · ${runs.size} launchers · ${visibility.filter}` : 'Open the repository to scan experiments.'});
  }
  function setSearch(query) {
    searchQuery = searchModel.normalize(query);
    updateTreeMessage(); changes.fire();
  }
  const searchProvider = {
    resolveWebviewView(view) {
      searchView = view;
      const webview = view.webview;
      webview.options = {enableScripts:true,localResourceRoots:[vscode.Uri.joinPath(context.extensionUri,'media')]};
      const nonce = crypto.randomBytes(18).toString('base64');
      const script = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri,'media','searchbar.js'));
      const style = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri,'media','searchbar.css'));
      webview.html = `<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
        <link rel="stylesheet" href="${style}"><title>Search experiments</title></head><body>
        <form id="search-form" role="search"><label class="sr-only" for="experiment-search">Search experiments</label><div class="search-field"><input id="experiment-search" type="search" maxlength="512" placeholder="Search experiments…" autocomplete="off" spellcheck="false" aria-describedby="search-help"><button id="clear-search" type="button" title="Clear search (Escape)" aria-label="Clear search">×</button></div></form>
        <label class="sort-row" for="sidebar-sort">Order by<select id="sidebar-sort" title="Orders experiments and their launchers. Last modified uses runfile edits, newest first; experiment dates use the newest member. Most invocations uses total source calls.">${orderingModel.options.map(option=>`<option value="${option.value}" ${option.value===sidebarSort ? 'selected' : ''}>${option.label}</option>`).join('')}</select></label>
        <p id="search-summary" role="status" aria-live="polite">Loading experiments…</p><p id="search-help">Names, descriptions, tags, scripts, arguments and output folders.</p>
        <script nonce="${nonce}" src="${script}"></script></body></html>`;
      webview.onDidReceiveMessage(async message=>{
        if (!message || typeof message!=='object') return;
        if (message.type==='ready') {
          publishSearchState();
          if (focusSearchWhenReady) { webview.postMessage({type:'focusSearch'}); focusSearchWhenReady=false; }
          if (!snapshot && !scanning) await refresh();
        }
        if (message.type==='search' && message.root===(snapshot?.root || null) && typeof message.query==='string' && message.query.length<=512) setSearch(message.query);
        if (message.type==='sort' && message.root===(snapshot?.root || null) && orderingModel.options.some(option=>option.value===message.sortBy)) {
          sidebarSort=message.sortBy; updateTreeMessage(); changes.fire();
        }
      },null,context.subscriptions);
      view.onDidDispose(()=>{ if (searchView===view) searchView=undefined; },null,context.subscriptions);
    }
  };
  context.subscriptions.push(vscode.window.registerWebviewViewProvider('experimentExplorer.search',searchProvider));

  function itemInCollection(kind,id,collectionId,groupId) {
    const ids = organizationModel.effective(organization,kind,id,groupId).collectionIds;
    return collectionId ? ids.includes(collectionId) : ids.length === 0;
  }
  function groupInCollection(group,collectionId) {
    return visibleMemberIds(group)
      .some(id=>itemInCollection('run',id,collectionId,group.id));
  }

  async function changeOrganization(operation,requestId) {
    if (!snapshot || !operation || typeof operation !== 'object') return;
    const root = snapshot.root, key = organizationModel.storageKey(root);
    if (operation.action === 'updateItem') {
      const item = operation.kind === 'group' ? snapshot.groups.find(group=>group.id === operation.id) :
        operation.kind === 'run' ? runsById.get(operation.id) : null;
      if (!item || operation.kind === 'run' && operation.groupId != null && !visibilityModel.memberships(item).includes(operation.groupId)) {
        if (requestId !== undefined) post('error',{root,requestId,
          message:'Cannot save Explorer organization: this experiment, launcher, or group membership is no longer available. Rescan and try again.'});
        return;
      }
    }
    const task = organizationQueue.then(async()=>{
      const current = snapshot?.root === root ? organization : organizationModel.sanitize(context.workspaceState.get(key));
      const next = organizationModel.apply(current,operation);
      await context.workspaceState.update(key,next);
      if (snapshot?.root === root) {
        organization = next;
        rebuildSearchIndex();
        updateTreeMessage(); changes.fire();
        post('organization',{organization,root,...(requestId !== undefined ? {requestId} : {})});
      }
    });
    organizationQueue = task.catch(()=>{});
    try { await task; }
    catch (error) {
      const message = `Cannot save Explorer organization: ${error.message}`;
      vscode.window.showErrorMessage(message);
      post('error',{message,root,...(requestId !== undefined ? {requestId} : {})});
    }
  }

  function updateTreeMessage() {
    if (snapshot) {
      const shown = snapshot.groups.filter(group=>visibleMemberIds(group).length).length;
      tree.message = `${shown}/${snapshot.groups.length} experiments · ${visibility.filter}${searchQuery ? ' · search applied' : ''} · ${snapshot.scan.seconds}s`;
    }
    updateRelatedItems();
    updateCurrentView();
    publishSearchState();
  }

  async function persistVisibility(change) {
    const root = snapshot.root, key = visibilityModel.storageKey(root);
    const task = visibilityQueue.then(async () => {
      const current = snapshot?.root === root ? visibility : visibilityModel.sanitize(context.workspaceState.get(key));
      const next = change(current);
      await context.workspaceState.update(key,next);
      if (snapshot?.root === root) {
        visibility = next;
        updateTreeMessage(); changes.fire();
        post('visibility',{visibility,root});
      }
    });
    visibilityQueue = task.catch(()=>{});
    try { await task; }
    catch (error) {
      const message = `Cannot save Explorer visibility: ${error.message}`;
      vscode.window.showErrorMessage(message);
      post('error',{message});
    }
  }

  async function setVisibility(kind,id,status,groupId) {
    if (!snapshot || !visibilityModel.statuses.includes(status)) return;
    const item = kind === 'group' ? snapshot.groups.find(group=>group.id === id) :
      kind === 'run' ? runsById.get(id) : undefined;
    if (!item) return;
    if (kind === 'run' && groupId !== undefined && groupId !== null && !visibilityModel.memberships(item).includes(groupId)) return;
    if (kind === 'run' && visibilityModel.parentStatus(visibility,item,groupId) !== 'active') {
      vscode.window.showInformationMessage('This launcher inherits its experiment’s visibility. Restore the parent experiment first.');
      return;
    }
    await persistVisibility(state=>visibilityModel.setStatus(state,kind,id,status));
  }

  async function setFilter(filter) {
    if (!snapshot || !visibilityModel.filters.includes(filter)) return;
    await persistVisibility(state=>({...state,filter}));
  }

  async function changeItemStatus(item,status) {
    if (!snapshot) return;
    if (item?.repositoryRoot && item.repositoryRoot !== snapshot.root) return;
    if (!item?.groupId && !item?.runId) {
      item = await vscode.window.showQuickPick(snapshot.groups.map(group=>({label:organizationModel.item(organization,'group',group.id).name || group.label,description:visibilityModel.ownStatus(visibility,'group',group.id),groupId:group.id,repositoryRoot:snapshot.root})),{placeHolder:'Choose an experiment family'});
    }
    if (item?.repositoryRoot && item.repositoryRoot !== snapshot.root) return;
    if (item?.runId) await setVisibility('run',item.runId,status,item.groupId);
    else if (item?.groupId) await setVisibility('group',item.groupId,status);
  }

  async function renameItem(item) {
    if (!snapshot || item?.repositoryRoot && item.repositoryRoot !== snapshot.root) return;
    if (!item?.runId && !item?.groupId) {
      item = await vscode.window.showQuickPick(snapshot.groups.map(group=>({
        label:organizationModel.item(organization,'group',group.id).name || group.label,
        groupId:group.id,repositoryRoot:snapshot.root})),{placeHolder:'Choose the experiment to rename'});
    }
    if (!item || item.repositoryRoot !== snapshot.root) return;
    const root = snapshot.root, kind = item.runId ? 'run' : 'group', id = item.runId || item.groupId;
    const value = await vscode.window.showInputBox({title:'Rename in Experiment Explorer',
      prompt:'Display name only. Leave empty to restore the generated name.',
      value:organizationModel.item(organization,kind,id).name || '',
      validateInput:value=>value.length > organizationModel.limits.name ? `Use at most ${organizationModel.limits.name} characters.` : null});
    if (value !== undefined && snapshot.root === root) await changeOrganization({action:'updateItem',kind,id,patch:{name:value.trim() || null}});
  }

  async function chooseGroup(item,placeHolder) {
    if (!snapshot) await refresh();
    if (!snapshot || item?.repositoryRoot && item.repositoryRoot!==snapshot.root) return;
    const root=snapshot.root;
    if (item?.groupId) return snapshot.groups.find(group=>group.id===item.groupId);
    const choice=await vscode.window.showQuickPick(orderingModel.groups(snapshot.groups,organization,'name').map(group=>({
      label:organizationModel.item(organization,'group',group.id).name || group.label,
      description:(organizationModel.item(organization,'group',group.id).pinned ? 'Pinned · ' : '')+visibilityModel.ownStatus(visibility,'group',group.id),
      groupId:group.id
    })),{placeHolder});
    return snapshot?.root===root && choice ? snapshot.groups.find(group=>group.id===choice.groupId) : undefined;
  }
  async function togglePin(item) {
    if (item?.runId) return;
    const group=await chooseGroup(item,'Pin or unpin an experiment');
    if (!group) return;
    const root=snapshot.root;
    const task=pinQueue.then(async()=>{
      await organizationQueue;
      if (snapshot?.root!==root || !snapshot.groups.some(candidate=>candidate.id===group.id)) return;
      await changeOrganization({action:'updateItem',kind:'group',id:group.id,
        patch:{pinned:!organizationModel.item(organization,'group',group.id).pinned}});
    });
    pinQueue=task.catch(()=>{});
    await task;
  }
  async function openBrief(item) {
    const group=await chooseGroup(item,'Open a shareable experiment brief');
    if (!group) return;
    try {
      const content=briefModel.build(snapshot,group,{organization,visibility,now:Date.now()});
      const document=await vscode.workspace.openTextDocument({language:'markdown',content});
      await vscode.window.showTextDocument(document,{viewColumn:vscode.ViewColumn.Beside,preview:false});
    } catch (error) { vscode.window.showErrorMessage('Cannot open experiment brief: '+error.message); }
  }

  async function createCollection() {
    if (!snapshot) return;
    const root = snapshot.root;
    const name = await vscode.window.showInputBox({title:'New experiment collection',prompt:'A virtual folder; no experiment files are moved.',
      validateInput:value=>!value.trim() || value.length > organizationModel.limits.name ? `Enter a name of 1–${organizationModel.limits.name} characters.` : null});
    if (name !== undefined && snapshot.root === root) await changeOrganization({action:'createCollection',id:'collection:'+crypto.randomBytes(12).toString('hex'),name});
  }

  async function changeCollection(item,remove = false) {
    if (!snapshot || item?.repositoryRoot && item.repositoryRoot !== snapshot.root) return;
    const root = snapshot.root;
    let collection = organization.collections.find(value=>value.id === item?.collectionId);
    if (!collection) collection = await vscode.window.showQuickPick(organization.collections.map(value=>({label:value.name,...value})),{placeHolder:remove ? 'Remove a virtual collection (keeps experiments)' : 'Choose a collection to rename'});
    if (!collection || snapshot.root !== root) return;
    if (remove) await changeOrganization({action:'deleteCollection',id:collection.id});
    else {
      const name = await vscode.window.showInputBox({title:'Rename experiment collection',value:collection.name,
        validateInput:value=>!value.trim() || value.length > organizationModel.limits.name ? `Enter a name of 1–${organizationModel.limits.name} characters.` : null});
      if (name !== undefined && snapshot.root === root) await changeOrganization({action:'renameCollection',id:collection.id,name});
    }
  }

  function show(runId, groupId, runGroupId) {
    if (!panel) {
      panel = vscode.window.createWebviewPanel('experimentExplorer.details', 'Experiment Explorer', vscode.ViewColumn.Active,
        { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')], retainContextWhenHidden: true });
      const webview = panel.webview;
      const nonce = crypto.randomBytes(18).toString('base64');
      const script = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'app.js'));
      const style = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'style.css'));
      const visibilityScript = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'visibility.js'));
      const workflowScript = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'workflow.js'));
      const canvasScript = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'canvas.js'));
      const organizationScript = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'organization.js'));
      const descriptionsScript = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'descriptions.js'));
      const outputsScript = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'outputs.js'));
      const comparisonScript = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'comparison.js'));
      const coverageScript = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'coverage.js'));
      const launchLinksScript = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'launch_links.js'));
      const outputsStyle = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'outputs.css'));
      webview.html = `<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
        <link rel="stylesheet" href="${style}"><link rel="stylesheet" href="${outputsStyle}"><title>Experiment Explorer</title></head>
        <body><main id="app" aria-live="polite"><p>Loading repository scan…</p></main><script nonce="${nonce}" src="${visibilityScript}"></script><script nonce="${nonce}" src="${workflowScript}"></script><script nonce="${nonce}" src="${canvasScript}"></script><script nonce="${nonce}" src="${organizationScript}"></script><script nonce="${nonce}" src="${descriptionsScript}"></script><script nonce="${nonce}" src="${outputsScript}"></script><script nonce="${nonce}" src="${comparisonScript}"></script><script nonce="${nonce}" src="${coverageScript}"></script><script nonce="${nonce}" src="${launchLinksScript}"></script><script nonce="${nonce}" src="${script}"></script></body></html>`;
      panel.onDidDispose(() => { panel = undefined; }, null, context.subscriptions);
      webview.onDidReceiveMessage(async message => {
        if (!message || typeof message !== 'object') return;
        if (typeof message.type === 'string' && message.type.startsWith('author')) { await authoring.handle(message); return; }
        if (message.type === 'ready') post('snapshot', show.pendingSelection);
        if (message.type==='openBrief' && snapshot && message.root===snapshot.root && snapshot.groups.some(group=>group.id===message.groupId)) {
          await openBrief({groupId:message.groupId,repositoryRoot:message.root});
        }
        if (message.type === 'visibility' && message.root === snapshot?.root) await setVisibility(message.kind,message.id,message.status,message.groupId);
        if (message.type === 'visibilityFilter' && message.root === snapshot?.root) await setFilter(message.filter);
        if (message.type === 'organization' && message.root === snapshot?.root) {
          const requestId = typeof message.requestId === 'string' && message.requestId.length <= 128 ? message.requestId : undefined;
          await changeOrganization(message,requestId);
        }
        if (message.type === 'selection') {
          const runId = snapshot?.runs.some(run => run.id === message.runId) ? message.runId : null;
          const groupId = snapshot?.groups.some(group => group.id === message.groupId) ? message.groupId : null;
          const context = message.runGroupId;
          const runGroupId = runId && visibilityModel.memberships(runsById.get(runId)).includes(context) ? context : null;
          show.pendingSelection = { runId, groupId: runId ? null : groupId, runGroupId };
        }
        if (message.type === 'refresh') await refresh();
        if (message.type === 'focus' && snapshot?.runs.some(run => run.id === message.runId)) {
          await refresh(message.runId);
        }
        if (message.type==='copyLaunchPath' && snapshot && message.root===snapshot.root && typeof message.path==='string' && allowedLaunchPaths.has(message.path)) {
          const root=snapshot.root;
          try {
            await vscode.env.clipboard.writeText(message.path);
            if (snapshot?.root===root) post('copied',{root,path:message.path});
          } catch (error) { post('error',{root,message:'Cannot copy launcher or log path: '+error.message}); }
        }
        if (message.type==='revealFile' && snapshot && message.root===snapshot.root && typeof message.path==='string' && allowedLaunchFiles.has(message.path)) {
          const rootPath=snapshot.root;
          try {
            const [target,root]=await Promise.all([fs.promises.realpath(path.resolve(rootPath,message.path)),fs.promises.realpath(rootPath)]);
            const relative=path.relative(root,target);
            if (!relative || relative==='..' || relative.startsWith('..'+path.sep) || path.isAbsolute(relative) || snapshot?.root!==rootPath || !allowedLaunchFiles.has(message.path)) return;
            if (!(await fs.promises.stat(target)).isFile()) return;
            if (snapshot?.root!==rootPath || !allowedLaunchFiles.has(message.path)) return;
            await vscode.commands.executeCommand('revealInExplorer',vscode.Uri.file(target));
          } catch (error) { if (snapshot?.root===rootPath) vscode.window.showErrorMessage('Cannot reveal launcher or log: '+error.message); }
        }
        if (message.type === 'revealFolder' && message.root === snapshot?.root && allowedDirectories.has(message.path)) {
          const current = snapshot;
          try {
            const [target,root] = await Promise.all([
              fs.promises.realpath(path.resolve(current.root,message.path)), fs.promises.realpath(current.root)
            ]);
            const relative = path.relative(root,target);
            if (relative === '..' || relative.startsWith('..'+path.sep) || path.isAbsolute(relative) || snapshot !== current || !allowedDirectories.has(message.path)) return;
            if (!(await fs.promises.stat(target)).isDirectory()) return;
            if (snapshot !== current || !allowedDirectories.has(message.path)) return;
            await vscode.commands.executeCommand('revealInExplorer',vscode.Uri.file(target));
          } catch (error) { if (snapshot === current) vscode.window.showErrorMessage(`Cannot reveal folder: ${error.message}`); }
        }
        if (message.type === 'copyFolder' && message.root === snapshot?.root && typeof message.path === 'string') {
          const known = snapshot.runs.some(run=>(run.result_folders || []).some(folder=>
            folder.exists === true && folder.source?.kind === 'directory' && folder.source.path === folder.path &&
            [folder.path,folder.display,folder.copy_path].some(value=>typeof value === 'string' && value === message.path)));
          if (known) {
            const root = snapshot.root;
            try {
              await vscode.env.clipboard.writeText(message.path);
              if (snapshot?.root === root) post('copied',{root,path:message.path});
            } catch (error) { post('error',{root,message:`Cannot copy output folder: ${error.message}`}); }
          }
        }
        if (message.type === 'open' && snapshot && typeof message.path === 'string') {
          // A webview can open only a location already present in the scanner snapshot.
          const key = `${message.path}:${message.line || 1}`;
          if (!allowedLocations.has(key)) return;
          try {
            const target = path.resolve(snapshot.root, message.path);
            const realRoot = await fs.promises.realpath(snapshot.root);
            const realTarget = await fs.promises.realpath(target);
            const relative = path.relative(realRoot, realTarget);
            if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return;
            const stat = await fs.promises.stat(realTarget);
            if (!stat.isFile()) return;
            if (stat.size > 2_000_000) {
              vscode.window.showInformationMessage(`Preview limited to 2 MB. File: ${message.path} (${stat.size.toLocaleString()} bytes)`);
              return;
            }
            const uri = vscode.Uri.file(realTarget);
            if (/\.(png|pdf|svg)$/i.test(realTarget)) {
              await vscode.commands.executeCommand('vscode.open', uri);
            } else if (/\.(npz|npy|pt|ckpt)$/i.test(realTarget)) {
              vscode.window.showInformationMessage(`Binary artifact: ${message.path} (${stat.size.toLocaleString()} bytes). Use its source path in the Explorer.`);
            } else {
              const document = await vscode.workspace.openTextDocument(uri);
              const editor = await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, preview: true });
              const line = Math.max(0, Math.min((Number(message.line) || 1) - 1, document.lineCount - 1));
              const range = new vscode.Range(line, 0, line, 0);
              editor.selection = new vscode.Selection(range.start, range.end);
              editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
            }
          } catch (error) { vscode.window.showErrorMessage(`Cannot open source: ${error.message}`); }
        }
      }, null, context.subscriptions);
    } else panel.reveal(undefined, true);
    const groupContext = runId && visibilityModel.memberships(runsById.get(runId) || {}).includes(runGroupId) ? runGroupId : null;
    show.pendingSelection = { runId: runId || null, groupId: runId ? null : groupId || null, runGroupId: groupContext };
    post('snapshot', show.pendingSelection);
  }

  const allowedLocations = new Set();
  const allowedDirectories = new Set();
  const allowedLaunchPaths = new Set();
  const allowedLaunchFiles = new Set();
  function collectLaunchTargets() {
    allowedLaunchPaths.clear(); allowedLaunchFiles.clear();
    const add=(value,file=false)=>{
      if (typeof value!=='string' || !value || value.length>4096) return;
      allowedLaunchPaths.add(value);
      if (file) allowedLaunchFiles.add(value);
    };
    for (const run of snapshot.runs) {
      add(run.path,true); add(run.source?.path,true);
      for (const log of run.logs || []) add(log.value);
      for (const folder of run.log_folders || []) for (const value of [folder.path,folder.display,folder.copy_path]) add(value);
    }
    for (const artifact of snapshot.artifacts || []) if (artifact.kind==='log') { add(artifact.path,true); add(artifact.source?.path,true); }
  }
  function collectLocations(value) {
    if (!value || typeof value !== 'object') return;
    if (typeof value.path === 'string' && Number.isInteger(value.line)) allowedLocations.add(`${value.path}:${value.line}`);
    if (typeof value.path === 'string' && value.kind === 'directory') allowedDirectories.add(value.path);
    Object.values(value).forEach(collectLocations);
  }

  async function refresh(focus) {
    if (scanning) return scanning;
    const folders = vscode.workspace.workspaceFolders;
    if (!folders?.length) { vscode.window.showInformationMessage('Open the experiment repository folder first.'); return; }
    let folder = folders.find(f => f.uri.fsPath === selectedRoot);
    if (!folder) folder = folders.length === 1 ? folders[0] : await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Select experiment repository' });
    if (!folder) return;
    selectedRoot = folder.uri.fsPath;
    const python = vscode.workspace.getConfiguration('experimentExplorer', folder.uri).get('pythonPath', 'python3');
    tree.message = 'Scanning source and bounded artifact sample…';
    post('loading');
    scanning = vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Inspecting experiments (read-only)', cancellable: true }, (_, cancellation) => new Promise(resolve => {
      let cancelled = false;
      const args = ['-I', '-B', path.join(context.extensionPath, 'scanner.py'), '--root', selectedRoot];
      if (typeof focus === 'string' && snapshot?.runs.some(run => run.id === focus)) args.push('--focus', focus);
      const child = execFile(python, args,
        { cwd: selectedRoot, shell: false, timeout: 45000, maxBuffer: 24 * 1024 * 1024, encoding: 'utf8', windowsHide: true },
        async (error, stdout, stderr) => {
          subscription.dispose();
          if (stderr) output.appendLine(stderr);
          if (error) {
            output.appendLine(error.message);
            const message = cancelled ? 'Scan cancelled; previous snapshot retained.' : `Scan failed: ${error.message}. Set experimentExplorer.pythonPath to Python 3.9+ if needed.`;
            tree.message = message;
            post('error', { message });
            if (!cancelled) vscode.window.showErrorMessage(message);
          } else {
            try {
              const next = JSON.parse(stdout);
              if (next.schema !== 1 || !Array.isArray(next.runs) || !Array.isArray(next.groups)) throw new Error('Unsupported scanner response');
              const install = Promise.all([visibilityQueue,organizationQueue]).then(async () => {
                const key = visibilityModel.storageKey(next.root);
                const migration = visibilityModel.migrate(context.workspaceState.get(key),next.runs);
                const defaults = visibilityModel.applyDefaults(migration.state,next.groups);
                if (migration.changed || defaults.changed) await context.workspaceState.update(key,defaults.state);
                if (snapshot && snapshot.root!==next.root) { searchQuery=''; sidebarSort='entry'; }
                snapshot = next;
                runsById = new Map(snapshot.runs.map(run=>[run.id,run]));
                visibility = defaults.state;
                organization = organizationModel.sanitize(context.workspaceState.get(organizationModel.storageKey(next.root)));
                rebuildSearchIndex();
                relatedIndex=relatedModel.createIndex(snapshot);
                relatedPath=''; relatedMatches=new Map(); relatedRootItem=undefined; relatedGroupItems=[];
                allowedLocations.clear();
                allowedDirectories.clear();
                collectLocations(snapshot);
                collectLaunchTargets();
                updateTreeMessage();
                changes.fire();
                post('snapshot', show.pendingSelection);
                lastEditorResource=resourceKey(currentEditorResource());
                await highlightRelated(relatedResource || currentEditorResource());
              });
              visibilityQueue = install.catch(()=>{});
              organizationQueue = install.catch(()=>{});
              await install;
            } catch (parseError) {
              const message = `Cannot read scan: ${parseError.message}`;
              output.appendLine(message);
              tree.message = message;
              post('error', { message });
              vscode.window.showErrorMessage(message);
            }
          }
          resolve();
        });
      const subscription = cancellation.onCancellationRequested(() => { cancelled = true; child.kill(); });
    }));
    changes.fire();
    try { await scanning; } finally { scanning = undefined; changes.fire(); }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('experimentExplorer.refresh', refresh),
    vscode.commands.registerCommand('experimentExplorer.openOverview', async () => { show(); if (!snapshot) await refresh(); }),
    vscode.commands.registerCommand('experimentExplorer.togglePin',togglePin),
    vscode.commands.registerCommand('experimentExplorer.openBrief',openBrief),
    vscode.commands.registerCommand('experimentExplorer.showPinned',async ()=>{
      if (!snapshot) await refresh();
      if (!snapshot) return;
      if (visibility.filter!=='active') { await setFilter('active'); if (visibility.filter!=='active') return; }
      await vscode.commands.executeCommand('experimentExplorer.runs.focus');
      const item=provider.getChildren().find(item=>item.pinnedRoot);
      if (item) await tree.reveal(item,{expand:1,select:false,focus:false});
      else vscode.window.showInformationMessage(searchQuery ? 'No pinned Active experiments match the sidebar search.' : 'Pin an experiment using its context menu or the pin button on its card.');
    }),
    vscode.commands.registerCommand('experimentExplorer.openCurrent', async ()=>{
      await vscode.commands.executeCommand('experimentExplorer.current.focus');
      if (!snapshot) await refresh();
    }),
    vscode.commands.registerCommand('experimentExplorer.openRun', async (runId,groupId,view)=>{
      if (view==='active' && snapshot && visibility.filter!=='active') { await setFilter('active'); if (visibility.filter!=='active') return; }
      show(runId,null,groupId);
    }),
    vscode.commands.registerCommand('experimentExplorer.openGroup', async (groupId,view)=>{
      if (view==='active' && snapshot && visibility.filter!=='active') { await setFilter('active'); if (visibility.filter!=='active') return; }
      show(null,groupId);
    }),
    vscode.commands.registerCommand('experimentExplorer.search', async ()=>{
      focusSearchWhenReady=true;
      await vscode.commands.executeCommand('experimentExplorer.search.focus');
      if (searchView) { searchView.show?.(true); searchView.webview.postMessage({type:'focusSearch'}); focusSearchWhenReady=false; }
    }),
    vscode.commands.registerCommand('experimentExplorer.clearSearch', ()=>setSearch('')),
    vscode.commands.registerCommand('experimentExplorer.highlightRelated', async uri=>{
      const target=uri || currentEditorResource();
      if (!target) { vscode.window.showInformationMessage('Open a related file, or right-click a results folder and choose Highlight related experiments.'); return; }
      if (!snapshot) await refresh();
      await highlightRelated(target,true);
    }),
    vscode.commands.registerCommand('experimentExplorer.clearRelated', clearRelated),
    vscode.commands.registerCommand('experimentExplorer.rename', renameItem),
    vscode.commands.registerCommand('experimentExplorer.createCollection', createCollection),
    vscode.commands.registerCommand('experimentExplorer.renameCollection', item=>changeCollection(item)),
    vscode.commands.registerCommand('experimentExplorer.deleteCollection', item=>changeCollection(item,true)),
    vscode.commands.registerCommand('experimentExplorer.hide', item=>changeItemStatus(item,'hidden')),
    vscode.commands.registerCommand('experimentExplorer.archive', item=>changeItemStatus(item,'archived')),
    vscode.commands.registerCommand('experimentExplorer.restore', item=>changeItemStatus(item,'active')),
    vscode.commands.registerCommand('experimentExplorer.restoreParent', item=>{
      if (item?.repositoryRoot && item.repositoryRoot !== snapshot?.root) return;
      const run = runsById.get(item?.runId);
      if (run) {
        const groupId = visibilityModel.parentGroupId(visibility,run,item?.groupId);
        if (groupId) return setVisibility('group',groupId,'active');
      }
    }),
    vscode.commands.registerCommand('experimentExplorer.visibilityFilter', async ()=>{
      if (!snapshot) return;
      const root = snapshot.root;
      const choice = await vscode.window.showQuickPick(visibilityModel.filters.map(filter=>({label:filter[0].toUpperCase()+filter.slice(1),description:filter === visibility.filter ? 'Current view' : '',filter})),{placeHolder:'Show Active, Hidden, Archived, or All experiments'});
      if (choice && snapshot.root === root) await setFilter(choice.filter);
    })
  );
  // Lazy scan when its view becomes visible. No watchers, startup scans, or VS Code chat configuration changes.
  context.subscriptions.push(tree.onDidChangeVisibility(event => {
    if (event.visible && !snapshot && !scanning) refresh();
    else if (event.visible && relatedRootItem) revealRelated();
  }));
  context.subscriptions.push(currentTree.onDidChangeVisibility(event=>{
    if (event.visible && !snapshot && !scanning) refresh();
    else if (event.visible) { updateCurrentView(); changes.fire(); }
  }));
  if (vscode.window.onDidChangeActiveTextEditor) context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(editor=>{
    // Keep the last resource highlighted when focus moves into this extension's webview.
    if (editor || currentEditorResource()) followEditor();
  }));
  if (vscode.window.tabGroups?.onDidChangeTabs) context.subscriptions.push(vscode.window.tabGroups.onDidChangeTabs(followEditor));
  if (vscode.window.tabGroups?.onDidChangeTabGroups) context.subscriptions.push(vscode.window.tabGroups.onDidChangeTabGroups(followEditor));
  context.subscriptions.push({dispose(){
    disposed=true;
    if (followTimer!==undefined) clearTimeout(followTimer);
    if (currentTimer!==undefined) clearTimeout(currentTimer);
    relatedGeneration++;
  }});
  if (tree.visible || currentTree.visible) refresh();
}

module.exports = { activate };
