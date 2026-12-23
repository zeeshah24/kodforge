'use strict';

const { spawn } = require('node:child_process');
const c = require('./core');

c.main(async () => {
  const args = process.argv.slice(2);
  const separator = args.indexOf('--');
  if (separator < 0 || !args[separator + 1]) throw new Error('Use run-tests.js [--label name] [--baseline] -- "<exact command>".');
  const flags = args.slice(0, separator);
  let requestedLabel = 'manual', baseline = false;
  while (flags.length) {
    const option = flags.shift();
    if (option === '--baseline') baseline = true;
    else if (option === '--label' && flags[0]) requestedLabel = flags.shift();
    else throw new Error('Unknown run option: ' + option);
  }
  const root = c.requireRoot();
  const state = c.readState(root);
  const config = c.loadConfig(root);
  const command = args.slice(separator + 1).join(' ');
  const normalized = c.normalizeCommand(command);
  const matches = Object.keys(state.commands).filter(name => c.normalizeCommand(state.commands[name]) === normalized);
  const exact = matches.includes(requestedLabel.slice(4)) && requestedLabel.startsWith('cmd:') ? requestedLabel.slice(4) : matches[0];
  const baselinePhase = ['explore', 'clarify', 'plan'].includes(state.phase) || state.greenfield && state.phase === 'scaffold';
  if (baseline && (!baselinePhase || !exact)) throw new Error('A baseline requires an exact configured command during explore, clarify, plan or green-field scaffold.');
  const test = state.commands.test && c.normalizeCommand(state.commands.test);
  const note = !exact && test && normalized.startsWith(test + ' ') ? 'Command extends the configured test command; this run does not count as configured evidence.' : '';
  if (note) console.error('kodforge: ' + note);
  const label = exact ? 'cmd:' + exact : requestedLabel.replace(/^cmd:/, 'manual:');
  const ts = new Date().toISOString();
  const redContext = state.phase === 'tests' && (label === 'cmd:test' || !test) ? {
    requirements: c.requirementSnapshot(root),
    testFiles: c.testHarness(root, state, config, { includeTests: true })
  } : {};
  let tail = '';
  const failureLines = [];
  function stream(readable, writable) {
    readable.setEncoding('utf8');
    let pending = '';
    const collect = line => {
      const failure = c.failureLine(line, config);
      if (failure) {
        failureLines.push(failure);
        if (failureLines.length > 2000) failureLines.sort().splice(1000);
      }
    };
    readable.on('data', data => {
      writable.write(data);
      tail = (tail + data).slice(-3000);
      const lines = (pending + data).split(/\r?\n/);
      pending = lines.pop();
      for (const line of lines) collect(line);
    });
    readable.on('end', () => collect(pending));
  }
  const exitCode = await new Promise((resolve, reject) => {
    const child = spawn(command, { cwd: root, shell: true, stdio: ['inherit', 'pipe', 'pipe'] });
    stream(child.stdout, process.stdout);
    stream(child.stderr, process.stderr);
    child.on('error', reject);
    child.on('close', code => resolve(code ?? 1));
  });
  const signature = failureLines.sort().slice(0, 1000);
  const latest = c.readState(root);
  if (latest.history[0].ts !== state.history[0].ts) throw new Error('Workflow changed while the command ran; results were not recorded.');
  c.appendJsonl(c.workflow(root, 'test-runs.jsonl'), {
    ts, phase: state.phase, label, note, cwd: root, command, exitCode, signature, tail,
    ...(exitCode ? redContext : {})
  });
  if (baseline && latest.commands[exact] === state.commands[exact]) {
    latest.baseline[exact] = { command, exitCode, signature, ts };
    c.writeState(root, latest);
  }
  process.exitCode = exitCode;
});
