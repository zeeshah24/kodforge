'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const c = require('./core');

function transcripts(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(item => {
    const file = path.join(dir, item.name);
    if (item.isDirectory() && item.name !== 'memory') return transcripts(file);
    return item.isFile() && item.name.endsWith('.jsonl') ? [file] : [];
  });
}
const empty = () => ({ messages: 0, input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cost: 0, unpricedMessages: 0 });
function add(group, key, values) {
  const target = group[key] ||= empty();
  for (const field of Object.keys(target)) target[field] += values[field] || 0;
}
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
  const state = c.readState(root), pricing = c.loadConfig(root).pricing;
  const config = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const project = path.join(config, 'projects', root.replace(/[^a-z0-9]/gi, '-'));
  const files = transcripts(project);
  if (!files.length) throw new Error('No Claude transcripts found in ' + project + '.');
  const history = state.history.map(entry => ({ ...entry, time: Date.parse(entry.ts) }));
  const messages = new Map();
  for (const file of files) {
    const subagent = path.relative(project, file).split(path.sep).includes('subagents') || path.basename(file).startsWith('agent-');
    for (const row of c.readJsonl(file)) {
      const time = Date.parse(row.timestamp), message = row.message;
      if (row.type !== 'assistant' || !Number.isFinite(time) || time < history[0].time || !message?.id || !message.usage) continue;
      const previous = messages.get(message.id);
      if (!previous || time >= previous.time) messages.set(message.id, { time, message, subagent });
    }
  }
  const stats = { estimate: true, currency: pricing.currency, asOf: pricing.asOf, note: pricing.note, totals: empty(),
    byPhase: Object.create(null), byModel: Object.create(null), byRole: Object.create(null) };
  for (const { time, message, subagent } of messages.values()) {
    const model = message.model || 'unknown', usage = message.usage, values = empty();
    const cache = usage.cache_creation || {};
    values.messages = 1;
    values.input = usage.input_tokens || 0;
    values.output = usage.output_tokens || 0;
    values.cacheRead = usage.cache_read_input_tokens || 0;
    values.cacheWrite1h = cache.ephemeral_1h_input_tokens || 0;
    values.cacheWrite5m = cache.ephemeral_5m_input_tokens ?? Math.max(0, (usage.cache_creation_input_tokens || 0) - values.cacheWrite1h);
    const rateKey = Object.keys(pricing.perMillionTokens).sort((a, b) => b.length - a.length)
      .find(key => model.toLowerCase().includes(key.toLowerCase()));
    if (rateKey) {
      const rate = pricing.perMillionTokens[rateKey];
      values.cost = ['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h'].reduce((cost, key) =>
        cost + values[key] * (rate[key] || 0) / 1e6, 0);
    } else values.unpricedMessages = 1;
    const phase = history.findLast(entry => !entry.skipped && entry.time <= time)?.phase || 'explore';
    for (const key of Object.keys(stats.totals)) stats.totals[key] += values[key];
    add(stats.byPhase, phase, values);
    add(stats.byModel, model, values);
    add(stats.byRole, subagent || message.isSidechain ? 'subagents' : 'main', values);
  }
  let output = markdown(stats);
  if (flags.includes('--write')) {
    const hints = '\n## Where to save\n\nLocal usage: .kodforge/usage.md. Summarize it in .kodforge/' + c.reportName(state) + ' if reporting the run.\n';
    output += hints;
    fs.writeFileSync(c.workflow(root, 'usage.md'), output);
    stats.whereToSave = '.kodforge/usage.md; summarize in .kodforge/' + c.reportName(state);
  }
  process.stdout.write(flags.includes('--json') ? JSON.stringify(stats, null, 2) + '\n' : output);
});
