'use strict';
const assert = require('node:assert/strict');
const {buildPlan, parseCommand, shellQuote} = require('./launcher');

let checks = 0;
function check(name, fn) {
  try { fn(); checks++; }
  catch (error) { error.message = `${name}: ${error.message}`; throw error; }
}
function fixture(command, {prefix = '#!/bin/bash\n#SBATCH --job-name=example\nmodule load python\n', suffix = '\necho finished\n', line = 4,
  interpreter = 'python', entry = 'src.run_homo_dir', module = true, conditional = false} = {}) {
  const sourceText = prefix + command + suffix;
  const raw = command.split(/\r?\n/).map(value => value.trim().replace(/\\+$/, '').trimEnd()).join(' ');
  return {sourceText, commandIndex: 0, run: {path: 'runfiles/homo_dir/example.sh', commands: [
    {source: {path: 'runfiles/homo_dir/example.sh', line}, raw, interpreter, entry, module, conditional}
  ]}};
}
const parameters = [{id: 'dataset:0', name: 'dataset'}, {id: 'alpha:0', name: 'alpha'}, {id: 'normalize:0', name: 'normalize'}];
function draft(dataset = 'actor') {
  return {values: {'dataset:0': [dataset], 'alpha:0': ['0.5'], 'normalize:0': []},
    order: ['dataset:0', 'alpha:0', 'normalize:0'], positionals: [], errors: {}};
}
function generate(input, overrides = {}) { return buildPlan({...input, parameters, draft: draft(), ...overrides}); }

check('complete source and only one of twelve invocations changes', () => {
  const prefix = '#!/bin/bash\n#SBATCH --job-name=complete\n#SBATCH --gres=gpu:1\nDATASETS=(actor chameleon)\nmodule load python\n';
  const commands = Array.from({length: 12}, (_, index) => `srun python -m src.run_homo_dir --dataset actor --alpha ${index}`);
  const sourceText = prefix + commands.join('\n') + '\n# Keep this comment\necho done\n';
  const run = {path: 'runfiles/example.sh', commands: commands.map((raw, index) => ({raw,
    source: {path: 'runfiles/example.sh', line: 6 + index}, interpreter: 'python', module: true, entry: 'src.run_homo_dir'}))};
  const plan = generate({sourceText, run, commandIndex: 7});
  assert.equal(plan.originalText, sourceText);
  assert.equal(plan.text, sourceText.replace(commands[7] + '\n', "srun python -m src.run_homo_dir '--dataset' 'actor' '--alpha' '0.5' '--normalize'\n"));
  assert.deepEqual(plan.source, {path: run.path, line: 13, endLine: 13});
  assert.equal(run.commands[7].raw, commands[7]);
});

check('srun, interpreter, environment, Python options and original comment survive', () => {
  const input = fixture('  env OMP_NUM_THREADS=8 srun --ntasks=1 --cpus-per-task="$SLURM_CPUS_PER_TASK" --exclusive /opt/python/bin/python3.11 -u -m src.run_homo_dir --dataset "$DATASET" # source note',
    {interpreter: '/opt/python/bin/python3.11'});
  const plan = generate(input);
  assert.match(plan.replacement, /^  env OMP_NUM_THREADS=8 srun --ntasks=1 --cpus-per-task="\$SLURM_CPUS_PER_TASK" --exclusive \/opt\/python\/bin\/python3\.11 -u -m src\.run_homo_dir /);
  assert.ok(plan.replacement.endsWith("'--normalize' # source note"));
  assert.ok(plan.warnings.some(value => value.includes('replaced by literal')));
});

check('repository-style tilde Python interpreter is retained verbatim', () => {
  const interpreter = '~/.conda/envs/topox/bin/python';
  const input = fixture(`srun ${interpreter} -m src.run_homo_dir --dataset actor`, {interpreter});
  const plan = generate(input);
  assert.ok(plan.replacement.startsWith(`srun ${interpreter} -m src.run_homo_dir `));
  assert.equal(parseCommand(`srun ${interpreter} -m src.run_homo_dir --dataset actor`).interpreter, interpreter);
  assert.throws(() => parseCommand(`python -m src.run_homo_dir --dataset ${interpreter}`), /literal values/);
  assert.throws(() => generate(fixture('srun $PYTHON -m src.run_homo_dir --dataset actor', {interpreter: '$PYTHON'})));
});

check('multi-line source and CRLF are preserved outside selected argument suffix', () => {
  const input = fixture('srun --exclusive \\\r\n  python -u -m src.run_homo_dir \\\r\n  --dataset actor \\\r\n  --alpha 0 # keep', {prefix: '#!/bin/bash\r\n', suffix: '\r\necho done\r\n', line: 2});
  const plan = generate(input);
  assert.equal(plan.text, "#!/bin/bash\r\nsrun --exclusive \\\r\n  python -u -m src.run_homo_dir '--dataset' 'actor' '--alpha' '0.5' '--normalize' # keep\r\necho done\r\n");
  assert.equal(plan.source.endLine, 5);
});

check('literal parameter quoting blocks substitutions and operators', () => {
  const payload = "a'b $(touch /tmp/never-created) `whoami`; rm -rf ~ | echo > out & ${HOME} * #";
  const plan = generate(fixture('python -m src.run_homo_dir --dataset actor'), {draft: draft(payload)});
  assert.equal(parseCommand(plan.replacement).args[1], payload);
  assert.ok(plan.replacement.includes("a'\\''b"));
  assert.equal(shellQuote(''), "''");
});

check('repeat parameters, omitted parameters, arrays and positionals retain draft order', () => {
  const definitions = [...parameters, {id: 'dataset:1', name: 'dataset'}];
  const modified = draft();
  modified.values['dataset:1'] = ['chameleon', 'squirrel'];
  modified.values['alpha:0'] = null;
  modified.order = ['dataset:1', 'dataset:0', 'normalize:0', 'alpha:0'];
  modified.positionals = ['a positional argument'];
  const plan = generate(fixture('python -m src.run_homo_dir --dataset actor'), {parameters: definitions, draft: modified});
  assert.deepEqual(parseCommand(plan.replacement).args,
    ['a positional argument', '--dataset', 'chameleon', 'squirrel', '--dataset', 'actor', '--normalize']);
});

check('literal pasted command changes arguments but keeps original launch prefix', () => {
  const input = fixture('srun --ntasks=8 /env/bin/python3 -u -m src.run_homo_dir --dataset actor # original', {interpreter: '/env/bin/python3'});
  const plan = buildPlan({...input, commandText: "python -m src.run_homo_dir --dataset 'some data' --alpha=0.7 # pasted"});
  assert.equal(plan.replacement, "srun --ntasks=8 /env/bin/python3 -u -m src.run_homo_dir '--dataset' 'some data' '--alpha=0.7' # original");
  assert.ok(plan.warnings.some(value => value.includes('pasted comment')));
});

check('direct Python path and escaped literal pasted arguments are supported', () => {
  const input = fixture('python3 src/train.py --dataset old', {interpreter: 'python3', entry: 'src/train.py', module: false});
  const plan = buildPlan({...input, commandText: "python src/train.py --dataset one\\ two --label 'dollar $HOME'"});
  assert.deepEqual(parseCommand(plan.replacement).args, ['--dataset', 'one two', '--label', 'dollar $HOME']);
});

check('continued pasted command is parsed without evaluating shell', () => {
  const parsed = parseCommand('python -m src.run_homo_dir \\\n  --dataset "actor"');
  assert.deepEqual(parsed.args, ['--dataset', 'actor']);
  assert.equal(parsed.entry, 'src.run_homo_dir');
});

check('stale physical source, line, entry and interpreter evidence are rejected', () => {
  const base = fixture('python -m src.run_homo_dir --dataset actor');
  assert.throws(() => generate({...base, sourceText: base.sourceText.replace('actor', 'squirrel')}), /changed since scanning/);
  for (const patch of [{source: {path: base.run.path, line: 1}}, {entry: 'src.other'}, {interpreter: 'python3'}]) {
    const run = {...base.run, commands: [{...base.run.commands[0], ...patch}]};
    assert.throws(() => generate({...base, run}));
  }
  assert.throws(() => generate({...base, commandIndex: 5}), /valid observed/);
});

check('operators and inline control flow in original source are rejected', () => {
  for (const command of [
    'python -m src.run_homo_dir > results/log',
    'python -m src.run_homo_dir | tee log',
    'python -m src.run_homo_dir && echo done',
    'if true; then python -m src.run_homo_dir; fi',
    'python -m src.run_homo_dir --dataset $(cat datasets.txt)',
    'python -m src.run_homo_dir --dataset `cat datasets.txt`',
    '! python -m src.run_homo_dir',
    'srun echo python -m src.run_homo_dir'
  ]) assert.throws(() => generate(fixture(command)), undefined, command);
});

check('pasted shell expansion, operators, multiple commands and mismatched entry are rejected', () => {
  const base = fixture('python -m src.run_homo_dir --dataset actor');
  for (const commandText of [
    'python -m src.run_homo_dir --dataset $DATASET',
    'python -m src.run_homo_dir --dataset "$DATASET"',
    'python -m src.run_homo_dir --dataset $(id)',
    'python -m src.run_homo_dir; echo nope',
    'python -m src.run_homo_dir\necho nope',
    'python -m src.other --dataset actor',
    'python src.run_homo_dir.py --dataset actor',
    'python -c "print(1)"',
    'python "-cprint(1)" -m src.run_homo_dir',
    'python -m src.run_homo_dir --dataset *',
    'python -m src.run_homo_dir --dataset "unfinished'
  ]) assert.throws(() => buildPlan({...base, commandText}), undefined, commandText);
});

check('invalid and unbounded drafts are refused', () => {
  const base = fixture('python -m src.run_homo_dir --dataset actor');
  for (const values of [null, ['bad'], {'unknown:0': ['x']}, {'dataset:0': [7]}, {'dataset:0': ['nul\0']}, {'dataset:0': ['line\nbreak']}]) {
    assert.throws(() => generate(base, {draft: {...draft(), values}}));
  }
  assert.throws(() => generate(base, {draft: {...draft(), errors: {dataset: 'invalid'}}}), /Fix invalid/);
  assert.throws(() => generate(base, {parameters: [{id: 'dataset:0', name: 'dataset;echo'}]}), /definitions/);
  assert.throws(() => generate(base, {parameters: [{id: 'dataset:0'}]}), /definitions/);
  assert.throws(() => generate(base, {draft: {...draft(), order: ['unknown:0']}}), /unknown/);
  assert.throws(() => parseCommand('python -m src.run_homo_dir ' + 'x'.repeat(300000)), /bounded text/);
});

check('original control flow is retained and explicitly described', () => {
  const input = fixture('  python -m src.run_homo_dir --dataset "$dataset"', {
    prefix: '#!/bin/bash\nfor dataset in actor squirrel; do\n', line: 3, suffix: '\ndone\n', conditional: true});
  const plan = generate(input);
  assert.ok(plan.text.startsWith('#!/bin/bash\nfor dataset in actor squirrel; do\n'));
  assert.ok(plan.text.endsWith('\ndone\n'));
  assert.ok(plan.warnings.some(value => value.includes('control flow')));
});

check('ambiguous continuations and continued comments are refused', () => {
  for (const command of ['python -m src.run_homo_dir \\  \n --dataset actor', 'python -m src.run_homo_dir \\\\\n --dataset actor',
    'python -m src.run_homo_dir # comment \\\n --dataset actor']) {
    assert.throws(() => generate(fixture(command)));
  }
});

console.log(`PASS: ${checks} launcher generation checks; complete templates, selected invocation, literal arguments, stale evidence and complex-shell refusal.`);
