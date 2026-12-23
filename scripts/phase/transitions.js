'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const c = require('../core');
const ws = require('../workspace');
const { fail, output, now, log, planPath, phaseIndex, optional } = require('./util');

function status(ctx) {
  const { state, governance } = ctx;
  const nextPhase = c.PHASES[phaseIndex(state.phase) + 1] || null;
  const budget = ctx.budgetStatus();
  const blockingNextPhase = nextPhase ? [...ctx.writeProblem(), ...ctx.problemFor(nextPhase)] : [];
  const budgetIssue = ctx.budgetProblem(budget);
  if (budgetIssue) blockingNextPhase.push(budgetIssue);
  const pause = ctx.autoPause();
  if (pause && pause !== budgetIssue) blockingNextPhase.push(pause);
  const promotion = phaseIndex(state.phase) < phaseIndex('final') && ctx.promotionProblem();
  if (promotion) blockingNextPhase.push(promotion);
  if (state.track === 'bugfix' && ['implement', 'review'].includes(state.phase)) {
    const problem = ctx.bugfixProblem();
    if (problem) blockingNextPhase.push(problem);
  }
  return { ...state, reportFile: c.reportName(state), planFile: c.relative(ctx.root, planPath(ctx.root, state)),
    baselines: state.baseline, skippable: optional.filter(name => governance.skippable.includes(name)),
    securityReview: ctx.security(), reviewModel: ctx.reviewModel(), refactorMode: governance.refactor, nextPhase,
    ...(budget ? { budget } : {}), ...(pause ? { autoPause: pause } : {}), blockingNextPhase };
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
  if (snapshot) {
    c.saveSnapshot(ctx.root, undefined, ctx.config);
    ctx.state.repositorySnapshots = extraSnapshots(ctx);
  }
  c.writeState(ctx.root, ctx.state);
}

function extraSnapshots({ root, state, config }) {
  return Object.fromEntries(ws.repositories(root, state).filter(repo => repo.key)
    .map(repo => [repo.key, c.snapshot(repo.root, config)]));
}

function freezeApprovedPlan(ctx) {
  const { root, state } = ctx;
  const planFile = planPath(root, state);
  const requirementsFile = c.workflow(root, 'requirements.md');
  const planRel = c.relative(root, planFile);
  const requirementsRel = c.relative(root, requirementsFile);
  const plan = fs.readFileSync(planFile);
  const requirements = fs.existsSync(requirementsFile) ? fs.readFileSync(requirementsFile) : null;
  const approvedDir = c.workflow(root, 'approved');
  fs.mkdirSync(approvedDir, { recursive: true });
  fs.writeFileSync(path.join(approvedDir, 'plan.md'), plan);
  if (requirements) fs.writeFileSync(path.join(approvedDir, 'requirements.md'), requirements);
  else fs.rmSync(path.join(approvedDir, 'requirements.md'), { force: true });
  const hashes = c.approvalHashes(root, state);
  delete state.repositoryHeads;
  state.approvedPlan = { ts: now(), plan: planRel, repositories: ws.approvedRepos(root, plan.toString()),
    scope: [...ws.entries(plan.toString(), 'Write scope'), planRel], hashes: {
    [planRel]: hashes.planHash,
    [requirementsRel]: hashes.requirementsHash
  } };
}

function move(ctx, target, reason) {
  const { state } = ctx;
  state.phase = target;
  if (reason) state.skips.push({ phase: target, reason, ts: now() });
  if (target === 'final') {
    state.finalHead = c.git(ctx.root, ['rev-parse', 'HEAD'])?.trim();
    state.repositoryFinalHeads = Object.fromEntries(ws.repositories(ctx.root, state).filter(repo => repo.key)
      .map(repo => [repo.key, c.git(repo.root, ['rev-parse', 'HEAD'])?.trim()]));
  }
  log(state, target, reason ? { skipped: true, reason } : {});
}

function transition(ctx, method, [target, flag, reason, ...unexpected]) {
  const { root, state, governance } = ctx;
  const from = phaseIndex(state.phase), to = phaseIndex(target);
  if (to < 0 || to === from) fail('Choose a valid phase different from the current one with PHASE set <phase>.');
  if (method === 'set' && (unexpected.length || (flag && (flag !== '--force' || !reason?.trim())))) fail('Use PHASE set <phase> [--force "<reason>"].');
  if (method === 'skip' && (to !== from + 1 || !optional.includes(target) || !governance.skippable.includes(target))) {
    fail('Only the next optional phase can be skipped; use PHASE skip <phase> "<reason>" or advance with PHASE set <phase>.');
  }
  if (method === 'skip' && (!flag?.trim() || reason !== undefined)) fail('A skip reason is required; use PHASE skip <phase> "<reason>".');
  if (method === 'skip' && target === 'refactor' && governance.refactor === 'always') {
    fail('Refactor mode always forbids skipping; run PHASE set refactor to complete it normally.');
  }
  if (method === 'skip' && target === 'clarify' && state.track !== 'fast' && governance.enforceActivity !== false &&
    !ctx.activeSince('agent', 'req-analyst', ctx.phaseStart()).length) fail('Run req-analyst before skipping clarify.');
  if (target === 'scaffold' && !state.greenfield) fail('scaffold is only for green-field runs; use --greenfield when running PHASE init.');
  if (to < from) {
    const before = c.loadSnapshot(root);
    const after = c.snapshot(root, ctx.config);
    for (const rel of c.changedBetween(before, after)) {
      if (!Object.hasOwn(after, rel) && fs.existsSync(path.join(root, rel)) &&
          c.matchesAny(rel, ctx.config.ignoreUntracked || [], '') &&
          c.git(root, ['ls-files', '--error-unmatch', '--', ':(literal)' + rel]) === null) {
        delete before[rel];
        continue;
      }
      if (!c.phaseAllows(state.phase, rel, { config: ctx.config }) || !ws.scoped(state, ctx.config, rel)) continue;
      if (Object.hasOwn(after, rel)) before[rel] = after[rel];
      else delete before[rel];
    }
    c.saveSnapshot(root, before);
    for (const repo of ws.repositories(root, state).filter(repo => repo.key)) {
      const previous = state.repositorySnapshots?.[repo.key] || {};
      const current = c.snapshot(repo.root, ctx.config);
      for (const rel of c.changedBetween(previous, current)) {
        if (!c.phaseAllows(state.phase, rel, { config: ctx.config }) || !ws.scoped(state, ctx.config, ws.qualified(repo, rel))) continue;
        if (Object.hasOwn(current, rel)) previous[rel] = current[rel];
        else delete previous[rel];
      }
      (state.repositorySnapshots ||= {})[repo.key] = previous;
    }
    move(ctx, target);
    save(ctx, false);
    return output(status(ctx));
  }
  const promotion = from < phaseIndex('final') && ctx.promotionProblem();
  if (promotion) {
    state.trackPromotion = promotion;
    console.error('kodforge: ' + promotion);
    track(ctx, ['standard']);
    return;
  }
  if (to > from && state.track === 'bugfix' && ['implement', 'review'].includes(state.phase)) {
    const problem = ctx.bugfixProblem();
    if (problem) {
      c.appendJsonl(c.workflow(root, 'gate-log.jsonl'), { ts: now(), phase: state.phase, target, problems: [problem] });
      fail(problem);
    }
  }
  const pause = ctx.autoPause();
  if (pause && pause !== ctx.budgetProblem()) fail(pause);
  if (flag === '--force' && !ctx.ask()) fail('A developer answer in the current phase is required for --force.');
  const auto = [];
  for (let i = from + 1; i < to; i++) {
    const intermediate = c.PHASES[i];
    const why = skipReason(ctx, intermediate);
    if (!why) fail('Advance one step at a time; next required phase: ' + intermediate +
      ' (run PHASE set ' + intermediate + ' or use skip when optional).');
    auto.push([intermediate, why]);
  }
  const problems = [...ctx.writeProblem()];
  const budgetProblem = ctx.budgetProblem();
  if (budgetProblem) problems.push(budgetProblem);
  for (const [phase] of auto) if (!(phase === 'review' && ctx.lightReopen())) problems.push(...ctx.problemFor(phase));
  problems.push(...ctx.problemFor(target));
  if (problems.length && (flag !== '--force' || state.auto && problems.some(problem => problem !== budgetProblem))) {
    const uniqueProblems = [...new Set(problems)];
    c.appendJsonl(c.workflow(root, 'gate-log.jsonl'), { ts: now(), phase: state.phase, target, problems: uniqueProblems });
    fail(uniqueProblems.join('\n'));
  }
  if (flag === '--force') state.overrides.push({ phase: target, reason, problem: [...new Set(problems)].join('\n'), askedDeveloper: true, ts: now() });
  for (const [phase, why] of auto) move(ctx, phase, why);
  move(ctx, target, method === 'skip' ? flag : '');
  if (target === 'approved' && from === phaseIndex('plan') && state.track !== 'bugfix') freezeApprovedPlan(ctx);
  if (target === 'implement' && from === phaseIndex('tests')) {
    state.testHarness = { ts: now(), files: ws.harness(root, state, ctx.config) };
  }
  save(ctx);
  if (target === 'reported') {
    const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'usage.js'), '--write'], { cwd: root, encoding: 'utf8' });
    if (result.status !== 0 && result.stderr) process.stderr.write(result.stderr);
    const metrics = spawnSync(process.execPath, [path.join(__dirname, '..', 'metrics.js'), '--write'], { cwd: root, encoding: 'utf8' });
    if (metrics.status !== 0 && metrics.stderr) process.stderr.write(metrics.stderr);
  }
  output(status(ctx));
}

function track(ctx, [target, ...args]) {
  const { state } = ctx;
  if (target !== 'standard' || args.length) fail('Use PHASE track standard.');
  if (!['bugfix', 'fast'].includes(state.track)) fail('track standard is only allowed from bugfix track or fast track.');
  if (phaseIndex(state.phase) >= phaseIndex('final')) fail('track standard is only allowed before final; reopen to plan, then run PHASE track standard.');
  state.track = 'standard';
  log(state, state.phase, { track: 'standard' });
  if (phaseIndex(state.phase) > phaseIndex('plan')) return transition(ctx, 'set', ['plan']);
  save(ctx);
  output(status(ctx));
}

module.exports = { status, skipReason, save, move, transition, track };
