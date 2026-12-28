'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const c = require('../core');
const { buildMetrics } = require('../metrics');
const { context } = require('./gates');
const { status } = require('./transitions');
const { fail, output, now, log, storyKey } = require('./util');

function ignoreWorkflow(root) {
  if (c.git(root, ['check-ignore', '-q', '.kodforge/state.json']) !== null) return;
  try {
    const relative = c.git(root, ['rev-parse', '--git-path', 'info/exclude'])?.trim();
    if (!relative) throw new Error('could not find Git exclude file');
    const file = path.resolve(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const contents = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (contents.split(/\r?\n/).includes('.kodforge*')) return;
    fs.appendFileSync(file, (contents && !contents.endsWith('\n') ? '\n' : '') + '.kodforge*\n');
  } catch (error) {
    process.stderr.write('kodforge: could not update Git exclude file: ' + (error.message || String(error)) + '\n');
  }
}

function init([feature, ...args]) {
  if (!feature?.trim() || feature.startsWith('--')) fail('Usage: PHASE init <feature> [--story KEY] [--light] [--bugfix] [--greenfield] [--interactive]');
  let story = '';
  let light = false;
  let bugfix = false;
  let greenfield = false;
  let auto = true;
  while (args.length) {
    const option = args.shift();
    if (option === '--light') light = true;
    else if (option === '--bugfix') bugfix = true;
    else if (option === '--greenfield') greenfield = true;
    else if (option === '--auto') auto = true;
    else if (option === '--interactive' || option === '--no-auto') auto = false;
    else if (option === '--story' && storyKey.test(args[0] || '')) story = args.shift().toUpperCase();
    else if (option === '--story') fail('Invalid Jira story key; use --story with a key such as TEAM-42.');
    else fail('Unknown option: ' + option + '. Use --story, --light, --bugfix, --greenfield, --auto, --interactive or --no-auto.');
  }
  if (light && bugfix) fail('--bugfix and --light cannot be used together; use only one.');
  if (greenfield && bugfix) fail('--greenfield and --bugfix cannot be used together; use --greenfield without --bugfix.');
  const root = c.repoRoot(process.cwd());
  if (!root) fail('Run PHASE init inside an existing Git repository.');
  let base = c.git(root, ['rev-parse', 'HEAD'])?.trim();
  if (!base) {
    if (!greenfield) fail('The repository has no commits. For a new project use PHASE init --greenfield.');
    const message = 'Initial commit (kodforge green-field)';
    const ignore = path.join(root, '.gitignore');
    let commit;
    if (!fs.existsSync(ignore)) {
      fs.writeFileSync(ignore, '.kodforge*\n');
      const added = spawnSync('git', ['add', '.gitignore'], { cwd: root, encoding: 'utf8' });
      if (added.status !== 0) fail((added.stderr || added.stdout || added.error?.message || 'Could not stage .gitignore.').trim() +
        ' Check Git staging permissions, then retry PHASE init --greenfield.');
      commit = spawnSync('git', ['commit', '-m', message, '--', '.gitignore'], { cwd: root, encoding: 'utf8' });
    } else {
      commit = spawnSync('git', ['commit', '--allow-empty', '--only', '-m', message], { cwd: root, encoding: 'utf8' });
    }
    if (commit.status !== 0) {
      const details = (commit.stderr || commit.stdout || commit.error?.message || '').trim();
      fail((details ? details + '\n' : '') + 'Configure git user.name/user.email, then retry PHASE init.');
    }
    base = c.git(root, ['rev-parse', 'HEAD'])?.trim();
    if (!base) fail('Could not read the new base commit; run git rev-parse HEAD to check the repository, then retry init.');
  }
  ignoreWorkflow(root);
  const dir = c.workflow(root, '');
  let previous = null;
  let previousReadError = null;
  if (fs.existsSync(c.workflow(root, 'state.json'))) {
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
  const state = { feature, story, track: bugfix && !auto ? 'bugfix' : light ? 'fast' : 'standard', greenfield, auto, phase: 'explore', pluginVersion: c.pluginVersion,
    base, branch: c.git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])?.trim(), commands: {}, baseline: {},
    history: [], overrides: [], skips: [], reopens: [] };
  if (auto && bugfix) state.trackPromotion = 'Auto mode requires plan approval; using standard instead of bugfix.';
  log(state, 'explore');
  c.saveSnapshot(root);
  c.writeState(root, state);
  output(status(context(root, state)));
}

module.exports = { init };
