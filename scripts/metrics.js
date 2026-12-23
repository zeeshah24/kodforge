'use strict';

const fs = require('node:fs');
const path = require('node:path');
const c = require('./core');
const ws = require('./workspace');
const { estimateRun, transcriptFiles } = require('./cost');

const round = value => Math.round(value * 100) / 100;
const minutes = (start, end) => Math.max(0, (end - start) / 60000);
const planPath = (root, state) => path.join(root, 'docs', 'plans', c.slug(state.feature) + '.md');
function section(text, title) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex(line => line.trim() === '## ' + title);
  if (start < 0) return '';
  const end = lines.findIndex((line, index) => index > start && /^#{1,2}\s/.test(line));
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n');
}
function mainTranscript(project, file) {
  const rel = path.relative(project, file).split(path.sep);
  return !rel.includes('subagents') && !path.basename(file).startsWith('agent-');
}
function blocks(row) {
  const content = row.message?.content ?? row.content;
  return Array.isArray(content) ? content : [];
}
function isRealPrompt(row) {
  return row.type === 'user' && !blocks(row).some(block => block?.type === 'tool_result');
}
function clips(intervals, start, end) {
  return intervals.map(([from, to]) => [Math.max(from, start), Math.min(to, end)])
    .filter(([from, to]) => to > from).sort((a, b) => a[0] - b[0]);
}
function waitingTime(files, project, start, end) {
  if (!files.length) return { waitingOnDeveloperMinutes: null, agentActiveMinutes: null };
  const intervals = [];
  for (const file of files.filter(item => mainTranscript(project, item))) {
    const rows = c.readJsonl(file).map(row => ({ ...row, time: Date.parse(row.timestamp) }))
      .filter(row => Number.isFinite(row.time) && row.time <= end).sort((a, b) => a.time - b.time);
    const asks = new Map();
    let lastAssistantEnd = null;
    for (const row of rows) {
      const content = blocks(row);
      if (row.type === 'assistant') {
        for (const block of content) {
          if (block?.type === 'tool_use' && block.name === 'AskUserQuestion' && block.id) asks.set(block.id, row.time);
        }
        const stopReason = row.message?.stop_reason;
        const endsTurn = stopReason ? ['end_turn', 'stop_sequence'].includes(stopReason)
          : !content.some(block => block?.type === 'tool_use');
        lastAssistantEnd = endsTurn ? row.time : null;
      } else if (row.type === 'user') {
        for (const block of content) {
          if (block?.type !== 'tool_result' || !asks.has(block.tool_use_id)) continue;
          intervals.push([asks.get(block.tool_use_id), row.time]);
          asks.delete(block.tool_use_id);
        }
        if (isRealPrompt(row)) {
          if (lastAssistantEnd !== null && row.time >= lastAssistantEnd) intervals.push([lastAssistantEnd, row.time]);
          lastAssistantEnd = null;
        }
      }
    }
  }
  const clipped = clips(intervals, start, end);
  const merged = [];
  for (const interval of clipped) {
    const previous = merged.at(-1);
    if (previous && interval[0] <= previous[1]) previous[1] = Math.max(previous[1], interval[1]);
    else merged.push([...interval]);
  }
  const totalMinutes = minutes(start, end);
  const waitingOnDeveloperMinutes = round(Math.min(totalMinutes, merged.reduce((sum, [from, to]) => sum + minutes(from, to), 0)));
  return { waitingOnDeveloperMinutes, agentActiveMinutes: round(Math.max(0, totalMinutes - waitingOnDeveloperMinutes)) };
}
function costMetrics(estimate) {
  if (!estimate.available) return null;
  const totals = estimate.stats.totals;
  return {
    usd: estimate.usd,
    tokens: {
      input: totals.input,
      output: totals.output,
      cacheRead: totals.cacheRead,
      cacheWrite5m: totals.cacheWrite5m,
      cacheWrite1h: totals.cacheWrite1h,
      total: totals.input + totals.output + totals.cacheRead + totals.cacheWrite5m + totals.cacheWrite1h
    },
    byPhase: Object.fromEntries(Object.entries(estimate.stats.byPhase).map(([key, value]) => [key, value.cost])),
    byModel: Object.fromEntries(Object.entries(estimate.stats.byModel).map(([key, value]) => [key, value.cost]))
  };
}
function countTests(rows) {
  const testRuns = rows.filter(row => ['test', 'cmd:test', 'related:test'].includes(row.label) && !row.reusedFrom);
  const runs = {};
  for (const row of testRuns) runs[row.phase] = (runs[row.phase] || 0) + 1;
  return { testRuns, runs };
}
function buildMetrics(root, state, config = c.loadConfig(root)) {
  const startDate = state.history[0]?.ts || null;
  const started = Date.parse(startDate);
  const endedAt = state.phase === 'reported' ? state.history.findLast(entry => entry.phase === 'reported')?.ts || null : null;
  const end = endedAt ? Date.parse(endedAt) : Date.now();
  const totalMinutes = Number.isFinite(started) ? round(minutes(started, end)) : 0;
  const phaseTimes = {};
  const timeline = state.history.filter(entry => !entry.skipped && Number.isFinite(Date.parse(entry.ts)));
  for (let index = 0; index < timeline.length; index++) {
    const entry = timeline[index];
    const from = Date.parse(entry.ts);
    const to = index + 1 < timeline.length ? Date.parse(timeline[index + 1].ts) : end;
    phaseTimes[entry.phase] = (phaseTimes[entry.phase] || 0) + minutes(from, to);
  }
  const { project, files } = transcriptFiles(root);
  const waiting = Number.isFinite(started) ? waitingTime(files, project, started, end)
    : { waitingOnDeveloperMinutes: null, agentActiveMinutes: null };
  const runs = c.readJsonl(c.workflow(root, 'test-runs.jsonl'));
  const testData = countTests(runs);
  const firstImplement = state.history.find(entry => entry.phase === 'implement')?.ts;
  const testRuns = testData.testRuns;
  const testsBeforeImplement = testRuns.filter(run => run.phase === 'tests' && run.exitCode !== 0 &&
    (!firstImplement || run.ts < firstImplement));
  const implementationRuns = testRuns.filter(run => run.phase === 'implement').sort((a, b) => a.ts.localeCompare(b.ts));
  const firstPassing = implementationRuns.findIndex(run => run.exitCode === 0);
  const implementLoops = implementationRuns.slice(0, firstPassing < 0 ? undefined : firstPassing)
    .filter(run => run.exitCode !== 0).length;
  const scope = ws.changedFiles(root, state, config);
  const requirementIds = c.requirementIds(root);
  const requirementSet = new Set(requirementIds);
  const planText = fs.existsSync(planPath(root, state)) ? fs.readFileSync(planPath(root, state), 'utf8') : '';
  const plannedIds = new Set((section(planText, 'Test plan').match(/\bR\d+\b/gi) || []).map(id => id.toUpperCase()));
  const withPlannedTests = [...plannedIds].filter(id => requirementSet.has(id)).length;
  const agents = c.readActivity(root).filter(item => item.kind === 'agent');
  const latestVerifier = agents.findLast(item => item.name === 'requirements-verifier');
  const modelsByAgent = new Map();
  for (const { name, actualModel } of agents) {
    if (!modelsByAgent.has(name)) modelsByAgent.set(name, new Set());
    if (actualModel) modelsByAgent.get(name).add(actualModel);
  }
  const agentModels = Object.fromEntries([...modelsByAgent].sort(([a], [b]) => a.localeCompare(b))
    .map(([name, models]) => [name, [...models].sort()]));
  const verifiedDone = latestVerifier?.verification
    ? requirementIds.filter(id => latestVerifier.verification.requirements?.[id] === 'done').length : null;
  // The developer-approved final commit empties the Git status that codeFingerprint hashes; entering final already required a current verifier.
  const committedInFinal = !!state.finalHead && ['final', 'reported'].includes(state.phase) &&
    state.finalHead !== c.git(root, ['rev-parse', 'HEAD'])?.trim();
  const estimate = estimateRun(root, state, config);
  const gates = c.readJsonl(c.workflow(root, 'gate-log.jsonl'));
  const securityPathsTouched = scope.filter(item => c.matchesAny(item.relativePath || item.path, config.governance.securityPaths)).map(item => item.path);
  return {
    schemaVersion: 1,
    run: { feature: state.feature, story: state.story || '', track: state.track, greenfield: !!state.greenfield,
      pluginVersion: state.pluginVersion, base: state.base, startedAt: startDate, endedAt, completed: !!endedAt },
    time: { totalMinutes, byPhase: Object.fromEntries(Object.entries(phaseTimes).map(([key, value]) => [key, round(value)])),
      ...waiting },
    cost: costMetrics(estimate),
    tests: { runs: testData.runs, redFirst: testsBeforeImplement.length > 0, implementLoops,
      testFilesChanged: scope.filter(item => c.isTestPath(item.relativePath || item.path, config)).length },
    agentModels,
    escalations: agents.filter(item => item.name === 'implementer' &&
      item.model === config.models.implementEscalation).length,
    gates: { blocks: gates.length, overrides: (state.overrides || []).length,
      skips: Object.fromEntries((state.skips || []).map(item => [item.phase, item.reason])), reopens: (state.reopens || []).length },
    scope: { filesChanged: scope.length, productionLines: ws.diffLines(root, state, config), securityPathsTouched },
    requirements: { total: requirementIds.length, withPlannedTests,
      coveragePct: requirementIds.length ? Math.round(100 * withPlannedTests / requirementIds.length) : null,
      verifiedDone,
      verifierCurrent: !!latestVerifier && (committedInFinal
        ? !(state.overrides || []).some(item => item.ts > latestVerifier.ts)
        : latestVerifier.fingerprint === c.codeFingerprint(root, config)) }
  };
}
function currentMarkdown(metrics) {
  const fmt = value => value == null ? 'n/a' : Number(value).toFixed(2);
  const output = ['# Recorded DX metrics', '', `**${metrics.run.feature}** (${metrics.run.track}; ${metrics.run.completed ? 'completed' : 'in progress'}).`,
    '', '| Measure | Value |', '| --- | ---: |',
    `| Total minutes | ${fmt(metrics.time.totalMinutes)} |`,
    `| Waiting on developer (minutes) | ${fmt(metrics.time.waitingOnDeveloperMinutes)} |`,
    `| Agent-active time (minutes) | ${fmt(metrics.time.agentActiveMinutes)} |`,
    `| Estimated cost (USD) | ${fmt(metrics.cost?.usd)} |`,
    `| Tests red-first | ${metrics.tests.redFirst ? 'yes' : 'no'} |`,
    `| Implement loops | ${metrics.tests.implementLoops} |`,
    `| Gate blocks / overrides | ${metrics.gates.blocks} / ${metrics.gates.overrides} |`,
    `| Requirements coverage | ${fmt(metrics.requirements.coveragePct)}% |`,
    `| Requirements verified done | ${metrics.requirements.verifiedDone == null ? 'n/a' : metrics.requirements.verifiedDone} |`,
    '', '## Time by phase', ''];
  for (const [phase, value] of Object.entries(metrics.time.byPhase)) output.push(`- ${phase}: ${fmt(value)} min`);
  if (!Object.keys(metrics.time.byPhase).length) output.push('- No phase timings recorded.');
  output.push('', '## Observed subagent models', '');
  for (const [name, models] of Object.entries(metrics.agentModels)) output.push(`- ${name}: ${models.join(', ') || 'not observed'}`);
  if (!Object.keys(metrics.agentModels).length) output.push('- No subagent runs recorded.');
  return output.join('\n') + '\n';
}
function runRow(metrics) {
  return { feature: metrics.run.feature, track: metrics.run.track, completed: metrics.run.completed,
    totalMinutes: metrics.time.totalMinutes, waitingMinutes: metrics.time.waitingOnDeveloperMinutes,
    costUsd: metrics.cost?.usd ?? null, redFirst: metrics.tests.redFirst, implementLoops: metrics.tests.implementLoops,
    blocks: metrics.gates.blocks, overrides: metrics.gates.overrides, coveragePct: metrics.requirements.coveragePct };
}
function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return round(sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2);
}
function aggregate(root) {
  const runs = [];
  let skipped = 0;
  if (fs.existsSync(c.workflow(root, 'state.json'))) runs.push(buildMetrics(root, c.readState(root), c.loadConfig(root)));
  else {
    const current = path.join(root, '.kodforge', 'metrics.json');
    if (fs.existsSync(current)) {
      const metrics = JSON.parse(fs.readFileSync(current, 'utf8'));
      if (metrics.schemaVersion === 1) runs.push(metrics);
    }
  }
  for (const entry of fs.readdirSync(root, { withFileTypes: true }).filter(item =>
    item.isDirectory() && item.name.startsWith('.kodforge-'))) {
    const file = path.join(root, entry.name, 'metrics.json');
    if (!fs.existsSync(file)) { skipped++; continue; }
    try {
      const metrics = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (metrics.schemaVersion === 1) runs.push(metrics);
      else skipped++;
    } catch { skipped++; }
  }
  const rows = runs.map(runRow);
  const total = rows.length;
  const totals = {
    runs: total,
    completionRatePct: total ? Math.round(100 * rows.filter(row => row.completed).length / total) : null,
    medianTotalMinutes: median(rows.map(row => row.totalMinutes).filter(Number.isFinite)),
    medianCostUsd: median(rows.map(row => row.costUsd).filter(Number.isFinite)),
    redFirstCompliancePct: total ? Math.round(100 * rows.filter(row => row.redFirst).length / total) : null,
    meanImplementLoops: total ? round(rows.reduce((sum, row) => sum + row.implementLoops, 0) / total) : null,
    totalBlocks: rows.reduce((sum, row) => sum + row.blocks, 0),
    totalOverrides: rows.reduce((sum, row) => sum + row.overrides, 0)
  };
  return { runs: rows, totals, skipped };
}
function allMarkdown(data) {
  const fmt = (value, digits = 1) => value == null ? 'n/a' : Number(value).toFixed(digits);
  const percent = value => value == null ? 'n/a' : value + '%';
  const output = ['# Kodforge DX metrics', '',
    '| Feature | Track | Completed | Total min | Waiting min | Cost $ | Red-first | Loops | Blocks | Overrides | Coverage % |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'];
  for (const row of data.runs) output.push(`| ${row.feature} | ${row.track} | ${row.completed ? 'yes' : 'no'} | ${fmt(row.totalMinutes)} | ${fmt(row.waitingMinutes)} | ${fmt(row.costUsd, 2)} | ${row.redFirst ? 'yes' : 'no'} | ${row.implementLoops} | ${row.blocks} | ${row.overrides} | ${percent(row.coveragePct)} |`);
  const totals = data.totals;
  output.push(`| TOTALS | — | ${percent(totals.completionRatePct)} | ${fmt(totals.medianTotalMinutes)} | — | ${fmt(totals.medianCostUsd, 2)} | ${percent(totals.redFirstCompliancePct)} | ${fmt(totals.meanImplementLoops)} | ${totals.totalBlocks} | ${totals.totalOverrides} | — |`);
  output.push('', 'Runs: ' + totals.runs + '; archived runs skipped without metrics: ' + data.skipped + '.');
  return output.join('\n') + '\n';
}
if (require.main === module) c.main(() => {
  const args = process.argv.slice(2);
  const all = args.includes('--all');
  const write = args.includes('--write');
  const json = args.includes('--json');
  if (args.some(arg => !['--all', '--write', '--json'].includes(arg)) || all && write || json && !all) {
    throw new Error('Use metrics.js [--write] or metrics.js --all [--json].');
  }
  if (all) {
    const root = c.repoRoot(process.cwd());
    if (!root) throw new Error('Run inside a Git repository.');
    const data = aggregate(root);
    process.stdout.write(json ? JSON.stringify(data, null, 2) + '\n' : allMarkdown(data));
    return;
  }
  const root = c.requireRoot();
  const metrics = buildMetrics(root, c.readState(root), c.loadConfig(root));
  if (write) c.writeJson(c.workflow(root, 'metrics.json'), metrics);
  process.stdout.write(currentMarkdown(metrics));
});

module.exports = { buildMetrics };
