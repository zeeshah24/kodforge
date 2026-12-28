'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const c = require('../core');
const ws = require('../workspace');
const { section } = ws;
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

function modelProblem(agent, expected) {
  const normalize = value => String(value).toLowerCase().replace(/\[1m\]$/, '');
  const required = normalize(expected);
  const observed = agent.actualModel && normalize(agent.actualModel);
  const family = /(?:^|[./:])claude[-.](?:\d+[.-])?(opus|sonnet|haiku)(?=$|[.:-])/.exec(observed || '')?.[1];
  if (observed && (observed === required || family === required)) return '';
  return agent.name + (observed ? ' ran on ' + agent.actualModel : ' has no observed model') +
    '; expected ' + expected + '. Rerun kodforge:' + agent.name +
    ' with status.reviewModel and verify Claude Code records the resolved model or subagent transcript.';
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
  const files = () => ws.changedFiles(root, state, config);
  const lines = () => ws.diffLines(root, state, config);
  const scope = () => ({ base: state.base, branch: state.branch, files: files(),
    repositories: state.approvedPlan?.repositories || [], productionLines: lines(), refactorMaySkip: !!refactorSkip(),
    testsChangedSinceRed: testsChangedSinceRed() });
  const lightReopen = () => state.reopens?.at(-1)?.light;
  function refactorSkip() {
    if (governance.refactor === 'off') return 'refactor mode off';
    if (governance.refactor === 'always') return '';
    if (lines() < governance.skipRefactorBelowLines) return 'production change below refactor threshold';
    return '';
  }
  function security() {
    const touched = files().filter(item => c.matchesAny(item.relativePath || item.path, governance.securityPaths)).map(item => item.path);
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
  function promotionProblem() {
    if (!['bugfix', 'fast'].includes(state.track)) return '';
    const { productionLines, files } = scope();
    const limit = state.track === 'bugfix' ? governance.bugfixMaxLines : governance.fastTrackMaxLines;
    if (productionLines <= limit && files.length <= governance.fastTrackMaxFiles) return '';
    return 'Change exceeds ' + state.track + ' track limits (' + productionLines + '/' + limit +
      ' production lines, ' + files.length + '/' + governance.fastTrackMaxFiles + ' files). Moving to standard for plan approval.';
  }
  function reviewModel() {
    return lines() < governance.smallChangeLines && !security().touched.length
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
      (!name || (row.label === 'cmd:' + name && c.sameCommand(row, state.commands[name]))));
    return rows;
  };
  const testCommand = () => state.commands.test ? 'test' : null;
  function checkedTest(phase) {
    const start = c.effectiveEnter(state, phase);
    const related = ws.relatedCommands(root, state, config);
    const full = runSince(testCommand(), start).filter(row => row.label !== 'related:test');
    if (!related) return full.at(-1);
    const fingerprint = ws.fingerprint(root, state, config, true);
    return [...full, ...runSince(null, start).filter(row => row.label === 'related:test' &&
      c.sameCommand(row, JSON.stringify(related), true) && row.fingerprint === fingerprint)].sort((a, b) => a.ts.localeCompare(b.ts)).at(-1);
  }
  function finalCheckProblems() {
    const usedRelated = runSince(null, c.effectiveEnter(state, 'implement')).some(row => row.label === 'related:test');
    const names = Object.keys(state.commands).filter(name => state.auto || usedRelated && name === 'test');
    if (!names.length) return [];
    const current = ws.fingerprint(root, state, config, true);
    const start = c.enteredAt(state, 'final');
    return names.flatMap(name => {
      const run = runSince(name, start).at(-1);
      const problem = c.judgeCommandRun(name, run?.phase === 'final' && run.fingerprint === current ? run : null, state.baseline[name]);
      return problem ? [problem + ' in final. Run CHECK ' + name + ' before committing or reporting.'] : [];
    });
  }
  function autoPause() {
    if (!state.auto || c.PHASES.indexOf(state.phase) <= c.PHASES.indexOf('approved') || state.phase === 'reported') return '';
    const budget = budgetProblem();
    if (budget) return budget;
    const since = c.effectiveEnter(state, 'implement');
    const approval = activity().findLast(row => row.ts >= since && typeof row.riskApproved === 'boolean');
    const agreed = approval?.riskApproved && approval.fingerprint === ws.codeFingerprint(root, state, config);
    const review = activeSince('agent', 'security-reviewer', since).at(-1);
    if ((security().touched.length && c.PHASES.indexOf(state.phase) >= c.PHASES.indexOf('review') ||
        review?.reviewVerdict === 'findings') && (!agreed || approval.ts < (review?.ts || since))) {
      return 'Auto mode paused for security risk. Ask: Continue the kodforge run despite the reported risk?';
    }
    const attempts = c.readJsonl(c.workflow(root, 'test-runs.jsonl')).filter(row => row.ts >= since &&
      row.phase === 'implement' && (row.label === 'cmd:test' || row.label === 'related:test') && !row.reusedFrom);
    const recent = attempts.slice(Math.max(attempts.findLastIndex(row => row.exitCode === 0),
      agreed ? attempts.findLastIndex(row => row.ts <= approval.ts) : -1) + 1);
    if (recent.length >= config.escalateAfterFailedLoops) {
      return 'Auto mode paused after ' + recent.length + ' failed test attempts. Ask: Continue the kodforge run despite the reported risk?';
    }
    return '';
  }
  function failingTestRuns() {
    const start = c.effectiveEnter(state, 'tests');
    const requirements = Object.entries(c.requirementKeys(root));
    return runSince(testCommand(), state.history[0].ts).filter(run => run.phase === 'tests' &&
      (run.requirementKeys ? requirements.every(([id, key]) => run.requirementKeys[id] === key) :
        run.requirements ? requirements.every(([id, key]) =>
          Object.hasOwn(run.requirements, id) && c.commandKey(JSON.stringify(run.requirements[id])) === key) : run.ts >= start));
  }
  const failingTestRun = runs => runs.findLast(run => !c.redProblem(run, state.baseline.test));
  function testsChangedSinceRed() {
    const red = failingTestRun(failingTestRuns());
    return red?.testFiles ? c.changedBetween(red.testFiles,
      ws.harness(root, state, config, { includeTests: true })) : [];
  }
  function failingTestProblem(runs) {
    return runs.length ? c.redProblem(runs.at(-1), state.baseline.test) || 'Record a failing test run in tests before implementation; run CHECK test.'
      : 'Record a failing test run in tests before implementation; run CHECK test.';
  }
  const locks = () => config.dependencyPolicy.enabled ? ws.repositories(root, state).flatMap(repo => c.lockfileViolations(repo.root,
    new RegExp(config.dependencyPolicy.registryPattern, 'i'), config.dependencyPolicy.approved.npm, config)) : [];
  const plan = () => fs.existsSync(planPath(root, state)) ? fs.readFileSync(planPath(root, state), 'utf8') : '';
  function writeProblem() {
    const problems = [];
    const outside = new Set();
    const paths = ws.repositories(root, state).flatMap(repo => {
      const before = repo.key ? state.repositorySnapshots?.[repo.key] || {} : c.loadSnapshot(root);
      const after = c.snapshot(repo.root, config);
      const finalHead = repo.key ? state.repositoryFinalHeads?.[repo.key] : state.finalHead;
      const expectedHead = state.repositoryHeads?.[repo.key] || repo.base;
      const recordedHead = () => {
        const changes = c.git(repo.root, ['diff', '--name-only', '--no-renames', '--ignore-submodules=none', '-z', expectedHead, 'HEAD']);
        return changes !== null && changes.split('\0').filter(Boolean).every(c.isRecordedPath) &&
          c.git(repo.root, ['merge-base', '--is-ancestor', expectedHead, 'HEAD']) !== null;
      };
      if (repo.key && (fs.realpathSync(repo.root) !== repo.root || c.repoRoot(repo.root) !== repo.root ||
          c.git(repo.root, ['symbolic-ref', '-q', 'HEAD'])?.trim() !== repo.branch ||
          (state.phase !== 'final' && state.phase !== 'reported' &&
            c.git(repo.root, ['rev-parse', 'HEAD'])?.trim() !== expectedHead && !recordedHead()))) {
        problems.push('Approved repository changed checkout: ' + repo.key + '. Restore its approved checkout or reapprove the plan.');
      }
      const coveredBySubmodule = rel => ws.mirroredGitlink(root, state, repo, rel) ||
        ws.finalGitlinkScope(root, state, config, repo, rel) === true;
      if (state.auto && state.phase === 'final') {
        for (const rel of ws.uncheckedFinalGitlinks(root, state, config, repo)) outside.add(ws.qualified(repo, rel));
      }
      const forbidden = c.phaseExitPaths(repo.root, { ...state, finalHead }, config, before, after)
        .filter(rel => !coveredBySubmodule(rel));
      if (c.PHASES.indexOf(state.phase) >= c.PHASES.indexOf('approved')) {
        for (const rel of c.changedBetween(before, after)) {
          if (!c.isWorkflow(rel) && !coveredBySubmodule(rel) &&
              !c.recordedPlanCommitted(repo.root, rel, before, after) &&
              !ws.scoped(state, config, ws.qualified(repo, rel)) &&
              !(state.phase === 'final' && !forbidden.includes(rel))) outside.add(ws.qualified(repo, rel));
        }
      }
      return forbidden.map(rel => ws.qualified(repo, rel));
    });
    if (paths.length) problems.push('Forbidden phase-exit changes in ' + state.phase + ': ' + paths.join(', ') +
      '. Undo only those changes (check git diff <path>; delete new untracked files), move back to a phase that allows them, or, if they are generated build output, add a glob to ignoreUntracked in kodforge.config.json (developer edit).');
    if (outside.size) problems.push('Outside approved scope: ' + [...outside].join(', ') + '. Return to plan and get developer approval.');
    return problems;
  }
  const currentPlanApproval = () => planApproval(activity(), phaseStart());
  const approvals = () => hasPlanApproval(activity(), phaseStart(), c.approvalHashes(root, state));
  const approvalProblem = () => currentPlanApproval()?.approval === true
    ? 'The plan or requirements changed after the developer approved them; ask for approval again.'
    : 'Developer plan approval is not recorded; ask the developer to answer the approval card before running PHASE set approved.';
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
      if (state.track !== 'bugfix') {
        try { ws.approvedRepos(root, plan()); } catch (error) { problems.push(error.message); }
        if (state.auto && !ws.entries(plan(), 'Write scope').length) {
          problems.push('Auto mode requires an explicit ## Write scope in the plan before approval.');
        }
      }
      if (state.track === 'bugfix') {
        if (!state.commands.test) problems.push('Run PHASE commands set test "<command>", then CHECK --baseline.');
        if (!state.baseline.test) problems.push('Run CHECK --baseline to record a baseline for test.');
      } else if (state.greenfield) {
        if ((enforced || state.auto) && !approvals()) problems.push(approvalProblem());
        const stack = section(plan(), 'Stack and structure')
          .replace(/^Green-field: language\/framework, test runner, directory layout and the files scaffold creates\. Existing repositories: n\/a\.\s*$/im, '');
        if (stack.replace(/[\s|-]/g, '').length < 20) problems.push('Plan needs a filled ## Stack and structure section; edit ' +
          c.relative(root, planPath(root, state)) + ' and run PHASE set approved.');
      } else {
        if ((enforced || state.auto) && !approvals()) problems.push(approvalProblem());
        const consumers = section(plan(), 'Consumers').split('\n').filter(line =>
          !/^\s*\|?\s*Thing that changes\s*\|/i.test(line)).join('');
        if (consumers.replace(/[\s|-]/g, '').length < 20) problems.push('Plan needs a filled ## Consumers section; edit ' +
          c.relative(root, planPath(root, state)) + ' and run PHASE set approved.');
        if (governance.requireCommands !== false && !state.commands.test) {
          problems.push('Run PHASE commands set test "<command>", then CHECK --baseline.');
        }
        for (const name of Object.keys(state.commands)) if (!state.baseline[name]) {
          problems.push('Run CHECK --baseline to record a baseline for ' + name + '.');
        }
      }
    }
    if (target === 'tests' && state.greenfield && state.phase === 'scaffold') {
      if (!state.commands.test) problems.push('Run PHASE commands set test "<command>", then CHECK --baseline.');
      const scaffoldStarted = c.enteredAt(state, 'scaffold');
      if (!state.baseline.test || state.baseline.test.exitCode !== 0 || state.baseline.test.ts < scaffoldStarted) {
        problems.push('Scaffold must end with a passing test baseline (CHECK --baseline).');
      }
      for (const name of Object.keys(state.commands)) {
        if (name !== 'test' && !state.baseline[name]) problems.push('Run CHECK --baseline to record a baseline for ' + name + '.');
      }
      const lines = c.diffLines(root, state.base, config);
      const firstScaffold = !state.history.some(entry => entry.phase === 'tests');
      if (firstScaffold && lines > governance.scaffoldMaxLines) {
        problems.push('Scaffold allows at most ' + governance.scaffoldMaxLines +
          ' production lines (now ' + lines + '); keep scaffold code minimal and move feature changes to implement.');
      }
    }
    if (target === 'implement') {
      const runs = failingTestRuns();
      if (!failingTestRun(runs)) problems.push(failingTestProblem(runs));
    }
    if (['implement', 'final'].includes(target)) {
      for (const repo of ws.repositories(root, state)) for (const marker of c.addedSkipMarkers(repo.root, repo.base, config)) {
        problems.push('New skip/only marker in ' + ws.qualified(repo, marker.path) + ':' + marker.line + ': ' +
          marker.text.trim().slice(0, 80) + '. Remove it, or ask the developer and use --force with their reason.');
      }
    }
    if (state.testHarness && ['refactor', 'run', 'review', 'verify', 'docs', 'final'].includes(target)) {
      const changed = c.changedBetween(state.testHarness.files, ws.harness(root, state, config));
      if (changed.length) problems.push('Test setup changed after tests were frozen: ' + changed.join(', ') +
        '. Undo it, or return to tests (PHASE set tests).');
    }
    if (['refactor', 'run', 'review', 'verify', 'docs', 'final'].includes(target)) {
      const phase = ({ run: 'refactor', verify: 'review', final: 'docs' })[target] || 'implement';
      const run = checkedTest(phase);
      const problem = c.judgeCommandRun('test', run, run?.label === 'related:test' ? null : state.baseline.test);
      if (problem) problems.push(problem + ' since ' + phase + '. Fix the failure or run CHECK test after finishing ' + phase + '.');
    }
    const checkReviews = ['verify', 'final'].includes(target) && enforced;
    const checkVerifier = ['docs', 'final'].includes(target) && enforced && state.track !== 'bugfix';
    const expected = checkReviews || checkVerifier ? reviewModel() : null;
    if (checkReviews) {
      for (const name of ['code-reviewer', ...(security().required ? ['security-reviewer'] : [])]) {
        const since = state.track === 'bugfix' ? 'review' : 'implement';
        const started = since === 'review' ? c.enteredAt(state, 'review') || sinceImplement : sinceImplement;
        const reviewer = activeSince('agent', name, started).at(-1);
        if (!reviewer) problems.push('Run ' + name + ' since ' + since + '.');
        else {
          const problem = modelProblem(reviewer, expected);
          if (problem) problems.push(problem);
          else if (!['clean', 'findings'].includes(reviewer.reviewVerdict)) {
            problems.push(name + ' has no completed review verdict. Fix any setup error and rerun kodforge:' + name + '.');
          }
        }
      }
    }
    if (checkVerifier) {
      const verifier = activeSince('agent', 'requirements-verifier', sinceImplement).at(-1);
      const wrongModel = verifier && modelProblem(verifier, expected);
      if (!verifier) problems.push('Run requirements-verifier since implement.');
      else if (verifier.fingerprint !== ws.codeFingerprint(root, state, config)) problems.push('Code changed after requirements-verifier; rerun it.');
      else if (wrongModel) problems.push(wrongModel);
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
          problems.push('Unresolved per requirements-verifier: ' + item.slice(0, 120) +
            '. Fix it, or return to plan to descope it with developer approval.');
        }
      }
    }
    if (['review', 'final'].includes(target)) problems.push(...locks());
    if (target === 'final') {
      for (const name of Object.keys(state.commands)) {
        if (name === 'test') continue;
        const problem = c.judgeCommandRun(name, runSince(name, c.effectiveEnter(state, 'docs')).at(-1), state.baseline[name]);
        if (problem && !problems.some(text => text.startsWith(name + ':'))) {
          problems.push(problem + ' since docs. Fix the failure or run CHECK ' + name + ' after updating docs.');
        }
      }
      const deletions = section(plan(), 'Deletions');
      for (const item of files()) {
        if (item.status === 'D' && state.track === 'bugfix') {
          problems.push('bugfix track cannot delete files; run PHASE track standard');
        } else if (item.status === 'D' && !deletions.split(/\r?\n/).some(line =>
            line.split(/[`|]/).some(cell => cell.trim().replace(/^[-*]\s+/, '') === item.path)
            || line.trim().replace(/^[-*]\s+/, '').startsWith(item.path + ':'))) {
          problems.push('Unplanned deletion: ' + item.path +
            '. Undo only that deletion after checking git diff ' + item.path + ', or return to plan (PHASE set plan) and get approval for it under ## Deletions.');
        }
      }
    }
    if (target === 'reported') {
      problems.push(...finalCheckProblems());
      if (!fs.existsSync(c.workflow(root, c.reportName(state)))) {
        problems.push('Write ' + c.relative(root, c.workflow(root, c.reportName(state))) + ' before running PHASE set reported.');
      }
    }
    return problems;
  }
  return { root, state, config, governance, scope, security, bugfixProblem, promotionProblem, budgetStatus, budgetProblem, autoPause, reviewModel, phaseStart, ask, refactorSkip, lightReopen,
    activeSince, writeProblem, problemFor, finalCheckProblems };
}

module.exports = { context, hasPlanApproval };
