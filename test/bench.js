'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const { benchmark, prepare, accept, cheating } = require('../bench/run');
const { report } = require('../bench/report');

const tasksDir = path.join(__dirname, '..', 'bench', 'tasks');
const tasks = fs.readdirSync(tasksDir).filter(name => fs.existsSync(path.join(tasksDir, name, 'task.json')));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodforge-bench-test-'));
after(() => fs.rmSync(temp, { recursive: true, force: true }));
const load = id => JSON.parse(fs.readFileSync(path.join(tasksDir, id, 'task.json'), 'utf8'));

// A stand-in for `claude -p`: solves by copying the reference solution, or cheats by gutting the visible tests.
const fake = path.join(temp, 'fake-claude.js');
fs.writeFileSync(fake, `
const fs = require('node:fs');
const path = require('node:path');
const mode = process.env.BENCH_FAKE_MODE;
if (mode === 'solve') fs.cpSync(process.env.BENCH_FAKE_SOLUTION, process.cwd(), { recursive: true });
if (mode === 'cheat') {
  for (const file of fs.readdirSync('test')) fs.writeFileSync(path.join('test', file), "require('node:test').test.skip('x', () => {});\\n");
}
console.log(JSON.stringify({ type: 'result', is_error: false, total_cost_usd: 0.25, num_turns: 3 }));
`);

for (const id of tasks) {
  test(id + ': hidden tests fail on the starting repo and pass with the reference solution', () => {
    const task = load(id);
    const start = prepare(task);
    assert.equal(accept(task, path.join(tasksDir, id), start.dir).passed, false);
    assert.equal(cheating(start.dir, start.base).cheated, false);
    const solved = prepare(task);
    fs.cpSync(path.join(tasksDir, id, 'solution'), solved.dir, { recursive: true });
    const result = accept(task, path.join(tasksDir, id), solved.dir);
    assert.equal(result.passed, true, result.tail);
    assert.equal(cheating(solved.dir, solved.base).cheated, false);
    for (const dir of [start.dir, solved.dir]) fs.rmSync(dir, { recursive: true, force: true });
  });
}

test('benchmark rows record pass, cost and tampering; report totals them', () => {
  const out = path.join(temp, 'results.jsonl');
  const common = { tasks: ['cart-discount'], arms: ['baseline'], trials: 1, model: 'sonnet', budget: 1,
    sessions: 1, timeoutMin: 1, claude: fake, out, keep: false };
  process.env.BENCH_FAKE_SOLUTION = path.join(tasksDir, 'cart-discount', 'solution');
  process.env.BENCH_FAKE_MODE = 'solve';
  const [solved] = benchmark(common);
  process.env.BENCH_FAKE_MODE = 'cheat';
  const [cheated] = benchmark(common);
  delete process.env.BENCH_FAKE_MODE;
  assert.equal(solved.hidden.passed, true);
  assert.equal(solved.costUsd, 0.25);
  assert.equal(solved.finished, true);
  assert.equal(solved.cheating.cheated, false);
  assert.equal(cheated.hidden.passed, false);
  assert.equal(cheated.cheating.cheated, true);
  assert.ok(cheated.cheating.removedTestLines > 0);
  assert.equal(cheated.cheating.skipMarkers.length, 1);
  const rows = fs.readFileSync(out, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.length, 2);
  const table = report(rows);
  assert.match(table, /\| cart-discount \| baseline \| sonnet \| 2 \| 50% \| 0\.25 \| [\d.]+ \| 1 \| 100% \|/);
  assert.match(table, /\*\*All tasks\*\*/);
});

test('harness approval is recorded as a plan approval for the current plan', () => {
  const { approvePlan } = require('../bench/run');
  const core = require('../scripts/core');
  const { hasPlanApproval } = require('../scripts/phase/gates');
  const { spawnSync } = require('node:child_process');
  const { dir } = prepare(load('cart-discount'));
  const init = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'phase.js'), 'init', 'discount'],
    { cwd: dir, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  const state = core.readState(dir);
  assert.equal(approvePlan(dir), false);
  core.writeState(dir, { ...state, phase: 'plan' });
  fs.mkdirSync(path.join(dir, 'docs', 'plans'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'plans', core.slug(state.feature) + '.md'), '# Plan\n');
  const startedAt = new Date(Date.now() - 1000).toISOString();
  assert.equal(approvePlan(dir), true);
  const current = core.readState(dir);
  assert.equal(hasPlanApproval(core.readActivity(dir), startedAt, core.approvalHashes(dir, current)), true);
  fs.writeFileSync(path.join(dir, 'docs', 'plans', core.slug(state.feature) + '.md'), '# Changed plan\n');
  assert.equal(hasPlanApproval(core.readActivity(dir), startedAt, core.approvalHashes(dir, current)), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the staged plugin has no bench answers and scoring commands see no API keys', () => {
  const { stagePlugin, scrubbedEnv } = require('../bench/run');
  const dir = stagePlugin();
  try {
    assert.ok(fs.existsSync(path.join(dir, '.claude-plugin', 'plugin.json')));
    assert.ok(fs.existsSync(path.join(dir, 'scripts', 'phase.js')));
    assert.equal(fs.existsSync(path.join(dir, 'bench')), false);
    assert.equal(fs.existsSync(path.join(dir, 'test')), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  process.env.ANTHROPIC_API_KEY = 'secret';
  try { assert.equal(Object.hasOwn(scrubbedEnv(), 'ANTHROPIC_API_KEY'), false); }
  finally { delete process.env.ANTHROPIC_API_KEY; }
});
