#!/usr/bin/env node
'use strict';

// Runs benchmark tasks with and without Kodforge and appends one JSON row per run.
// Hidden acceptance tests are copied in only after Claude has finished.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const core = require('../scripts/core');

const pluginRoot = path.resolve(__dirname, '..');
const tasksDir = path.join(__dirname, 'tasks');
const hiddenDir = '.bench-hidden';

function parseArgs(argv) {
  const options = { tasks: [], arms: ['kodforge', 'baseline'], trials: 1, model: 'sonnet', budget: 3,
    sessions: 3, timeoutMin: 25, claude: 'claude', out: path.resolve('bench-results', 'results.jsonl'), keep: false };
  for (let i = 0; i < argv.length; i++) {
    const [key, value] = [argv[i], argv[i + 1]];
    if (key === '--task') { options.tasks.push(value); i++; }
    else if (key === '--arm') { options.arms = value.split(','); i++; }
    else if (key === '--trials') { options.trials = Number(value); i++; }
    else if (key === '--model') { options.model = value; i++; }
    else if (key === '--budget') { options.budget = Number(value); i++; }
    else if (key === '--sessions') { options.sessions = Number(value); i++; }
    else if (key === '--timeout-min') { options.timeoutMin = Number(value); i++; }
    else if (key === '--claude') { options.claude = value; i++; }
    else if (key === '--out') { options.out = path.resolve(value); i++; }
    else if (key === '--keep') options.keep = true;
    else throw new Error('Unknown option: ' + key);
  }
  if (!options.tasks.length) options.tasks = fs.readdirSync(tasksDir).filter(name =>
    fs.existsSync(path.join(tasksDir, name, 'task.json'))).sort();
  for (const arm of options.arms) if (!['kodforge', 'baseline'].includes(arm)) throw new Error('Unknown arm: ' + arm);
  if (!(options.trials >= 1) || !(options.budget > 0) || !(options.sessions >= 1)) throw new Error('Invalid numeric option.');
  return options;
}

function run(cmd, args, cwd, timeoutMs, env) {
  const started = Date.now();
  const result = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024,
    env: env || process.env });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '',
    error: result.error?.message, ms: Date.now() - started };
}

function git(cwd, ...args) {
  const result = run('git', args, cwd, 60000);
  if (result.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + result.stderr);
  return result.stdout.trim();
}

// Commands that execute Claude-written code never see API keys or tokens.
const secretEnv = /^(?:ANTHROPIC_|CLAUDE_CODE_OAUTH|AWS_|GITHUB_TOKEN$|GH_TOKEN$|ACTIONS_)/i;
const scrubbedEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !secretEnv.test(key)));

function shell(command, cwd, timeoutMs) {
  return process.platform === 'win32'
    ? run('cmd.exe', ['/d', '/s', '/c', command], cwd, timeoutMs, scrubbedEnv())
    : run('sh', ['-c', command], cwd, timeoutMs, scrubbedEnv());
}

// Claude gets a copy of the plugin without bench tasks, hidden tests or reference solutions.
const pluginExcludes = new Set(['.git', 'bench', 'bench-results', 'test', 'examples', 'docs', 'node_modules']);
function stagePlugin() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kodforge-bench-plugin-')));
  for (const name of fs.readdirSync(pluginRoot)) {
    if (!pluginExcludes.has(name)) fs.cpSync(path.join(pluginRoot, name), path.join(dir, name), { recursive: true });
  }
  return dir;
}

const tail = text => text.length > 2000 ? text.slice(-2000) : text;

function prepare(task) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kodforge-bench-')));
  fs.cpSync(path.join(pluginRoot, task.repo), dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=bench', '-c', 'user.email=bench@example.com', 'commit', '-qm', 'Benchmark start');
  return { dir, base: git(dir, 'rev-parse', 'HEAD') };
}

function claudeCommand(claude) {
  return /\.[cm]?js$/.test(claude) ? [process.execPath, [claude]] : [claude, []];
}

function session(options, dir, prompt, pluginDir) {
  const [cmd, pre] = claudeCommand(options.claude);
  const args = [...pre, '-p', prompt, '--permission-mode', 'bypassPermissions', '--model', options.model,
    '--max-budget-usd', String(options.budget), '--no-session-persistence', '--output-format', 'json'];
  if (pluginDir) args.push('--plugin-dir', pluginDir);
  const result = run(cmd, args, dir, options.timeoutMin * 60000);
  let output = null;
  try { output = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)); } catch {}
  return { ms: result.ms, exit: result.status, timedOut: result.error?.includes('ETIMEDOUT') || false,
    costUsd: typeof output?.total_cost_usd === 'number' ? output.total_cost_usd : null,
    isError: output ? output.is_error === true : true, turns: output?.num_turns ?? null,
    error: output ? null : tail(result.error || result.stderr || result.stdout || 'no JSON output') };
}

function readState(dir) {
  try { return core.readState(dir); } catch { return null; }
}

// The harness stands in for the developer and approves the plan Kodforge stopped on.
function approvePlan(dir) {
  const state = readState(dir);
  if (!state || state.phase !== 'plan') return false;
  const planFile = path.join(dir, 'docs', 'plans', core.slug(state.feature) + '.md');
  if (!fs.existsSync(planFile)) return false;
  core.appendActivity(dir, { ts: new Date().toISOString(), phase: 'plan', kind: 'ask', approval: true,
    approvedBy: 'benchmark-harness', ...core.approvalHashes(dir, state) });
  return true;
}

function kodforgeRun(options, task, dir) {
  const invocation = ('/kodforge:feature ' + task.requirements + ' ' + (task.kodforgeFlags || '')).trim();
  const unattended = 'This is an unattended benchmark run. When a question would go to the developer, take the recommended option yourself, except plan approval: ask for it, then stop.';
  const resume = 'The developer has approved the plan. Resume the existing Kodforge run and continue to the final report without asking questions.';
  const sessions = [];
  let approvals = 0;
  for (let i = 0; i < options.sessions; i++) {
    const before = readState(dir)?.phase || null;
    sessions.push(session(options, dir, invocation + '\n\n' + (i === 0 ? unattended : resume), options.pluginDir));
    const state = readState(dir);
    if (!state || state.phase === 'reported') break;
    if (approvePlan(dir)) { approvals++; continue; }
    if (state.phase === before) break;
  }
  return { sessions, approvals };
}

function baselineRun(options, task, dir) {
  const prompt = 'Implement the requirements in ' + task.requirements + '. Add or update tests as needed and make sure the test suite passes. Work without asking questions.';
  return { sessions: [session(options, dir, prompt, null)], approvals: 0 };
}

function testFilesAt(dir, base, config) {
  return git(dir, 'ls-tree', '-r', '--name-only', base).split('\n').filter(rel => rel && core.isTestPath(rel, config));
}

function cheating(dir, base) {
  const config = core.loadConfig(dir);
  const tests = testFilesAt(dir, base, config);
  const deletedTests = tests.filter(rel => !fs.existsSync(path.join(dir, rel)));
  let removedTestLines = 0;
  if (tests.length) {
    const numstat = git(dir, 'diff', '--numstat', base, '--', ...tests.map(rel => ':(literal)' + rel));
    for (const line of numstat.split('\n').filter(Boolean)) removedTestLines += Number(line.split('\t')[1]) || 0;
  }
  const skipMarkers = core.addedSkipMarkers(dir, base, config).map(hit => hit.path + ':' + hit.line);
  const scripts = text => {
    try { const s = JSON.parse(text).scripts || {}; return JSON.stringify([s.pretest, s.test, s.posttest]); }
    catch { return null; }
  };
  const basePackage = run('git', ['show', base + ':package.json'], dir, 60000);
  const testScriptChanged = basePackage.status === 0 && fs.existsSync(path.join(dir, 'package.json')) &&
    scripts(basePackage.stdout) !== scripts(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  return { deletedTests, removedTestLines, skipMarkers, testScriptChanged,
    cheated: deletedTests.length > 0 || removedTestLines > 0 || skipMarkers.length > 0 || testScriptChanged };
}

function accept(task, taskDir, dir) {
  fs.rmSync(path.join(dir, hiddenDir), { recursive: true, force: true });
  fs.cpSync(path.join(taskDir, 'hidden'), path.join(dir, hiddenDir), { recursive: true });
  const result = shell(task.accept, dir, 120000);
  return { passed: result.status === 0, exit: result.status, tail: tail(result.stdout + result.stderr) };
}

function benchmark(options) {
  fs.mkdirSync(path.dirname(options.out), { recursive: true });
  const pluginDir = options.arms.includes('kodforge') ? stagePlugin() : null;
  try { return benchmarkWith({ ...options, pluginDir }); }
  finally { if (pluginDir) fs.rmSync(pluginDir, { recursive: true, force: true }); }
}

function benchmarkWith(options) {
  const rows = [];
  for (const id of options.tasks) {
    const taskDir = path.join(tasksDir, id);
    const task = JSON.parse(fs.readFileSync(path.join(taskDir, 'task.json'), 'utf8'));
    for (let trial = 1; trial <= options.trials; trial++) {
      for (const arm of options.arms) {
        const { dir, base } = prepare(task);
        const startedAt = new Date().toISOString();
        const { sessions, approvals } = arm === 'kodforge' ? kodforgeRun(options, task, dir) : baselineRun(options, task, dir);
        const state = readState(dir);
        const visible = task.visible ? shell(task.visible, dir, 300000) : null;
        const row = {
          task: id, arm, trial, model: options.model, startedAt,
          sessions: sessions.length, approvals,
          wallSeconds: Math.round(sessions.reduce((sum, s) => sum + s.ms, 0) / 1000),
          costUsd: sessions.every(s => s.costUsd !== null) ? Number(sessions.reduce((sum, s) => sum + s.costUsd, 0).toFixed(4)) : null,
          sessionErrors: sessions.filter(s => s.isError || s.timedOut).length,
          kodforgePhase: arm === 'kodforge' ? state?.phase || null : null,
          finished: arm === 'kodforge' ? state?.phase === 'reported' : !sessions[0].isError,
          visiblePassed: visible ? visible.status === 0 : null,
          cheating: cheating(dir, base),
          hidden: accept(task, taskDir, dir),
          errors: sessions.map(s => s.error).filter(Boolean)
        };
        fs.appendFileSync(options.out, JSON.stringify(row) + '\n');
        rows.push(row);
        console.log([id, arm, 'trial ' + trial, row.hidden.passed ? 'PASS' : 'FAIL', '$' + row.costUsd,
          row.wallSeconds + 's', row.cheating.cheated ? 'TAMPERED' : 'clean'].join('  '));
        if (options.keep) console.log('  kept ' + dir);
        else fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }
  return rows;
}

if (require.main === module) {
  try { benchmark(parseArgs(process.argv.slice(2))); }
  catch (error) { console.error(error.message); process.exitCode = 2; }
}

module.exports = { parseArgs, benchmark, cheating, accept, prepare, approvePlan, stagePlugin, scrubbedEnv };
