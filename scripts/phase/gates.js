'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const c = require('../core');
const { estimateRun } = require('../cost');
const { planPath } = require('./util');

function planApproval(activity, startedAt) {
  return activity.findLast(item => item.kind === 'ask' && item.phase === 'plan' && item.ts >= startedAt &&
    typeof item.approval === 'boolean');
}
function hasPlanApproval(activity, startedAt, hashes) {
  const approval = planApproval(activity, startedAt);
  return approval?.approval === true && approval.planHash === hashes?.planHash &&
    approval.requirementsHash === hashes?.requirementsHash;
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
  const scope = () => ({ base: state.base, branch: state.branch, files: c.scopeFiles(root, state.base, config),
    productionLines: c.diffLines(root, state.base, config), refactorMaySkip: !!refactorSkip() });
  const lightReopen = () => state.reopens?.at(-1)?.light;
  function refactorSkip() {
    if (governance.refactor === 'off') return 'refactor mode off';
    if (governance.refactor === 'always') return '';
    if (c.diffLines(root, state.base, config) < governance.skipRefactorBelowLines) return 'production change below refactor threshold';
    return '';
  }
  function security() {
    const touched = c.scopeFiles(root, state.base, config).map(item => item.path).filter(rel => c.matchesAny(rel, governance.securityPaths));
    return { mode: governance.securityReview, required: governance.securityReview !== 'risk-based' || touched.length > 0, touched };
  }
  function bugfixProblem() {
    if (state.track !== 'bugfix') return '';
    const lines = c.diffLines(root, state.base, config);
    const touched = security().touched;
    if (lines <= governance.bugfixMaxLines && !touched.length) return '';
    return 'Bugfix track allows at most ' + governance.bugfixMaxLines +
      ' production lines and no security-sensitive paths (now ' + lines + ' lines' +
      (touched.length ? ', touched: ' + touched.join(', ') : '') +
      '). Run PHASE track standard to continue with plan approval.';
  }
  function reviewModel() {
    return c.diffLines(root, state.base, config) < governance.smallChangeLines && !security().touched.length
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
  function failingTestRuns() {
    const runs = runSince(testCommand(), c.effectiveEnter(state, 'tests'));
    if (!state.commands.test) return runs;
    const switchEntry = state.history.findLast(entry => entry.track === 'standard');
    if (!switchEntry) return runs;
    const testsEntry = state.history.findLast(entry => entry.phase === 'tests' && entry.ts < switchEntry.ts);
    if (testsEntry) runs.push(...runSince('test', testsEntry.ts).filter(run =>
      run.phase === 'tests' && run.ts <= switchEntry.ts));
    return runs.sort((a, b) => a.ts.localeCompare(b.ts));
  }
  const hasFailingTestRun = () => failingTestRuns().some(run => !c.redProblem(run, state.baseline.test));
  function failingTestProblem() {
    const runs = failingTestRuns();
    return runs.length ? c.redProblem(runs.at(-1), state.baseline.test) || 'Record a failing test run in tests before implementation.'
      : 'Record a failing test run in tests before implementation.';
  }
  const locks = () => config.dependencyPolicy.enabled ? c.lockfileViolations(root,
    new RegExp(config.dependencyPolicy.registryPattern, 'i'), config.dependencyPolicy.approved.npm, config) : [];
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
    const after = c.snapshot(root, config);
    const committedInFinal = state.phase === 'final' && state.finalHead !== c.git(root, ['rev-parse', 'HEAD'])?.trim();
    const paths = c.changedBetween(before, after).filter(rel => {
      if (/^\.kodforge\/(?:state\.json|snapshot\.json|(?:activity|test-runs|run-log|gate-log)\.jsonl)$/i.test(rel)) return false;
      if (rel === 'kodforge.config.json') return false;
      if (committedInFinal && !Object.hasOwn(after, rel)) {
        const blob = c.git(root, ['rev-parse', '--verify', 'HEAD:' + rel])?.trim();
        if (before[rel] === (blob || 'DELETED')) return false;
      }
      return !c.phaseAllows(state.phase, rel, { config });
    });
    return paths.length ? ['Forbidden phase-exit changes in ' + state.phase + ': ' + paths.join(', ')] : [];
  }
  const currentPlanApproval = () => planApproval(activity(), phaseStart());
  const approvals = () => hasPlanApproval(activity(), phaseStart(), c.approvalHashes(root, state));
  const approvalProblem = () => currentPlanApproval()?.approval === true
    ? 'The plan or requirements changed after the developer approved them; ask for approval again.'
    : 'Developer plan approval is not recorded.';
  function approvedPlanProblems(target) {
    if (!state.approvedPlan || c.PHASES.indexOf(target) <= c.PHASES.indexOf('approved')) return [];
    const requirementsRel = c.relative(root, c.workflow(root, 'requirements.md'));
    const problems = [];
    for (const [rel, expected] of Object.entries(state.approvedPlan.hashes || {})) {
      const file = path.join(root, rel);
      const actual = fs.existsSync(file) ? createHash('sha1').update(fs.readFileSync(file)).digest('hex') : 'MISSING';
      if (actual === expected) continue;
      const name = rel === requirementsRel ? 'requirements' : 'plan';
      problems.push('Approved ' + name + ' changed after approval (' + rel +
        '). Restore it from .kodforge/approved/, or return to plan (PHASE set plan) and get the developer\'s approval again.');
    }
    return problems;
  }
  function problemFor(target) {
    const problems = [];
    const enforced = governance.enforceActivity !== false && !lightReopen();
    const sinceImplement = c.effectiveEnter(state, 'implement');
    problems.push(...approvedPlanProblems(target));
    if (target === 'approved') {
      if (state.track === 'bugfix') {
        if (!state.commands.test) problems.push('Configure a test command.');
        if (!state.baseline.test) problems.push('Record a baseline for test.');
      } else if (state.greenfield) {
        if (enforced && !approvals()) problems.push(approvalProblem());
        const stack = section(plan(), 'Stack and structure')
          .replace(/^Green-field: language\/framework, test runner, directory layout and the files scaffold creates\. Existing repositories: n\/a\.\s*$/im, '');
        if (stack.replace(/[\s|-]/g, '').length < 20) problems.push('Plan needs a filled ## Stack and structure section.');
      } else {
        if (enforced && !approvals()) problems.push(approvalProblem());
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
      const lines = c.diffLines(root, state.base, config);
      const firstScaffold = !state.history.some(entry => entry.phase === 'tests');
      if (firstScaffold && lines > governance.scaffoldMaxLines) {
        problems.push('Scaffold allows at most ' + governance.scaffoldMaxLines +
          ' production lines (now ' + lines + '); move feature code to implement.');
      }
    }
    if (target === 'implement' && !hasFailingTestRun()) {
      problems.push(failingTestProblem());
    }
    if (['implement', 'final'].includes(target)) {
      for (const marker of c.addedSkipMarkers(root, state.base, config)) {
        problems.push('New skip/only marker in ' + marker.path + ':' + marker.line + ': ' +
          marker.text.trim().slice(0, 80) + '. Remove it, or ask the developer and use --force with their reason.');
      }
    }
    if (state.testHarness && ['refactor', 'run', 'review', 'verify', 'docs', 'final'].includes(target)) {
      const changed = c.changedBetween(state.testHarness.files, c.testHarness(root, state, config));
      if (changed.length) problems.push('Test setup changed after tests were frozen: ' + changed.join(', ') +
        '. Undo it, or return to tests (PHASE set tests) and record a new red run.');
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
      else if (verifier.fingerprint !== c.codeFingerprint(root, config)) problems.push('Code changed after requirements-verifier; rerun it.');
      else if (verifier.verificationError || !verifier.verification) {
        const reason = verifier.verificationError || 'missing block';
        problems.push('requirements-verifier answer has no valid kodforge-verification block (' + reason + '); rerun it.');
      } else if (target === 'final') {
        const requirements = verifier.verification.requirements || {};
        for (const id of c.requirementIds(root)) {
          if (!Object.hasOwn(requirements, id)) {
            problems.push(id + ' is missing from the requirements-verifier answer; rerun it.');
          } else if (requirements[id] !== 'done') {
            problems.push(id + ' is ' + requirements[id] +
              ' per requirements-verifier. Finish it and rerun the verifier, or return to plan to descope it with developer approval.');
          }
        }
        for (const item of verifier.verification.unresolved || []) {
          problems.push('Unresolved per requirements-verifier: ' + item.slice(0, 120));
        }
      }
    }
    if (['review', 'final'].includes(target)) problems.push(...locks());
    if (target === 'final') {
      for (const name of Object.keys(state.commands)) {
        const problem = c.judgeCommandRun(name, runSince(name, c.effectiveEnter(state, 'docs')).at(-1), state.baseline[name]);
        if (problem && !problems.some(text => text.startsWith(name + ':'))) problems.push(problem + ' since docs.');
      }
      const deletions = section(plan(), 'Deletions');
      for (const item of c.scopeFiles(root, state.base, config)) {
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

module.exports = { context, hasPlanApproval };
