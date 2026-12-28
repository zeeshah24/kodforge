'use strict';

const { spawn } = require('node:child_process');
const c = require('./core');
const ws = require('./workspace');
const { privateKeyStart, privateKeyEnd } = require('./redact');

c.main(async () => {
  const args = process.argv.slice(2);
  const separator = args.indexOf('--');
  if (separator < 0 || !args[separator + 1]) throw new Error('Use run-tests.js [--label name] [--baseline] -- "<exact command>".');
  const flags = args.slice(0, separator);
  let requestedLabel = 'manual', baseline = false, related = false, rerun = false;
  while (flags.length) {
    const option = flags.shift();
    if (option === '--baseline') baseline = true;
    else if (option === '--related') related = true;
    else if (option === '--rerun') rerun = true;
    else if (option === '--label' && flags[0]) requestedLabel = flags.shift();
    else throw new Error('Unknown run option: ' + option);
  }
  const root = c.requireRoot();
  const state = c.readState(root);
  const config = c.loadConfig(root);
  const submitted = args.slice(separator + 1);
  const commands = related ? submitted : [submitted.join(' ')];
  const command = related ? JSON.stringify(commands) : commands[0];
  if (related && command !== JSON.stringify(ws.relatedCommands(root, state, config))) {
    throw new Error('Related evidence must use the exact configured mapping; run CHECK test --related.');
  }
  const normalized = c.normalizeCommand(command);
  const matches = Object.keys(state.commands).filter(name => c.normalizeCommand(state.commands[name]) === normalized);
  const exact = matches.includes(requestedLabel.slice(4)) && requestedLabel.startsWith('cmd:') ? requestedLabel.slice(4) : matches[0];
  const baselinePhase = ['explore', 'clarify', 'plan'].includes(state.phase) || state.greenfield && state.phase === 'scaffold';
  if (baseline && (!baselinePhase || !exact || related)) throw new Error('A baseline requires an exact configured command during explore, clarify, plan or green-field scaffold.');
  const test = state.commands.test && c.normalizeCommand(state.commands.test);
  const note = !exact && test && normalized.startsWith(test + ' ') ? 'Command extends the configured test command; this run does not count as configured evidence.' : '';
  if (note) console.error('kodforge: ' + note);
  const label = related ? 'related:test' : exact ? 'cmd:' + exact : requestedLabel.replace(/^(?:cmd|related):/, 'manual:');
  const ts = new Date().toISOString();
  const log = c.workflow(root, 'test-runs.jsonl');
  const fingerprint = related || exact ? ws.fingerprint(root, state, config, true) : null;
  const finalStart = state.phase === 'final' ? c.enteredAt(state, 'final') : '';
  const isTest = value => value === 'cmd:test' || value === 'related:test';
  const generated = fingerprint && isTest(label) ? ws.generatedInputsFingerprint(root, state, config) : null;
  let cached;
  if (fingerprint && !baseline && !rerun && state.phase !== 'tests') {
    const previous = c.readJsonl(log);
    const lastOther = isTest(label) && previous.findLast(row => !isTest(row.label) && !row.reusedFrom);
    cached = previous.findLast(row => row.label === label && c.sameCommand(row, command, true) &&
      row.fingerprint === fingerprint && !row.baseline &&
      (!row.exitCode || Array.isArray(row.signatureKeys)) &&
      (!isTest(label) || !!generated && row.generatedInputs === generated) &&
      (!lastOther || (row.reusedFrom || row.ts) > lastOther.ts) &&
      (!finalStart || row.phase === 'final' && row.ts >= finalStart));
  }
  if (cached) {
    console.log('kodforge: reused ' + label + ' result from ' + (cached.reusedFrom || cached.ts) + ' (unchanged inputs).');
    if (cached.exitCode && cached.tail) process.stderr.write(cached.tail);
    c.appendJsonl(log, { ...cached, phase: state.phase, ts, reusedFrom: cached.reusedFrom || cached.ts });
    process.exitCode = cached.exitCode;
    return;
  }
  const redContext = state.phase === 'tests' && (label === 'cmd:test' || !test) ? {
    requirementKeys: c.requirementKeys(root),
    testFiles: ws.harness(root, state, config, { includeTests: true })
  } : {};
  let tail = '';
  const failureLines = [];
  const sortFailures = () => failureLines.sort((a, b) => a.raw < b.raw ? -1 : a.raw > b.raw ? 1 : 0);
  function stream(readable, writable) {
    readable.setEncoding('utf8');
    let pending = '';
    let privateKey = false;
    const goFailed = c.goTestFailureContext();
    const collect = (line, newline = '') => {
      if (privateKey) {
        const end = privateKeyEnd.exec(line);
        if (!end) return;
        line = line.slice(end.index + end[0].length);
        privateKey = false;
      }
      const begin = privateKeyStart.exec(line);
      if (begin && !privateKeyEnd.test(line.slice(begin.index))) privateKey = true;
      const failedTest = goFailed(line);
      const raw = c.failureLine(line, config, Infinity, failedTest, true);
      line = c.redact(line);
      tail = (tail + line + newline).slice(-3000);
      if (raw) {
        failureLines.push({ raw, display: c.failureLine(line, config, 240, failedTest) || '[REDACTED]' });
        if (failureLines.length > 2000) sortFailures().splice(1000);
      }
    };
    readable.on('data', data => {
      writable.write(data);
      const lines = (pending + data).split(/\r?\n/);
      pending = lines.pop();
      for (const line of lines) collect(line, '\n');
    });
    readable.on('end', () => collect(pending));
  }
  let exitCode = 0;
  for (const script of commands) {
    const result = await new Promise((resolve, reject) => {
      const child = spawn(script, { cwd: root, shell: true, stdio: ['inherit', 'pipe', 'pipe'] });
      stream(child.stdout, process.stdout);
      stream(child.stderr, process.stderr);
      child.on('error', reject);
      child.on('close', code => resolve(code ?? 1));
    });
    if (result && !exitCode) exitCode = result;
  }
  const failures = sortFailures().slice(0, 1000);
  const signature = failures.map(failure => failure.display);
  const signatureKeys = failures.map(failure => c.commandKey(failure.raw));
  const latest = c.readState(root);
  if (latest.history[0].ts !== state.history[0].ts) throw new Error('Workflow changed while the command ran; results were not recorded.');
  c.appendJsonl(log, {
    ts, phase: state.phase, label, note, cwd: root, command, commandKey: c.commandKey(command),
    normalizedCommandKey: c.commandKey(normalized), exitCode, signature, signatureKeys, tail,
    ...(baseline ? { baseline } : {}),
    ...(generated && generated === ws.generatedInputsFingerprint(root, latest, config) ? { generatedInputs: generated } : {}),
    ...(fingerprint && fingerprint === ws.fingerprint(root, latest, config, true) ? { fingerprint } : {}),
    ...(exitCode ? redContext : {})
  });
  if (baseline && latest.commands[exact] === state.commands[exact]) {
    latest.baseline[exact] = { command: c.redact(command), exitCode, signature, signatureKeys, ts };
    c.writeState(root, latest);
  }
  process.exitCode = exitCode;
});
