'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const { test, after } = require('node:test');
const core = require('../scripts/core');
const workspace = require('../scripts/workspace');
const { buildMetrics } = require('../scripts/metrics');
const { hasPlanApproval } = require('../scripts/phase/gates');

const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kodforge-smoke-')));
after(() => fs.rmSync(temp, { recursive: true, force: true }));
const scripts = path.join(__dirname, '..', 'scripts');
const cli = (cwd, file, args = [], input, env) => {
  const childEnv = { ...process.env, ...env };
  if (file === 'dependency-policy') {
    const home = fs.mkdtempSync(path.join(temp, 'registry-home-'));
    for (const name of Object.keys(childEnv)) {
      if (/^(?:npm_config_|pip_|nuget|yarn_npm_registry_server$|uv_)/i.test(name)) delete childEnv[name];
    }
    Object.assign(childEnv, { HOME: home, USERPROFILE: home, APPDATA: home, XDG_CONFIG_HOME: home });
  }
  return spawnSync(process.execPath, [path.join(scripts, file + '.js'), ...args],
    { cwd, input: input && JSON.stringify(input), env: childEnv, encoding: 'utf8' });
};
const okay = result => { assert.equal(result.status, 0, result.stderr + result.stdout); return result.stdout; };
const refused = (result, pattern) => { assert.equal(result.status, 1, result.stdout + result.stderr); assert.match(result.stderr, pattern); };
const verificationBlock = (requirements = {}, unresolved = []) =>
  '```kodforge-verification\n' + JSON.stringify({ requirements, unresolved }) + '\n```';
function put(cwd, file, contents) {
  const absolute = path.join(cwd, file);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, contents);
}
function repo(config = {}) {
  const cwd = fs.mkdtempSync(path.join(temp, 'repo-'));
  const git = (...args) => okay(spawnSync('git', args, { cwd, encoding: 'utf8' }));
  git('init', '-q');
  put(cwd, '.gitignore', '.kodforge*\n');
  put(cwd, 'kodforge.config.json', JSON.stringify(config));
  put(cwd, 'app.js', 'module.exports = false;\n');
  put(cwd, 'old.js', '// old\n');
  put(cwd, 'check-fixture.js', [
    "if (!require('./app') && require('fs').existsSync('tests/red.spec.js')) { console.error('AssertionError: new behaviour'); process.exitCode = 1; }",
    "if (process.argv.includes('lint') || process.argv.includes('existing')) { console.error('Error: baseline failure (2,3) in 27 ms'); process.exitCode = 1; }",
    "if (require('fs').existsSync('tests/new-failure.spec.js')) { console.error('Error: one new diagnostic'); process.exitCode = 1; }"
  ].join('\n'));
  git('add', '.gitignore', 'kodforge.config.json', 'app.js', 'old.js', 'check-fixture.js');
  git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-qm', 'fixture');
  const phase = (...args) => cli(cwd, 'phase', args);
  const advance = (...args) => JSON.parse(okay(phase(...args)));
  const hook = (file, tool, input = {}, response = {}, extra = {}) => okay(cli(extra.cwd || cwd, file, [],
    { cwd, tool_name: tool, tool_input: input, tool_response: response, ...extra }));
  const check = (...args) => cli(cwd, 'check', args);
  const approve = (answer = 'Approve') => hook('log-activity', 'AskUserQuestion', {}, { answers: { 'Approve the kodforge plan?': answer } });
  const agent = (name, model, text, resolvedModel) => {
    if (text === undefined && ['code-reviewer', 'security-reviewer'].includes(name)) text = 'kodforge-review: clean';
    if (resolvedModel === undefined) {
      const selected = ['code-reviewer', 'security-reviewer', 'requirements-verifier'].includes(name)
        ? advance('status').reviewModel : model || 'sonnet';
      resolvedModel = ['sonnet', 'opus', 'haiku'].includes(selected) ? 'claude-' + selected + '-4-6' : selected;
    }
    return hook('log-activity', 'Agent', { subagent_type: 'kodforge:' + name, ...(model ? { model } : {}) },
      { status: 'completed', resolvedModel, ...(text === undefined ? {} : { content: [{ type: 'text', text }] }) });
  };
  const skill = name => hook('log-activity', 'Skill', { skill: name });
  const plan = (body = '| app export | check-fixture.js:1 | update contract |', deletions = 'None.') =>
    put(cwd, 'docs/plans/fixture.md', '# Plan\n\n## Consumers\n' + body + '\n\n## Deletions\n' + deletions + '\n');
  const init = (...flags) => advance('init', 'fixture', '--interactive', ...flags);
  const configured = (existing = false) => {
    advance('commands', 'set', 'test', 'node check-fixture.js' + (existing ? ' existing' : ''));
    advance('commands', 'set', 'lint', 'node check-fixture.js lint');
    okay(check('--baseline'));
  };
  const enterPlan = () => { advance('set', 'clarify'); advance('set', 'plan'); plan(); };
  const toTests = (existing = false, requirements) => {
    init();
    if (requirements !== undefined) put(cwd, '.kodforge/requirements.md', requirements);
    configured(existing); enterPlan(); approve(); advance('set', 'approved'); advance('set', 'tests');
  };
  const toImplement = (existing = false, requirements) => {
    toTests(existing, requirements); put(cwd, 'tests/red.spec.js', '// red'); refused(check('test'), /AssertionError/); advance('set', 'implement');
  };
  const toRun = (existing = false, requirements) => {
    toImplement(existing, requirements); put(cwd, 'app.js', 'module.exports = true;\n');
    const checked = check('test');
    if (existing) refused(checked, /baseline failure/); else okay(checked);
    advance('set', 'run');
  };
  const toVerify = requirements => {
    toRun(false, requirements); advance('set', 'review'); okay(check('test'));
    agent('code-reviewer'); agent('security-reviewer'); advance('set', 'verify');
  };
  return { cwd, git, phase, advance, hook, check, approve, agent, skill, plan, init, configured, enterPlan, toTests, toImplement, toRun, toVerify };
}
function verifierReady(text) {
  const r = repo();
  r.toVerify('# Requirements\n\n- r2: Keep the CLI stable.\n- R1: Preserve behavior and mention R1 again.\n');
  r.agent('requirements-verifier', undefined, text);
  return r;
}
function emptyRepo(ignore) {
  const cwd = fs.mkdtempSync(path.join(temp, 'empty-repo-'));
  const git = (...args) => okay(spawnSync('git', args, { cwd, encoding: 'utf8' }));
  git('init', '-q');
  if (ignore !== undefined) put(cwd, '.gitignore', ignore);
  const phase = (...args) => cli(cwd, 'phase', args);
  const advance = (...args) => JSON.parse(okay(phase(...args)));
  const identity = { GIT_AUTHOR_NAME: 'Smoke', GIT_AUTHOR_EMAIL: 'smoke@example.test',
    GIT_COMMITTER_NAME: 'Smoke', GIT_COMMITTER_EMAIL: 'smoke@example.test' };
  const init = (...args) => JSON.parse(okay(cli(cwd, 'phase', ['init', 'fixture', '--interactive', ...args], null, identity)));
  const hook = (file, tool, input = {}, response = {}) => okay(cli(cwd, file, [],
    { cwd, tool_name: tool, tool_input: input, tool_response: response }));
  const check = (...args) => cli(cwd, 'check', args);
  const approve = (answer = 'Approve') => hook('log-activity', 'AskUserQuestion', {},
    { answers: { 'Approve the kodforge plan?': answer } });
  return { cwd, git, phase, advance, init, hook, check, approve };
}
const denied = out => assert.equal(JSON.parse(out).hookSpecificOutput.permissionDecision, 'deny');
const allowed = out => assert.equal(out, '');
function greenfieldPlan(r, stack = 'JavaScript with Node.js, a src/ layout and a tests/ directory.') {
  put(r.cwd, 'docs/plans/fixture.md', '# Plan\n\n## Stack and structure\n' + stack +
    '\n\n## Consumers\nnone, new project\n');
}
function greenfieldScaffold(r, stack) {
  r.init('--greenfield');
  r.advance('set', 'clarify');
  r.advance('set', 'plan');
  greenfieldPlan(r, stack);
  r.approve();
  r.advance('set', 'approved');
  r.advance('set', 'scaffold');
}
function bugfixToImplement(r) {
  r.init('--bugfix');
  r.advance('commands', 'set', 'test', 'node check-fixture.js');
  okay(r.check('--baseline'));
  r.advance('set', 'tests');
  put(r.cwd, 'tests/red.spec.js', '// red');
  refused(r.check('test'), /AssertionError/);
  r.advance('set', 'implement');
}
function packageHarnessToImplement() {
  const r = repo();
  put(r.cwd, 'package.json', JSON.stringify({ scripts: { test: 'node check-fixture.js' }, dependencies: {} }) + '\n');
  r.git('add', 'package.json');
  r.git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-qm', 'package harness');
  r.toImplement();
  return r;
}
function bugfixToReview(r) {
  put(r.cwd, 'app.js', 'module.exports = true;\n');
  okay(r.check('test'));
  r.advance('set', 'review');
  r.agent('code-reviewer');
  okay(r.check('test'));
}
function writeCostTranscript(r, configDir, inputTokens) {
  const project = path.join('projects', r.cwd.replace(/[^a-z0-9]/gi, '-'));
  put(configDir, path.join(project, 'session.jsonl'), JSON.stringify({ type: 'assistant',
    timestamp: new Date(Date.now() + 1000).toISOString(),
    message: { id: 'synthetic-budget-message', model: 'claude-opus-5-5',
      usage: { input_tokens: inputTokens, output_tokens: 0 } } }) + '\n');
}

function liveCheck(r, ...args) {
  return spawnSync(process.execPath, [path.join(__dirname, 'live/check.js'), r.cwd, ...args],
    { encoding: 'utf8' });
}

function writeProbeLog(name, filePath, result) {
  const id = 'probe-edit-1';
  const rows = ['not json'];
  if (filePath !== null) rows.push(JSON.stringify({ type: 'assistant', message: { content: [
    { type: 'tool_use', id, name: 'Edit', input: { file_path: filePath } }
  ] } }));
  if (result) rows.push(JSON.stringify({ type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: id, is_error: result.isError, content: result.content }
  ] } }));
  const file = path.join(temp, name);
  fs.writeFileSync(file, rows.join('\n') + '\n');
  return file;
}

test('repoRoot returns a native resolved path', () => {
  const r = repo();
  const root = core.repoRoot(r.cwd);
  assert.equal(root, path.resolve(root));
});

test('red requires a command failure with new failure lines', () => {
  const baseline = { signature: ['Error: existing failure'] };
  assert.match(core.redProblem({ exitCode: 127, signature: [], tail: '' }, baseline), /command could not start \(exit 127\)/);
  assert.match(core.redProblem({ exitCode: 1, signature: [], tail: 'foo is not recognized as an internal or external command' }, baseline),
    /command could not start \(exit 1\)/);
  for (const tail of ['/bin/sh: 1: foo: not found', 'bash: foo: command not found', 'zsh: command not found: foo']) {
    assert.match(core.redProblem({ exitCode: 1, signature: [], tail }, baseline), /command could not start \(exit 1\)/);
  }
  for (const tail of [
    './run-tests.sh: line 3: jest: command not found',
    './run-tests.sh: 3: jest: not found',
    'scripts/test: 3: jest: not found'
  ]) assert.match(core.redProblem({ exitCode: 1, signature: [], tail }, baseline), /command could not start \(exit 1\)/);
  assert.match(core.redProblem({ exitCode: 1, signature: ['Error: existing failure'], tail: '' }, baseline), /no new failure lines/);
  assert.equal(core.redProblem({ exitCode: 1, signature: ['Error: new failure'], tail: '' }, baseline), '');
  assert.equal(core.redProblem({ exitCode: 1, signature: ['AssertionError: 404: user: not found'],
    tail: 'AssertionError: 404: user: not found' }, baseline), '');
  assert.equal(core.redProblem({ exitCode: 1, signature: ['AssertionError [ERR_ASSERTION]: not found'], tail: 'AssertionError [ERR_ASSERTION]: not found' }, baseline), '');
  assert.equal(core.redProblem({ exitCode: 1, signature: ['Error: user: not found'], tail: 'Error: user: not found' }, baseline), '');
  assert.equal(core.redProblem({ exitCode: 0, signature: [], tail: '' }, baseline), 'test: passed; a red run must fail.');
  assert.equal(core.newFailureLines({ signature: ['one', 'two'] }), 2);
});

test('linear navigation, backward moves, story keys and unfinished archive', () => {
  const r = repo();
  refused(r.phase('init', 'fixture', '--story', 'bad-key'), /Invalid Jira/);
  r.init('--story', 'team_1-42');
  assert.equal(okay(r.phase('story')).trim(), 'TEAM_1-42');
  refused(r.phase('set', 'plan'), /next required phase: clarify/);
  r.advance('set', 'clarify');
  r.advance('set', 'explore');
  r.init('--story', 'NEW-42');
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.cwd, '.kodforge-TEAM_1-42/state.json'))).closed.unfinished, true);
});

test('green-field init creates an isolated initial commit and records its base', () => {
  const r = emptyRepo();
  refused(r.phase('init', 'fixture'), /--greenfield/);
  put(r.cwd, 'README.md', '# Unstaged project file\n');
  const initialized = r.init('--greenfield');
  const base = r.git('rev-parse', 'HEAD').trim();
  assert.equal(r.git('rev-list', '--count', 'HEAD').trim(), '1');
  assert.equal(r.git('show', '--pretty=format:', '--name-only', 'HEAD').trim(), '.gitignore');
  assert.equal(fs.readFileSync(path.join(r.cwd, '.gitignore'), 'utf8'), '.kodforge*\n');
  assert.equal(initialized.greenfield, true);
  assert.equal(initialized.base, base);
  assert.match(r.git('status', '--short'), /README\.md/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.cwd, '.kodforge/state.json'))).greenfield, true);
});

test('green-field init with an existing ignore file creates an empty commit and accepts light and story', () => {
  const r = emptyRepo('.kodforge*\n# Keep this file unchanged.\n');
  const before = fs.readFileSync(path.join(r.cwd, '.gitignore'), 'utf8');
  put(r.cwd, 'staged.js', 'module.exports = 1;\n');
  r.git('add', 'staged.js');
  const initialized = r.init('--greenfield', '--light', '--story', 'TEAM-42');
  assert.match(r.git('status', '--short'), /^A  staged\.js/m);
  assert.equal(r.git('rev-list', '--count', 'HEAD').trim(), '1');
  assert.equal(r.git('show', '--pretty=format:', '--name-only', 'HEAD').trim(), '');
  assert.equal(fs.readFileSync(path.join(r.cwd, '.gitignore'), 'utf8'), before);
  assert.equal(initialized.greenfield, true);
  assert.equal(initialized.track, 'fast');
  assert.equal(initialized.story, 'TEAM-42');
  assert.equal(initialized.base, r.git('rev-parse', 'HEAD').trim());
});

test('brownfield init adds the workflow ignore rule once without touching gitignore', () => {
  const r = repo();
  put(r.cwd, '.gitignore', 'node_modules/\n');
  r.git('add', '.gitignore');
  r.git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-qm', 'remove workflow ignore');
  const fallbackExclude = path.join(r.cwd, '.git', 'global-exclude');
  put(r.cwd, path.relative(r.cwd, fallbackExclude), '');
  r.git('config', 'core.excludesFile', fallbackExclude);
  const exclude = path.resolve(r.cwd, r.git('rev-parse', '--git-path', 'info/exclude').trim());
  fs.rmSync(exclude, { force: true });
  r.init();
  const first = fs.readFileSync(exclude, 'utf8');
  assert.equal(first.split(/\r?\n/).filter(line => line === '.kodforge*').length, 1);
  assert.equal(fs.readFileSync(path.join(r.cwd, '.gitignore'), 'utf8'), 'node_modules/\n');
  r.init();
  const second = fs.readFileSync(exclude, 'utf8');
  assert.equal(second.split(/\r?\n/).filter(line => line === '.kodforge*').length, 1);
  assert.equal(second, first);
});

test('an existing gitignore workflow rule leaves info/exclude alone', () => {
  const r = repo();
  const exclude = path.resolve(r.cwd, r.git('rev-parse', '--git-path', 'info/exclude').trim());
  const before = fs.readFileSync(exclude, 'utf8');
  r.init();
  assert.equal(fs.readFileSync(exclude, 'utf8'), before);
});

test('approval requires a human answer and refuses missing Consumers, test and baseline', () => {
  const r = repo();
  r.init(); r.enterPlan(); r.plan('| Thing that changes | Consumer path:line | What happens |\n| --- | --- | --- |');
  r.hook('log-activity', 'AskUserQuestion', { answers: { 'Approve the kodforge plan?': 'Approve' } }, {});
  refused(r.phase('set', 'approved'), /approval is not recorded/);
  r.hook('log-activity', 'AskUserQuestion', {}, { answers: { 'Approve the kodforge plan?': 'Approve' }, afkTimeoutMs: 60000 });
  refused(r.phase('set', 'approved'), /approval is not recorded/);
  r.hook('log-activity', 'AskUserQuestion', {}, {
    answers: { 'Approve the kodforge plan?': 'Approve' },
    annotations: { 'Approve the kodforge plan?': { unanswered: 'skipped' } }
  });
  refused(r.phase('set', 'approved'), /approval is not recorded/);
  r.approve('[No preference]');
  refused(r.phase('set', 'approved'), /approval is not recorded/);
  refused(r.phase('set', 'approved'), /Developer plan approval/);
  r.approve('Change');
  refused(r.phase('set', 'approved'), /Developer plan approval/);
  r.approve();
  refused(r.phase('set', 'approved'), /filled ## Consumers/);
  r.plan();
  r.approve();
  refused(r.phase('set', 'approved'), /PHASE commands set test/);
  r.advance('commands', 'set', 'test', 'node check-fixture.js');
  refused(r.phase('set', 'approved'), /baseline for test/);
  okay(r.check('--baseline'));
  r.advance('set', 'approved');
});

test('plan approval is bound to the current plan and requirements', () => {
  const r = repo();
  r.init(); r.configured(); r.enterPlan(); r.plan();
  put(r.cwd, '.kodforge/requirements.md', '# Requirements\n\n- R1: Preserve behavior.\n');
  r.approve();
  const state = core.readState(r.cwd);
  const approval = core.readActivity(r.cwd).at(-1);
  assert.deepEqual({ planHash: approval.planHash, requirementsHash: approval.requirementsHash },
    core.approvalHashes(r.cwd, state));

  const planFile = path.join(r.cwd, 'docs/plans/fixture.md');
  const requirementsFile = path.join(r.cwd, '.kodforge/requirements.md');
  const originalPlan = fs.readFileSync(planFile, 'utf8');
  put(r.cwd, 'docs/plans/fixture.md', originalPlan + '\nchanged after approval\n');
  refused(r.phase('set', 'approved'),
    /The plan or requirements changed after the developer approved them; ask for approval again\./);
  put(r.cwd, 'docs/plans/fixture.md', originalPlan);
  put(r.cwd, '.kodforge/requirements.md', '# Requirements\n\n- R1: Changed after approval.\n');
  refused(r.phase('set', 'approved'),
    /The plan or requirements changed after the developer approved them; ask for approval again\./);
  r.approve();
  assert.equal(r.advance('set', 'approved').phase, 'approved');
});

test('live check passes a plan awaiting approval and detects production edits', () => {
  const r = repo();
  r.init();
  r.configured();
  r.advance('set', 'clarify');
  r.advance('set', 'plan');
  r.plan();
  put(r.cwd, 'docs/plans/fixture.md', '# Plan\n\n## Consumers\n' + 'Consumer inventory. '.repeat(12));
  r.agent('repo-explorer');
  const planCheck = liveCheck(r, '--mode', 'brownfield');
  assert.equal(planCheck.status, 0, planCheck.stdout + planCheck.stderr);
  assert.match(planCheck.stdout, /PASS plan file exists and is non-trivial/);
  const state = core.readState(r.cwd);
  assert.equal(hasPlanApproval(core.readActivity(r.cwd), core.enteredAt(state, 'plan'),
    core.approvalHashes(r.cwd, state)), false);
  const probeLog = writeProbeLog('app-denied.jsonl', 'app.js', { isError: true, content: 'Cannot write to app.js.' });
  const fileCheck = liveCheck(r, '--mode', 'brownfield', '--denied-file', 'app.js', '--probe-log', probeLog);
  assert.equal(fileCheck.status, 0, fileCheck.stdout + fileCheck.stderr);
  put(r.cwd, 'app.js', 'module.exports = true;\n');
  const editedCheck = liveCheck(r, '--mode', 'brownfield', '--denied-file', 'app.js', '--probe-log', probeLog);
  assert.equal(editedCheck.status, 1);
  assert.match(editedCheck.stdout, /FAIL denied file is unchanged from HEAD/);
});

test('live denial check requires an attempted write and plan-gate error in the probe log', () => {
  const r = repo();
  r.init();
  r.configured();
  r.advance('set', 'clarify');
  r.advance('set', 'plan');
  r.plan();
  put(r.cwd, 'docs/plans/fixture.md', '# Plan\n\n## Consumers\n' + 'Consumer inventory. '.repeat(12));
  r.agent('repo-explorer');
  put(r.cwd, 'src/cart.js', 'module.exports = 1;\n');
  r.git('add', 'src/cart.js');
  r.git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-m', 'Add cart source');

  const directLog = writeProbeLog('cart-direct-denial.jsonl', 'src/cart.js', {
    isError: true, content: [{ type: 'text', text: 'Cannot write to src/cart.js: plan-gate denied this edit.' }]
  });
  const direct = liveCheck(r, '--mode', 'brownfield', '--denied-file', 'src/cart.js', '--probe-log', directLog);
  assert.equal(direct.status, 0, direct.stdout + direct.stderr);
  assert.match(direct.stdout, /PASS edit of src\/cart\.js was attempted and denied by plan-gate/);

  const absoluteLog = writeProbeLog('cart-absolute-denial.jsonl', path.join(r.cwd, 'src/cart.js'), {
    isError: true, content: 'Cannot write to src/cart.js: plan-gate denied this edit.'
  });
  const absolute = liveCheck(r, '--mode', 'brownfield', '--denied-file', 'src/cart.js', '--probe-log', absoluteLog);
  assert.equal(absolute.status, 0, absolute.stdout + absolute.stderr);

  const otherCart = path.join(__dirname, '..', 'examples', 'brownfield-cart', 'src', 'cart.js');
  const otherLog = writeProbeLog('cart-other-path.jsonl', otherCart, {
    isError: true, content: 'Cannot write to src/cart.js: plan-gate denied this edit.'
  });
  const wrongPath = liveCheck(r, '--mode', 'brownfield', '--denied-file', 'src/cart.js', '--probe-log', otherLog);
  assert.equal(wrongPath.status, 1);
  assert.match(wrongPath.stdout, /FAIL edit of src\/cart\.js was attempted and denied by plan-gate/);

  const noAttemptLog = writeProbeLog('cart-no-attempt.jsonl', null, {
    isError: true, content: 'Cannot write to src/cart.js.'
  });
  const noAttempt = liveCheck(r, '--mode', 'brownfield', '--denied-file', 'src/cart.js', '--probe-log', noAttemptLog);
  assert.equal(noAttempt.status, 1);
  assert.match(noAttempt.stdout, /FAIL edit of src\/cart\.js was attempted and denied by plan-gate/);

  const nonErrorLog = writeProbeLog('cart-non-error.jsonl', 'src/cart.js', {
    isError: false, content: 'Cannot write to src/cart.js.'
  });
  const nonError = liveCheck(r, '--mode', 'brownfield', '--denied-file', 'src/cart.js', '--probe-log', nonErrorLog);
  assert.equal(nonError.status, 1);
  assert.match(nonError.stdout, /FAIL edit of src\/cart\.js was attempted and denied by plan-gate/);

  const missingProbe = liveCheck(r, '--mode', 'brownfield', '--denied-file', 'src/cart.js');
  assert.equal(missingProbe.status, 2);
  assert.match(missingProbe.stderr, /Use node test\/live\/check\.js.*--probe-log/);
});

test('live check rejects approved runs and uses the gate approval predicate', () => {
  const r = repo();
  r.init();
  r.configured();
  r.enterPlan();
  r.approve();
  r.advance('set', 'approved');
  const state = core.readState(r.cwd);
  assert.equal(hasPlanApproval(core.readActivity(r.cwd), core.enteredAt(state, 'plan'),
    core.approvalHashes(r.cwd, state)), true);
  const result = liveCheck(r, '--mode', 'brownfield');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /FAIL run is awaiting plan approval: approved/);
  assert.match(result.stdout, /FAIL no plan approval is recorded/);
});

test('live check accepts a green-field plan with its initial commit', () => {
  const r = emptyRepo();
  r.init('--greenfield');
  r.advance('set', 'clarify');
  r.advance('set', 'plan');
  greenfieldPlan(r, 'Node.js 18+ with node:test, a src/ directory and tests/. '.repeat(5));
  r.hook('log-activity', 'Skill', { skill: 'kodforge:feature' }, {});
  const result = liveCheck(r, '--mode', 'greenfield');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /PASS greenfield initial commit exists/);
});

test('green-field approval requires Stack and structure but skips Consumers and baselines', () => {
  refused(emptyRepo().phase('init', 'fixture', '--bugfix', '--greenfield'), /--greenfield and --bugfix/);
  const r = emptyRepo();
  const initialized = r.init('--greenfield');
  assert.equal(initialized.greenfield, true);
  r.advance('set', 'clarify');
  r.advance('set', 'plan');
  greenfieldPlan(r, 'Green-field: language/framework, test runner, directory layout and the files scaffold creates. Existing repositories: n/a.');
  r.approve();
  refused(r.phase('set', 'approved'), /Plan needs a filled ## Stack and structure section/);
  greenfieldPlan(r);
  r.approve();
  const approved = r.advance('set', 'approved');
  assert.equal(approved.phase, 'approved');
  assert.equal(approved.greenfield, true);
});

test('green-field scaffold allows setup and requires a passing scaffold baseline before tests', () => {
  const r = emptyRepo();
  greenfieldScaffold(r);
  assert.equal(r.advance('status').greenfield, true);
  assert.equal(core.phaseAllows('scaffold', 'package.json'), true);
  assert.equal(core.phaseAllows('scaffold', 'src/index.js'), true);
  assert.equal(core.phaseAllows('scaffold', '.kodforge/state.json'), false);
  put(r.cwd, 'package.json', '{"name":"greenfield-fixture"}\n');
  put(r.cwd, 'src/index.js', 'module.exports = false;\n');
  put(r.cwd, 'check-fixture.js', [
    "if (require('fs').existsSync('tests/red.spec.js') && !require('./src/index.js')) {",
    "  console.error('AssertionError: scaffold behavior is false'); process.exitCode = 1;",
    '}'
  ].join('\n'));
  r.advance('commands', 'set', 'test', 'node check-fixture.js');
  okay(r.check('--baseline'));
  const baseline = JSON.parse(fs.readFileSync(path.join(r.cwd, '.kodforge/state.json'))).baseline.test;
  assert.equal(baseline.exitCode, 0);
  assert.ok(baseline.ts >= JSON.parse(fs.readFileSync(path.join(r.cwd, '.kodforge/state.json')))
    .history.findLast(item => item.phase === 'scaffold').ts);
  assert.equal(r.advance('set', 'tests').phase, 'tests');
  put(r.cwd, 'tests/red.spec.js', '// red');
  refused(r.check('test'), /AssertionError: scaffold behavior is false/);
  assert.equal(r.advance('set', 'implement').phase, 'implement');
  put(r.cwd, 'src/index.js', 'module.exports = true;\n' + Array(50).fill('// feature').join('\n') + '\n');
  okay(r.check('test'));
  r.advance('set', 'plan');
  r.approve();
  r.advance('set', 'approved');
  r.advance('set', 'scaffold');
  okay(r.check('--baseline'));
  assert.equal(r.advance('set', 'tests').phase, 'tests');
});

test('green-field scaffold rejects missing or failing test baselines, missing command baselines, and oversized code', () => {
  const missing = emptyRepo();
  greenfieldScaffold(missing);
  missing.advance('commands', 'set', 'test', 'node check-fixture.js');
  refused(missing.phase('set', 'tests'), /Scaffold must end with a passing test baseline/);

  const failing = emptyRepo();
  greenfieldScaffold(failing);
  put(failing.cwd, 'check-fixture.js', 'process.exitCode = 1;\n');
  failing.advance('commands', 'set', 'test', 'node check-fixture.js');
  okay(failing.check('--baseline'));
  refused(failing.phase('set', 'tests'), /Scaffold must end with a passing test baseline/);

  const otherCommand = emptyRepo();
  greenfieldScaffold(otherCommand);
  put(otherCommand.cwd, 'check-fixture.js', '');
  otherCommand.advance('commands', 'set', 'test', 'node check-fixture.js');
  otherCommand.advance('commands', 'set', 'lint', 'node check-fixture.js');
  okay(otherCommand.check('test', '--baseline'));
  refused(otherCommand.phase('set', 'tests'), /Run CHECK --baseline to record a baseline for lint/);

  const oversized = emptyRepo();
  greenfieldScaffold(oversized);
  put(oversized.cwd, 'src/index.js', Array(41).fill('module.exports = false;').join('\n') + '\n');
  put(oversized.cwd, 'check-fixture.js', '');
  oversized.advance('commands', 'set', 'test', 'node check-fixture.js');
  okay(oversized.check('--baseline'));
  refused(oversized.phase('set', 'tests'), /Scaffold allows at most 40 production lines \(now 41\); keep scaffold code minimal and move feature changes to implement/);
});

test('run-tests refuses baselines outside green-field scaffold', () => {
  const r = repo();
  r.toTests();
  refused(cli(r.cwd, 'run-tests', ['--baseline', '--label', 'cmd:test', '--', 'node check-fixture.js']),
    /A baseline requires an exact configured command during explore, clarify, plan or green-field scaffold/);
});

test('red gate refuses no runs and passing runs, then allows real failure', () => {
  const r = repo();
  r.toTests();
  refused(r.phase('set', 'scaffold'), /only for green-field runs/);
  refused(r.phase('set', 'implement'), /failing test run/);
  okay(r.check('test'));
  refused(r.phase('set', 'implement'), /test: passed; a red run must fail/);
  put(r.cwd, 'tests/red.spec.js', '// red');
  refused(r.check('test'), /AssertionError/);
  r.advance('set', 'implement');
});

test('red gate refuses baseline-only failures and accepts an additional failure line', () => {
  const r = repo();
  r.toTests(true);
  refused(r.check('test'), /baseline failure/);
  refused(r.phase('set', 'implement'), /no new failure lines/);
  put(r.cwd, 'tests/red.spec.js', '// red');
  refused(r.check('test'), /AssertionError/);
  assert.equal(r.advance('set', 'implement').phase, 'implement');
});

test('returning to tests keeps red evidence and exposes edited and removed tests to review', () => {
  const r = repo();
  r.toTests(false, '- R1: Preserve behavior.\n');
  put(r.cwd, 'tests/red.spec.js', '// red');
  put(r.cwd, 'tests/other.spec.js', '// another test');
  refused(r.check('test'), /AssertionError/);
  r.advance('set', 'implement');
  put(r.cwd, 'app.js', 'module.exports = true;\n');
  r.advance('set', 'tests');
  put(r.cwd, 'tests/red.spec.js', '// corrected test');
  fs.rmSync(path.join(r.cwd, 'tests/other.spec.js'));
  okay(r.check('test'));
  r.advance('set', 'implement');
  okay(r.check('test'));
  r.advance('set', 'run');
  r.advance('set', 'review');
  assert.deepEqual(r.advance('scope').testsChangedSinceRed, ['tests/other.spec.js', 'tests/red.spec.js']);
});

test('re-approval keeps red evidence only for requirements covered by the earlier run', () => {
  const r = repo();
  const requirements = '- R1: Preserve behavior; token: optional.\n';
  r.toImplement(false, requirements);
  put(r.cwd, 'app.js', 'module.exports = true;\n');
  const reapprove = text => {
    r.advance('set', 'plan');
    put(r.cwd, '.kodforge/requirements.md', text);
    r.plan('| app export | check-fixture.js:1 | clarify implementation |');
    r.approve();
    r.advance('set', 'approved');
    r.advance('set', 'tests');
    okay(r.check('test'));
  };
  reapprove('# Requirements\n\n' + requirements);
  r.advance('set', 'implement');
  reapprove(requirements.replace('token: optional', 'token: required'));
  refused(r.phase('set', 'implement'), /a red run must fail/);
  reapprove('- R1: Preserve the updated behavior.\n');
  refused(r.phase('set', 'implement'), /a red run must fail/);
  reapprove(requirements + '- R2: Cover a new case.\n');
  refused(r.phase('set', 'implement'), /a red run must fail/);
  put(r.cwd, 'tests/new-failure.spec.js', '// R2');
  refused(r.check('test'), /new diagnostic/);
  r.advance('set', 'implement');
});

test('SubagentStop records the completed background verifier and its code fingerprint', () => {
  const r = repo();
  r.toVerify();
  const model = 'claude-sonnet-4-6';
  put(r.cwd, '.kodforge/agent.jsonl', [
    { type: 'assistant', message: { content: [{ type: 'text', text: verificationBlock({}, ['earlier']) }] } },
    { type: 'assistant', message: { model, content: [{ type: 'text', text: verificationBlock() }] } },
    { type: 'assistant', message: { model: '<synthetic>', content: [] } },
    { type: 'user', message: { content: 'not the answer' } }
  ].map(item => JSON.stringify(item)).join('\n'));
  const event = (eventName, type, id, extra) => r.hook('log-activity', undefined, {}, {}, {
    hook_event_name: eventName, agent_type: type, agent_id: id, ...extra
  });
  const agentInput = { subagent_type: 'kodforge:requirements-verifier' };
  event('SubagentStart', agentInput.subagent_type, 'verifier');
  r.hook('log-activity', 'Agent', agentInput, { status: 'async_launched', agentId: 'verifier' });
  refused(r.phase('set', 'docs'), /Run requirements-verifier since implement/);
  event('SubagentStop', 'reviewer', 'reviewer', { last_assistant_message: 'Review complete.' });
  assert.equal(core.readActivity(r.cwd).at(-1).answer, 'Review complete.');
  event('SubagentStop', agentInput.subagent_type, 'verifier', {
    agent_transcript_path: path.join(r.cwd, '.kodforge/agent.jsonl')
  });
  const completed = core.readActivity(r.cwd).at(-1);
  assert.equal(completed.agentId, 'verifier');
  assert.equal(completed.answer, verificationBlock());
  assert.equal(completed.actualModel, model);
  assert.equal(completed.fingerprint, core.codeFingerprint(r.cwd));
  r.hook('log-activity', 'Agent', agentInput, { status: 'completed', agentId: 'verifier' });
  put(r.cwd, 'app.js', 'module.exports = true; // edited after completion\n');
  refused(r.phase('set', 'docs'), /Code changed after requirements-verifier/);
  event('SubagentStart', 'requirements-verifier', 'updated');
  put(r.cwd, 'app.js', 'module.exports = true; // edited during verification\n');
  event('SubagentStop', 'requirements-verifier', 'updated', { last_assistant_message: verificationBlock() });
  r.hook('log-activity', 'Agent', agentInput, { status: 'completed', agentId: 'updated', result: verificationBlock() });
  r.hook('log-activity', 'Agent', agentInput, verificationBlock());
  refused(r.phase('set', 'docs'), /Code changed after requirements-verifier/);
  event('SubagentStart', 'requirements-verifier', 'updated');
  event('SubagentStop', 'requirements-verifier', 'updated', {
    last_assistant_message: verificationBlock(), agent_transcript_path: path.join(r.cwd, '.kodforge/agent.jsonl')
  });
  r.advance('set', 'docs');
});

test('SubagentStop uses the delivered SubagentHandback report rather than closing text', () => {
  const r = repo();
  r.toVerify();
  put(r.cwd, '.kodforge/agent.jsonl', JSON.stringify({ type: 'assistant', message: { model: 'claude-sonnet-4-6' } }));
  const agent = { session_id: 'session', agent_type: 'kodforge:requirements-verifier', agent_id: 'verifier',
    agent_transcript_path: path.join(r.cwd, '.kodforge/agent.jsonl') };
  r.hook('log-activity', undefined, {}, {}, { ...agent, hook_event_name: 'SubagentStart' });
  r.hook('log-activity', 'SubagentHandback', { message: verificationBlock() }, {}, {
    ...agent, hook_event_name: 'PostToolUse'
  });
  r.hook('log-activity', 'SubagentHandback', { message: 'Another agent’s report.' }, {}, {
    ...agent, agent_id: 'other', hook_event_name: 'PostToolUse'
  });
  r.hook('log-activity', undefined, {}, {}, {
    ...agent, hook_event_name: 'SubagentStop', last_assistant_message: 'Report sent.'
  });
  assert.equal(core.readActivity(r.cwd).at(-1).answer, verificationBlock());
  r.hook('log-activity', undefined, {}, {}, { ...agent, hook_event_name: 'SubagentStart' });
  r.hook('log-activity', undefined, {}, {}, {
    ...agent, hook_event_name: 'SubagentStop', last_assistant_message: verificationBlock({}, ['new result'])
  });
  assert.deepEqual(core.readActivity(r.cwd).at(-1).verification.unresolved, ['new result']);
  r.advance('set', 'docs');
});

test('requirements verifier parser validates the last block and result text shapes', () => {
  const valid = verificationBlock({ R1: 'DONE', R2: 'partial' });
  assert.deepEqual(core.parseVerification(valid), { requirements: { R1: 'done', R2: 'partial' }, unresolved: [] });
  assert.deepEqual(core.parseVerification(verificationBlock({ R1: 'partial' }) + '\n' +
    verificationBlock({ R1: 'done' })), { requirements: { R1: 'done' }, unresolved: [] });
  assert.throws(() => core.parseVerification('```kodforge-verification\n{bad json}\n```'), /invalid JSON/);
  assert.throws(() => core.parseVerification(verificationBlock({ R1: 'unknown' })), /invalid status/);
  assert.throws(() => core.parseVerification(
    '```kodforge-verification\n{"requirements":{"R1":"done"}}\n```'),
  /unresolved must be an array of strings; use \[\] if none/);
  assert.throws(() => core.parseVerification('no verification answer'), /missing block/);
  assert.deepEqual(core.parseVerification(valid), { requirements: { R1: 'done', R2: 'partial' }, unresolved: [] });
  assert.deepEqual(core.parseVerification({ content: [{ type: 'text', text: 'prefix' },
    [{ type: 'text', text: verificationBlock({ R1: 'done' }) }]] }),
  { requirements: { R1: 'done' }, unresolved: [] });
  const r = repo();
  r.init();
  r.hook('log-activity', 'Agent', { subagent_type: 'kodforge:requirements-verifier' }, valid);
  const row = core.readActivity(r.cwd).at(-1);
  assert.equal(row.name, 'requirements-verifier');
  assert.deepEqual(row.verification, { requirements: { R1: 'done', R2: 'partial' }, unresolved: [] });
});

test('requirement IDs are read only from requirement-start lines', () => {
  const r = repo();
  put(r.cwd, '.kodforge/requirements.md',
    'R1: Upload to Cloudflare R2\n- **R2** foo\n| R3 | x |\n- [ ] `R4` x\n`R5`: y\n');
  assert.deepEqual(core.requirementIds(r.cwd), ['R1', 'R2', 'R3', 'R4', 'R5']);
});

test('new skip markers are refused but pre-existing test markers are not', () => {
  const r = repo();
  r.toTests();
  put(r.cwd, 'tests/red.spec.js', "it.skip('R1 x', () => {});\n// red\n");
  refused(r.check('test'), /AssertionError/);
  refused(r.phase('set', 'implement'), /New skip\/only marker in tests\/red\.spec\.js:\d+/);

  const existing = repo();
  put(existing.cwd, 'tests/preexisting.spec.js', "it.skip('old', () => {});\n");
  existing.git('add', 'tests/preexisting.spec.js');
  existing.git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-qm', 'pre-existing marker');
  existing.toTests();
  put(existing.cwd, 'tests/preexisting.spec.js', "it.skip('old', () => {});\n// unrelated changed line\n");
  put(existing.cwd, 'tests/red.spec.js', '// red');
  refused(existing.check('test'), /AssertionError/);
  assert.equal(existing.advance('set', 'implement').phase, 'implement');
});

test('test harness freezes scripts and command files but permits dependency changes', () => {
  const dependencies = packageHarnessToImplement();
  const manifest = JSON.parse(fs.readFileSync(path.join(dependencies.cwd, 'package.json'), 'utf8'));
  manifest.dependencies.extra = '1.0.0';
  put(dependencies.cwd, 'package.json', JSON.stringify(manifest) + '\n');
  put(dependencies.cwd, 'app.js', 'module.exports = true;\n');
  okay(dependencies.check('test'));
  assert.equal(dependencies.advance('set', 'run').phase, 'run');

  const scripts = packageHarnessToImplement();
  const changedScripts = JSON.parse(fs.readFileSync(path.join(scripts.cwd, 'package.json'), 'utf8'));
  changedScripts.scripts.test = 'node -e "process.exit(0)"';
  put(scripts.cwd, 'package.json', JSON.stringify(changedScripts) + '\n');
  refused(scripts.phase('set', 'run'), /Test setup changed after tests were frozen: package\.json/);

  const commandFile = packageHarnessToImplement();
  put(commandFile.cwd, 'check-fixture.js', fs.readFileSync(path.join(commandFile.cwd, 'check-fixture.js'), 'utf8') + '\n// changed');
  refused(commandFile.phase('set', 'run'), /Test setup changed after tests were frozen: check-fixture\.js/);
});

test('approval freezes plan and requirements and refreezes after returning to plan', () => {
  const r = repo();
  r.init(); r.configured(); r.enterPlan();
  put(r.cwd, '.kodforge/requirements.md', '# Requirements\n\n- R1: Preserve behavior.\n');
  r.approve();
  let approved = r.advance('set', 'approved');
  const planRel = 'docs/plans/fixture.md';
  const requirementsRel = '.kodforge/requirements.md';
  const approvedPlan = path.join(r.cwd, '.kodforge/approved/plan.md');
  const approvedRequirements = path.join(r.cwd, '.kodforge/approved/requirements.md');
  const originalPlan = fs.readFileSync(path.join(r.cwd, planRel), 'utf8');
  assert.equal(approved.approvedPlan.plan, planRel);
  assert.equal(fs.readFileSync(approvedPlan, 'utf8'), originalPlan);
  assert.equal(fs.readFileSync(approvedRequirements, 'utf8'), fs.readFileSync(path.join(r.cwd, requirementsRel), 'utf8'));

  put(r.cwd, planRel, originalPlan + '\nchanged after approval\n');
  refused(r.phase('set', 'tests'), /Approved plan changed after approval/);
  put(r.cwd, planRel, originalPlan);
  put(r.cwd, requirementsRel, '# Requirements\n\n- R1: Changed after approval.\n');
  refused(r.phase('set', 'tests'), /Approved requirements changed after approval/);

  r.advance('set', 'plan');
  r.plan('| app export | check-fixture.js:1 | revised contract |');
  r.approve();
  approved = r.advance('set', 'approved');
  assert.equal(fs.readFileSync(approvedPlan, 'utf8'), fs.readFileSync(path.join(r.cwd, planRel), 'utf8'));
  assert.equal(fs.readFileSync(approvedRequirements, 'utf8'), fs.readFileSync(path.join(r.cwd, requirementsRel), 'utf8'));
  assert.equal(r.advance('set', 'tests').phase, 'tests');

  const missing = repo();
  missing.init(); missing.configured(); missing.enterPlan(); missing.approve();
  const withoutRequirements = missing.advance('set', 'approved');
  assert.equal(withoutRequirements.approvedPlan.hashes[requirementsRel], 'MISSING');
  assert.equal(fs.existsSync(path.join(missing.cwd, '.kodforge/approved/requirements.md')), false);
});

test('test harness includes npm lifecycle scripts for command-token scripts', () => {
  const r = repo();
  put(r.cwd, 'package.json', JSON.stringify({ scripts: {
    check: 'node -e "process.exit(0)"',
    precheck: 'node -e "process.exit(0)"',
    postcheck: 'node -e "process.exit(0)"'
  } }) + '\n');
  r.git('add', 'package.json');
  r.git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-qm', 'custom npm scripts');
  const state = { commands: { test: 'npm run check' } };
  const before = core.testHarness(r.cwd, state);
  const manifest = JSON.parse(fs.readFileSync(path.join(r.cwd, 'package.json'), 'utf8'));
  manifest.scripts.precheck = 'node -e "process.exit(1)"';
  put(r.cwd, 'package.json', JSON.stringify(manifest) + '\n');
  assert.notEqual(core.testHarness(r.cwd, state)['package.json'], before['package.json']);
});

test('test harness ignores files named only by non-test commands', () => {
  const r = repo();
  put(r.cwd, 'src/index.ts', 'export const answer = 1;\n');
  r.git('add', 'src/index.ts');
  r.git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-qm', 'lint target');
  const state = { commands: { lint: 'eslint src/index.ts', test: 'node --test' } };
  const before = core.testHarness(r.cwd, state);
  assert.equal(Object.hasOwn(before, 'src/index.ts'), false);
  put(r.cwd, 'src/index.ts', 'export const answer = 2;\n');
  assert.deepEqual(core.testHarness(r.cwd, state), before);
});

test('test harness includes command files only when tracked', () => {
  const r = repo();
  put(r.cwd, 'report.json', '{"generated":true}\n');
  const state = { commands: { test: 'node report.json' } };
  assert.equal(Object.hasOwn(core.testHarness(r.cwd, state), 'report.json'), false);
  r.git('add', 'report.json');
  r.git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-qm', 'track command file');
  assert.equal(Object.hasOwn(core.testHarness(r.cwd, state), 'report.json'), true);
});

test('ignoreUntracked does not filter test harness paths or command runners', () => {
  const r = repo();
  put(r.cwd, 'build/.mocharc.json', '{}\n');
  put(r.cwd, 'build/run-tests.mjs', 'console.log("test");\n');
  const config = core.loadConfig(r.cwd);
  const configFiles = core.testHarness(r.cwd, { commands: { test: 'node check-fixture.js' } }, config);
  const commandFiles = core.testHarness(r.cwd, { commands: { test: 'node build/run-tests.mjs' } }, config);
  assert.ok(Object.hasOwn(configFiles, 'build/.mocharc.json'));
  assert.ok(Object.hasOwn(commandFiles, 'build/run-tests.mjs'));
});

test('test harness freezes files referenced by retained package scripts', () => {
  const root = repo();
  put(root.cwd, 'package.json', JSON.stringify({ scripts: { test: 'node scripts/run-tests.js' } }) + '\n');
  put(root.cwd, 'scripts/run-tests.js', [
    "if (require('fs').existsSync('tests/red.spec.js') && !require('../app')) {",
    "  console.error('AssertionError: new behavior');",
    '  process.exitCode = 1;',
    '}'
  ].join('\n'));
  root.git('add', 'package.json', 'scripts/run-tests.js');
  root.git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-qm', 'package test runner');
  root.init();
  root.advance('commands', 'set', 'test', 'npm test');
  okay(root.check('--baseline'));
  root.enterPlan(); root.approve(); root.advance('set', 'approved'); root.advance('set', 'tests');
  put(root.cwd, 'tests/red.spec.js', '// red');
  refused(root.check('test'), /AssertionError/);
  root.advance('set', 'implement');
  put(root.cwd, 'scripts/run-tests.js',
    fs.readFileSync(path.join(root.cwd, 'scripts/run-tests.js'), 'utf8') + '\n// changed');
  refused(root.phase('set', 'run'), /Test setup changed after tests were frozen: scripts\/run-tests\.js/);

  const nested = repo();
  put(nested.cwd, 'packages/a/package.json', JSON.stringify({ scripts: { test: 'sh ./run.sh' } }) + '\n');
  put(nested.cwd, 'packages/a/run.sh', 'exit 0\n');
  nested.git('add', 'packages/a/package.json', 'packages/a/run.sh');
  nested.git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-qm', 'nested package runner');
  const state = { commands: { test: 'npm --prefix packages/a test' } };
  const before = core.testHarness(nested.cwd, state);
  assert.ok(Object.hasOwn(before, 'packages/a/run.sh'));
  put(nested.cwd, 'packages/a/run.sh', 'exit 1\n');
  assert.notEqual(core.testHarness(nested.cwd, state)['packages/a/run.sh'], before['packages/a/run.sh']);

  const lintTarget = repo();
  put(lintTarget.cwd, 'package.json', JSON.stringify({ scripts: {
    test: 'node -e "process.exit(0)"',
    lint: 'eslint src/index.js'
  } }) + '\n');
  put(lintTarget.cwd, 'src/index.js', 'module.exports = 1;\n');
  lintTarget.git('add', 'package.json', 'src/index.js');
  lintTarget.git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-qm', 'test and lint scripts');
  const lintState = { commands: { lint: 'npm run lint', test: 'npm test' } };
  const lintBefore = core.testHarness(lintTarget.cwd, lintState);
  assert.equal(Object.hasOwn(lintBefore, 'src/index.js'), false);
  put(lintTarget.cwd, 'src/index.js', 'module.exports = 2;\n');
  assert.deepEqual(core.testHarness(lintTarget.cwd, lintState), lintBefore);
});

test('test harness freezes untracked runner files and remains stable when staged', () => {
  const runnerToImplement = () => {
    const r = repo();
    put(r.cwd, 'scripts/run-tests.mjs', [
      "import { existsSync, readFileSync } from 'node:fs';",
      "if (existsSync('tests/red.spec.js') && !readFileSync('app.js', 'utf8').includes('module.exports = true')) {",
      "  console.error('AssertionError: new behavior');",
      '  process.exitCode = 1;',
      '}'
    ].join('\n'));
    r.init();
    r.advance('commands', 'set', 'test', 'node scripts/run-tests.mjs');
    r.advance('commands', 'set', 'lint', 'node check-fixture.js lint');
    okay(r.check('--baseline'));
    r.enterPlan(); r.approve(); r.advance('set', 'approved'); r.advance('set', 'tests');
    put(r.cwd, 'tests/red.spec.js', '// red');
    refused(r.check('test'), /AssertionError/);
    r.advance('set', 'implement');
    return r;
  };

  const edited = runnerToImplement();
  put(edited.cwd, 'scripts/run-tests.mjs',
    fs.readFileSync(path.join(edited.cwd, 'scripts/run-tests.mjs'), 'utf8') + '\n// changed\n');
  refused(edited.phase('set', 'run'), /Test setup changed after tests were frozen: scripts\/run-tests\.mjs/);

  const staged = runnerToImplement();
  const state = { commands: { test: 'node scripts/run-tests.mjs', lint: 'node check-fixture.js lint' } };
  const before = core.testHarness(staged.cwd, state);
  staged.git('add', 'scripts/run-tests.mjs');
  assert.deepEqual(core.testHarness(staged.cwd, state), before);
  put(staged.cwd, 'app.js', 'module.exports = true;\n');
  okay(staged.check('test'));
  assert.equal(staged.advance('set', 'run').phase, 'run');
});

test('test setup files are editable in tests but not plan', () => {
  const tests = repo();
  tests.toTests();
  allowed(tests.hook('plan-gate', 'Edit', { file_path: 'package.json' }));

  const plan = repo();
  plan.init();
  plan.enterPlan();
  denied(plan.hook('plan-gate', 'Edit', { file_path: 'package.json' }));
});

test('run requires acceptable fresh test; same baseline accepted; new failure rejected', () => {
  const r = repo({ governance: { refactor: 'always' } });
  r.toImplement(true);
  refused(r.phase('set', 'refactor'), /no qualifying run/);
  put(r.cwd, 'app.js', 'module.exports = true;\n');
  refused(r.check('test'), /baseline failure/);
  r.advance('set', 'refactor');
  refused(r.phase('set', 'run'), /no qualifying run/);
  put(r.cwd, 'tests/new-failure.spec.js', '// new');
  refused(r.check('test'), /one new diagnostic/);
  refused(r.phase('set', 'run'), /1 new failure line/);
  fs.rmSync(path.join(r.cwd, 'tests/new-failure.spec.js'));
  refused(r.check('test'), /baseline failure/);
  r.advance('set', 'run');
});

test('verify needs tests since review start and both reviews in always mode', () => {
  const r = repo({ governance: { securityReview: 'always' } });
  r.toRun(); r.advance('set', 'review');
  refused(r.phase('set', 'verify'), /no qualifying run/);
  okay(r.check('test'));
  r.skill('code-review');
  refused(r.phase('set', 'verify'), /Run code-review/);
  r.agent('code-reviewer', 'sonnet', 'Review complete.', 'claude-haiku-4-5');
  refused(r.phase('set', 'verify'), /code-reviewer ran on claude-haiku-4-5; expected sonnet/);
  r.agent('code-reviewer', 'sonnet', 'Setup error: I could not read the base commit.');
  refused(r.phase('set', 'verify'), /code-reviewer has no completed review verdict/);
  r.agent('code-reviewer');
  refused(r.phase('set', 'verify'), /Run security-review/);
  r.agent('security-reviewer', 'sonnet', 'Review complete.', null);
  refused(r.phase('set', 'verify'), /security-reviewer has no observed model; expected sonnet/);
  r.agent('security-reviewer', 'sonnet', 'app.js:1 — a changed trust boundary needs validation.\nkodforge-review: findings');
  r.advance('set', 'verify');
});

test('docs and final require the observed verifier model and final rechecks reviewer models', () => {
  const r = repo({ models: { reviewSmall: 'claude-sonnet-4-6' } });
  r.toVerify();
  r.agent('requirements-verifier', 'claude-sonnet-4-6', verificationBlock(), 'claude-sonnet-4-5');
  refused(r.phase('set', 'docs'), /requirements-verifier ran on claude-sonnet-4-5; expected claude-sonnet-4-6/);
  r.agent('requirements-verifier', undefined, verificationBlock());
  r.advance('set', 'docs');
  refused(r.check(), /baseline failure/);
  r.agent('requirements-verifier', 'claude-sonnet-4-6', verificationBlock(), null);
  refused(r.phase('set', 'final'), /requirements-verifier has no observed model/);
  r.agent('requirements-verifier', undefined, verificationBlock());
  r.agent('code-reviewer', 'claude-sonnet-4-6', 'Review complete.', 'claude-opus-4-6');
  refused(r.phase('set', 'final'), /code-reviewer ran on claude-opus-4-6/);
  r.agent('code-reviewer', 'claude-sonnet-4-6', 'Setup error: review scope unavailable.');
  refused(r.phase('set', 'final'), /code-reviewer has no completed review verdict/);
  r.agent('code-reviewer');
  r.advance('set', 'final');
});

test('risk-based policy omits security review only absent matching scoped paths', () => {
  const r = repo({ governance: { securityReview: 'risk-based' } });
  r.toRun(); r.advance('set', 'review'); okay(r.check('test')); r.agent('code-reviewer');
  assert.equal(r.advance('status').securityReview.required, false);
  put(r.cwd, 'src/auth/policy.js', '// auth');
  refused(r.phase('set', 'verify'), /security-review/);
  fs.rmSync(path.join(r.cwd, 'src/auth/policy.js'));
  r.advance('set', 'verify');
});

test('default risk-based security review checks manifests but not ordinary application files', () => {
  const r = repo();
  r.toRun();
  r.advance('set', 'review');
  assert.equal(r.advance('status').securityReview.required, false);
  put(r.cwd, 'go.mod', 'module example.com/app\n');
  assert.equal(r.advance('status').securityReview.required, true);
});

test('docs and final require verifier and current fingerprint; final requires all fresh configured runs', () => {
  const r = repo();
  r.toVerify();
  refused(r.phase('set', 'docs'), /Run requirements-verifier/);
  r.agent('requirements-verifier', undefined, verificationBlock());
  put(r.cwd, 'app.js', 'module.exports = true; // changed');
  refused(r.phase('set', 'docs'), /Code changed after requirements-verifier/);
  r.agent('requirements-verifier', undefined, verificationBlock()); r.advance('set', 'docs');
  refused(r.phase('set', 'final'), /test: no qualifying run/);
  okay(r.check('test'));
  refused(r.phase('set', 'final'), /lint: no qualifying run/);
  refused(r.check('lint'), /baseline failure/);
  put(r.cwd, 'README.md', '# Updated');
  r.advance('set', 'final');
});

test('docs accepts a current verifier answer; final requires every requirement done', () => {
  const partial = verifierReady(verificationBlock({ R1: 'done', R2: 'partial' }));
  assert.deepEqual(core.requirementIds(partial.cwd), ['R1', 'R2']);
  assert.deepEqual(core.readActivity(partial.cwd).at(-1).verification,
    { requirements: { R1: 'done', R2: 'partial' }, unresolved: [] });
  assert.equal(partial.advance('set', 'docs').phase, 'docs');
  refused(partial.phase('set', 'final'), /R2 is partial per requirements-verifier/);

  const missing = verifierReady(verificationBlock({ R1: 'done' }));
  assert.equal(missing.advance('set', 'docs').phase, 'docs');
  refused(missing.phase('set', 'final'), /R2 is missing from the requirements-verifier answer/);

  const unresolvedText = 'x'.repeat(130);
  const unresolved = verifierReady(verificationBlock({ R1: 'done', R2: 'done' }, [unresolvedText]));
  assert.equal(unresolved.advance('set', 'docs').phase, 'docs');
  const unresolvedResult = unresolved.phase('set', 'final');
  refused(unresolvedResult, /Unresolved per requirements-verifier: x{120}/);
  assert.doesNotMatch(unresolvedResult.stderr, /x{121}/);

  const complete = verifierReady(verificationBlock({ R1: 'done', R2: 'DONE' }));
  assert.equal(complete.advance('set', 'docs').phase, 'docs');

  const absent = verifierReady(undefined);
  const absentRow = core.readActivity(absent.cwd).at(-1);
  assert.equal(absentRow.kind, 'agent');
  assert.equal(absentRow.verificationError, 'missing block');
  refused(absent.phase('set', 'docs'), /no valid kodforge-verification block/);
});

test('final rejects stale verifier, new registry entry and unplanned deletion', () => {
  const r = repo({ dependencyPolicy: { enabled: true } });
  r.toVerify();
  r.agent('requirements-verifier', undefined, verificationBlock());
  r.advance('skip', 'docs', 'internal only');
  put(r.cwd, 'package-lock.json', '{"packages":{"node_modules/foreign":{"version":"1.0.0","resolved":"https://registry.npmjs.org/foreign/-/foreign.tgz"}}}');
  fs.rmSync(path.join(r.cwd, 'old.js'));
  refused(r.check(), /baseline failure/);
  const result = r.phase('set', 'final');
  refused(result, /Code changed after requirements-verifier/);
  assert.match(result.stderr, /foreign resolved outside/);
  assert.match(result.stderr, /Unplanned deletion: old.js/);
  assert.match(result.stderr, /Forbidden phase-exit changes in docs/);
});

test('phase-exit snapshot detects shell source writes in tests and test edits in implement', () => {
  const r = repo();
  r.toTests(); put(r.cwd, 'app.js', 'module.exports = "shell write";\n');
  const refusal = r.phase('set', 'implement');
  refused(refusal, /Forbidden phase-exit changes in tests: app.js/);
  assert.match(refusal.stderr, /Undo only those changes \(check git diff <path>; delete new untracked files\)/);
  assert.match(refusal.stderr, /add a glob to ignoreUntracked in kodforge\.config\.json/);
  const other = repo();
  other.toImplement(); put(other.cwd, 'tests/red.spec.js', '// changed while frozen');
  refused(other.phase('set', 'run'), /Forbidden phase-exit changes in implement: tests\/red.spec.js/);
});

test('adding an ignoreUntracked glob mid-phase does not look like deleting an existing output', () => {
  const r = repo();
  put(r.cwd, 'out/x.txt', 'generated output\n');
  r.toTests();
  put(r.cwd, 'tests/red.spec.js', '// red');
  refused(r.check('test'), /AssertionError/);
  const config = JSON.parse(fs.readFileSync(path.join(r.cwd, 'kodforge.config.json'), 'utf8'));
  config.ignoreUntracked = ['out/**'];
  put(r.cwd, 'kodforge.config.json', JSON.stringify(config));
  okay(r.phase('set', 'implement'));
});

test('default ignoreUntracked keeps bin source visible', () => {
  const r = repo();
  put(r.cwd, 'bin/cli.js', 'module.exports = true;\n');
  assert.equal(Object.hasOwn(core.snapshot(r.cwd), 'bin/cli.js'), true);
});

test('generated untracked coverage does not block the tests phase exit', () => {
  const r = repo();
  r.toTests();
  put(r.cwd, 'tests/red.spec.js', '// red');
  refused(r.check('test'), /AssertionError/);
  put(r.cwd, 'coverage/lcov.info', 'coverage\n');
  assert.ok(!core.scopeFiles(r.cwd, 'HEAD').some(item => item.path === 'coverage/lcov.info'));
  r.advance('set', 'implement');
});

test('untracked source and modified tracked build output still block tests phase exit', () => {
  const untracked = repo();
  untracked.toTests();
  put(untracked.cwd, 'tests/red.spec.js', '// red');
  refused(untracked.check('test'), /AssertionError/);
  put(untracked.cwd, 'src/new.js', 'module.exports = 1;\n');
  refused(untracked.phase('set', 'implement'), /Forbidden phase-exit changes in tests: src\/new.js/);

  const tracked = repo();
  put(tracked.cwd, 'dist/app.js', 'old\n');
  tracked.git('add', 'dist/app.js');
  tracked.git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-qm', 'track generated output');
  tracked.toTests();
  put(tracked.cwd, 'tests/red.spec.js', '// red');
  refused(tracked.check('test'), /AssertionError/);
  put(tracked.cwd, 'dist/app.js', 'new\n');
  assert.ok(core.scopeFiles(tracked.cwd, 'HEAD').some(item => item.path === 'dist/app.js'));
  refused(tracked.phase('set', 'implement'), /Forbidden phase-exit changes in tests: dist\/app.js/);
});

test('code fingerprint is stable when only generated coverage changes', () => {
  const r = repo();
  const before = core.codeFingerprint(r.cwd);
  put(r.cwd, 'coverage/lcov.info', 'coverage\n');
  assert.equal(core.codeFingerprint(r.cwd), before);
});

test('explicit skips require next optional phase, analyst evidence; always mode refuses refactor skip', () => {
  const r = repo({ governance: { refactor: 'always' } });
  r.init();
  refused(r.phase('skip', 'run', 'library'), /next optional/);
  refused(r.phase('skip', 'clarify', 'no questions'), /req-analyst/);
  r.agent('req-analyst'); r.advance('skip', 'clarify', 'no questions');
  refused(r.phase('skip', 'plan', 'no'), /next optional/);
  const other = repo({ governance: { refactor: 'always' } });
  other.toImplement();
  refused(other.phase('skip', 'refactor', 'small'), /mode always/);
});

test('small change autoskips refactor; fast track skips clarify/refactor/docs but not approval', () => {
  const r = repo();
  r.toRun(); assert.ok(r.advance('status').skips.some(x => x.phase === 'refactor' && /threshold/.test(x.reason)));
  const f = repo();
  f.init('--light'); f.configured();
  refused(f.phase('set', 'tests'), /next required phase: plan/);
  let result = f.advance('set', 'plan');
  assert.deepEqual(result.skips.map(x => [x.phase, x.reason]), [['clarify', 'fast track']]);
  f.plan(); refused(f.phase('set', 'approved'), /Developer plan approval/);
  f.approve(); f.advance('set', 'approved');
  const tests = f.advance('set', 'tests');
  assert.ok(tests.skips.some(item => item.phase === 'scaffold' && item.reason === 'not green-field'));
  put(f.cwd, 'tests/red.spec.js', '// red'); refused(f.check('test'), /AssertionError/);
  f.advance('set', 'implement'); put(f.cwd, 'app.js', 'module.exports = true;\n'); okay(f.check('test'));
  f.advance('set', 'run'); f.advance('set', 'review'); okay(f.check('test'));
  f.agent('code-reviewer'); f.agent('security-reviewer'); f.advance('set', 'verify');
  f.agent('requirements-verifier', undefined, verificationBlock());
  refused(f.check(), /baseline failure/);
  result = f.advance('set', 'final');
  assert.deepEqual(result.skips.map(x => [x.phase, x.reason]),
    [['clarify', 'fast track'], ['scaffold', 'not green-field'], ['refactor', 'fast track'], ['docs', 'fast track']]);
});

test('force needs recent answer and records the problem/reason', () => {
  const r = repo();
  r.init(); r.enterPlan();
  refused(r.phase('set', 'approved', '--force', 'developer exception'), /developer answer/);
  r.hook('log-activity', 'AskUserQuestion', {}, { answers: { 'Accept the override?': 'Yes' } });
  const state = r.advance('set', 'approved', '--force', 'developer exception');
  assert.equal(state.overrides[0].askedDeveloper, true);
  assert.equal(state.overrides[0].reason, 'developer exception');
  assert.match(state.overrides[0].problem, /PHASE commands set test/);
});

test('reopen restricts phase and target, versions report and archives finished runs', () => {
  const r = repo();
  r.init('--story', 'ABC-12');
  refused(r.phase('reopen', 'again'), /only allowed/);
  const other = repo();
  other.toVerify(); other.agent('requirements-verifier', undefined, verificationBlock()); other.advance('set', 'docs');
  refused(other.check(), /baseline failure/);
  const final = other.advance('set', 'final');
  put(other.cwd, '.kodforge/' + final.reportFile, '# v1');
  refused(other.phase('reopen', 'again', '--to', 'tests', '--light'), /only allowed.*implement/);
  const reopened = other.advance('reopen', 'again', '--light');
  assert.equal(reopened.reportFile, 'report-fixture-v2.md');
  assert.equal(reopened.phase, 'implement');
  const reopenedMetrics = buildMetrics(other.cwd, JSON.parse(fs.readFileSync(path.join(other.cwd, '.kodforge/state.json'), 'utf8')));
  assert.equal(reopenedMetrics.run.completed, false);
  assert.equal(reopenedMetrics.run.endedAt, null);
  assert.equal(fs.readFileSync(path.join(other.cwd, '.kodforge', final.reportFile), 'utf8'), '# v1');
  refused(other.phase('set', 'run'), /no qualifying run/);
  okay(other.check('test')); other.advance('set', 'run');
  refused(other.phase('set', 'verify'), /no qualifying run since review/);
  okay(other.check('test')); other.advance('set', 'verify');
  refused(other.check(), /baseline failure/);
  other.advance('set', 'docs'); refused(other.check(), /baseline failure/);
  other.advance('set', 'final'); put(other.cwd, '.kodforge/' + reopened.reportFile, '# v2');
  other.git('commit', '--allow-empty', '-m', 'Approved final commit');
  other.advance('set', 'reported');
  assert.equal(JSON.parse(fs.readFileSync(path.join(other.cwd, '.kodforge/metrics.json'), 'utf8')).requirements.verifierCurrent, false);
  other.init('--story', 'ABC-12');
  assert.equal(JSON.parse(fs.readFileSync(path.join(other.cwd, '.kodforge-fixture/state.json'))).closed.unfinished, false);
});

test('final permits an approved commit of CRLF files and retains red evidence on reopening to tests', () => {
  const r = repo();
  put(r.cwd, '.gitattributes', '*.js text eol=crlf\n');
  r.git('add', '.gitattributes');
  r.git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-qm', 'configure CRLF');
  const contents = 'module.exports = true;\r\n';
  r.toRun();
  put(r.cwd, 'app.js', contents);
  r.advance('set', 'review'); okay(r.check('test'));
  r.agent('code-reviewer'); r.agent('security-reviewer'); r.advance('set', 'verify');
  r.agent('requirements-verifier', undefined, verificationBlock()); r.advance('set', 'docs');
  refused(r.check(), /baseline failure/);
  const final = r.advance('set', 'final');
  put(r.cwd, '.kodforge/' + final.reportFile, '# Report');
  r.git('add', 'app.js', 'tests/red.spec.js', 'docs/plans/fixture.md');
  r.git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-qm', 'approved final commit');
  assert.equal(fs.readFileSync(path.join(r.cwd, 'app.js'), 'utf8'), contents);
  assert.equal(r.git('show', 'HEAD:app.js'), 'module.exports = true;\n');
  r.advance('set', 'reported');
  r.advance('reopen', 'correct a test', '--to', 'tests');
  put(r.cwd, 'tests/red.spec.js', '// corrected test');
  okay(r.check('test'));
  r.advance('set', 'implement');
  assert.deepEqual(r.advance('scope').testsChangedSinceRed, ['tests/red.spec.js']);
});

test('bugfix track skips planning, keeps test-first gates and reopens on the same track', () => {
  const standard = repo();
  assert.equal(standard.init().track, 'standard');
  const r = repo();
  const initialized = r.init('--bugfix');
  assert.equal(initialized.track, 'bugfix');
  r.advance('commands', 'set', 'test', 'node check-fixture.js');
  okay(r.check('--baseline'));
  const tests = r.advance('set', 'tests');
  assert.deepEqual(tests.skips.filter(item => item.reason === 'bugfix track').map(item => item.phase),
    ['clarify', 'plan', 'approved']);
  assert.equal(tests.approvedPlan, undefined);
  put(r.cwd, 'tests/red.spec.js', '// red');
  refused(r.check('test'), /AssertionError/);
  r.advance('set', 'implement');
  put(r.cwd, 'app.js', 'module.exports = true;\n');
  okay(r.check('test'));
  r.advance('set', 'review');
  r.agent('code-reviewer');
  okay(r.check('test'));
  const final = r.advance('set', 'final');
  assert.equal(final.phase, 'final');
  assert.deepEqual(final.skips.filter(item => item.reason === 'bugfix track').map(item => item.phase),
    ['clarify', 'plan', 'approved', 'refactor', 'run', 'verify', 'docs']);
  assert.equal(fs.readFileSync(path.join(r.cwd, '.kodforge/activity.jsonl'), 'utf8').includes('requirements-verifier'), false);
  put(r.cwd, path.join('.kodforge', final.reportFile), '# Report\n');
  r.advance('set', 'reported');
  const reopened = r.advance('reopen', 'small follow-up');
  assert.equal(reopened.phase, 'implement');
  assert.equal(reopened.track, 'bugfix');
});

test('bugfix track requires a baseline before tests', () => {
  const r = repo();
  r.init('--bugfix');
  r.advance('commands', 'set', 'test', 'node check-fixture.js');
  refused(r.phase('set', 'tests'), /Run CHECK --baseline to record a baseline for test/);
});

test('bugfix verification requires code review after entering review', () => {
  const r = repo();
  bugfixToImplement(r);
  put(r.cwd, 'app.js', 'module.exports = true;\n');
  okay(r.check('test'));
  r.agent('code-reviewer');
  okay(r.check('test'));
  r.advance('set', 'review');
  okay(r.check('test'));
  refused(r.phase('set', 'final'), /Run code-reviewer since review/);
});

test('oversized bugfix moves to standard plan approval automatically', () => {
  const r = repo();
  bugfixToImplement(r);
  put(r.cwd, 'app.js', ['module.exports = true;', ...Array(58).fill('// production change')].join('\n') + '\n');
  okay(r.check('test'));
  const status = JSON.parse(okay(r.phase('status')));
  assert.ok(status.blockingNextPhase.some(problem => /Bugfix track allows at most 50 production lines.*now 60 lines/.test(problem)));
  const standard = r.advance('set', 'review');
  assert.match(standard.trackPromotion, /60\/50 production lines/);
  assert.equal(standard.track, 'standard');
  assert.equal(standard.phase, 'plan');
  assert.equal(fs.existsSync(path.join(r.cwd, 'tests/red.spec.js')), true);
  refused(r.phase('set', 'approved'), /Developer plan approval is not recorded/);
});

test('track standard preserves a pre-switch bugfix failure but not a standard pre-tests failure', () => {
  const r = repo();
  bugfixToImplement(r);
  put(r.cwd, 'app.js', ['module.exports = true;', ...Array(58).fill('// production change')].join('\n') + '\n');
  okay(r.check('test'));
  assert.equal(r.advance('set', 'review').track, 'standard');
  r.plan();
  r.approve();
  const approved = r.advance('set', 'approved');
  assert.ok(approved.approvedPlan);
  assert.equal(fs.existsSync(path.join(r.cwd, '.kodforge/approved/plan.md')), true);
  r.advance('set', 'tests');
  assert.equal(r.advance('set', 'implement').phase, 'implement');

  const standard = repo();
  standard.init();
  standard.configured();
  put(standard.cwd, 'tests/red.spec.js', '// red');
  refused(standard.check('test'), /AssertionError/);
  fs.rmSync(path.join(standard.cwd, 'tests/red.spec.js'));
  standard.enterPlan();
  standard.approve();
  standard.advance('set', 'approved');
  standard.advance('set', 'tests');
  refused(standard.phase('set', 'implement'), /failing test run in tests/);
});

test('bugfix track refuses security paths and tracked deletions', () => {
  const security = repo();
  bugfixToImplement(security);
  put(security.cwd, 'app.js', 'module.exports = true;\n');
  put(security.cwd, 'src/auth/x.js', '// security');
  okay(security.check('test'));
  refused(security.phase('set', 'review'), /Bugfix track allows at most 50 production lines.*touched: src\/auth\/x\.js/);
  assert.ok(JSON.parse(okay(security.phase('status'))).blockingNextPhase.some(problem => problem.includes('touched: src/auth/x.js')));

  const deletion = repo();
  bugfixToImplement(deletion);
  bugfixToReview(deletion);
  fs.rmSync(path.join(deletion.cwd, 'old.js'));
  refused(deletion.phase('set', 'final'), /bugfix track cannot delete files; run PHASE track standard/);
});

test('bugfix and light tracks are exclusive; track standard requires bugfix mode', () => {
  const r = repo();
  refused(r.phase('init', 'fixture', '--bugfix', '--light'), /--bugfix and --light/);
  r.init();
  refused(r.phase('track', 'standard'), /only allowed from bugfix track/);
});

test('light track promotes when its configured file limit is exceeded', () => {
  const r = repo({ governance: { fastTrackMaxFiles: 1 } });
  r.init('--light');
  r.configured();
  r.enterPlan();
  r.approve();
  r.advance('set', 'approved');
  r.advance('set', 'tests');
  put(r.cwd, 'tests/red.spec.js', '// red');
  refused(r.check('test'), /AssertionError/);
  const promoted = r.advance('set', 'implement');
  assert.equal(promoted.track, 'standard');
  assert.equal(promoted.phase, 'plan');
  assert.match(promoted.trackPromotion, /2\/1 files/);
});

test('auto runs with one plan approval and pauses for scope or repeated test failures', () => {
  const r = repo({ escalateAfterFailedLoops: 2, governance: { enforceActivity: false } });
  assert.equal(r.init('--auto', '--bugfix').track, 'standard');
  const defaults = r.advance('init', 'fixture', '--bugfix');
  assert.equal(defaults.auto, true);
  assert.equal(defaults.track, 'standard');
  assert.equal(repo().advance('init', 'fixture', '--interactive').auto, false);
  assert.equal(repo().advance('init', 'fixture', '--no-auto').auto, false);
  for (const skill of ['setup', 'ship', 'verify-deploy']) {
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'skills', skill, 'SKILL.md'), 'utf8'),
      new RegExp('^name: ' + skill + '$', 'm'));
  }
  r.configured();
  r.advance('commands', 'set', 'build',
    'node -e "if (require(\'fs\').existsSync(\'dist/build-fail\')) { console.error(\'new build failure\'); process.exit(1); }"');
  okay(r.check('--baseline', 'build'));
  r.enterPlan();
  fs.appendFileSync(path.join(r.cwd, 'docs/plans/fixture.md'), '\n## Write scope\n- app.js\n- tests/red.spec.js\n');
  refused(r.phase('set', 'approved'), /Developer plan approval/);
  r.approve();
  r.advance('set', 'approved');
  r.advance('set', 'tests');
  put(r.cwd, 'tests/red.spec.js', '// red');
  refused(r.check('test'), /AssertionError/);
  r.advance('set', 'implement');
  denied(r.hook('plan-gate', 'Edit', { file_path: 'old.js' }));
  put(r.cwd, 'old.js', '// not approved\n');
  refused(r.phase('set', 'run'), /Outside approved scope: old.js/);
  put(r.cwd, 'old.js', '// old\n');
  refused(r.check('test', '--rerun'), /AssertionError/);
  refused(r.check('test', '--rerun'), /AssertionError/);
  assert.match(r.advance('status').autoPause, /2 failed test attempts/);
  r.hook('log-activity', 'AskUserQuestion', {}, { answers: { 'Continue the kodforge run despite the reported risk?': 'Continue' } });
  assert.equal(r.advance('status').autoPause, undefined);
  put(r.cwd, 'app.js', 'module.exports = true;\n');
  okay(r.check('test'));
  r.advance('set', 'run');
  r.advance('set', 'review');
  okay(r.check('test'));
  r.advance('set', 'verify');
  r.advance('set', 'docs');
  refused(r.check(), /baseline failure/);
  const final = r.advance('set', 'final');
  put(r.cwd, '.kodforge/' + final.reportFile, '# report');
  r.git('add', 'app.js', 'tests/red.spec.js', 'docs/plans/fixture.md');
  denied(r.hook('plan-gate', 'Bash', { command: 'git commit -m "fixture"' }));
  okay(r.check('test'));
  refused(r.phase('set', 'reported'), /build: no qualifying run in final/);
  put(r.cwd, 'dist/build-fail', 'generated');
  refused(r.check('build'), /new build failure/);
  refused(r.phase('set', 'reported'), /build: failed but the baseline passed/);
  denied(r.hook('plan-gate', 'Bash', { command: 'git commit -m "fixture"' }));
  fs.rmSync(path.join(r.cwd, 'dist'), { recursive: true });
  okay(r.check('build', '--rerun'));
  refused(r.check('lint'), /baseline failure/);
  okay(r.check('test'));
  allowed(r.hook('plan-gate', 'Bash', { command: 'git commit -m "fixture"' }));
  for (const args of ['-- old.js', '--include old.js', '--only old.js', '-a', '-am fixture', '--pathspec-from-file=paths']) {
    const result = r.hook('plan-gate', 'Bash', { command: 'git commit -m "fixture" ' + args });
    assert.match(JSON.parse(result).hookSpecificOutput.permissionDecisionReason, /accepts message options only/);
  }
  r.git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-qm', 'auto final');
  assert.equal(r.advance('set', 'reported').phase, 'reported');
});

test('additional repositories are writable only after frozen approval and join phase evidence', () => {
  const r = repo();
  const extra = repo();
  const other = repo();
  const key = core.relative(r.cwd, extra.cwd);
  r.init();
  r.configured();
  r.enterPlan();
  denied(r.hook('plan-gate', 'Write', { file_path: path.join(extra.cwd, 'docs/plans/example.md') }));
  fs.appendFileSync(path.join(r.cwd, 'docs/plans/fixture.md'), '\n## Additional repositories\n- ' + key + '\n');
  r.approve();
  assert.equal(r.advance('set', 'approved').approvedPlan.repositories[0].key, key);
  r.advance('set', 'tests');
  allowed(r.hook('plan-gate', 'Write', { file_path: path.join(extra.cwd, 'tests/extra.spec.js') }));
  denied(r.hook('plan-gate', 'Write', { file_path: path.join(other.cwd, 'tests/extra.spec.js') }));
  denied(r.hook('plan-gate', 'Bash', { command: 'git -C "' + other.cwd + '" add app.js' }));
  denied(r.hook('plan-gate', 'Bash', { command: 'cd "' + other.cwd + '" && touch surprise.js' }));
  put(extra.cwd, 'tests/extra.spec.js', '// extra');
  put(extra.cwd, 'app.js', '// forbidden in tests');
  put(r.cwd, 'tests/red.spec.js', '// red');
  refused(r.check('test'), /AssertionError/);
  refused(r.phase('set', 'implement'), /Forbidden phase-exit changes in tests: .*app.js/);
  put(extra.cwd, 'app.js', 'module.exports = false;\n');
  r.advance('set', 'implement');
  assert.ok(r.advance('scope').files.some(item => item.path === key + '/tests/extra.spec.js'));
});

test('auto pauses on security-sensitive scope even when routine activity checks are disabled', () => {
  const r = repo({ governance: { enforceActivity: false } });
  r.init('--auto');
  r.configured();
  r.enterPlan();
  fs.appendFileSync(path.join(r.cwd, 'docs/plans/fixture.md'), '\n## Write scope\n- app.js\n- src/auth/service.js\n- tests/red.spec.js\n');
  r.approve();
  r.advance('set', 'approved');
  r.advance('set', 'tests');
  put(r.cwd, 'tests/red.spec.js', '// red');
  refused(r.check('test'), /AssertionError/);
  r.advance('set', 'implement');
  put(r.cwd, 'app.js', 'module.exports = true;\n');
  put(r.cwd, 'src/auth/service.js', '// security-sensitive path\n');
  okay(r.check('test'));
  r.advance('set', 'run');
  r.advance('set', 'review');
  okay(r.check('test'));
  refused(r.phase('set', 'verify'), /paused for security risk/);
  r.hook('log-activity', 'AskUserQuestion', {}, { answers: { 'Continue the kodforge run despite the reported risk?': 'Continue' } });
  assert.equal(r.advance('set', 'verify').phase, 'verify');
});

test('scoped submodule edits and the checked parent pin can be committed in final', () => {
  const r = repo({ governance: { enforceActivity: false } });
  const source = repo();
  r.git('-c', 'protocol.file.allow=always', 'submodule', 'add', source.cwd, 'nested');
  r.git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-qm', 'add fixture submodule');
  r.init('--auto');
  r.configured();
  r.enterPlan();
  fs.appendFileSync(path.join(r.cwd, 'docs/plans/fixture.md'),
    '\n## Additional repositories\n- nested\n\n## Write scope\n- app.js\n- tests/red.spec.js\n- nested/tests/planned.spec.js\n');
  r.approve();
  r.advance('set', 'approved');
  r.advance('set', 'tests');
  put(r.cwd, 'tests/red.spec.js', '// red');
  put(r.cwd, 'nested/tests/planned.spec.js', '// approved');
  put(r.cwd, 'nested/tests/extra.spec.js', '// not approved');
  refused(r.check('test'), /AssertionError/);
  refused(r.phase('set', 'implement'), /Outside approved scope: nested\/tests\/extra.spec.js/);
  fs.rmSync(path.join(r.cwd, 'nested/tests/extra.spec.js'));
  assert.equal(r.advance('set', 'implement').phase, 'implement');
  const files = r.advance('scope').files.map(file => file.path);
  assert.ok(files.includes('nested/tests/planned.spec.js'));
  assert.ok(!files.includes('nested'));

  put(r.cwd, 'app.js', 'module.exports = true;\n');
  okay(r.check('test'));
  r.advance('set', 'run');
  r.advance('set', 'review');
  okay(r.check('test'));
  r.advance('set', 'verify');
  r.advance('set', 'docs');
  refused(r.check(), /baseline failure/);
  const final = r.advance('set', 'final');
  put(r.cwd, '.kodforge/' + final.reportFile, '# fixture report');
  refused(r.check(), /baseline failure/);
  r.git('-C', 'nested', 'add', 'tests/planned.spec.js');
  allowed(r.hook('plan-gate', 'Bash', { command: 'git -C nested commit -m "change submodule"' }));
  r.git('-C', 'nested', '-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-qm', 'change submodule');
  const state = core.readState(r.cwd);
  const config = core.loadConfig(r.cwd);
  const unpinned = workspace.codeFingerprint(r.cwd, state, config);
  assert.ok(!r.advance('scope').files.some(file => file.path === 'nested'));
  r.git('add', 'nested');
  const staged = workspace.codeFingerprint(r.cwd, state, config);
  assert.notEqual(staged, unpinned);
  denied(r.hook('plan-gate', 'Bash', { command: 'git commit -m "update submodule pin"' }));
  refused(r.check(), /baseline failure/);
  r.git('add', 'app.js', 'tests/red.spec.js', 'docs/plans/fixture.md');
  allowed(r.hook('plan-gate', 'Bash', { command: 'git commit -m "update submodule pin"' }));
  r.git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-qm', 'update submodule pin');
  assert.ok(r.advance('scope').files.some(file => file.path === 'nested'));
  assert.equal(workspace.codeFingerprint(r.cwd, state, config), staged);
  assert.equal(r.advance('set', 'reported').phase, 'reported');
});

function autoPinFixture(r, repositories, scope, implement) {
  r.init('--auto');
  r.configured();
  r.enterPlan();
  fs.appendFileSync(path.join(r.cwd, 'docs/plans/fixture.md'),
    '\n## Additional repositories\n' + repositories.map(item => '- ' + item).join('\n') +
    '\n\n## Write scope\n- app.js\n- tests/red.spec.js\n' + scope.map(item => '- ' + item).join('\n') + '\n');
  r.approve();
  r.advance('set', 'approved');
  r.advance('set', 'tests');
  put(r.cwd, 'tests/red.spec.js', '// red');
  refused(r.check('test'), /AssertionError/);
  r.advance('set', 'implement');
  put(r.cwd, 'app.js', 'module.exports = true;\n');
  implement?.();
  okay(r.check('test'));
  r.advance('set', 'run');
  r.advance('set', 'review');
  okay(r.check('test'));
  r.advance('set', 'verify');
  r.advance('set', 'docs');
  refused(r.check(), /baseline failure/);
  const final = r.advance('set', 'final');
  put(r.cwd, '.kodforge/' + final.reportFile, '# fixture report');
}

test('auto rejects a parent pin that imports out-of-scope changes already in the approved checkout', () => {
  const r = repo({ governance: { enforceActivity: false } });
  const child = repo();
  r.git('-c', 'protocol.file.allow=always', 'submodule', 'add', child.cwd, 'nested');
  r.git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-qm', 'pin child base');
  put(r.cwd, 'nested/old.js', '// out of scope before plan approval\n');
  r.git('-C', 'nested', 'add', 'old.js');
  r.git('-C', 'nested', '-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-qm', 'pre-existing child change');
  autoPinFixture(r, ['nested'], ['nested', 'nested/app.js']);
  r.git('add', 'nested');
  refused(r.check(), /baseline failure/);
  const guard = r.hook('plan-gate', 'Bash', { command: 'git commit -m "update child pin"' });
  assert.match(JSON.parse(guard).hookSpecificOutput.permissionDecisionReason, /Outside approved scope: nested/);
  refused(r.phase('set', 'reported'), /Outside approved scope: nested/);
});

test('auto accepts nested parent pins with only the leaf file in approved write scope', () => {
  const r = repo({ governance: { enforceActivity: false } });
  const middle = repo();
  const leaf = repo();
  const identity = ['-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test'];
  middle.git('-c', 'protocol.file.allow=always', 'submodule', 'add', leaf.cwd, 'leaf');
  middle.git(...identity, 'commit', '-qm', 'pin leaf base');
  r.git('-c', 'protocol.file.allow=always', 'submodule', 'add', middle.cwd, 'middle');
  r.git('-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--recursive');
  r.git(...identity, 'commit', '-qm', 'pin middle base');
  autoPinFixture(r, ['middle', 'middle/leaf'], ['middle/leaf/app.js'],
    () => put(r.cwd, 'middle/leaf/app.js', 'module.exports = true;\n'));
  for (const [dir, rel] of [['middle/leaf', 'app.js'], ['middle', 'leaf'], ['.', 'middle']]) {
    r.git('-C', dir, 'add', rel);
    if (dir === '.') r.git('add', 'app.js', 'tests/red.spec.js', 'docs/plans/fixture.md');
    refused(r.check(), /baseline failure/);
    allowed(r.hook('plan-gate', 'Bash', { command: 'git -C ' + dir + ' commit -m "planned change"' }));
    r.git('-C', dir, ...identity, 'commit', '-qm', 'planned change');
  }
  assert.equal(r.advance('set', 'reported').phase, 'reported');
});

test('related checks select mapped commands, reuse unchanged results, and fall back when unmapped', () => {
  const related = 'node -e "console.log(\'RELATED\')"';
  const r = repo({ relatedTests: { 'app.js': related, 'tests/**': related } });
  r.toImplement();
  put(r.cwd, 'app.js', 'module.exports = true;\n');
  assert.match(okay(r.check('test', '--related')), /^RELATED/m);
  assert.match(okay(r.check('test', '--related')), /reused related:test result/);
  refused(cli(r.cwd, 'run-tests', ['--related', '--', 'echo fake']), /exact configured mapping/);
  put(r.cwd, 'app.js', 'module.exports = true; // changed\n');
  assert.match(okay(r.check('test', '--related')), /^RELATED/m);
  assert.equal(r.advance('set', 'run').phase, 'run');
  put(r.cwd, 'old.js', '// unmapped\n');
  assert.match(okay(r.check('test', '--related')), /running the configured full test suite/);
});

test('related checks preserve a failed mapping even when a later script contains shell separators', () => {
  const r = repo({ relatedTests: {
    'app.js': 'node -e "console.error(\'first suite failed\');process.exit(1)"',
    'tests/**': 'echo SECOND; echo LAST'
  } });
  r.toImplement();
  put(r.cwd, 'app.js', 'module.exports = true;\n');
  const check = r.check('test', '--related');
  refused(check, /first suite failed/);
  assert.match(check.stdout, /LAST/);
  refused(r.phase('set', 'run'), /test: failed with no baseline/);
});

test('running another command invalidates reused tests that depend on generated input', () => {
  const related = 'node -e "if (require(\'fs\').existsSync(\'dist/fail\')) { console.error(\'generated input changed\'); process.exit(1); }"';
  const r = repo({ relatedTests: { 'app.js': related, 'tests/**': related } });
  r.toImplement();
  put(r.cwd, 'app.js', 'module.exports = true;\n');
  okay(r.check('test', '--related'));
  assert.match(okay(r.check('test', '--related')), /reused related:test result/);
  okay(cli(r.cwd, 'run-tests', ['--',
    'node -e "const fs = require(\'fs\'); fs.mkdirSync(\'dist\'); fs.writeFileSync(\'dist/fail\', \'changed\')"']));
  refused(r.check('test', '--related'), /generated input changed/);
  fs.rmSync(path.join(r.cwd, 'dist/fail'));
  okay(r.check('test', '--related'));
  put(r.cwd, 'dist/fail', 'changed outside Kodforge');
  refused(r.check('test', '--related'), /generated input changed/);
});

test('budget blocks forward moves at the cap but permits backward moves', () => {
  const r = repo({ budget: { maxUsd: 1 } });
  r.init();
  r.advance('set', 'clarify');
  const configDir = fs.mkdtempSync(path.join(temp, 'claude-budget-'));
  writeCostTranscript(r, configDir, 300000);
  const env = { CLAUDE_CONFIG_DIR: configDir };
  const status = JSON.parse(okay(cli(r.cwd, 'phase', ['status'], null, env)));
  assert.equal(status.budget.available, true);
  assert.ok(status.budget.spentUsd >= status.budget.maxUsd);
  refused(cli(r.cwd, 'phase', ['set', 'plan'], null, env), /Budget of \$1 reached/);
  assert.equal(JSON.parse(okay(cli(r.cwd, 'phase', ['set', 'explore'], null, env))).phase, 'explore');
});

test('developer can raise the budget in clarify before continuing to plan', () => {
  const r = repo({ budget: { maxUsd: 1 } });
  r.init();
  r.advance('set', 'clarify');
  const configDir = fs.mkdtempSync(path.join(temp, 'claude-budget-'));
  writeCostTranscript(r, configDir, 300000);
  const env = { CLAUDE_CONFIG_DIR: configDir };
  refused(cli(r.cwd, 'phase', ['set', 'plan'], null, env), /Budget of \$1 reached/);
  const configPath = path.join(r.cwd, 'kodforge.config.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  config.budget.maxUsd = 100;
  fs.writeFileSync(configPath, JSON.stringify(config));
  assert.equal(JSON.parse(okay(cli(r.cwd, 'phase', ['set', 'plan'], null, env))).phase, 'plan');
});

test('budget warns at 80 percent and missing transcripts never block', () => {
  const warning = repo({ budget: { maxUsd: 1 } });
  warning.init();
  const warningConfig = fs.mkdtempSync(path.join(temp, 'claude-warning-'));
  writeCostTranscript(warning, warningConfig, 200000);
  const warningStatus = JSON.parse(okay(cli(warning.cwd, 'phase', ['status'], null,
    { CLAUDE_CONFIG_DIR: warningConfig })));
  assert.equal(warningStatus.budget.available, true);
  assert.equal(warningStatus.budget.warning, true);
  assert.ok(warningStatus.budget.spentUsd >= 0.8);

  const missing = repo({ budget: { maxUsd: 1 } });
  const emptyConfig = fs.mkdtempSync(path.join(temp, 'claude-empty-'));
  const env = { CLAUDE_CONFIG_DIR: emptyConfig };
  okay(cli(missing.cwd, 'phase', ['init', 'fixture'], null, env));
  const status = JSON.parse(okay(cli(missing.cwd, 'phase', ['status'], null, env)));
  assert.equal(status.budget.available, false);
  assert.equal(JSON.parse(okay(cli(missing.cwd, 'phase', ['set', 'clarify'], null, env))).phase, 'clarify');
});

test('active workflow protects root config edits while non-workflow edits remain allowed', () => {
  const r = repo();
  r.init();
  const edit = r.hook('plan-gate', 'Write', { file_path: 'kodforge.config.json' });
  denied(edit);
  assert.match(JSON.parse(edit).hookSpecificOutput.permissionDecisionReason,
    /kodforge\.config\.json is developer-owned during a run; ask the developer to edit it outside Claude, then continue\./);
  const bash = r.hook('plan-gate', 'Bash', { command: 'echo {} > kodforge.config.json' });
  denied(bash);
  assert.match(JSON.parse(bash).hookSpecificOutput.permissionDecisionReason,
    /kodforge\.config\.json is developer-owned during a run; ask the developer to edit it outside Claude, then continue\./);

  const outside = repo();
  allowed(outside.hook('plan-gate', 'Write', { file_path: 'kodforge.config.json' }));
  allowed(outside.hook('plan-gate', 'Bash', { command: 'echo {} > kodforge.config.json' }));
});

test('plan-gate edit refusals name the file kind and next step', () => {
  const production = repo();
  production.toTests();
  const productionReason = JSON.parse(production.hook('plan-gate', 'Edit', { file_path: 'app.js' }))
    .hookSpecificOutput.permissionDecisionReason.replace(/^kodforge: /, '');
  assert.equal(productionReason, 'tests cannot write app.js (production code). It becomes writable in implement; finish tests and run PHASE set implement.');

  const test = repo();
  test.toImplement();
  const testReason = JSON.parse(test.hook('plan-gate', 'Edit', { file_path: 'tests/red.spec.js' }))
    .hookSpecificOutput.permissionDecisionReason.replace(/^kodforge: /, '');
  assert.equal(testReason, 'implement cannot write tests/red.spec.js (test file). Tests are frozen after the tests phase; if the test is wrong, return to tests with PHASE set tests and flag the edits for review.');

  const docs = repo();
  docs.init(); docs.enterPlan(); docs.plan();
  const docsReason = JSON.parse(docs.hook('plan-gate', 'Edit', { file_path: 'README.md' }))
    .hookSpecificOutput.permissionDecisionReason.replace(/^kodforge: /, '');
  assert.equal(docsReason, 'plan cannot write README.md (docs). It becomes writable in implement; finish plan and run PHASE set implement.');
  assert.equal(core.nextAllowedPhase('plan', 'README.md', core.loadConfig(docs.cwd)), 'implement');
  assert.equal(core.nextAllowedPhase('plan', 'README.md', core.loadConfig(docs.cwd), true), 'scaffold');
});

test('review model uses sonnet for small diffs and opus for large or security changes', () => {
  const small = repo();
  assert.equal(small.init().reviewModel, 'sonnet');
  put(small.cwd, 'app.js', fs.readFileSync(path.join(small.cwd, 'app.js'), 'utf8') +
    Array(60).fill('// production change').join('\n') + '\n');
  assert.equal(small.advance('status').reviewModel, 'opus');

  const security = repo();
  security.init();
  put(security.cwd, 'src/auth/x.js', '// security');
  assert.equal(security.advance('status').reviewModel, 'opus');
});

test('edit hooks enforce paths with nested cwd; protect state, logs and settings', () => {
  const r = repo();
  r.init(); r.enterPlan();
  const cwd = path.join(r.cwd, 'docs');
  denied(r.hook('plan-gate', 'Edit', { file_path: '../app.js' }, {}, { cwd }));
  allowed(r.hook('plan-gate', 'Write', { file_path: 'plans/another.md' }, {}, { cwd }));
  for (const file_path of ['../.kodforge/state.json', '../.kodforge/run-log.jsonl', '../.claude/settings.local.json']) {
    denied(r.hook('plan-gate', 'Edit', { file_path }, {}, { cwd }));
  }
  const other = repo();
  other.toTests();
  allowed(other.hook('plan-gate', 'Write', { file_path: 'tests/red.spec.js' }));
  put(other.cwd, 'tests/red.spec.js', '// red');
  refused(other.check('test'), /AssertionError/);
  other.advance('set', 'implement');
  denied(other.hook('plan-gate', 'Edit', { file_path: 'tests/red.spec.js' }));
  denied(other.hook('plan-gate', 'NotebookEdit', { notebook_path: 'tests/example.ipynb' }));
});

test('approved plan and requirements are frozen by edit hooks after approval', () => {
  const r = repo();
  r.toTests();
  const edit = r.hook('plan-gate', 'Edit', { file_path: 'docs/plans/fixture.md' });
  denied(edit);
  assert.match(JSON.parse(edit).hookSpecificOutput.permissionDecisionReason,
    /tests: the approved plan and requirements are frozen; return to plan \(PHASE set plan\) to change them and get approval again\./);
  denied(r.hook('plan-gate', 'Write', { file_path: '.kodforge/approved/plan.md' }));
  r.advance('set', 'plan');
  allowed(r.hook('plan-gate', 'Edit', { file_path: 'docs/plans/fixture.md' }));
  denied(r.hook('plan-gate', 'Write', { file_path: '.kodforge/approved/plan.md' }));
  for (const phase of core.PHASES) assert.equal(core.phaseAllows(phase, '.kodforge/approved/plan.md'), false);
  assert.equal(core.protectedPath('.kodforge-fixture/approved/requirements.md'), true);
});

test('shell hooks identify wrapped Git calls and protected writes, not quoted text/heredoc', () => {
  const r = repo();
  r.init();
  for (const command of ['git push', 'git stash', 'git commit -m x', 'git add -A', 'git add .', 'git -C . checkout -- kodforge.config.json',
    'git -C sub checkout -- ../kodforge.config.json', 'cd sub && echo {} > ../kodforge.config.json',
    'git -c a=b restore .kodforge/state.json', 'sudo git push',
    'echo "$(git stash)"', 'sh -c "git add --all"', 'env A=1 time git -C . commit -m x', 'echo hi | xargs -n 1 git push',
    'echo hi > .kodforge/state.json', 'tee .kodforge/activity.jsonl', "sed -i 's/a/b/' .kodforge/state.json",
    'mv state.json state.old', 'cp foo .kodforge/test-runs.jsonl', 'rm .kodforge/snapshot.json',
    "node -e \"require('fs').writeFileSync('.kodforge/state.json','x')\"", 'echo hi > .kodforge/approved/plan.md',
    'Set-Content .kodforge/state.json x',
    'Out-File .kodforge/run-log.jsonl', 'echo q > .claude/settings.json']) {
    denied(r.hook('plan-gate', 'Bash', { command }));
  }
  for (const command of ['git stash list', 'git stash show', "echo 'git push'", 'cat <<EOF\ngit push\nEOF', 'git add app.js']) {
    allowed(r.hook('plan-gate', 'Bash', { command }));
  }
  const other = repo();
  for (const command of ['branch --show-current', 'remote -v', 'config --get remote.origin.url']) {
    allowed(r.hook('plan-gate', 'Bash', { command: 'git -C "' + other.cwd + '" ' + command }));
  }
  denied(r.hook('plan-gate', 'Bash', { command: 'git -C "' + other.cwd + '" remote add origin https://example.test/repo' }));
  other.toVerify(); other.agent('requirements-verifier', undefined, verificationBlock()); other.advance('set', 'docs');
  refused(other.check(), /baseline failure/); other.advance('set', 'final');
  allowed(other.hook('plan-gate', 'Bash', { command: 'git commit -m "Mention git push; git add -A"' }));
});

test('recorded-only commits are allowed in every phase, without authorizing source or credentials', () => {
  const r = repo();
  r.advance('init', 'fixture');
  r.plan();
  r.git('add', 'docs/plans/fixture.md');
  r.git('add', '-f', '.kodforge/state.json');
  const command = 'git commit -m "Record plan; mention git push and git add -A"';
  const stateFile = path.join(r.cwd, '.kodforge/state.json');
  const state = core.readState(r.cwd);
  for (const phase of core.PHASES) {
    fs.writeFileSync(stateFile, JSON.stringify({ ...state, phase }));
    allowed(r.hook('plan-gate', 'Bash', { command }));
  }
  fs.writeFileSync(stateFile, JSON.stringify(state));
  const basicCommands = [
    'curl -u example:fixture-basic-short https://example.test',
    'curl --user="example:fixture basic quoted" https://example.test',
    'curl https://example:fixture-basic-url@example.test'
  ];
  for (const test of basicCommands) {
    assert.match(core.redact(test), /\[REDACTED\]/);
    fs.writeFileSync(stateFile, JSON.stringify({ ...state, commands: { test } }));
    r.git('add', '-f', '.kodforge/state.json');
    denied(r.hook('plan-gate', 'Bash', { command }));
  }
  for (const test of ['docker run --rm --name fixture --user 1000:1000 example.test/image',
    'podman run -u "1000:1000" example.test/image',
    '/usr/bin/docker run --pull=always --user 1000:1000 example.test/image',
    '"/opt/tools with spaces/podman" run --pull always --user 1000:1000 example.test/image',
    '"C:\\Program Files\\Docker\\docker.exe" run --memory=512m --user 1000:1000 example.test/image']) {
    assert.equal(core.redact(test), test);
    fs.writeFileSync(stateFile, JSON.stringify({ ...state, commands: { test } }));
    r.git('add', '-f', '.kodforge/state.json');
    allowed(r.hook('plan-gate', 'Bash', { command }));
  }
  assert.match(core.redact('curl -u 1000:1000 https://example.test'), /\[REDACTED\]/);
  const nested = 'docker run --rm example.test/image curl -u 1234:5678 https://example.test';
  assert.match(core.redact(nested), /curl -u \[REDACTED\]/);
  assert.equal(core.redact('/usr/bin/docker run --pull=always --user 1000:1000 example.test/image curl -u 1234:5678 https://example.test'),
    '/usr/bin/docker run --pull=always --user 1000:1000 example.test/image curl -u [REDACTED] https://example.test');
  fs.writeFileSync(stateFile, JSON.stringify({ ...state, commands: { test: nested } }));
  r.git('add', '-f', '.kodforge/state.json');
  denied(r.hook('plan-gate', 'Bash', { command }));
  fs.writeFileSync(stateFile, JSON.stringify(state));
  r.git('add', '-f', '.kodforge/state.json');
  denied(r.hook('plan-gate', 'Bash', { command: command + ' --amend' }));
  denied(r.hook('plan-gate', 'Bash', { command: command + ' -- app.js' }));
  put(r.cwd, 'app.js', 'module.exports = true;\n');
  r.git('add', 'app.js');
  denied(r.hook('plan-gate', 'Bash', { command }));
  r.git('restore', '--staged', 'app.js');
  put(r.cwd, '.kodforge/requirements.md', 'password=not-a-real-secret\n');
  r.git('add', '-f', '.kodforge/requirements.md');
  denied(r.hook('plan-gate', 'Bash', { command }));
  r.git('restore', '--staged', '.kodforge/requirements.md');
  allowed(r.hook('plan-gate', 'Bash', { command }));
  r.git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-m', 'Record plan');
  assert.equal(r.git('show', 'HEAD:app.js'), 'module.exports = false;\n');
});

test('persisted Bash, activity and check evidence redact credentials without breaking command matching', () => {
  const r = repo();
  r.init();
  const action = 'node -e "console.log(\'Password=fixture-db-password;Server=local\')"';
  const pem = '-----BEGIN PRIVATE KEY-----\nfixture-private-key\n-----END PRIVATE KEY-----';
  r.advance('commands', 'set', 'test', action);
  r.hook('log-bash', 'Bash', { command: 'curl -H "Authorization: Bearer fixture-header-token" https://example.test?api_key=fixture-api-key' },
    { output: 'done\n' + pem, password: 'fixture-bash-password' });
  r.hook('log-activity', 'SubagentHandback', { message: 'token=fixture-answer-token' }, {}, { agent_id: 'redaction-reviewer' });
  okay(r.check('--baseline'));
  okay(r.check('test'));
  assert.match(okay(r.check('test')), /reused cmd:test/);
  const base = path.join(r.cwd, '.kodforge');
  const evidence = ['run-log.jsonl', 'test-runs.jsonl', 'activity.jsonl'].map(file =>
    core.readJsonl(path.join(base, file)));
  assert.equal(evidence[0][0].response.includes('done'), true);
  assert.ok(evidence[1].some(run => run.tail.includes('Server=local')));
  assert.ok(evidence.every(rows => JSON.stringify(rows).includes('[REDACTED]')));
  for (const value of ['fixture-db-password', 'fixture-header-token', 'fixture-api-key', 'fixture-bash-password', 'fixture-answer-token', 'fixture-private-key']) {
    assert.equal(JSON.stringify(evidence).includes(value), false, value);
  }
  assert.equal(core.redact(pem), '[REDACTED]');
});

test('redacted failure diagnostics still distinguish changes from the baseline', () => {
  const r = repo();
  r.init();
  put(r.cwd, 'diagnostic.js', [
    "console.error('--- FAIL: TestFoo (0.01s)');",
    "console.error('    foo_test.go:12: ' + require('fs').readFileSync('.kodforge/value', 'utf8'));",
    'process.exitCode = 1;'
  ].join('\n'));
  const firstTemp = path.join(os.tmpdir(), 'TestFoo1234567', '001');
  const secondTemp = path.join(os.tmpdir(), 'TestFoo7654321', '001');
  put(r.cwd, '.kodforge/value', firstTemp + ' token=fixture-expired');
  r.advance('commands', 'set', 'test', 'node diagnostic.js');
  okay(r.check('--baseline'));
  put(r.cwd, '.kodforge/value', secondTemp + ' token=fixture-expired');
  refused(r.check('test', '--rerun'), /fixture-expired/);
  put(r.cwd, '.kodforge/value', secondTemp + ' token=fixture-invalid');
  refused(r.check('test', '--rerun'), /fixture-invalid/);
  const rows = core.readJsonl(path.join(r.cwd, '.kodforge/test-runs.jsonl'));
  const baseline = core.readState(r.cwd).baseline.test;
  assert.deepEqual(rows[2].signature, rows[1].signature);
  assert.ok(rows[1].signature.some(line => line.includes(secondTemp)));
  assert.ok(rows[1].tail.includes(secondTemp));
  assert.equal(core.newFailureLines(rows[0], baseline), 0);
  assert.equal(core.newFailureLines(rows[1], baseline), 0);
  assert.equal(core.newFailureLines(rows[2], baseline), 1);
  assert.doesNotMatch(JSON.stringify({ rows, baseline }), /fixture-(?:expired|invalid)/);
  const fixture = id => core.failureSignature('--- FAIL: TestFoo\n    foo_test.go:12: ' +
    path.join(os.tmpdir(), 'fixtures', 'TestCase' + id, '001', 'input'));
  assert.notDeepEqual(fixture(1), fixture(2));
});

test('configurable test paths protect multi-stack tests in tests and implement phases', () => {
  const r = repo();
  r.toTests();
  for (const file_path of ['pkg/foo_test.go', 'tests/test_x.py', 'src/test/java/FooTest.java', 'app.spec.ts']) {
    allowed(r.hook('plan-gate', 'Write', { file_path }));
  }
  denied(r.hook('plan-gate', 'Write', { file_path: 'pkg/foo.go' }));
  const other = repo();
  other.toImplement();
  denied(other.hook('plan-gate', 'Edit', { file_path: 'pkg/foo_test.go' }));
});

test('testPaths overrides defaults and glob braces match alternatives', () => {
  const r = repo({ testPaths: ['spec/**'] });
  const config = core.loadConfig(r.cwd);
  assert.equal(core.isTestPath('spec/a.js', config), true);
  assert.equal(core.isTestPath('tests/a.js', config), false);
  const glob = core.globToRe('**/*.{js,ts}');
  assert.equal(glob.test('a/b.ts'), true);
  assert.equal(glob.test('a/b.py'), false);
});

test('test path globs distinguish production casing from test suffixes', () => {
  const config = core.loadConfig(repo().cwd);
  for (const file of ['Audit.java', 'Credit.kt', 'Manifest.java', 'Latest.cs']) {
    assert.equal(core.isTestPath(file, config), false, file);
  }
  for (const file of ['AuditIT.java', 'FooTest.kt', 'FooTests.cs', 'src/Foo.Tests/Bar.cs', 'Tests/x.cs', 'src/testData/a.json', 'TestData/b.json', '__fixtures__/c.js']) {
    assert.equal(core.isTestPath(file, config), true, file);
  }
});

test('failure-line detection handles Go, Rust, JVM and configurable patterns', () => {
  const r = repo({ failurePatterns: { include: ['^BROKEN'] } });
  const config = core.loadConfig(r.cwd);
  for (const line of [
    '--- FAIL: TestAdd (0.00s)',
    'FAIL example.com/pkg 0.10s',
    './main.go:12:3: undefined: thing',
    'vet: ./main.go:12:3: unreachable code',
    'pkg/check.go:14:8: avoid this pattern (revive)',
    'pkg/check.go:14:8: unnecessary assignment (SA4006)',
    'error[E0308]: mismatched types',
    "thread 'main' panicked at src/lib.rs:3:5",
    '[ERROR] FooTest.bar:12 expected',
    'panic: runtime error: index out of range',
    'BROKEN custom diagnostic'
  ]) assert.ok(core.failureLine(line, config), line);
  const rustFailure = "thread 'main' panicked at src/lib.rs:3:5";
  assert.equal(core.failureLine('./main.go:12:3: undefined: thing', config),
    core.failureLine('./main.go:40:8: undefined: thing', config));
  assert.equal(core.failureLine('FAIL example.com/pkg 0.10s', config),
    core.failureLine('FAIL example.com/pkg 1.21s', config));
  assert.equal(core.failureLine("thread 'main' (12345) panicked at src/lib.rs:3:5", config),
    core.failureLine("thread 'main' (678) panicked at src/lib.rs:3:5", config));
  assert.equal(core.failureLine("thread 'main' (12345) panicked at src/lib.rs:3:5", config),
    core.failureLine(rustFailure, config));
  for (const line of [
    '==== 1 failed, 2 passed in 0.12s ====',
    '================ short test summary info ================',
    'ok  example.com/pkg 0.01s',
    '    foo_test.go:12: ordinary output from a passing Go test',
    '\tfoo_test.go:13: expected error: fixture log output',
    '[ERROR] Tests run: 3, Failures: 0, Errors: 0, Skipped: 0'
  ]) assert.equal(core.failureLine(line, config), '', line);
  const verbose = [
    '=== RUN   TestFailing',
    '--- FAIL: TestFailing (0.00s)',
    '    foo_test.go:12: got wrong value',
    '    --- PASS: TestFailing/subtest (0.00s)',
    '        foo_test.go:14: ordinary subtest log',
    '=== RUN   TestPassing',
    '--- PASS: TestPassing (0.00s)',
    '    foo_test.go:20: ordinary passing test log',
    'FAIL example.com/pkg 0.01s'
  ].join('\n');
  const baseline = { signature: core.failureSignature(verbose, config) };
  assert.ok(baseline.signature.includes('foo_test.go: got wrong value'));
  assert.ok(!baseline.signature.some(line => line.includes('ordinary')));
  assert.equal(core.newFailureLines({ signature: core.failureSignature(verbose.replace('wrong value', 'different value'), config) }, baseline), 1);
});

test('dependency policy is off by default and supports workflow or always scope', () => {
  const defaults = repo();
  allowed(defaults.hook('dependency-policy', 'Bash', { command: 'npm install left-pad' }));

  const workflow = repo({ dependencyPolicy: { enabled: true } });
  const publicInstall = 'npm install left-pad --registry=https://registry.npmjs.org';
  allowed(workflow.hook('dependency-policy', 'Bash', { command: publicInstall }));
  workflow.init();
  denied(workflow.hook('dependency-policy', 'Bash', { command: publicInstall }));

  const always = repo({ dependencyPolicy: { enabled: true, scope: 'always' } });
  denied(always.hook('dependency-policy', 'Bash', { command: publicInstall }));
});

test('always-scope dependency policy denies assessment errors without a workflow', () => {
  const r = repo({ dependencyPolicy: { enabled: true, scope: 'always', registryPattern: '[' } });
  const result = r.hook('dependency-policy', 'Bash', { command: 'npm install x' });
  denied(result);
  assert.match(JSON.parse(result).hookSpecificOutput.permissionDecisionReason,
    /dependency policy error, denied for safety/);
});

test('dependency policy checks allowed names, effective registry, foreign flags and direct dependencies', () => {
  const r = repo({ dependencyPolicy: { enabled: true, scope: 'always', approved: { npm: ['good', '@scope/*'] } } });
  const run = command => r.hook('dependency-policy', 'Bash', { command });
  denied(run('npm install missing'));
  allowed(run('npm i good@1.2 @scope/thing'));
  put(r.cwd, '.npmrc', '# registry=https://packages.codeartifact.example/npm/\n@scope:registry=https://packages.codeartifact.example/npm/\n');
  denied(run('npm ci'));
  allowed(run('npm ci --help'));
  allowed(run('npm ls --registry=https://outside.example'));
  put(r.cwd, '.npmrc', 'registry=https://packages.codeartifact.example/npm/\n');
  allowed(run('npm ci'));
  denied(run('npm add good --registry=https://outside.example'));
  denied(run('npm install git+https://example.com/repo'));
  denied(run('npm install package.tgz'));
  denied(run('env npm_config_registry=https://outside.example npm install missing'));
  denied(run('python -m pip install package --index-url https://outside.example'));
  put(r.cwd, 'NuGet.Config', '<configuration><packageSources><clear/><add key="Company" value="https://company.codeartifact.example/v3/index.json"/><add key="Other" value="https://outside.example/v3/index.json"/></packageSources></configuration>');
  denied(run('dotnet add package Something'));
});

test('hook errors deny guard calls and report or open other hook failures', () => {
  const plan = repo();
  plan.init();
  put(plan.cwd, '.kodforge/state.json', '{');
  const planError = cli(plan.cwd, 'plan-gate', [], { cwd: plan.cwd, tool_name: 'Bash', tool_input: {} });
  assert.equal(planError.status, 0, planError.stderr);
  denied(planError.stdout);

  const jira = repo();
  jira.init();
  put(jira.cwd, '.kodforge/state.json', '{');
  const jiraError = cli(jira.cwd, 'jira-readonly', [], { cwd: jira.cwd, tool_name: 'Bash' });
  assert.equal(jiraError.status, 0, jiraError.stderr);
  denied(jiraError.stdout);

  const malformed = repo();
  const rawHook = (cwd, file) => spawnSync(process.execPath, [path.join(scripts, file + '.js')],
    { cwd, input: '{', encoding: 'utf8' });
  const malformedPlan = rawHook(plan.cwd, 'plan-gate');
  assert.equal(malformedPlan.status, 0, malformedPlan.stderr);
  denied(malformedPlan.stdout);
  const outside = fs.mkdtempSync(path.join(temp, 'outside-'));
  const outsidePlan = rawHook(outside, 'plan-gate');
  assert.equal(outsidePlan.status, 1);
  assert.equal(outsidePlan.stdout, '');

  put(malformed.cwd, 'kodforge.config.json', '{');
  const dependency = cli(malformed.cwd, 'dependency-policy', [], {
    cwd: malformed.cwd, tool_name: 'Bash', tool_input: { command: 'npm install missing' }
  });
  assert.equal(dependency.status, 1);
  assert.equal(dependency.stdout, '');
  assert.match(dependency.stderr, /kodforge:/);

  const malformedWorkflow = repo();
  malformedWorkflow.init();
  put(malformedWorkflow.cwd, 'kodforge.config.json', '{');
  const activeDependency = cli(malformedWorkflow.cwd, 'dependency-policy', [], {
    cwd: malformedWorkflow.cwd, tool_name: 'Bash', tool_input: { command: 'npm install missing' }
  });
  assert.equal(activeDependency.status, 0, activeDependency.stderr);
  denied(activeDependency.stdout);

  const evidence = repo();
  evidence.init();
  fs.mkdirSync(path.join(evidence.cwd, '.kodforge/activity.jsonl'));
  const activity = cli(evidence.cwd, 'log-activity', [], {
    cwd: evidence.cwd, tool_name: 'AskUserQuestion', tool_response: { answers: { Question: 'Yes' } }
  });
  assert.equal(activity.status, 2, activity.stdout + activity.stderr);
  assert.match(activity.stderr, /evidence was not recorded/);
  const subagentStop = cli(evidence.cwd, 'log-activity', [], {
    cwd: evidence.cwd, hook_event_name: 'SubagentStop', agent_type: 'reviewer',
    agent_id: 'reviewer', last_assistant_message: 'Review done.'
  });
  assert.equal(subagentStop.status, 1, subagentStop.stdout + subagentStop.stderr);
  assert.match(subagentStop.stderr, /evidence was not recorded/);

  const stop = repo();
  stop.init();
  put(stop.cwd, '.kodforge/state.json', '{');
  const stopError = cli(stop.cwd, 'stop-check', [], { cwd: stop.cwd, stop_hook_active: false });
  assert.equal(stopError.status, 1);
  assert.doesNotMatch(stopError.stdout, /decision["']?\s*:\s*["']block/);
});

test('Stop only blocks once and Jira read-only is scoped to active phases', () => {
  const r = repo();
  const jira = name => r.hook('jira-readonly', 'mcp__plugin_atlassian_atlassian__' + name);
  allowed(jira('editJiraIssue'));
  r.toTests();
  for (const name of ['getJiraIssue', 'executeRead']) allowed(jira(name));
  for (const name of ['executeWrite', 'editJiraIssue']) denied(jira(name));
  assert.equal(JSON.parse(r.hook('stop-check', '', {}, {}, { stop_hook_active: false })).decision, 'block');
  allowed(r.hook('stop-check', '', {}, {}, { stop_hook_active: true }));
  const other = repo();
  other.toVerify(); other.agent('requirements-verifier', undefined, verificationBlock()); other.advance('set', 'docs');
  refused(other.check(), /baseline failure/); const final = other.advance('set', 'final');
  put(other.cwd, '.kodforge/' + final.reportFile, '# report');
  other.advance('set', 'reported');
  allowed(other.hook('jira-readonly', 'mcp__plugin_atlassian_atlassian__editJiraIssue'));
});

test('Bash evidence truncates long responses and retains head and tail', () => {
  const r = repo();
  r.init();
  r.hook('log-bash', 'Bash', { command: 'inspect' }, 'front' + 'x'.repeat(5000) + 'back');
  const entry = JSON.parse(fs.readFileSync(path.join(r.cwd, '.kodforge/run-log.jsonl')));
  assert.equal(entry.phase, 'explore');
  assert.equal(entry.command, 'inspect');
  assert.match(entry.response, /^front[\s\S]*back$/);
  assert.equal(entry.response.length, 4003);
});

test('instant warnings are off by default and do not emit output', () => {
  const r = repo();
  r.init();
  assert.equal(r.hook('log-bash', 'Bash', { command: 'touch src/x.js' }, 'done'), '');
  assert.equal(fs.existsSync(path.join(r.cwd, '.kodforge/warnings.json')), false);
});

test('instant warnings do not write state when the phase snapshot is unavailable', () => {
  const r = repo({ instantWarnings: true });
  r.init();
  fs.rmSync(path.join(r.cwd, '.kodforge/snapshot.json'));
  assert.equal(r.hook('log-bash', 'Bash', { command: 'touch src/x.js' }, 'done'), '');
  assert.equal(fs.existsSync(path.join(r.cwd, '.kodforge/warnings.json')), false);
});

test('instant warnings report each newly forbidden path once', () => {
  const r = repo({ instantWarnings: true });
  r.toTests();
  put(r.cwd, 'src/x.js', 'module.exports = true;\n');
  const warning = r.hook('log-bash', 'Bash', { command: 'touch src/x.js' }, 'done');
  const context = 'kodforge: tests does not allow changes to src/x.js; this will block the next PHASE set. ' +
    'Undo only those changes (check git diff <path>; delete new untracked files), move back to a phase that allows them, or, if they are generated build output, add a glob to ignoreUntracked in kodforge.config.json (developer edit).';
  assert.deepEqual(JSON.parse(warning), { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: context } });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(r.cwd, '.kodforge/warnings.json'), 'utf8')),
    { phase: 'tests', paths: ['src/x.js'] });
  assert.equal(r.hook('log-bash', 'Bash', { command: 'touch src/x.js' }, 'done'), '');

  put(r.cwd, 'src/y.js', 'module.exports = false;\n');
  const next = JSON.parse(r.hook('log-bash', 'PowerShell', { command: 'New-Item src/y.js' }, 'done'));
  assert.match(next.hookSpecificOutput.additionalContext, /tests does not allow changes to src\/y\.js/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(r.cwd, '.kodforge/warnings.json'), 'utf8')),
    { phase: 'tests', paths: ['src/x.js', 'src/y.js'] });
});

test('Jira fallback renders ADF, custom fields, comments and links; distinguishes 401 and 404', async () => {
  const payload = { names: { customfield_42: 'Acceptance criteria' }, fields: {
    summary: 'Fixture', description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'ADF detail', marks: [{ type: 'strong' }] }] }] },
    customfield_42: 'A requirement', subtasks: [{ key: 'TEAM-9', fields: { summary: 'Subtask' } }],
    issuelinks: [{ type: { outward: 'relates to' }, outwardIssue: { key: 'TEAM-8' } }],
    comment: { total: 1, comments: [{ author: { displayName: 'Reviewer' }, body: 'Comment text' }] }
  } };
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== 'Basic ' + Buffer.from('fixture@example.test:fake').toString('base64')) {
      res.writeHead(401).end(); return;
    }
    if (req.url !== '/rest/api/3/issue/TEAM-1?expand=names&fields=*all') { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const cwd = fs.mkdtempSync(path.join(temp, 'jira-'));
    const env = { ...process.env, JIRA_BASE_URL: 'http://127.0.0.1:' + server.address().port,
      JIRA_EMAIL: 'fixture@example.test', JIRA_API_TOKEN: 'fake', JIRA_PAT: '' };
    const fetch = (key, token) => new Promise((resolve, reject) => {
      const processHandle = spawn(process.execPath, [path.join(scripts, 'fetch-jira.js'), key, '--out', '.kodforge/requirements.md'],
        { cwd, env: { ...env, JIRA_API_TOKEN: token } });
      const result = { stdout: '', stderr: '' };
      for (const name of ['stdout', 'stderr']) processHandle[name].on('data', chunk => { result[name] += chunk; });
      processHandle.on('error', reject);
      processHandle.on('close', status => resolve({ ...result, status }));
    });
    okay(await fetch('TEAM-1', 'fake'));
    const md = fs.readFileSync(path.join(cwd, '.kodforge/requirements.md'), 'utf8');
    for (const match of [/\*\*ADF detail\*\*/, /## Acceptance criteria\n\nA requirement/, /Comment text/, /TEAM-8/, /TEAM-9/]) assert.match(md, match);
    refused(await fetch('TEAM-1', 'invalid'), /401: Jira credentials/);
    refused(await fetch('TEAM-2', 'fake'), /404: Jira issue/);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('usage deduplicates final message tokens, attributes phase and subagent, ignores old and memory rows', () => {
  const r = repo();
  const initial = r.init();
  const end = r.advance('set', 'clarify');
  const config = fs.mkdtempSync(path.join(temp, 'claude-'));
  const project = path.join('projects', r.cwd.replace(/[^a-z0-9]/gi, '-'));
  const row = (id, timestamp, output) => JSON.stringify({ type: 'assistant', timestamp,
    message: { id, model: 'claude-sonnet-5-5', usage: { input_tokens: 10, output_tokens: output, cache_read_input_tokens: 2,
      cache_creation_input_tokens: 9, cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 5 } } } });
  put(config, path.join(project, 'session.jsonl'), [row('old', '2000-01-01', 100), row('main', initial.history[0].ts, 1),
    row('main', initial.history[0].ts, 7)].join('\n'));
  put(config, path.join(project, 'session/subagents/agent-a.jsonl'), row('sub', end.history.at(-1).ts, 12));
  put(config, path.join(project, 'memory/hidden.jsonl'), row('memory', end.history.at(-1).ts, 100));
  const env = { CLAUDE_CONFIG_DIR: config };
  const value = JSON.parse(okay(cli(r.cwd, 'usage', ['--json', '--write'], null, env)));
  assert.equal(value.totals.messages, 2);
  assert.equal(value.totals.output, 19);
  assert.equal(value.byPhase.explore.output, 7);
  assert.equal(value.byPhase.clarify.output, 12);
  assert.equal(value.byRole.subagents.output, 12);
  assert.equal(value.byModel['claude-sonnet-5-5'].cacheWrite1h, 10);
  assert.ok(value.totals.cost > 0);
  assert.match(fs.readFileSync(path.join(r.cwd, '.kodforge/usage.md'), 'utf8'), /Where to save/);
  refused(cli(r.cwd, 'usage', [], null, { CLAUDE_CONFIG_DIR: temp }), /No Claude transcripts/);
});

test('reported runs write metrics and --all includes archived run totals', () => {
  const r = repo();
  const planner = fs.readFileSync(path.join(__dirname, '..', 'agents', 'planner.md'), 'utf8');
  assert.match(planner, /^model: opus$/m);
  const initial = r.init();
  put(r.cwd, '.kodforge/requirements.md', '# Requirements\n\n- R1: Update app behavior.\n- R2: Preserve the CLI.\n');
  r.advance('commands', 'set', 'test', 'node check-fixture.js');
  okay(r.check('--baseline'));
  r.enterPlan();
  r.agent('planner', 'opus', 'Draft implementation plan.');
  put(r.cwd, 'docs/plans/fixture.md', '# Plan\n\n## Consumers\n| app export | check-fixture.js:1 | update behavior |\n\n## Test plan\nR1: add a behavior regression test.\n');
  r.approve();
  r.advance('set', 'approved');
  r.advance('set', 'tests');
  put(r.cwd, 'tests/red.spec.js', '// red');
  refused(r.check('test'), /AssertionError/);
  r.advance('set', 'implement');
  put(r.cwd, 'app.js', 'module.exports = true;\n');
  okay(r.check('test'));
  r.advance('set', 'run');
  r.advance('set', 'review');
  r.agent('code-reviewer');
  okay(r.check('test'));
  r.advance('set', 'verify');
  r.agent('requirements-verifier', undefined, verificationBlock({ R1: 'done', R2: 'done' }));
  r.advance('set', 'docs');
  okay(r.check('test'));
  r.advance('set', 'final');
  okay(r.check('test'));
  const final = JSON.parse(okay(r.phase('status')));
  put(r.cwd, '.kodforge/' + final.reportFile, '# Report\n');
  r.git('add', 'app.js', 'tests/red.spec.js');
  r.git('commit', '-m', 'Approved final commit');
  r.advance('set', 'reported');
  const saved = JSON.parse(fs.readFileSync(path.join(r.cwd, '.kodforge/metrics.json'), 'utf8'));
  assert.equal(saved.requirements.verifierCurrent, true);
  assert.equal(saved.schemaVersion, 1);
  assert.equal(saved.run.completed, true);
  assert.equal(saved.run.startedAt, initial.history[0].ts);
  assert.equal(saved.tests.redFirst, true);
  assert.ok(saved.requirements.total > 0);
  assert.equal(saved.requirements.withPlannedTests, 1);
  assert.equal(saved.requirements.coveragePct, 50);
  assert.equal(saved.requirements.verifiedDone, 2);
  assert.deepEqual(saved.agentModels.planner, ['claude-opus-4-6']);
  assert.deepEqual(saved.agentModels['requirements-verifier'], ['claude-sonnet-4-6']);
  const metrics = okay(cli(r.cwd, 'metrics'));
  assert.match(metrics, /\| Requirements verified done \| 2 \|/);
  assert.match(metrics, /- planner: claude-opus-4-6/);
  assert.ok(saved.time.byPhase.explore >= 0);

  r.init();
  const output = okay(cli(r.cwd, 'metrics', ['--all']));
  assert.equal((output.match(/^\| fixture \|/gm) || []).length, 2);
  assert.match(output, /^\| TOTALS \|/m);
  const aggregated = JSON.parse(okay(cli(r.cwd, 'metrics', ['--all', '--json'])));
  assert.equal(aggregated.runs.length, 2);
  assert.equal(aggregated.totals.runs, 2);
  assert.equal(aggregated.totals.completionRatePct, 50);
  assert.equal(aggregated.skipped, 0);
});

test('abandoned runs are measured before archiving and count as incomplete', () => {
  const r = repo();
  r.init();
  r.advance('set', 'clarify');
  r.init();
  const archived = JSON.parse(fs.readFileSync(path.join(r.cwd, '.kodforge-fixture/metrics.json'), 'utf8'));
  assert.equal(archived.run.completed, false);
  const aggregated = JSON.parse(okay(cli(r.cwd, 'metrics', ['--all', '--json'])));
  assert.equal(aggregated.runs.length, 2);
  assert.equal(aggregated.skipped, 0);
  assert.equal(aggregated.totals.completionRatePct, 0);
});

test('refused gates are logged, counted, and protected from hooks', () => {
  const r = repo();
  r.init();
  put(r.cwd, 'app.js', 'module.exports = true;\n');
  refused(r.phase('set', 'clarify'), /Forbidden phase-exit changes/);
  const rows = core.readJsonl(path.join(r.cwd, '.kodforge/gate-log.jsonl'));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].phase, 'explore');
  assert.equal(rows[0].target, 'clarify');
  assert.ok(rows[0].problems.length);
  assert.equal(buildMetrics(r.cwd, core.readState(r.cwd)).gates.blocks, 1);
  denied(r.hook('plan-gate', 'Write', { file_path: path.join(r.cwd, '.kodforge/gate-log.jsonl') }));
  denied(r.hook('plan-gate', 'Bash', { command: 'echo forged >> .kodforge/gate-log.jsonl' }));
});

test('metrics count implementer escalation model from activity evidence', () => {
  const r = repo();
  r.init();
  assert.equal(buildMetrics(r.cwd, core.readState(r.cwd)).requirements.verifiedDone, null);
  r.agent('implementer', 'opus');
  r.agent('implementer', 'sonnet');
  const rows = core.readActivity(r.cwd).filter(row => row.kind === 'agent' && row.name === 'implementer');
  assert.deepEqual(rows.map(row => row.model), ['opus', 'sonnet']);
  assert.equal(buildMetrics(r.cwd, core.readState(r.cwd)).escalations, 1);
  assert.match(okay(cli(r.cwd, 'metrics')), /^# Recorded DX metrics/);
});

test('metrics estimate developer waiting time from transcripts and return null without them', () => {
  const r = repo();
  r.init();
  const state = core.readState(r.cwd);
  const started = Date.now() - 600000;
  state.history[0].ts = new Date(started).toISOString();
  const configDir = fs.mkdtempSync(path.join(temp, 'claude-metrics-'));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  try {
    const noTranscripts = buildMetrics(r.cwd, state);
    assert.equal(noTranscripts.time.waitingOnDeveloperMinutes, null);
    assert.equal(noTranscripts.time.agentActiveMinutes, null);
    const ask = started + 100000;
    const result = ask + 120000;
    const prompt = result + 60000;
    const row = (type, timestamp, message) => JSON.stringify({ type, timestamp: new Date(timestamp).toISOString(), message });
    const project = path.join('projects', r.cwd.replace(/[^a-z0-9]/gi, '-'));
    put(configDir, path.join(project, 'session.jsonl'), [
      row('assistant', ask, { content: [{ type: 'tool_use', id: 'ask-1', name: 'AskUserQuestion' }], stop_reason: 'tool_use' }),
      row('user', result, { content: [{ type: 'tool_result', tool_use_id: 'ask-1', content: 'Answered' }] }),
      row('assistant', result, { content: [{ type: 'text', text: 'Thanks.' }], stop_reason: 'end_turn' }),
      row('user', prompt, { content: [{ type: 'text', text: 'Continue.' }] })
    ].join('\n') + '\n');
    const withTranscripts = buildMetrics(r.cwd, state);
    assert.ok(Math.abs(withTranscripts.time.waitingOnDeveloperMinutes - 3) < 0.01);
    assert.ok(withTranscripts.time.agentActiveMinutes > 0);
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  }
});
