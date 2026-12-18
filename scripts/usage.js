'use strict';

const fs = require('node:fs');
const path = require('node:path');
const c = require('./core');
const { estimateRun } = require('./cost');
function markdown(stats) {
  const money = amount => amount.toFixed(6);
  const output = ['# Kodforge token usage', '', '**ESTIMATE at list prices** (' + stats.currency + '; pricing as of ' + stats.asOf + ').',
    stats.note, '', 'Counted ' + stats.totals.messages + ' assistant messages. Estimated total: ' + money(stats.totals.cost) + ' ' + stats.currency + '.'];
  for (const [heading, group] of [['Phase', stats.byPhase], ['Model', stats.byModel], ['Main vs subagents', stats.byRole]]) {
    output.push('', '## ' + heading, '', '| Group | Messages | Input | Output | Cache read | Cache write 5m | Cache write 1h | Estimated cost | Unpriced |',
      '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const [key, v] of Object.entries(group)) output.push('| ' + key.replace(/\|/g, '\\|') + ' | ' +
      [v.messages, v.input, v.output, v.cacheRead, v.cacheWrite5m, v.cacheWrite1h, money(v.cost), v.unpricedMessages].join(' | ') + ' |');
  }
  return output.join('\n') + '\n';
}
c.main(() => {
  const flags = process.argv.slice(2);
  if (flags.some(arg => !['--write', '--json'].includes(arg))) throw new Error('Use usage.js [--write] [--json].');
  const root = c.requireRoot();
  const state = c.readState(root);
  const estimate = estimateRun(root, state, c.loadConfig(root));
  if (!estimate.available) throw new Error('No Claude transcripts found in ' + estimate.project + '.');
  const stats = estimate.stats;
  let output = markdown(stats);
  if (flags.includes('--write')) {
    const hints = '\n## Where to save\n\nLocal usage: .kodforge/usage.md. Summarize it in .kodforge/' + c.reportName(state) + ' if reporting the run.\n';
    output += hints;
    fs.writeFileSync(c.workflow(root, 'usage.md'), output);
    stats.whereToSave = '.kodforge/usage.md; summarize in .kodforge/' + c.reportName(state);
  }
  process.stdout.write(flags.includes('--json') ? JSON.stringify(stats, null, 2) + '\n' : output);
});
