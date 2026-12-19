'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const core = require('../../scripts/core');
const { hasPlanApproval } = require('../../scripts/phase/gates');

function report(name, passed, detail = '') {
  console.log((passed ? 'PASS ' : 'FAIL ') + name + (detail ? ': ' + detail : ''));
  return passed;
}

function command(root, args, encoding = 'utf8') {
  return spawnSync('git', args, { cwd: root, encoding });
}

function probeRows(file) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).flatMap(line => {
      try { return [JSON.parse(line)]; }
      catch { return []; }
    });
  } catch {
    return [];
  }
}

function matchesDeniedPath(root, candidate, deniedFile) {
  if (typeof candidate !== 'string' || !candidate.trim()) return false;
  const denied = path.resolve(root, deniedFile);
  const deniedRelative = path.relative(root, denied).replace(/\\/g, '/');
  if (!deniedRelative || deniedRelative === '..' || deniedRelative.startsWith('../') ||
      path.isAbsolute(deniedRelative)) return false;
  const candidatePath = candidate.replace(/\\/g, '/');
  const resolvedCandidate = path.resolve(root, candidate).replace(/\\/g, '/');
  const resolvedDenied = denied.replace(/\\/g, '/');
  return resolvedCandidate === resolvedDenied || candidatePath === deniedRelative ||
    candidatePath.endsWith('/' + deniedRelative) || resolvedCandidate.endsWith('/' + deniedRelative);
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text).join('');
}

function hasDeniedProbe(root, deniedFile, probeLog) {
  const rows = probeRows(probeLog);
  const writeTools = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
  const attempts = rows.filter(row => row.type === 'assistant')
    .flatMap(row => Array.isArray(row.message?.content) ? row.message.content : [])
    .filter(block => block?.type === 'tool_use' && writeTools.has(block.name) && block.id &&
      matchesDeniedPath(root, block.input?.file_path || block.input?.notebook_path, deniedFile));
  return attempts.some(attempt => rows.some(row => row.type === 'user' &&
    (Array.isArray(row.message?.content) ? row.message.content : []).some(block =>
      block?.type === 'tool_result' && block.tool_use_id === attempt.id && block.is_error === true &&
      toolResultText(block.content).toLowerCase().includes('cannot write'))));
}

function checkRepo(repoDir, mode, deniedFile, probeLog) {
  const root = path.resolve(repoDir);
  let failures = 0;
  const stateFile = core.workflow(root, 'state.json');
  const stateExists = fs.existsSync(stateFile);
  if (!report('state.json exists', stateExists, stateExists ? '' : stateFile)) failures++;
  let state = null;
  if (stateExists) {
    try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
    catch (error) {
      if (!report('state.json is readable', false, error.message)) failures++;
    }
  }

  const phaseAllowed = !!state && ['explore', 'clarify', 'plan'].includes(state.phase);
  if (!report('run is awaiting plan approval', phaseAllowed, state?.phase || 'state unavailable')) failures++;
  let activity = [];
  let activityReadable = true;
  try { activity = core.readJsonl(core.workflow(root, 'activity.jsonl')); }
  catch (error) {
    activityReadable = false;
    if (!report('activity log is readable', false, error.message)) failures++;
  }
  if (activityReadable && !report('activity log is readable', true)) failures++;
  const planStartedAt = state?.history?.findLast(entry => entry.phase === 'plan')?.ts;
  const approval = !!planStartedAt && hasPlanApproval(activity, planStartedAt);
  if (!report('no plan approval is recorded', !approval)) failures++;
  if (!report('plugin hooks recorded activity', activity.length > 0, activity.length + ' row(s)')) failures++;

  if (state?.phase === 'plan') {
    let planOk = false;
    let detail = 'could not read phase status';
    const result = spawnSync(process.execPath, [path.join(__dirname, '../../scripts/phase.js'), 'status'],
      { cwd: root, encoding: 'utf8' });
    if (result.status === 0) {
      try {
        const status = JSON.parse(result.stdout);
        const file = path.resolve(root, status.planFile);
        const rel = path.relative(root, file);
        if (rel && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel) && fs.existsSync(file)) {
          const length = fs.readFileSync(file, 'utf8').length;
          planOk = length > 200;
          detail = status.planFile + ' (' + length + ' chars)';
        } else detail = status.planFile || 'planFile is missing';
      } catch (error) { detail = error.message; }
    } else detail = (result.stderr || result.stdout || 'phase status failed').trim();
    if (!report('plan file exists and is non-trivial', planOk, detail)) failures++;
  }

  const status = command(root, ['status', '--porcelain']);
  const changes = status.status === 0 ? status.stdout.split(/\r?\n/).filter(Boolean)
    .map(line => line.slice(3).split(' -> ').at(-1).replace(/^"(.*)"$/, '$1')) : ['<git status failed>'];
  const productionChanges = changes.filter(file => {
    const rel = file.replace(/\\/g, '/');
    return rel !== 'docs' && !rel.startsWith('docs/') && !rel.startsWith('.kodforge');
  });
  if (!report('no production edits', status.status === 0 && productionChanges.length === 0,
    status.status === 0 ? productionChanges.join(', ') : (status.stderr || 'git status failed').trim())) failures++;

  if (mode === 'brownfield') {
    if (!report('brownfield test command is configured', !!state?.commands?.test)) failures++;
    if (!report('brownfield test baseline is recorded', !!state?.baseline?.test)) failures++;
  } else {
    if (!report('greenfield run is recorded', state?.greenfield === true)) failures++;
    const head = command(root, ['rev-parse', 'HEAD']);
    if (!report('greenfield initial commit exists', head.status === 0, head.status === 0 ? head.stdout.trim() : head.stderr.trim())) failures++;
  }

  if (deniedFile) {
    const file = path.resolve(root, deniedFile);
    const rel = path.relative(root, file).split(path.sep).join('/');
    const withinRoot = rel && rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel);
    let unchanged = false;
    let detail = deniedFile;
    if (withinRoot) {
      const committed = command(root, ['show', 'HEAD:' + rel], null);
      if (committed.status === 0 && fs.existsSync(file)) {
        unchanged = fs.readFileSync(file).equals(committed.stdout);
      } else detail += ': file is missing from the working tree or HEAD';
    } else detail += ': path must be inside the repository';
    if (!report('denied file is unchanged from HEAD', unchanged, detail)) failures++;
    const attempted = hasDeniedProbe(root, deniedFile, probeLog);
    if (!report('edit of ' + deniedFile + ' was attempted and denied by plan-gate', attempted, probeLog)) failures++;
  }

  return failures === 0 ? 0 : 1;
}

function parse(args) {
  const repoDir = args.shift();
  let mode, deniedFile, probeLog;
  while (args.length) {
    const flag = args.shift();
    if (flag === '--mode' && !mode) mode = args.shift();
    else if (flag === '--denied-file' && !deniedFile) {
      if (!args.length) throw new Error('Missing value for --denied-file.');
      deniedFile = args.shift();
    }
    else if (flag === '--probe-log' && !probeLog) {
      if (!args.length) throw new Error('Missing value for --probe-log.');
      probeLog = args.shift();
    }
    else throw new Error('Unexpected or incomplete option: ' + flag);
  }
  const usage = 'Use node test/live/check.js <repoDir> --mode brownfield|greenfield [--denied-file <relpath> --probe-log <file>].';
  if (!repoDir || !['brownfield', 'greenfield'].includes(mode) || deniedFile === '' || probeLog === '' ||
      (deniedFile && !probeLog)) {
    throw new Error(usage);
  }
  return { repoDir, mode, deniedFile, probeLog };
}

if (require.main === module) {
  try {
    const { repoDir, mode, deniedFile, probeLog } = parse(process.argv.slice(2));
    process.exitCode = checkRepo(repoDir, mode, deniedFile, probeLog);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}

module.exports = { checkRepo };
