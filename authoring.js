'use strict';

// Launcher authoring is deliberately separate from the read-only scanner. Nothing
// in this module executes the generated shell text or starts an experiment.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { buildPlan } = require('./launcher.js');

const SOURCE_LIMIT = 256 * 1024;
const DRAFT_LIMIT = 512 * 1024;
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const contained = (root, target) => {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};

function createAuthoring({ vscode, getSnapshot, post: send }) {
  const post = (type, details) => send({ type, ...details });
  let pending, generation = 0, disposed = false, writing = false;
  const scheme = 'experiment-explorer-draft';
  const provider = vscode.workspace.registerTextDocumentContentProvider(scheme, {
    provideTextDocumentContent(uri) {
      return pending && uri.toString() === pending.uri.toString() ? pending.text : '';
    }
  });

  function current(root) {
    const snapshot = getSnapshot();
    if (disposed || !snapshot || typeof root !== 'string' || snapshot.root !== root) {
      throw new Error('This draft belongs to another repository or an earlier scan. Prepare it again.');
    }
    return snapshot;
  }

  function selected(message) {
    const snapshot = current(message.root);
    const group = snapshot.groups.find(item => item.id === message.groupId);
    const run = snapshot.runs.find(item => item.id === message.runId);
    if (!group || !run || !group.members.includes(run.id) ||
        !Number.isInteger(message.stageIndex) || !Number.isInteger(message.commandIndex)) {
      throw new Error('Choose an original launcher and invocation from this experiment.');
    }
    const stage = group.stages[message.stageIndex], command = run.commands[message.commandIndex];
    const occurrence = stage?.combinations.some(combo => combo.occurrences.some(item =>
      item.run === run.id && item.command === message.commandIndex));
    if (!stage || !command || !occurrence || stage.entry !== command.entry || stage.module !== command.module) {
      throw new Error('The selected invocation does not belong to this entry pattern.');
    }
    return { run, stage };
  }

  async function dirty(target) {
    for (const document of vscode.workspace.textDocuments || []) {
      if (!document.isDirty || document.uri?.scheme && document.uri.scheme !== 'file' || !document.uri?.fsPath) continue;
      if (path.resolve(document.uri.fsPath) === target) return true;
      try { if (await fs.promises.realpath(document.uri.fsPath) === target) return true; }
      catch (_) { /* A deleted unrelated editor cannot match an existing source. */ }
    }
    return false;
  }

  async function source(root, relative) {
    if (typeof relative !== 'string' || path.isAbsolute(relative) || path.extname(relative).toLowerCase() !== '.sh') {
      throw new Error('Launcher authoring is limited to repository .sh files.');
    }
    const canonicalRoot = await fs.promises.realpath(root);
    const lexical = path.resolve(canonicalRoot, relative);
    if (!contained(canonicalRoot, lexical)) throw new Error('The launcher is outside this repository.');
    const target = await fs.promises.realpath(lexical);
    if (!contained(canonicalRoot, target)) throw new Error('The launcher resolves outside this repository.');
    if (path.extname(target).toLowerCase() !== '.sh') throw new Error('The launcher must resolve to a .sh file, not another source type.');
    const stat = await fs.promises.stat(target);
    if (!stat.isFile() || stat.size > SOURCE_LIMIT) throw new Error('Launcher preview requires a regular .sh file no larger than 256 KB.');
    if (await dirty(target)) throw new Error('The launcher has unsaved edits. Save or undo them before preparing this change.');
    const input = await fs.promises.open(target, 'r'), buffer = Buffer.alloc(SOURCE_LIMIT + 1);
    let length = 0;
    try {
      while (length < buffer.length) {
        const {bytesRead} = await input.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
    } finally { await input.close(); }
    const bytes = buffer.subarray(0, length), text = bytes.toString('utf8');
    if (length > SOURCE_LIMIT || text.includes('\0') || !Buffer.from(text, 'utf8').equals(bytes)) {
      throw new Error('The launcher is too large or is not a UTF-8 text file.');
    }
    return { canonicalRoot, target, text };
  }

  function token(message) {
    current(message.root);
    if (!pending || typeof message.id !== 'string' || pending.id !== message.id || pending.root !== message.root) {
      throw new Error('This draft is no longer active. Prepare a new preview.');
    }
    return pending;
  }

  async function unchanged(plan) {
    current(plan.root);
    if (pending !== plan) throw new Error('This draft is no longer active. Prepare a new preview.');
    // The scanner selection must still exist, even after a refresh of the same root.
    selected(plan.selection);
    const original = await source(plan.root, plan.path);
    current(plan.root);
    if (pending !== plan || original.target !== plan.target || hash(original.text) !== plan.originalHash) {
      if (pending === plan) pending = undefined;
      throw new Error('The original launcher changed after preview. Prepare and review a new draft.');
    }
    return original;
  }

  async function prepare(message) {
    const sequence = ++generation;
    pending = undefined;
    const { run, stage } = selected(message);
    if (typeof message.commandText === 'string' && message.commandText.length > 65536 ||
        message.draft && Buffer.byteLength(JSON.stringify(message.draft), 'utf8') > SOURCE_LIMIT) {
      throw new Error('The proposed command is too large.');
    }
    const original = await source(message.root, run.path);
    current(message.root);
    if (sequence !== generation || disposed) return;
    const proposal = buildPlan({ sourceText: original.text, run, commandIndex: message.commandIndex,
      draft: message.draft, parameters: stage.parameters, commandText: message.commandText });
    if (typeof proposal.text !== 'string' || Buffer.byteLength(proposal.text, 'utf8') > DRAFT_LIMIT) {
      throw new Error('The complete launcher draft exceeds the preview limit.');
    }
    const id = crypto.randomBytes(18).toString('hex');
    const uri = vscode.Uri.parse(`${scheme}:/${id}/${encodeURIComponent(path.basename(run.path))}`);
    const plan = { id, uri, root: message.root, path: run.path, target: original.target,
      canonicalRoot: original.canonicalRoot, originalHash: hash(original.text), text: proposal.text,
      selection: { root: message.root, groupId: message.groupId, stageIndex: message.stageIndex,
        runId: run.id, commandIndex: message.commandIndex }, reviewed: false };
    pending = plan;
    post('authorPlan', { root: plan.root, id, requestId: message.requestId, text: plan.text,
      path: plan.path, runId: run.id, commandIndex: message.commandIndex, warnings: proposal.warnings || [] });
    const document = await vscode.workspace.openTextDocument(uri);
    if (pending !== plan || disposed) return;
    await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, preview: true });
  }

  async function diff(message) {
    const plan = token(message);
    await unchanged(plan);
    await vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(plan.target), plan.uri,
      `Review launcher: ${path.basename(plan.path)}`, { preview: true });
    current(plan.root);
    if (pending !== plan) return;
    plan.reviewed = true;
    post('authorReviewed', { root: plan.root, id: plan.id });
  }

  async function saveNew(message) {
    const plan = token(message);
    await unchanged(plan);
    const base = path.basename(plan.path, path.extname(plan.path)) + '-edited.sh';
    const uri = await vscode.window.showSaveDialog({ title: 'Save complete Slurm launcher as a new file',
      defaultUri: vscode.Uri.file(path.join(path.dirname(plan.target), base)),
      filters: { 'Shell launchers': ['sh'] }, saveLabel: 'Create launcher' });
    if (!uri) { post('authorCancelled', { root: plan.root, id: plan.id }); return; }
    await unchanged(plan);
    if (uri.scheme && uri.scheme !== 'file' || !uri.fsPath || path.extname(uri.fsPath).toLowerCase() !== '.sh') {
      throw new Error('Choose a .sh file inside this repository.');
    }
    const requested = path.resolve(uri.fsPath);
    if (!contained(plan.canonicalRoot, requested)) throw new Error('The new launcher must be inside this repository.');
    const parent = await fs.promises.realpath(path.dirname(requested));
    if (!contained(plan.canonicalRoot, parent)) throw new Error('The destination directory resolves outside this repository.');
    const target = path.join(parent, path.basename(requested));
    if (await dirty(target)) throw new Error('The destination has unsaved edits in VS Code. Choose another name.');
    current(plan.root);
    if (pending !== plan) throw new Error('This draft is no longer active. Prepare a new preview.');
    // Exclusive creation prevents overwriting a file or following an existing symlink.
    let handle;
    try {
      handle = await fs.promises.open(target, 'wx', 0o666);
      await handle.writeFile(plan.text, 'utf8');
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error('That file already exists. Choose a new name, or review and apply a change to an original launcher.');
      throw error;
    } finally { if (handle) await handle.close(); }
    if (pending === plan) pending = undefined;
    post('authorSaved', { root: plan.root, id: plan.id, path: path.relative(plan.canonicalRoot, target), mode: 'create' });
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
    await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, preview: false });
  }

  async function apply(message) {
    const plan = token(message);
    if (!plan.reviewed) throw new Error('Open the native diff before applying this launcher change.');
    await unchanged(plan);
    const uri = vscode.Uri.file(plan.target), document = await vscode.workspace.openTextDocument(uri);
    if (document.isDirty || hash(document.getText()) !== plan.originalHash) {
      pending = undefined;
      throw new Error('The launcher editor changed after preview. Save or undo its edits and prepare again.');
    }
    current(plan.root);
    if (pending !== plan) throw new Error('This draft is no longer active. Prepare a new preview.');
    const edit = new vscode.WorkspaceEdit();
    edit.replace(uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), plan.text);
    if (!(await vscode.workspace.applyEdit(edit))) throw new Error('VS Code could not apply the reviewed edit. The launcher was not saved.');
    if (pending === plan) pending = undefined;
    if (!(await document.save())) throw new Error('The reviewed change is in the editor, but could not be saved. Save or undo it in VS Code.');
    post('authorSaved', { root: plan.root, id: plan.id, path: plan.path, mode: 'modify' });
  }

  async function handle(message) {
    if (!message || !['authorPrepare', 'authorDiff', 'authorSaveNew', 'authorApply', 'authorDiscard'].includes(message.type)) return false;
    if (pending && getSnapshot()?.root !== pending.root) { pending = undefined; generation++; }
    try {
      if (message.type === 'authorDiscard') {
        current(message.root);
        if (!message.id || pending?.id === message.id) { pending = undefined; generation++; }
      } else if (message.type === 'authorPrepare') await prepare(message);
      else if (message.type === 'authorDiff') await diff(message);
      else {
        if (writing) throw new Error('A launcher save is already in progress.');
        writing = true;
        try { if (message.type === 'authorApply') await apply(message); else await saveNew(message); }
        finally { writing = false; }
      }
    } catch (error) {
      post('authorError', { root: message.root, id: message.id, requestId: message.requestId, message: error.message });
    }
    return true;
  }

  return { handle, dispose() { disposed = true; generation++; pending = undefined; provider.dispose(); } };
}

module.exports = { createAuthoring };
