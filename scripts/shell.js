'use strict';

const path = require('node:path');
const { findRoot, readState } = require('./lib');

function commands(source, powershell = false) {
  const groups = [];
  let words = [], redirects = [], word = '', started = false, redirect = '', docs = [], quote = '', depth = 0;
  const emit = () => {
    if (!started) return;
    if (redirect) {
      if (/^<<-?$/.test(redirect)) docs.push({ end: word, tabs: redirect === '<<-' });
      else if (redirect.includes('>')) redirects.push(word);
      redirect = '';
    } else words.push(word);
    word = '';
    started = false;
  };
  const finish = () => {
    emit();
    if (words.length || redirects.length) groups.push({ words, redirects });
    words = [];
    redirects = [];
    redirect = '';
  };
  function expansion(i, closing) {
    const start = i;
    let nested = 0, q = '';
    for (; i < source.length; i++) {
      const ch = source[i];
      if (ch === '\\') { i++; continue; }
      if (q) { if (ch === q) q = ''; continue; }
      if (ch === closing && !nested) break;
      if (ch === '"' || ch === "'" || (ch === '\x60' && closing !== '\x60')) q = ch;
      else if (ch === '(' && closing === ')') nested++;
      else if (ch === ')' && nested) nested--;
    }
    groups.push(...commands(source.slice(start, i), powershell));
    return i;
  }
  for (let i = 0; i < source.length; i++) {
    const ch = source[i], next = source[i + 1];
    if (quote === "'") {
      if (ch === quote) quote = '';
      else word += ch;
      continue;
    }
    if ((!powershell && ch === '\\') || (powershell && ch === '\x60')) {
      if (next === '\n') i++;
      else if (next && (powershell || /[\s"'\\$;&|<>()\x60]/.test(next))) { word += next; started = true; i++; }
      else { word += ch; started = true; }
      continue;
    }
    if (ch === '$' && next === '(') { started = true; i = expansion(i + 2, ')'); word += '$()'; continue; }
    if (!powershell && ch === '\x60') { started = true; i = expansion(i + 1, '\x60'); word += '\x60\x60'; continue; }
    if (quote) {
      if (ch === quote) quote = '';
      else word += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; started = true; continue; }
    if (ch === '#' && !started) { while (i + 1 < source.length && source[i + 1] !== '\n') i++; continue; }
    if (ch === '>' || ch === '<') {
      if (/^\d+$/.test(word)) { word = ''; started = false; }
      emit();
      redirect = ch;
      while (source[i + 1] && /[<>-]/.test(source[i + 1])) redirect += source[++i];
      if (source[i + 1] === '&') redirect += source[++i];
      continue;
    }
    if (ch === '\n' || /[;&|(){}]/.test(ch)) {
      finish();
      if (ch === '\n') {
        for (const doc of docs) {
          for (;;) {
            let end = source.indexOf('\n', i + 1);
            if (end < 0) end = source.length;
            const line = source.slice(i + 1, end).replace(/\r$/, '');
            i = end;
            if ((doc.tabs ? line.replace(/^\t+/, '') : line) === doc.end || i >= source.length) break;
          }
        }
        docs = [];
      }
    } else if (/\s/.test(ch)) emit();
    else { word += ch; started = true; }
  }
  finish();
  return groups;
}
const commandName = word => (word || '').split(/[/\\]/).pop().replace(/\.exe$/i, '').toLowerCase();
const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/;
function skipOptions(words, withValue) {
  let i = 0;
  for (; i < words.length; i++) {
    const word = words[i];
    if (word === '--') return i + 1;
    if (assignment.test(word)) continue;
    if (!word.startsWith('-') || word === '-') break;
    if (withValue.includes(word)) i++;
  }
  return i;
}
const wrappers = {
  sudo: ['-u', '-g', '-h', '-p', '-C', '-R', '-D', '--user', '--group', '--host', '--prompt', '--chdir'],
  env: ['-u', '--unset', '-C', '--chdir'],
  xargs: ['-I', '-i', '-L', '-l', '-n', '-P', '-s', '-d', '-E', '-a', '--max-args', '--replace'],
  time: ['-o', '--output', '-f', '--format'], command: [], exec: ['-a'], nohup: [], nice: ['-n', '--adjustment'],
  'if': [], then: [], elif: [], else: [], do: [], '!': [], '&': []
};
function simpleCommands(source, powershell = false, depth = 0) {
  if (depth > 16) return [];
  return commands(source, powershell).flatMap(group => {
    let words = group.words, env = {};
    while (words.length) {
      if (assignment.test(words[0])) {
        const equal = words[0].indexOf('=');
        env[words[0].slice(0, equal)] = words[0].slice(equal + 1);
        words = words.slice(1);
        continue;
      }
      const name = commandName(words[0]);
      if (!Object.hasOwn(wrappers, name)) break;
      words = words.slice(1);
      const options = skipOptions(words, wrappers[name]);
      for (const word of words.slice(0, options).filter(word => assignment.test(word) && !word.startsWith('-'))) {
        const equal = word.indexOf('=');
        env[word.slice(0, equal)] = word.slice(equal + 1);
      }
      words = words.slice(options);
    }
    const name = commandName(words[0]), args = words.slice(1);
    const simple = { ...group, name, args, env };
    if (/^(?:bash|sh|zsh|dash|ksh|pwsh|powershell|cmd)$/.test(name)) {
      const at = args.findIndex(arg => /^(?:-[a-z]*c[a-z]*|-command|\/c)$/i.test(arg));
      if (at >= 0 && args[at + 1]) {
        return [simple, ...simpleCommands(args[at + 1], /^(?:pwsh|powershell)$/.test(name), depth + 1)
          .map(item => ({ ...item, env: { ...env, ...item.env } }))];
      }
    }
    return [simple];
  });
}
const isShell = tool => ['Bash', 'PowerShell'].includes(tool);
function deny(reason) {
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
    permissionDecisionReason: 'kodforge: ' + reason } }));
}
function hook(callback, { onError } = {}) {
  if (!['deny', 'deny-always', 'report', 'open'].includes(onError)) {
    throw new Error('hook() requires an onError mode: deny, deny-always, report, or open.');
  }
  let data = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { data += chunk; });
  process.stdin.on('end', () => {
    let input, cwd = process.cwd(), root = null;
    try {
      input = JSON.parse(data);
      cwd = input.cwd || process.cwd();
      root = findRoot(cwd);
      callback(input, cwd, root, root && readState(root));
    } catch (error) {
      const message = error?.message || String(error);
      let activeRoot = root;
      if (!activeRoot && onError === 'deny') {
        try { activeRoot = findRoot(input?.cwd || process.cwd()); } catch {}
      }
      if (onError === 'deny-always' || onError === 'deny' && activeRoot) {
        deny('guard error, denied for safety: ' + message +
          '. Fix the cause, or ask the developer to repair or remove .kodforge/state.json outside Claude.');
      } else if (onError === 'report') {
        console.error('kodforge: ' + path.basename(process.argv[1] || 'hook') +
          ' failed; workflow evidence was not recorded: ' + message);
        process.exitCode = 2;
      } else {
        console.error('kodforge: ' + message);
        process.exitCode = 1;
      }
    }
  });
}

module.exports = { simpleCommands, skipOptions, isShell, deny, hook };
