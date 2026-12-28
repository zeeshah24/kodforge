'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const lib = require('./lib');
const { workflow, slug, readJsonl, appendJsonl } = lib;

const defaults = require('../kodforge.config.json');
const pluginVersion = require('../.claude-plugin/plugin.json').version;
const commandNames = ['test', 'typecheck', 'build', 'lint'];
function merge(base, extra) {
  const entries = Object.entries(base).map(([k, value]) => {
    const other = Object.hasOwn(extra, k) ? extra[k] : undefined;
    return [k, value && other && typeof value === 'object' && typeof other === 'object' && !Array.isArray(value)
      ? merge(value, other) : other ?? value];
  });
  return Object.fromEntries([...Object.entries(extra), ...entries]);
}
function git(root, args, input) {
  const result = spawnSync('git', args, { cwd: root, input, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  return result.status === 0 ? result.stdout : null;
}
const repoRoot = cwd => {
  const root = git(cwd, ['rev-parse', '--show-toplevel'])?.trim();
  return root ? path.resolve(root) : null;
};
function loadConfig(root) {
  const file = path.join(root, 'kodforge.config.json');
  return fs.existsSync(file) ? merge(defaults, JSON.parse(fs.readFileSync(file, 'utf8'))) : defaults;
}
const isWorkflow = rel => /^(?:\.kodforge|\.kodforge-[^/]*)\//i.test(rel);
const isRecordedPlan = rel => /^docs\/plans\/.+\.md$/i.test(rel);
const isRecordedPath = rel => isRecordedPlan(rel) ||
  /^\.kodforge\/(?:state\.json|requirements\.md|report-[a-z0-9_-]+-v\d+\.md)$/i.test(rel);
const recordedPlanCommitted = (root, rel, before, after) => isRecordedPlan(rel) && Object.hasOwn(before, rel) &&
  !Object.hasOwn(after, rel) && before[rel] === (git(root, ['rev-parse', '--verify', 'HEAD:' + rel])?.trim() || 'DELETED');
const isDocs = rel => /^(?:docs\/)|\.md$/i.test(rel);
const isManifest = rel => /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|[^/]+\.csproj|Directory\.(?:Build|Packages)\.props|packages\.lock\.json|packages\.config|pyproject\.toml|requirements[^/]*\.txt|poetry\.lock|uv\.lock|go\.(?:mod|sum)|Cargo\.(?:toml|lock)|pom\.xml|build\.gradle(?:\.kts)?|gradle\.lockfile)$/i.test(rel);
const protectedPath = rel => /(?:^|\/)\.claude\/(?:settings[^/]*\.json(?:$|\/)|hooks(?:$|\/))/i.test(rel)
  || (isWorkflow(rel) && (/(?:^|\/)approved(?:\/|$)/i.test(rel)
    || /(?:^|\/)(?:state\.json|snapshot\.json|(?:activity|test-runs|run-log|gate-log)\.jsonl)(?:$|\/)/i.test(rel)));
function phaseAllows(phase, rel, extra = {}) {
  const config = extra.config || defaults;
  if (!rel || rel === '..' || rel.startsWith('../') || protectedPath(rel)) return false;
  if (isWorkflow(rel)) return true;
  if (phase === 'scaffold') return true;
  if (['explore', 'clarify', 'plan'].includes(phase)) return /^docs\/plans\//i.test(rel);
  if (['approved', 'tests'].includes(phase)) return /^docs\/plans\//i.test(rel) || isTestPath(rel, config)
    || matchesAny(rel, config.testHarnessPaths || [], '') || (extra.manifests && isManifest(rel));
  if (['implement', 'refactor'].includes(phase)) return !isTestPath(rel, config);
  if (['run', 'review', 'verify'].includes(phase)) return true;
  if (phase === 'docs') return /^(?:docs\/|README[^/]*$|known_issues\.md$|CLAUDE\.md$)/i.test(rel);
  return false;
}
function nextAllowedPhase(phase, rel, config = defaults, greenfield = false) {
  const index = lib.PHASES.indexOf(phase);
  return lib.PHASES.slice(index + 1).find(next => (greenfield || next !== 'scaffold') && phaseAllows(next, rel, { config })) || null;
}
function snapshot(root, config = loadConfig(root)) {
  const status = git(root, ['status', '--porcelain=v1', '-z', '-uall', '--no-renames']);
  if (status === null) throw new Error('Could not read Git status.');
  return Object.fromEntries(status.split('\0').filter(Boolean).filter(entry =>
    !(entry.slice(0, 2) === '??' && matchesAny(entry.slice(3), config.ignoreUntracked || [], ''))).map(entry => {
    const rel = entry.slice(3);
    const file = path.join(root, rel);
    let stat;
    try { stat = fs.lstatSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!stat) return [rel, 'DELETED'];
    if (stat.isSymbolicLink()) return [rel, git(root, ['hash-object', '--stdin'], fs.readlinkSync(file))?.trim()];
    if (stat.isDirectory()) return [rel, git(file, ['rev-parse', 'HEAD'])?.trim() || 'DIRECTORY'];
    const hash = git(root, ['hash-object', '--', rel]);
    if (hash === null) throw new Error('Could not hash ' + rel);
    return [rel, hash.trim()];
  }));
}
const saveSnapshot = (root, value, config = loadConfig(root)) =>
  lib.writeJson(workflow(root, 'snapshot.json'), value || snapshot(root, config));
const loadSnapshot = root => JSON.parse(fs.readFileSync(workflow(root, 'snapshot.json'), 'utf8'));
const changedBetween = (before, after) => [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => before[key] !== after[key]).sort();
function phaseExitPaths(root, state, config, before, after) {
  const committedInFinal = state.phase === 'final' && state.finalHead !== git(root, ['rev-parse', 'HEAD'])?.trim();
  return changedBetween(before, after).filter(rel => {
    if (isWorkflow(rel) || rel === 'kodforge.config.json') return false;
    if (recordedPlanCommitted(root, rel, before, after)) return false;
    if (!Object.hasOwn(after, rel) && fs.existsSync(path.join(root, rel)) &&
        matchesAny(rel, config.ignoreUntracked || [], '') &&
        git(root, ['ls-files', '--error-unmatch', '--', ':(literal)' + rel]) === null) return false;
    if (committedInFinal && !Object.hasOwn(after, rel)) {
      const blob = git(root, ['rev-parse', '--verify', 'HEAD:' + rel])?.trim();
      if (before[rel] === (blob || 'DELETED')) return false;
    }
    return !phaseAllows(state.phase, rel, { config });
  });
}
const codeFingerprint = (root, config = loadConfig(root)) => createHash('sha1').update(JSON.stringify(Object.entries(snapshot(root, config))
  .filter(([rel]) => !isDocs(rel) && !isWorkflow(rel) && !/^\.claude\//i.test(rel)).sort())).digest('hex');
function scopeFiles(root, base, config = loadConfig(root)) {
  const tracked = git(root, ['diff', '--name-status', '--no-renames', '-z', base || 'HEAD', '--']);
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (tracked === null || untracked === null) throw new Error('Could not compare working tree to ' + (base || 'HEAD'));
  const fields = tracked.split('\0');
  const items = [];
  for (let i = 0; i < fields.length - 1; i += 2) items.push({ path: fields[i + 1], status: fields[i] });
  for (const rel of untracked.split('\0').filter(Boolean)) items.push({ path: rel, status: '?' });
  return items.filter(item => !isWorkflow(item.path) &&
    !(item.status === '?' && matchesAny(item.path, config.ignoreUntracked || [], '')))
    .sort((a, b) => a.path.localeCompare(b.path));
}
function diffLines(root, base, config = loadConfig(root)) {
  return scopeFiles(root, base, config).reduce((count, { path: rel, status }) => {
    if (isTestPath(rel, config) || isDocs(rel) || isManifest(rel) || /^\.claude\//i.test(rel)) return count;
    if (status === '?') {
      const file = path.join(root, rel);
      if (!fs.lstatSync(file).isFile()) return count;
      const data = fs.readFileSync(file);
      if (data.includes(0)) return count;
      return count + (data.toString().match(/[^\n]*\n|[^\n]+$/g) || []).length;
    }
    const diff = git(root, ['diff', '--numstat', base, '--', ':(literal)' + rel]) || '';
    const parts = diff.split('\t');
    return count + (Number(parts[0]) || 0) + (Number(parts[1]) || 0);
  }, 0);
}
const appendActivity = (root, item) => appendJsonl(workflow(root, 'activity.jsonl'), item);
const readActivity = root => readJsonl(workflow(root, 'activity.jsonl'));
function resultText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(resultText).join('\n');
  if (!value || typeof value !== 'object') return '';
  if (typeof value.text === 'string') return value.text;
  return [resultText(value.content), typeof value.result === 'string' ? value.result : ''].filter(Boolean).join('\n');
}
function parseVerification(result) {
  const blocks = [...resultText(result).matchAll(/```kodforge-verification[ \t]*\r?\n([\s\S]*?)```/g)];
  if (!blocks.length) throw new Error('missing block');
  let value;
  try { value = JSON.parse(blocks.at(-1)[1]); } catch { throw new Error('invalid JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected a JSON object');
  if (!value.requirements || typeof value.requirements !== 'object' || Array.isArray(value.requirements)) {
    throw new Error('requirements must be an object');
  }
  const requirements = {};
  for (const [id, valueStatus] of Object.entries(value.requirements)) {
    const status = typeof valueStatus === 'string' ? valueStatus.toLowerCase() : '';
    if (!['done', 'partial', 'not done', 'untested'].includes(status)) throw new Error('invalid status for ' + id);
    requirements[id.toUpperCase()] = status;
  }
  const unresolved = value.unresolved;
  if (!Array.isArray(unresolved) || unresolved.some(item => typeof item !== 'string')) {
    throw new Error('unresolved must be an array of strings; use [] if none');
  }
  return { requirements, unresolved };
}
function approvalHashes(root, state) {
  const planFile = path.join(root, 'docs', 'plans', slug(state.feature) + '.md');
  const requirementsFile = workflow(root, 'requirements.md');
  const hash = file => fs.existsSync(file) ? createHash('sha1').update(fs.readFileSync(file)).digest('hex') : 'MISSING';
  return { planHash: hash(planFile), requirementsHash: hash(requirementsFile) };
}
function requirementSnapshot(root) {
  const file = workflow(root, 'requirements.md');
  const requirements = {};
  if (!fs.existsSync(file)) return requirements;
  let current;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const entry = /^[ \t]*(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+|#{1,6}\s+|\|\s*)?(?:\*\*|__|`)?(R\d+)\b(.*)$/i.exec(line);
    if (entry) {
      const id = entry[1].toUpperCase();
      current = requirements[id] ||= [];
      current.push(entry[2].replace(/^(?:\*\*|__|`)/, '').trim());
    } else if (current && /^\s+\S/.test(line)) {
      current[current.length - 1] += '\n' + line.trim();
    } else if (line.trim()) {
      current = undefined;
    }
  }
  return requirements;
}
const requirementIds = root => Object.keys(requirementSnapshot(root)).sort();
const requirementKeys = root => Object.fromEntries(Object.entries(requirementSnapshot(root))
  .map(([id, text]) => [id, lib.commandKey(JSON.stringify(text))]));
const askedSince = (root, ts, phase) => readActivity(root).some(entry => entry.kind === 'ask' && entry.ts >= ts && (!phase || entry.phase === phase));
function matchesPatterns(line, patterns = []) {
  return patterns.some(pattern => new RegExp(pattern, 'i').test(line));
}
const withoutAnsi = line => line.replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, '');
const pathSeparator = process.platform === 'win32' ? '[/\\\\]' : '/';
const tempRoot = path.resolve(os.tmpdir()).replace(/[\\/]$/, '').split(path.sep)
  .map(part => part.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join(pathSeparator);
const goTempPath = new RegExp('(^|[\\s"\\x27=(])(' + tempRoot +
  pathSeparator + '(?:Test|Benchmark|Fuzz|Example)[^\\\\/\\s"\\x27<>:]*?)\\d+(?=' +
  pathSeparator + '\\d{3}(?:$|[\\\\/\\s"\\x27),:]))',
  process.platform === 'win32' ? 'gi' : 'g');
function goTestFailureContext() {
  const tests = [];
  return line => {
    const plain = withoutAnsi(line);
    if (!plain.trim()) return false;
    const indent = /^\s*/.exec(plain)[0].length;
    const marker = /^\s*--- (FAIL|PASS|SKIP):/.exec(plain);
    if (/^\s*=== /.test(plain)) tests.length = 0;
    while (tests.length && indent <= tests.at(-1).indent) tests.pop();
    if (marker) tests.push({ indent, failed: marker[1] === 'FAIL' });
    return tests.at(-1)?.failed === true;
  };
}
function failureLine(line, config = defaults, limit = 240, goFailed = false, stableGoPaths = false) {
  const plain = withoutAnsi(line);
  let clean = plain.trim();
  const goLocation = /^(?:vet:\s+)?[^\s][^\r\n]*\.go:\d+(?::\d+)?:\s+\S/i;
  if (!goFailed && /^\s/.test(plain) && goLocation.test(clean)) return '';
  if (matchesPatterns(clean, config.failurePatterns?.ignore) ||
      /^(?:Test (?:Files|Suites|Summary)|Tests:|Failed!|Passed!|Total tests:|Build FAILED\.|\d+\s+(?:failed|passing|passed|errors?)\b|#\s*(?:fail|pass)\b|=+.*\b\d+\s+(?:failed|passed)\b.*=+|=+.*short test summary info.*=+|ok\s+\S+\s+\S+(?:\s+.*)?|(?:\[ERROR\]\s*)?Tests run:\s*\d+,\s*Failures:\s*\d+.*)$/i.test(clean)) return '';
  if (!/\berror\s+(?:TS|CS)\d+|\berror\[E\d+\]|\bpanic:|\bpanicked at\b|\[ERROR\]|\bFAIL\b|AssertionError|\b\w*Error:|\bfailed\b|[✗×]/i.test(clean) &&
      !goLocation.test(clean) &&
      !matchesPatterns(clean, config.failurePatterns?.include)) return '';
  if (goFailed && stableGoPaths && goLocation.test(clean)) {
    clean = clean.replace(goTempPath, '$1$2<temp>');
  }
  return clean.replace(/(\bthread\s+'[^']+')\s+\(\d+\)/g, '$1')
    .replace(/\(\d+,\s*\d+(?:,\s*\d+){0,2}\)|:\d+(?::\d+)?(?=[:\s)]|$)|\b\d+(?:\.\d+)?\s*(?:ms|seconds?|s)\b/gi, '')
    .replace(/\s+/g, ' ').trim().slice(0, limit);
}
function failureSignature(output, config = defaults) {
  const goFailed = goTestFailureContext();
  return output.split(/\r?\n/).map(line => failureLine(line, config, 240, goFailed(line), true)).filter(Boolean).sort().slice(0, 1000);
}
function newFailureLines(run, baseline) {
  if (!baseline) return run.signature.length;
  const useKeys = Array.isArray(run.signatureKeys) && Array.isArray(baseline.signatureKeys);
  const counts = new Map();
  for (const line of useKeys ? baseline.signatureKeys : baseline.signature) counts.set(line, (counts.get(line) || 0) + 1);
  let added = 0;
  for (const line of useKeys ? run.signatureKeys : run.signature) {
    const remaining = counts.get(line) || 0;
    if (remaining) counts.set(line, remaining - 1);
    else added++;
  }
  return added;
}
function redProblem(run, baseline) {
  if (!run) return 'test: no qualifying run';
  if (run.exitCode === 0) return 'test: passed; a red run must fail.';
  if ([126, 127].includes(run.exitCode) ||
      /^(?:\S*\/)?(?:ba|z|da|k)?sh:(?: line \d+:| \d+:)? \S+: (?:command )?not found\b|^(?:\S*\/)?zsh: command not found: \S+|^(?:\S*\/\S+|\S+\.(?:sh|bash|zsh|ksh)): (?:line )?\d+: \S+: (?:command )?not found\b|is not recognized as an internal or external command|The system cannot find the path specified/im.test(run.tail || '')) {
    return 'test: the command could not start (exit ' + run.exitCode + '); fix the test command or runner setup before recording the red run.';
  }
  if (newFailureLines(run, baseline) === 0) {
    return 'test: no new failure lines compared with the baseline; make the new test fail for the intended reason, or add a pattern to failurePatterns.include in kodforge.config.json if the runner output is not recognized.';
  }
  return '';
}
function judgeCommandRun(name, run, baseline) {
  if (!run) return name + ': no qualifying run';
  if (run.exitCode === 0) return '';
  if (!baseline) return name + ': failed with no baseline';
  if (baseline.exitCode === 0) return name + ': failed but the baseline passed';
  const added = newFailureLines(run, baseline);
  if (added) return name + ': ' + added + ' new failure line(s)';
  if (run.signature.length !== baseline.signature.length) return name + ': failure counts differ from the baseline';
  if (!run.signature.length) return name + ': no recognizable failure lines to compare';
  return '';
}
const packageApproved = (name, approved = []) => approved.some(item => item === name || (item.endsWith('/*') && name.startsWith(item.slice(0, -1))));
function lockEntries(text) {
  const lock = JSON.parse(text);
  if (lock.packages) return Object.fromEntries(Object.entries(lock.packages).filter(([key]) => key).map(([key, entry]) =>
    [key, { ...entry, name: entry.name || key.split('node_modules/').pop() }]));
  const entries = Object.create(null);
  const walk = (deps, parent) => {
    for (const [name, entry] of Object.entries(deps || {})) {
      const key = parent + 'node_modules/' + name;
      entries[key] = { ...entry, name };
      walk(entry.dependencies, key + '/');
    }
  };
  walk(lock.dependencies, '');
  return entries;
}
function lockfileViolations(root, re, approved, config = loadConfig(root)) {
  const files = snapshot(root, config);
  const problems = [];
  for (const [rel, hash] of Object.entries(files)) {
    if (hash === 'DELETED' || !/(?:^|\/)(?:package-lock|npm-shrinkwrap)\.json$/.test(rel)) continue;
    try {
      const before = lockEntries(git(root, ['show', 'HEAD:' + rel]) || '{}');
      for (const [key, entry] of Object.entries(lockEntries(fs.readFileSync(path.join(root, rel), 'utf8')))) {
        if (!entry.resolved || (before[key]?.resolved === entry.resolved && before[key]?.version === entry.version)) continue;
        if (!registryMatches(entry.resolved, re) && !packageApproved(entry.name, approved)) {
          problems.push(rel + ': ' + entry.name + ' resolved outside the allowed registry; use an approved registry or ask the developer to update dependencyPolicy.');
        }
      }
    } catch {
      problems.push(rel + ': could not read npm lockfile; restore a valid lockfile and rerun CHECK.');
    }
  }
  return problems;
}
function registryMatches(value, re) {
  try {
    const url = new URL(value);
    re.lastIndex = 0;
    return /^https?:$/.test(url.protocol) && re.test(url.hostname);
  } catch { return false; }
}
const enteredAt = (state, phase) => state.history.findLast(entry => entry.phase === phase)?.ts;
function effectiveEnter(state, phase) {
  const index = lib.PHASES.indexOf(phase);
  return state.history.findLast(entry => !entry.skipped && lib.PHASES.indexOf(entry.phase) <= index)?.ts || state.history[0].ts;
}
function globPattern(glob) {
  let pattern = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (glob.startsWith('**/', i)) { pattern += '(?:.*/)?'; i += 2; }
    else if (glob.startsWith('**', i)) { pattern += '.*'; i++; }
    else if (ch === '*') pattern += '[^/]*';
    else if (ch === '?') pattern += '[^/]';
    else if (ch === '{' && glob.indexOf('}', i + 1) >= 0) {
      const end = glob.indexOf('}', i + 1);
      pattern += '(?:' + glob.slice(i + 1, end).split(',').map(globPattern).join('|') + ')';
      i = end;
    }
    else pattern += ch.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
  }
  return pattern;
}
const globToRe = (glob, flags = 'i') => new RegExp('^' + globPattern(glob) + '$', flags);
const matchesAny = (rel, globs = [], flags = 'i') => globs.some(glob => globToRe(glob, flags).test(rel));
const isTestPath = (rel, config = defaults) => matchesAny(rel, config.testPaths, '');
function addedSkipMarkers(root, base, config = defaults) {
  const markers = (config.skipMarkers || []).map(pattern => new RegExp(pattern));
  const matches = text => markers.some(marker => {
    marker.lastIndex = 0;
    return marker.test(text);
  });
  const hits = [];
  for (const item of scopeFiles(root, base, config).filter(file => isTestPath(file.path, config))) {
    if (item.status === 'D') continue;
    if (item.status === '?') {
      const file = path.join(root, item.path);
      if (!fs.lstatSync(file).isFile()) continue;
      const data = fs.readFileSync(file);
      if (data.includes(0)) continue;
      for (const [index, text] of data.toString('utf8').split(/\r?\n/).entries()) {
        if (matches(text)) hits.push({ path: item.path, line: index + 1, text });
      }
      continue;
    }
    const diff = git(root, ['diff', '--unified=0', '--no-color', '--no-ext-diff', base, '--', ':(literal)' + item.path]);
    if (diff === null) throw new Error('Could not inspect test changes in ' + item.path);
    let lineNumber = 0;
    for (const line of diff.split(/\r?\n/)) {
      if (line.startsWith('@@')) {
        const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
        if (hunk) lineNumber = Number(hunk[1]);
      } else if (line.startsWith('+') && !line.startsWith('+++')) {
        const text = line.slice(1);
        if (matches(text)) hits.push({ path: item.path, line: lineNumber, text });
        lineNumber++;
      } else if (line.startsWith(' ')) lineNumber++;
    }
  }
  return hits.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
}
function testHarness(root, state, config = defaults, { includeTests = false } = {}) {
  const commandTokensFrom = command => String(command || '').split(/\s+/)
    .map(token => token.replace(/^['"]|['"]$/g, '')).filter(Boolean);
  const commandTokens = Object.values(state.commands || {}).flatMap(commandTokensFrom);
  const testTokens = commandTokensFrom(state.commands?.test);
  const files = new Set();
  const listed = git(root, ['ls-files', '-co', '--exclude-standard', '-z']);
  const tracked = git(root, ['ls-files', '-c', '-z']);
  if (listed === null || tracked === null) throw new Error('Could not list test harness files.');
  const listedFiles = new Set(listed.split('\0').filter(Boolean));
  const trackedFiles = new Set(tracked.split('\0').filter(Boolean));
  const commandRunnerExtensions = new Set([
    '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.sh', '.bash', '.zsh', '.ps1',
    '.psm1', '.cmd', '.bat', '.py', '.rb', '.pl', '.php'
  ]);
  const addCommandFiles = (tokens, directory = root) => {
    for (const token of tokens) {
      if (token.split(/[\\/]+/).includes('..')) continue;
      const absolute = path.resolve(directory, token);
      const rel = path.relative(root, absolute);
      if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) continue;
      const relative = rel.split(path.sep).join('/');
      const extension = path.extname(relative).toLowerCase();
      if (!isWorkflow(relative) && (trackedFiles.has(relative) ||
          listedFiles.has(relative) && (!extension || commandRunnerExtensions.has(extension)))) files.add(relative);
    }
  };
  for (const rel of listedFiles) {
    if (!isWorkflow(rel) && (matchesAny(rel, config.testHarnessPaths || [], '') ||
        includeTests && isTestPath(rel, config) &&
          (trackedFiles.has(rel) || !matchesAny(rel, config.ignoreUntracked || [], '')))) files.add(rel);
  }
  addCommandFiles(testTokens);
  const commandKeys = new Set(commandTokens);
  const scriptsKeys = new Set(['jest', 'mocha', 'ava', 'vitest', 'c8', 'nyc', 'tap']);
  const retainedScripts = scripts => {
    const commandScripts = [...commandKeys].filter(key => Object.hasOwn(scripts, key));
    const relevantScripts = new Set([...commandScripts,
      ...commandScripts.flatMap(key => ['pre' + key, 'post' + key])]);
    return Object.fromEntries(Object.entries(scripts)
      .filter(([key]) => key.includes('test') || key === 'pretest' || key === 'posttest' || relevantScripts.has(key))
      .sort(([a], [b]) => a.localeCompare(b)));
  };
  for (const rel of files) {
    if (path.basename(rel) !== 'package.json') continue;
    let pkg;
    try { pkg = JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8')); } catch { continue; }
    const scripts = pkg?.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts) ? pkg.scripts : {};
    const testScripts = [...new Set([...testTokens,
      ...Object.keys(scripts).filter(key => key.includes('test'))])].filter(key => Object.hasOwn(scripts, key));
    const testScriptBodies = new Set([...testScripts, ...testScripts.flatMap(key => ['pre' + key, 'post' + key]),
      ...Object.keys(scripts).filter(key => key.includes('test'))]);
    for (const [key, body] of Object.entries(scripts)) {
      if (!testScriptBodies.has(key)) continue;
      if (typeof body === 'string') addCommandFiles(commandTokensFrom(body), path.dirname(path.join(root, rel)));
    }
  }
  const hashContent = (rel, data) => {
    const name = rel.split('/').at(-1);
    if (name === 'package.json') {
      let pkg;
      try { pkg = JSON.parse(data.toString('utf8')); } catch { return data; }
      const selected = {};
      if (pkg && typeof pkg === 'object' && !Array.isArray(pkg)) {
        if (Object.hasOwn(pkg, 'scripts')) {
          const scripts = pkg.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts) ? pkg.scripts : {};
          selected.scripts = retainedScripts(scripts);
        }
        for (const key of scriptsKeys) if (Object.hasOwn(pkg, key)) selected[key] = pkg[key];
      }
      return JSON.stringify(selected);
    }
    if (['pyproject.toml', 'setup.cfg', 'tox.ini'].includes(name)) {
      let include = false;
      return data.toString('utf8').split(/\r?\n/).filter(line => {
        const header = /^\s*\[([^\]]+)\]/.exec(line);
        if (/^\s*\[/.test(line)) include = !!header && /pytest|coverage|tox|testenv/i.test(header[1]);
        return include;
      }).join('\n');
    }
    return data;
  };
  const hashes = Object.create(null);
  for (const rel of [...files].sort()) {
    const file = path.join(root, rel);
    let data;
    try {
      if (!fs.statSync(file).isFile()) continue;
      data = fs.readFileSync(file);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    hashes[rel] = createHash('sha1').update(hashContent(rel, data)).digest('hex');
  }
  return hashes;
}

module.exports = Object.assign({}, lib, { loadConfig, pluginVersion, commandNames, git, repoRoot, isWorkflow, isDocs, isRecordedPath, recordedPlanCommitted,
  isManifest, protectedPath, phaseAllows, nextAllowedPhase, snapshot, saveSnapshot, loadSnapshot, changedBetween, phaseExitPaths, codeFingerprint, scopeFiles,
  diffLines, appendActivity, readActivity, resultText, parseVerification, approvalHashes, requirementSnapshot, requirementIds, requirementKeys, askedSince,
  failureLine, failureSignature, goTestFailureContext, newFailureLines, redProblem,
  judgeCommandRun, lockfileViolations, packageApproved, registryMatches, enteredAt, effectiveEnter, globToRe, matchesAny,
  isTestPath, addedSkipMarkers, testHarness });
