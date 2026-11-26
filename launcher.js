'use strict';

// Pure source transformation. The extension owns review, file access and saving.
// This module neither evaluates shell text nor imports experiment code.
const MAX_SOURCE = 2 * 1024 * 1024;
const MAX_COMMAND = 256 * 1024;
const PYTHON = /^python(?:\d+(?:\.\d+)*)?$/;
const NO_SRUN_VALUE = new Set(['--exclusive', '--overlap', '--unbuffered', '-u']);

function fail(message) { throw new Error(message); }
function basename(value) { return value.replace(/\\/g, '/').split('/').pop(); }
function checkedText(value, label, limit = MAX_COMMAND) {
  if (typeof value !== 'string' || value.length > limit || value.includes('\0')) {
    fail(`${label} must be bounded text without NUL characters.`);
  }
  return value;
}

function shellQuote(value) {
  checkedText(value, 'Argument');
  // Every supplied argument is a literal, including strings that look like shell.
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

/** A deliberately small shell lexer with physical source offsets. */
function lex(text, {allowExpansions = false} = {}) {
  checkedText(text, 'Command');
  const tokens = [];
  let at = 0, commentStart = null;
  while (at < text.length) {
    while (at < text.length && /[ \t\r\n]/.test(text[at])) at++;
    if (at === text.length) break;
    if (text[at] === '#') { commentStart = at; break; }
    const start = at;
    let value = '', quote = null, dynamic = false, present = false;
    while (at < text.length) {
      const char = text[at];
      if (!quote && /[ \t\r\n]/.test(char)) break;
      if (quote === "'") {
        if (char === "'") quote = null; else value += char;
        at++; present = true; continue;
      }
      if (char === "'" && !quote) { quote = "'"; at++; present = true; continue; }
      if (char === '"') { quote = quote === '"' ? null : '"'; at++; present = true; continue; }
      if (char === '\\') {
        if (at + 1 >= text.length) fail('A trailing shell continuation is incomplete.');
        if (text[at + 1] === '\n') { at += 2; continue; }
        if (text.slice(at + 1, at + 3) === '\r\n') { at += 3; continue; }
        const next = text[at + 1];
        if (quote === '"' && !['$', '`', '"', '\\'].includes(next)) value += '\\';
        value += next; at += 2; present = true; continue;
      }
      if (char === '`' || (char === '$' && text[at + 1] === '(')) {
        fail('Command substitution is unsupported; use literal arguments.');
      }
      if (char === '$') dynamic = true;
      if (!quote && /[;&|<>()]/.test(char)) {
        fail('Shell operators, redirections and inline control flow cannot be transformed safely.');
      }
      if (!quote && /[*?\[\]{}~]/.test(char)) dynamic = true;
      value += char; at++; present = true;
    }
    if (quote) fail('Unbalanced shell quoting cannot be transformed safely.');
    if (!present) continue;
    if (dynamic && !allowExpansions) fail('Pasted commands must use literal values; shell expansion is unsupported.');
    tokens.push({value, start, end: at, dynamic});
    if (tokens.length > 8192) fail('The command contains too many arguments.');
  }
  return {tokens, commentStart};
}

function commandStructure(text, options) {
  const result = lex(text, {allowExpansions: true}), tokens = result.tokens;
  let pos = 0;
  // Preserve only known command wrappers. In particular, never skip if/then/!.
  while (pos < tokens.length) {
    const token = tokens[pos], name = basename(token.value);
    if (token.value === 'exec' || token.value === 'env' || /^[A-Za-z_]\w*=/.test(token.value)) {
      pos++; continue;
    }
    if (name === 'srun' && !token.dynamic) {
      pos++;
      while (pos < tokens.length && tokens[pos].value.startsWith('-')) {
        const flag = tokens[pos++].value;
        if (flag === '--') break;
        if (!flag.includes('=') && !NO_SRUN_VALUE.has(flag)) {
          if (pos >= tokens.length || tokens[pos].value.startsWith('-')) fail('An srun option has no unambiguous value.');
          pos++;
        }
      }
      continue;
    }
    break;
  }
  const interpreterToken = tokens[pos];
  // Existing launchers use ~/.conda/.../python. Preserve this original shell
  // prefix verbatim; permit only a literal current-user tilde path here.
  const tildeInterpreter = interpreterToken &&
    /^~\/(?:[A-Za-z0-9_.-]+\/)*python(?:\d+(?:\.\d+)*)?$/.test(interpreterToken.value) &&
    text.slice(interpreterToken.start, interpreterToken.end) === interpreterToken.value;
  if (!interpreterToken || (interpreterToken.dynamic && !tildeInterpreter) || !PYTHON.test(basename(interpreterToken.value))) {
    fail('Expected one Python invocation, optionally preceded by env, exec or srun.');
  }
  if (!options?.allowExpansions && tokens.some(token => token.dynamic && token !== interpreterToken)) {
    fail('Pasted commands must use literal values; shell expansion is unsupported.');
  }
  const interpreter = tokens[pos++].value;
  while (pos < tokens.length && tokens[pos].value.startsWith('-') && tokens[pos].value !== '-m') {
    const flag = tokens[pos++];
    if (flag.dynamic || flag.value.startsWith('-c') || flag.value === '-') fail('Inline Python code is unsupported.');
    if (flag.value === '--') break;
    if (['-W', '-X', '--check-hash-based-pycs'].includes(flag.value)) {
      if (pos >= tokens.length || tokens[pos].dynamic) fail('Python options must have literal values.');
      pos++;
    }
  }
  const module = tokens[pos]?.value === '-m';
  if (module) pos++;
  const entryToken = tokens[pos++];
  if (!entryToken || entryToken.dynamic ||
      (module ? !/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(entryToken.value) : !entryToken.value.endsWith('.py'))) {
    fail('The Python entry point must be a literal module or .py path.');
  }
  return {...result, interpreter, module, entry: entryToken.value,
    entryEnd: entryToken.end, args: tokens.slice(pos).map(token => token.value)};
}

/** Parse one literal pasted command, never executing it. */
function parseCommand(text) {
  checkedText(text, 'Pasted command');
  // Permit displayed multiline commands only when the physical lines continue.
  const continued = text.replace(/\\\r?\n/g, '');
  if (/[\r\n]/.test(continued.trim())) fail('Paste a single command; join continued lines with a backslash.');
  return commandStructure(text.trim(), {allowExpansions: false});
}

function physicalLines(text) {
  const lines = [];
  const expression = /([^\r\n]*)(\r\n|\n|\r|$)/g;
  let match;
  while ((match = expression.exec(text)) && match[0].length) {
    lines.push({text: match[1], eol: match[2], start: match.index,
      contentEnd: match.index + match[1].length});
  }
  return lines;
}

function sourceSpan(sourceText, command, path) {
  const line = command.source?.line;
  if (!Number.isInteger(line) || line < 1 || command.source.path !== path) fail('The invocation has no valid launcher source location.');
  const lines = physicalLines(sourceText);
  if (line > lines.length) fail('The launcher changed since scanning. Scan again before generating.');
  let end = line - 1, logical = '';
  for (;;) {
    const physical = lines[end], stripped = physical.text.trim();
    const continuation = stripped.endsWith('\\');
    if (continuation && (!physical.text.endsWith('\\') || /\\\\$/.test(physical.text))) {
      fail('An ambiguous shell continuation cannot be transformed safely.');
    }
    logical += (logical ? ' ' : '') + stripped.replace(/\\+$/, '').trimEnd();
    if (!continuation) break;
    if (!physical.eol || end + 1 >= lines.length) fail('A shell continuation is incomplete.');
    end++;
  }
  if (typeof command.raw !== 'string' || logical !== command.raw.trim()) {
    fail('The launcher changed since scanning or contains inline shell control flow. Scan again or edit it manually.');
  }
  return {line, endLine: end + 1, start: lines[line - 1].start,
    end: lines[end].contentEnd, text: sourceText.slice(lines[line - 1].start, lines[end].contentEnd)};
}

function draftArguments(draft, parameters) {
  if (!draft || typeof draft !== 'object' || !Array.isArray(parameters) || parameters.length > 1024 ||
      !draft.values || typeof draft.values !== 'object' || Array.isArray(draft.values) ||
      !Array.isArray(draft.order) || !Array.isArray(draft.positionals)) fail('The parameter draft is invalid.');
  if (draft.errors && Object.keys(draft.errors).length) fail('Fix invalid parameter values before generating.');
  const known = new Map();
  for (const parameter of parameters) {
    if (!parameter || typeof parameter.id !== 'string' || typeof parameter.name !== 'string' ||
        !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(parameter.name) || known.has(parameter.id)) {
      fail('The parameter definitions are invalid.');
    }
    known.set(parameter.id, parameter);
  }
  if (Object.keys(draft.values).some(id => !known.has(id)) ||
      draft.order.some(id => typeof id !== 'string' || !known.has(id))) fail('The draft contains an unknown parameter.');
  const args = draft.positionals.slice(), order = [...new Set([...draft.order, ...known.keys()])];
  for (const id of order) {
    const values = Object.prototype.hasOwnProperty.call(draft.values, id) ? draft.values[id] : null;
    if (values === null) continue;
    if (!Array.isArray(values)) fail('Parameter values must be literal string arrays or omitted.');
    args.push('--' + known.get(id).name, ...values);
  }
  if (args.length > 8192) fail('The draft contains too many arguments.');
  let length = 0;
  for (const value of args) {
    checkedText(value, 'Parameter value');
    length += value.length;
    if (/[\r\n]/.test(value)) fail('Parameter values must fit on one physical line.');
  }
  if (length > MAX_COMMAND) fail('The generated argument list is too large.');
  return args;
}

/** Replace exactly one scanned invocation in a complete launcher template. */
function buildPlan({sourceText, run, commandIndex, draft, parameters, commandText}) {
  checkedText(sourceText, 'Launcher source', MAX_SOURCE);
  if (!run || typeof run.path !== 'string' || !Array.isArray(run.commands) ||
      !Number.isInteger(commandIndex) || commandIndex < 0 || commandIndex >= run.commands.length) {
    fail('Choose a valid observed launcher invocation.');
  }
  const command = run.commands[commandIndex], span = sourceSpan(sourceText, command, run.path);
  const original = commandStructure(span.text, {allowExpansions: true});
  if (original.entry !== command.entry || original.module !== Boolean(command.module) || original.interpreter !== command.interpreter) {
    fail('The Python entry point no longer matches the scanned launcher. Scan again.');
  }
  const comment = original.commentStart === null ? '' : span.text.slice(original.commentStart);
  if (/[\r\n]/.test(comment) || comment.endsWith('\\')) fail('A continued shell comment cannot be transformed safely.');
  let args;
  const warnings = ['Only the selected invocation is replaced; all other commands, SBATCH settings and setup remain in the template.'];
  if (commandText !== undefined) {
    const pasted = parseCommand(commandText);
    if (pasted.entry !== original.entry || pasted.module !== original.module) {
      fail('The pasted command must use the selected Python entry point and module/script form.');
    }
    args = pasted.args;
    warnings.push('The pasted command supplies arguments only; the template interpreter, srun options and environment prefix are preserved.');
    if (pasted.commentStart !== null) warnings.push('The pasted comment is ignored; the original launcher comment is preserved.');
  } else args = draftArguments(draft, parameters);
  const suffix = args.length ? ' ' + args.map(shellQuote).join(' ') : '';
  const replacement = span.text.slice(0, original.entryEnd) + suffix + (comment ? ' ' + comment : '');
  const text = sourceText.slice(0, span.start) + replacement + sourceText.slice(span.end);
  if (text.length > MAX_SOURCE + MAX_COMMAND * 2) fail('The generated launcher is too large.');
  if (command.conditional) warnings.push('The invocation remains inside its original shell control flow; execution and repetition are unchanged by this preview.');
  if (original.tokens.some(token => token.start >= original.entryEnd && token.dynamic)) {
    warnings.push('Shell variables and expansions in the selected argument list are replaced by literal draft values.');
  }
  return {text, originalText: sourceText, replacement,
    source: {path: run.path, line: span.line, endLine: span.endLine}, warnings};
}

module.exports = {buildPlan, parseCommand, shellQuote};
