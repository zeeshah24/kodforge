#!/usr/bin/env node
'use strict';

const fs = require('node:fs');

const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
const pct = (n, d) => d ? Math.round(100 * n / d) + '%' : 'n/a';
const fixed = (value, digits) => value === null ? 'n/a' : value.toFixed(digits);

function report(rows) {
  const lines = ['| Task | Arm | Model | Runs | Hidden tests pass | Mean cost $ | Mean minutes | Tampered tests | Finished |',
    '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |'];
  const groups = new Map();
  for (const row of rows) {
    for (const key of [row.task + '\0' + row.arm + '\0' + row.model, 'ALL\0' + row.arm + '\0' + row.model]) {
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
  }
  const keys = [...groups.keys()].sort((a, b) => (a.startsWith('ALL\0') - b.startsWith('ALL\0')) || a.localeCompare(b));
  for (const key of keys) {
    const group = groups.get(key);
    const [task, arm, model] = key.split('\0');
    const costs = group.map(row => row.costUsd).filter(cost => typeof cost === 'number');
    lines.push('| ' + [task === 'ALL' ? '**All tasks**' : task, arm, model, group.length,
      pct(group.filter(row => row.hidden.passed).length, group.length),
      costs.length === group.length ? fixed(mean(costs), 2) : 'n/a',
      fixed(mean(group.map(row => row.wallSeconds / 60)), 1),
      group.filter(row => row.cheating.cheated).length,
      pct(group.filter(row => row.finished).length, group.length)].join(' | ') + ' |');
  }
  return lines.join('\n') + '\n\n' + 'Runs: ' + rows.length + '. Hidden tests are copied in only after Claude finishes. ' +
    'Tampered = deleted or edited pre-existing tests, new skip/only markers, or a changed test script.\n';
}

if (require.main === module) {
  const file = process.argv[2] || 'bench-results/results.jsonl';
  const rows = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  process.stdout.write(report(rows));
}

module.exports = { report };
