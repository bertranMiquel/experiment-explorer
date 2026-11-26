'use strict';
// Host-only checks use disposable fixtures, never experiment launchers.
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const {createAuthoring} = require('./authoring.js');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'experiment-authoring-'));
const root = path.join(directory, 'repository'), outside = path.join(directory, 'outside');
fs.mkdirSync(path.join(root, 'runfiles'), {recursive:true}); fs.mkdirSync(outside);
const sourcePath = path.join(root, 'runfiles', 'example.sh');
const original = '#!/bin/bash\n#SBATCH --job-name=example\nmodule load python\nsrun --cpus-per-task=4 /env/bin/python -m src.example --dataset old\necho done\n';
const command = {source:{path:'runfiles/example.sh',line:4},
  raw:'srun --cpus-per-task=4 /env/bin/python -m src.example --dataset old',
  interpreter:'/env/bin/python',module:true,entry:'src.example'};
const run = {id:'runfiles/example.sh',path:'runfiles/example.sh',commands:[command]};
const group = {id:'group-example',members:[run.id],stages:[{entry:command.entry,module:true,
  parameters:[{id:'dataset:0',name:'dataset'}],combinations:[{occurrences:[{run:run.id,command:0}]}]}]};
const initialSnapshot = {root,runs:[run],groups:[group]};
let snapshot = initialSnapshot, provider, saveTarget, rejectDiff = false, edits = [], messages = [], shown = [], diffCalls = [];
const documents = new Map();
const fileUri = target => ({scheme:'file',fsPath:target,toString:()=>`file:${target}`});
const vscode = {
  Uri:{file:fileUri,parse:value=>({scheme:value.split(':')[0],toString:()=>value})},
  ViewColumn:{Beside:2},
  Range:class {constructor(start,end) {Object.assign(this,{start,end});}},
  WorkspaceEdit:class {constructor(){this.replacements=[];} replace(uri,range,text){this.replacements.push({uri,range,text});}},
  workspace:{
    get textDocuments(){return [...documents.values()];},
    registerTextDocumentContentProvider(_,value){provider=value;return {dispose(){provider=null;}};},
    async openTextDocument(uri){
      if (uri.scheme !== 'file') return {uri,getText:()=>provider.provideTextDocumentContent(uri),isDirty:false};
      if (!documents.has(uri.fsPath)) {
        const document = {uri,_text:fs.readFileSync(uri.fsPath,'utf8'),isDirty:false,version:1,
          getText(){return this._text;},positionAt(offset){return {line:0,character:offset};},
          async save(){fs.writeFileSync(uri.fsPath,this._text);this.isDirty=false;return true;}};
        documents.set(uri.fsPath,document);
      }
      return documents.get(uri.fsPath);
    },
    async applyEdit(edit){
      edits.push(edit);
      for(const replacement of edit.replacements){
        const document = await this.openTextDocument(replacement.uri);
        document._text=replacement.text;document.isDirty=true;document.version++;
      }
      return true;
    }
  },
  window:{async showTextDocument(document){shown.push(document);},async showSaveDialog(){return saveTarget;}},
  commands:{async executeCommand(...args){diffCalls.push(args);if(rejectDiff)throw new Error('Diff unavailable');}}
};
const author = createAuthoring({vscode,getSnapshot:()=>snapshot,post:message=>messages.push(message)});
const base = {root,groupId:group.id,stageIndex:0,runId:run.id,commandIndex:0,
  draft:{values:{'dataset:0':['new data']},order:['dataset:0'],positionals:[]},requestId:8};
const last = () => messages[messages.length-1];
async function prepare(extra={}){
  await author.handle({type:'authorPrepare',...base,...extra});
  assert.equal(last().type,'authorPlan',JSON.stringify(last()));
  return last();
}
async function send(type,plan,extra={}) {await author.handle({type,root,id:plan.id,...extra});return last();}
function reset(){
  snapshot=initialSnapshot;fs.writeFileSync(sourcePath,original);documents.clear();
  saveTarget=undefined;rejectDiff=false;edits=[];messages=[];shown=[];diffCalls=[];
}

(async()=>{
  try {
    reset();
    assert.equal(await author.handle({type:'unrelated'}),false);
    let plan=await prepare();
    assert.equal(plan.requestId,8);
    assert.equal(fs.readFileSync(sourcePath,'utf8'),original,'prepare cannot write the launcher');
    assert.match(plan.text,/module load python/);
    assert.match(plan.text,/srun --cpus-per-task=4 \/env\/bin\/python -m src.example '--dataset' 'new data'/);
    assert.equal(shown[0].getText(),plan.text,'the full preview is available in a readonly virtual document');
    assert.equal(edits.length,0);
    await send('authorApply',plan);
    assert.match(last().message,/native diff/);assert.equal(edits.length,0);
    rejectDiff=true;await send('authorDiff',plan);assert.equal(last().type,'authorError');
    await send('authorApply',plan);assert.match(last().message,/native diff/);
    rejectDiff=false;await send('authorDiff',plan);
    assert.equal(last().type,'authorReviewed');assert.equal(diffCalls.at(-1)[0],'vscode.diff');
    assert.equal(diffCalls.at(-1)[1].fsPath,sourcePath);
    await send('authorApply',plan);
    assert.equal(last().type,'authorSaved');assert.equal(last().mode,'modify');
    assert.equal(fs.readFileSync(sourcePath,'utf8'),plan.text);assert.equal(edits.length,1);
    await send('authorApply',plan);assert.equal(last().type,'authorError','a saved token cannot be replayed');

    reset();plan=await prepare();await send('authorSaveNew',plan);
    assert.equal(last().type,'authorCancelled');assert.equal(fs.readFileSync(sourcePath,'utf8'),original);
    const created=path.join(root,'runfiles','new.sh');saveTarget=fileUri(created);
    await send('authorSaveNew',plan);
    assert.equal(last().type,'authorSaved');assert.equal(last().mode,'create');
    assert.equal(fs.readFileSync(created,'utf8'),plan.text);assert.equal(fs.statSync(created).mode&0o111,0);
    assert.equal(fs.readFileSync(sourcePath,'utf8'),original);
    plan=await prepare();saveTarget=fileUri(created);await send('authorSaveNew',plan);
    assert.match(last().message,/already exists/);assert.equal(fs.readFileSync(created,'utf8'),plan.text);
    saveTarget=fileUri(path.join(root,'not-shell.txt'));await send('authorSaveNew',plan);
    assert.match(last().message,/\.sh file/);assert.ok(!fs.existsSync(saveTarget.fsPath));
    saveTarget=fileUri(path.join(outside,'escape.sh'));await send('authorSaveNew',plan);
    assert.match(last().message,/inside this repository/);assert.ok(!fs.existsSync(saveTarget.fsPath));
    fs.symlinkSync(outside,path.join(root,'escaped-parent'),'dir');
    saveTarget=fileUri(path.join(root,'escaped-parent','new.sh'));await send('authorSaveNew',plan);
    assert.match(last().message,/resolves outside/);assert.ok(!fs.existsSync(path.join(outside,'new.sh')));

    reset();plan=await prepare();await send('authorDiff',plan);
    fs.appendFileSync(sourcePath,'# changed elsewhere\n');await send('authorApply',plan);
    assert.match(last().message,/changed after preview/);assert.equal(edits.length,0);
    assert.match(fs.readFileSync(sourcePath,'utf8'),/changed elsewhere/);
    reset();const document=await vscode.workspace.openTextDocument(fileUri(sourcePath));document.isDirty=true;
    await author.handle({type:'authorPrepare',...base});assert.match(last().message,/unsaved edits/);
    assert.equal(last().requestId,8);assert.equal(edits.length,0);
    document.isDirty=false;plan=await prepare();await send('authorDiff',plan);document.isDirty=true;
    await send('authorApply',plan);assert.match(last().message,/unsaved edits/);assert.equal(edits.length,0);

    reset();plan=await prepare();await send('authorDiff',plan);snapshot={...initialSnapshot,root:outside};
    await send('authorApply',plan);assert.equal(last().type,'authorError');assert.equal(edits.length,0);
    snapshot=initialSnapshot;await send('authorApply',plan);assert.match(last().message,/no longer active/);
    plan=await prepare();await send('authorDiscard',plan);await send('authorDiff',plan);
    assert.match(last().message,/no longer active/);
    plan=await prepare();await author.handle({type:'authorPrepare',...base,stageIndex:1});
    assert.equal(last().type,'authorError');await send('authorDiff',plan);assert.match(last().message,/no longer active/);
    await author.handle({type:'authorPrepare',...base,root:outside});assert.equal(last().type,'authorError');

    reset();
    const external=path.join(outside,'external.sh');fs.writeFileSync(external,original);
    fs.symlinkSync(external,path.join(root,'runfiles','external.sh'));
    const linkedRun={...run,id:'linked',path:'runfiles/external.sh'};
    snapshot={root,runs:[linkedRun],groups:[{...group,members:['linked'],stages:[{...group.stages[0],combinations:[{occurrences:[{run:'linked',command:0}]}]}]}]};
    await author.handle({type:'authorPrepare',...base,runId:'linked'});
    assert.match(last().message,/resolves outside/);assert.equal(fs.readFileSync(external,'utf8'),original);
    const pythonSource=path.join(root,'actual.py');fs.writeFileSync(pythonSource,'print("preserve this Python source")\n');
    const alias=path.join(root,'runfiles','python-alias.sh');fs.symlinkSync(pythonSource,alias);
    const pythonAlias={...run,id:'python-alias',path:'runfiles/python-alias.sh'};
    snapshot={root,runs:[pythonAlias],groups:[{...group,members:['python-alias'],stages:[{...group.stages[0],combinations:[{occurrences:[{run:'python-alias',command:0}]}]}]}]};
    await author.handle({type:'authorPrepare',...base,runId:'python-alias'});
    assert.match(last().message,/resolve to a \.sh file/);
    assert.equal(fs.readFileSync(pythonSource,'utf8'),'print("preserve this Python source")\n');
    reset();
    await author.handle({type:'authorPrepare',...base,commandText:'python -m src.example --dataset pasted'});
    assert.equal(last().type,'authorPlan');assert.match(last().text,/'pasted'/);
    assert.equal(fs.readFileSync(sourcePath,'utf8'),original);
    author.dispose();assert.equal(provider,null);
    console.log('PASS: launcher draft preview/diff, explicit apply, exclusive creation, cancellation, stale/dirty source, root/token isolation and symlink containment.');
  } finally {author.dispose();fs.rmSync(directory,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
