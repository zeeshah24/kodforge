'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const c = require('./core');
const { estimateRun } = require('./cost');
const { buildMetrics } = require('./metrics');

const storyKey = /^[A-Za-z][A-Za-z0-9_]+-\d+$/;
const optional = ['clarify', 'refactor', 'run', 'docs'];
const reopenTargets = ['implement', 'tests', 'plan', 'clarify'];
const now = () => new Date().toISOString();
const fail = message => { throw new Error(message); };
const output = value => console.log(JSON.stringify(value, null, 2));
const phaseIndex = name => c.PHASES.indexOf(name);
const log = (state, phase, extra = {}) => state.history.push({ phase, ts: now(), ...extra });
const planPath = (root, state) => path.join(root, 'docs', 'plans', c.slug(state.feature) + '.md');

function init([feature, ...args]) {
  if (!feature?.trim() || feature.startsWith('--')) fail('Usage: init <feature> [--story KEY] [--light] [--bugfix] [--greenfield]');
  let story = '';
  let light = false;
  let bugfix = false;
  let greenfield = false;
  while (args.length) {
    const option = args.shift();
    if (option === '--light') light = true;
    else if (option === '--bugfix') bugfix = true;
    else if (option === '--greenfield') greenfield = true;
    else if (option === '--story' && storyKey.test(args[0] || '')) story = args.shift().toUpperCase();
    else if (option === '--story') fail('Invalid Jira story key.');
    else fail('Unknown option: ' + option);
  }
  if (light && bugfix) fail('--bugfix and --light cannot be used together.');
  if (greenfield && bugfix) fail('--greenfield and --bugfix cannot be used together.');
  const root = c.repoRoot(process.cwd());
  if (!root) fail('Run inside an existing Git repository.');
  let base = c.git(root, ['rev-parse', 'HEAD'])?.trim();
  if (!base) {
    if (!greenfield) fail('The repository has no commits. For a new project use --greenfield.');
    const message = 'Initial commit (kodforge green-field)';
    const ignore = path.join(root, '.gitignore');
    let commit;
    if (!fs.existsSync(ignore)) {
      fs.writeFileSync(ignore, '.kodforge*\n');
      const added = spawnSync('git', ['add', '.gitignore'], { cwd: root, encoding: 'utf8' });
      if (added.status !== 0) fail((added.stderr || added.stdout || added.error?.message || 'Could not stage .gitignore.').trim());
      commit = spawnSync('git', ['commit', '-m', message, '--', '.gitignore'], { cwd: root, encoding: 'utf8' });
    } else {
      commit = spawnSync('git', ['commit', '--allow-empty', '--only', '-m', message], { cwd: root, encoding: 'utf8' });
    }
    if (commit.status !== 0) {
      const details = (commit.stderr || commit.stdout || commit.error?.message || '').trim();
      fail((details ? details + '\n' : '') + 'Configure git user.name/user.email, then retry.');
    }
    base = c.git(root, ['rev-parse', 'HEAD'])?.trim();
    if (!base) fail('Could not read the new base commit.');
  }
  const dir = c.workflow(root, '');
  let previous = null;
  let previousReadError = null;
  if (c.findRoot(root) === root) {
    try { previous = c.readState(root); }
    catch (error) { previousReadError = error; }
  }
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) {
    if (previous) {
      previous.closed = { ts: now(), atPhase: previous.phase, unfinished: previous.phase !== 'reported' };
      c.writeState(root, previous);
    }
    const stateFile = c.workflow(root, 'state.json');
    const metricsFile = c.workflow(root, 'metrics.json');
    if (fs.existsSync(stateFile) && !fs.existsSync(metricsFile)) {
      try {
        if (previousReadError) throw previousReadError;
        previous ||= c.readState(root);
        c.writeJson(metricsFile, buildMetrics(root, previous, c.loadConfig(root)));
      } catch (error) {
        process.stderr.write('kodforge: metrics not recorded: ' + (error.message || String(error)) + '\n');
      }
    }
    const prefix = dir + '-' + c.archiveTag(previous || { feature, story });
    let destination = prefix;
    for (let i = 0; fs.existsSync(destination); i++) destination = prefix + '-' + Date.now() + (i ? '-' + i : '');
    fs.renameSync(dir, destination);
  }
  fs.mkdirSync(dir, { recursive: true });
  const state = { feature, story, track: bugfix ? 'bugfix' : light ? 'fast' : 'standard', greenfield, phase: 'explore', pluginVersion: c.pluginVersion,
    base, branch: c.git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])?.trim(), commands: {}, baseline: {},
    history: [], overrides: [], skips: [], reopens: [] };
  log(state, 'explore');
  c.saveSnapshot(root);
  c.writeState(root, state);
  output(status(context(root, state)));
}

function context(root, state) {
  const config = c.loadConfig(root);
  const { governance } = config;
  function budgetStatus() {
    if (config.budget?.maxUsd == null) return null;
    const estimate = estimateRun(root, state, config);
    const available = estimate.available;
    const spentUsd = available ? estimate.usd : null;
    return { available, spentUsd, maxUsd: config.budget.maxUsd,
      warning: available && spentUsd >= (config.budget.warnAt ?? 0.8) * config.budget.maxUsd };
  }
  function budgetProblem(budget = budgetStatus()) {
    if (!budget?.available || budget.spentUsd < budget.maxUsd) return '';
    return 'Budget of $' + budget.maxUsd + ' reached ($' + budget.spentUsd.toFixed(2) +
      ' estimated). Ask the developer to raise budget.maxUsd in kodforge.config.json outside Claude, or use --force with their answer.';
  }
  const scope = () => ({ base: state.base, branch: state.branch, files: c.scopeFiles(root, state.base),
    productionLines: c.diffLines(root, state.base), refactorMaySkip: !!refactorSkip() });
  const lightReopen = () => state.reopens?.at(-1)?.light;
  function refactorSkip() {
    if (governance.refactor === 'off') return 'refactor mode off';
    if (governance.refactor === 'always') return '';
    if (c.diffLines(root, state.base) < governance.skipRefactorBelowLines) return 'production change below refactor threshold';
    return '';
  }
  function security() {
    const touched = c.scopeFiles(root, state.base).map(item => item.path).filter(rel => c.matchesAny(rel, governance.securityPaths));
    return { mode: governance.securityReview, required: governance.securityReview !== 'risk-based' || touched.length > 0, touched };
  }
  function bugfixProblem() {
    if (state.track !== 'bugfix') return '';
    const lines = c.diffLines(root, state.base);
    const touched = security().touched;
    if (lines <= governance.bugfixMaxLines && !touched.length) return '';
    return 'Bugfix track allows at most ' + governance.bugfixMaxLines +
      ' production lines and no security-sensitive paths (now ' + lines + ' lines' +
      (touched.length ? ', touched: ' + touched.join(', ') : '') +
      '). Run PHASE track standard to continue with plan approval.';
  }
  function reviewModel() {
    return c.diffLines(root, state.base) < governance.smallChangeLines && !security().touched.length
      ? config.models.reviewSmall : config.models.review;
  }
  const activity = () => c.readActivity(root);
  const activeSince = (kind, name, ts) => activity().filter(item => item.kind === kind && item.name === name && item.ts >= ts);
  const phaseStart = () => c.enteredAt(state, state.phase);
  const ask = () => c.askedSince(root, phaseStart(), state.phase);
  const runSince = (name, time) => {
    const reopenTime = lightReopen() ? state.reopens.at(-1).ts : '';
    const start = [time, reopenTime].sort().at(-1);
    const rows = c.readJsonl(c.workflow(root, 'test-runs.jsonl')).filter(row => row.ts >= start &&
      (!name || (row.label === 'cmd:' + name && c.normalizeCommand(row.command) === c.normalizeCommand(state.commands[name]))));
    return rows;
  };
  const testCommand = () => state.commands.test ? 'test' : null;
  function hasFailingTestRun() {
    if (runSince(testCommand(), c.effectiveEnter(state, 'tests')).some(run => run.exitCode !== 0)) return true;
    if (!state.commands.test) return false;
    const switchEntry = state.history.findLast(entry => entry.track === 'standard');
    if (!switchEntry) return false;
    const testsEntry = state.history.findLast(entry => entry.phase === 'tests' && entry.ts < switchEntry.ts);
    return !!testsEntry && runSince('test', testsEntry.ts).some(run =>
      run.phase === 'tests' && run.ts <= switchEntry.ts && run.exitCode !== 0);
  }
  const locks = () => config.dependencyPolicy.enabled ? c.lockfileViolations(root,
    new RegExp(config.dependencyPolicy.registryPattern, 'i'), config.dependencyPolicy.approved.npm) : [];
  const plan = () => fs.existsSync(planPath(root, state)) ? fs.readFileSync(planPath(root, state), 'utf8') : '';
  const section = (doc, name) => {
    const lines = doc.split(/\r?\n/);
    const start = lines.findIndex(line => line.trim() === '## ' + name);
    if (start < 0) return '';
    const end = lines.findIndex((line, i) => i > start && /^#{1,2}\s/.test(line));
    return lines.slice(start + 1, end < 0 ? undefined : end).join('\n');
  };
  function writeProblem() {
    const before = c.loadSnapshot(root);
    const after = c.snapshot(root);
    const committedInFinal = state.phase === 'final' && state.finalHead !== c.git(root, ['rev-parse', 'HEAD'])?.trim();
    const paths = c.changedBetween(before, after).filter(rel => {
      if (/^\.kodforge\/(?:state\.json|snapshot\.json|(?:activity|test-runs|run-log|gate-log)\.jsonl)$/i.test(rel)) return false;
      if (rel === 'kodforge.config.json') return false;
      // Git status drops the committed paths after the developer-approved final commit.
      if (committedInFinal && !Object.hasOwn(after, rel)) {
        const blob = c.git(root, ['rev-parse', '--verify', 'HEAD:' + rel])?.trim();
        if (before[rel] === (blob || 'DELETED')) return false;
      }
      return !c.phaseAllows(state.phase, rel, { config });
    });
    return paths.length ? ['Forbidden phase-exit changes in ' + state.phase + ': ' + paths.join(', ')] : [];
  }
  function approvals() {
    return activity().findLast(item => item.kind === 'ask' && item.phase === 'plan' && item.ts >= phaseStart() &&
      typeof item.approval === 'boolean')?.approval === true;
  }
  function problemFor(target) {
    const problems = [];
    const enforced = governance.enforceActivity !== false && !lightReopen();
    const sinceImplement = c.effectiveEnter(state, 'implement');
    if (target === 'approved') {
      if (state.track === 'bugfix') {
        if (!state.commands.test) problems.push('Configure a test command.');
        if (!state.baseline.test) problems.push('Record a baseline for test.');
      } else if (state.greenfield) {
        if (enforced && !approvals()) problems.push('Developer plan approval is not recorded.');
        const stack = section(plan(), 'Stack and structure')
          .replace(/^Green-field: language\/framework, test runner, directory layout and the files scaffold creates\. Existing repositories: n\/a\.\s*$/im, '');
        if (stack.replace(/[\s|-]/g, '').length < 20) problems.push('Plan needs a filled ## Stack and structure section.');
      } else {
        if (enforced && !approvals()) problems.push('Developer plan approval is not recorded.');
        const consumers = section(plan(), 'Consumers').split('\n').filter(line =>
          !/^\s*\|?\s*Thing that changes\s*\|/i.test(line)).join('');
        if (consumers.replace(/[\s|-]/g, '').length < 20) problems.push('Plan needs a filled ## Consumers section.');
        if (governance.requireCommands !== false && !state.commands.test) problems.push('Configure a test command.');
        for (const name of Object.keys(state.commands)) if (!state.baseline[name]) problems.push('Record a baseline for ' + name + '.');
      }
    }
    if (target === 'tests' && state.greenfield && state.phase === 'scaffold') {
      if (!state.commands.test) problems.push('Configure a test command.');
      const scaffoldStarted = c.enteredAt(state, 'scaffold');
      if (!state.baseline.test || state.baseline.test.exitCode !== 0 || state.baseline.test.ts < scaffoldStarted) {
        problems.push('Scaffold must end with a passing test baseline (CHECK --baseline).');
      }
      for (const name of Object.keys(state.commands)) {
        if (name !== 'test' && !state.baseline[name]) problems.push('Record a baseline for ' + name + '.');
      }
      const lines = c.diffLines(root, state.base);
      const firstScaffold = !state.history.some(entry => entry.phase === 'tests');
      if (firstScaffold && lines > governance.scaffoldMaxLines) {
        problems.push('Scaffold allows at most ' + governance.scaffoldMaxLines +
          ' production lines (now ' + lines + '); move feature code to implement.');
      }
    }
    if (target === 'implement' && !hasFailingTestRun()) {
      problems.push('Record a failing test run in tests before implementation.');
    }
    if (['refactor', 'run', 'review', 'verify', 'docs', 'final'].includes(target)) {
      const phase = ({ run: 'refactor', verify: 'review', final: 'docs' })[target] || 'implement';
      const problem = c.judgeCommandRun('test', runSince(testCommand(), c.effectiveEnter(state, phase)).at(-1), state.baseline.test);
      if (problem) problems.push(problem + ' since ' + phase + '.');
    }
    if (target === 'verify' && enforced) {
      for (const name of ['code-review', ...(security().required ? ['security-review'] : [])]) {
        const since = state.track === 'bugfix' && name === 'code-review' ? 'review' : 'implement';
        const started = since === 'review' ? c.enteredAt(state, 'review') || sinceImplement : sinceImplement;
        if (!activeSince('skill', name, started).length) problems.push('Run ' + name + ' since ' + since + '.');
      }
    }
    if (['docs', 'final'].includes(target) && enforced && state.track !== 'bugfix') {
      const verifier = activeSince('agent', 'requirements-verifier', sinceImplement).at(-1);
      if (!verifier) problems.push('Run requirements-verifier since implement.');
      else if (verifier.fingerprint !== c.codeFingerprint(root)) problems.push('Code changed after requirements-verifier; rerun it.');
    }
    if (['review', 'final'].includes(target)) problems.push(...locks());
    if (target === 'final') {
      for (const name of Object.keys(state.commands)) {
        const problem = c.judgeCommandRun(name, runSince(name, c.effectiveEnter(state, 'docs')).at(-1), state.baseline[name]);
        if (problem && !problems.some(text => text.startsWith(name + ':'))) problems.push(problem + ' since docs.');
      }
      const deletions = section(plan(), 'Deletions');
      for (const item of c.scopeFiles(root, state.base)) {
        if (item.status === 'D' && state.track === 'bugfix') {
          problems.push('bugfix track cannot delete files; run PHASE track standard');
        } else if (item.status === 'D' && !deletions.split(/\r?\n/).some(line =>
            line.split(/[`|]/).some(cell => cell.trim().replace(/^[-*]\s+/, '') === item.path)
            || line.trim().replace(/^[-*]\s+/, '').startsWith(item.path + ':'))) problems.push('Unplanned deletion: ' + item.path);
      }
    }
    if (target === 'reported' && !fs.existsSync(c.workflow(root, c.reportName(state)))) problems.push('Write the final report first.');
    return problems;
  }
  return { root, state, config, governance, scope, security, bugfixProblem, budgetStatus, budgetProblem, reviewModel, phaseStart, ask, refactorSkip, lightReopen,
    activeSince, writeProblem, problemFor };
}

function status(ctx) {
  const { state, governance } = ctx;
  const nextPhase = c.PHASES[phaseIndex(state.phase) + 1] || null;
  const budget = ctx.budgetStatus();
  const blockingNextPhase = nextPhase ? [...ctx.writeProblem(), ...ctx.problemFor(nextPhase)] : [];
  const budgetIssue = ctx.budgetProblem(budget);
  if (budgetIssue) blockingNextPhase.push(budgetIssue);
  if (state.track === 'bugfix' && ['implement', 'review'].includes(state.phase)) {
    const problem = ctx.bugfixProblem();
    if (problem) blockingNextPhase.push(problem);
  }
  return { ...state, reportFile: c.reportName(state), planFile: c.relative(ctx.root, planPath(ctx.root, state)),
    baselines: state.baseline, skippable: optional.filter(name => governance.skippable.includes(name)),
    securityReview: ctx.security(), reviewModel: ctx.reviewModel(), refactorMode: governance.refactor, nextPhase,
    ...(budget ? { budget } : {}), blockingNextPhase };
}
function skipReason(ctx, phase) {
  if (phase === 'scaffold' && !ctx.state.greenfield) return 'not green-field';
  if (ctx.state.track === 'bugfix' &&
      ['clarify', 'plan', 'approved', 'refactor', 'run', 'verify', 'docs'].includes(phase)) return 'bugfix track';
  if (ctx.lightReopen() && ['refactor', 'review'].includes(phase)) return 'light reopen';
  if (!optional.includes(phase) || !ctx.governance.skippable.includes(phase)) return '';
  if (phase === 'refactor' && ctx.governance.refactor === 'always') return '';
  if (ctx.state.track === 'fast' && ctx.governance.fastTrackSkips.includes(phase)) return 'fast track';
  return phase === 'refactor' ? ctx.refactorSkip() : '';
}
function save(ctx, snapshot = true) {
  if (snapshot) c.saveSnapshot(ctx.root);
  c.writeState(ctx.root, ctx.state);
}
function move(ctx, target, reason) {
  const { state } = ctx;
  state.phase = target;
  if (reason) state.skips.push({ phase: target, reason, ts: now() });
  if (target === 'final') state.finalHead = c.git(ctx.root, ['rev-parse', 'HEAD'])?.trim();
  log(state, target, reason ? { skipped: true, reason } : {});
}
function transition(ctx, method, [target, flag, reason, ...unexpected]) {
  const { root, state, governance } = ctx;
  const from = phaseIndex(state.phase), to = phaseIndex(target);
  if (to < 0 || to === from) fail('Choose a different valid phase.');
  if (method === 'set' && (unexpected.length || (flag && (flag !== '--force' || !reason?.trim())))) fail('Use set <phase> [--force "<reason>"].');
  if (method === 'skip' && (to !== from + 1 || !optional.includes(target) || !governance.skippable.includes(target))) fail('Only the next optional phase can be skipped.');
  if (method === 'skip' && (!flag?.trim() || reason !== undefined)) fail('A skip reason is required.');
  if (method === 'skip' && target === 'refactor' && governance.refactor === 'always') fail('Refactor mode always forbids skipping.');
  if (method === 'skip' && target === 'clarify' && state.track !== 'fast' && governance.enforceActivity !== false &&
    !ctx.activeSince('agent', 'req-analyst', ctx.phaseStart()).length) fail('Run req-analyst before skipping clarify.');
  if (target === 'scaffold' && !state.greenfield) fail('scaffold is only for green-field runs.');
  if (to < from) {
    // Keep the previous snapshot so a forbidden edit cannot be laundered by backtracking past its gate.
    const before = c.loadSnapshot(root);
    const after = c.snapshot(root);
    for (const rel of c.changedBetween(before, after)) {
      if (!c.phaseAllows(state.phase, rel, { config: ctx.config })) continue;
      if (Object.hasOwn(after, rel)) before[rel] = after[rel];
      else delete before[rel];
    }
    c.saveSnapshot(root, before);
    move(ctx, target);
    save(ctx, false);
    return output(status(ctx));
  }
  if (to > from && state.track === 'bugfix' && ['implement', 'review'].includes(state.phase)) {
    const problem = ctx.bugfixProblem();
    if (problem) {
      c.appendJsonl(c.workflow(root, 'gate-log.jsonl'), { ts: now(), phase: state.phase, target, problems: [problem] });
      fail(problem);
    }
  }
  if (flag === '--force' && !ctx.ask()) fail('A developer answer in the current phase is required for --force.');
  const auto = [];
  for (let i = from + 1; i < to; i++) {
    const intermediate = c.PHASES[i];
    const why = skipReason(ctx, intermediate);
    if (!why) fail('Advance one step at a time; next required phase: ' + intermediate + ' (use skip when optional).');
    auto.push([intermediate, why]);
  }
  const problems = [...ctx.writeProblem()];
  const budgetProblem = ctx.budgetProblem();
  if (budgetProblem) problems.push(budgetProblem);
  for (const [phase] of auto) if (!(phase === 'review' && ctx.lightReopen())) problems.push(...ctx.problemFor(phase));
  problems.push(...ctx.problemFor(target));
  if (problems.length && flag !== '--force') {
    const uniqueProblems = [...new Set(problems)];
    c.appendJsonl(c.workflow(root, 'gate-log.jsonl'), { ts: now(), phase: state.phase, target, problems: uniqueProblems });
    fail(uniqueProblems.join('\n'));
  }
  if (flag === '--force') state.overrides.push({ phase: target, reason, problem: [...new Set(problems)].join('\n'), askedDeveloper: true, ts: now() });
  for (const [phase, why] of auto) move(ctx, phase, why);
  move(ctx, target, method === 'skip' ? flag : '');
  save(ctx);
  if (target === 'reported') {
    const result = spawnSync(process.execPath, [path.join(__dirname, 'usage.js'), '--write'], { cwd: root, encoding: 'utf8' });
    if (result.status !== 0 && result.stderr) process.stderr.write(result.stderr);
    const metrics = spawnSync(process.execPath, [path.join(__dirname, 'metrics.js'), '--write'], { cwd: root, encoding: 'utf8' });
    if (metrics.status !== 0 && metrics.stderr) process.stderr.write(metrics.stderr);
  }
  output(status(ctx));
}

function reopen(ctx, [reason, ...args]) {
  const { root, state } = ctx;
  if (!['final', 'reported'].includes(state.phase)) fail('Reopen is only allowed from final or reported.');
  if (!reason?.trim() || reason.startsWith('--')) fail('A reopen reason is required.');
  let to = 'implement', light = false;
  while (args.length) {
    const option = args.shift();
    if (option === '--to') to = args.shift();
    else if (option === '--light') light = true;
    else fail('Unknown option: ' + option);
  }
  if (!reopenTargets.includes(to)) fail('Reopen target must be implement, tests, plan or clarify.');
  if (light && to !== 'implement') fail('--light is only allowed when reopening to implement.');
  if (ctx.writeProblem().length) fail(ctx.writeProblem().join('\n'));
  state.reopens ||= [];
  state.reopens.push({ ts: now(), from: state.phase, to, light, reason });
  if (light) state.overrides.push({ phase: to, reason, problem: 'Light reopen: activity checks disabled; refactor and review may be skipped.', askedDeveloper: false, ts: now() });
  move(ctx, to);
  save(ctx);
  output(status(ctx));
}

function track(ctx, [target, ...args]) {
  const { state } = ctx;
  if (target !== 'standard' || args.length) fail('Use track standard.');
  if (state.track !== 'bugfix') fail('track standard is only allowed from bugfix track.');
  if (phaseIndex(state.phase) >= phaseIndex('final')) fail('track standard is only allowed before final.');
  state.track = 'standard';
  log(state, state.phase, { track: 'standard' });
  if (phaseIndex(state.phase) > phaseIndex('plan')) return transition(ctx, 'set', ['plan']);
  save(ctx);
  output(status(ctx));
}

function commands(ctx, [method, name, command, ...extra]) {
  const { state } = ctx;
  if (method === 'show') return output(state.commands);
  if (!['set', 'unset'].includes(method) || !c.commandNames.includes(name) || extra.length ||
      (method === 'set' ? !command?.trim() : command !== undefined)) fail('Use commands show|set|unset <test|typecheck|build|lint> ["command"].');
  if (phaseIndex(state.phase) > phaseIndex('approved') && !(state.greenfield && state.phase === 'scaffold') && !ctx.ask()) {
    fail('Ask the developer before changing commands in this phase.');
  }
  if (method === 'set') state.commands[name] = command;
  else delete state.commands[name];
  delete state.baseline[name];
  save(ctx, false);
  output(state.commands);
}
c.main(() => {
  const [method, ...args] = process.argv.slice(2);
  if (method === 'init') return init(args);
  const root = c.requireRoot();
  const ctx = context(root, c.readState(root));
  if (method === 'status') return output(status(ctx));
  if (method === 'scope') return output(ctx.scope());
  if (method === 'story') return console.log(ctx.state.story);
  if (method === 'commands') return commands(ctx, args);
  if (method === 'track') return track(ctx, args);
  if (method === 'reopen') return reopen(ctx, args);
  if (['set', 'skip'].includes(method)) return transition(ctx, method, args);
  fail('Use init, story, commands, set, skip, reopen, track, scope or status.');
});
