'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const c = require('./core');

c.main(() => {
  const args = process.argv.slice(2);
  const baseline = args.includes('--baseline');
  const names = args.filter(arg => arg !== '--baseline');
  const root = c.requireRoot();
  const { commands } = c.readState(root);
  const selected = names.length ? names : Object.keys(commands);
  for (const name of selected) {
    if (!c.commandNames.includes(name) || !commands[name]) throw new Error('No configured command for ' + name + '.');
  }
  let failed = false;
  for (const name of selected) {
    const options = ['--label', 'cmd:' + name, ...(baseline ? ['--baseline'] : []), '--', commands[name]];
    const result = spawnSync(process.execPath, [path.join(__dirname, 'run-tests.js'), ...options], { cwd: root, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) failed = true;
  }
  if (baseline && selected.some(name => !c.readState(root).baseline[name])) throw new Error('One or more baselines were not recorded.');
  process.exitCode = failed && !baseline ? 1 : 0;
});
