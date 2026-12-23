'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const c = require('./core');
const ws = require('./workspace');

c.main(() => {
  const args = process.argv.slice(2);
  const baseline = args.includes('--baseline');
  const related = args.includes('--related');
  const rerun = args.includes('--rerun');
  const names = args.filter(arg => !['--baseline', '--related', '--rerun'].includes(arg));
  const root = c.requireRoot();
  const state = c.readState(root);
  const { commands } = state;
  const config = c.loadConfig(root);
  const selected = names.length ? names : Object.keys(commands);
  for (const name of selected) {
    if (!c.commandNames.includes(name) || !commands[name]) throw new Error('No configured command for ' + name + '.');
  }
  let failed = false;
  for (const name of selected) {
    let command = [commands[name]];
    let narrowed = false;
    if (name === 'test' && related && !baseline &&
        ['implement', 'refactor', 'run', 'review', 'verify', 'docs'].includes(state.phase)) {
      const mapped = ws.relatedCommands(root, state, config);
      if (mapped) {
        narrowed = true;
        command = mapped;
      } else console.log('kodforge: no complete related-test mapping; running the configured full test suite.');
    }
    const options = ['--label', 'cmd:' + name, ...(baseline ? ['--baseline'] : []),
      ...(narrowed ? ['--related'] : []), ...(rerun ? ['--rerun'] : []), '--', ...command];
    const result = spawnSync(process.execPath, [path.join(__dirname, 'run-tests.js'), ...options], { cwd: root, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) failed = true;
  }
  if (baseline && selected.some(name => !c.readState(root).baseline[name])) throw new Error('One or more baselines were not recorded.');
  process.exitCode = failed && !baseline ? 1 : 0;
});
