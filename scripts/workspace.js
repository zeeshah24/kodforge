'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const c = require('./core');

function section(doc, name) {
  const lines = doc.split(/\r?\n/);
  const start = lines.findIndex(line => line.trim() === '## ' + name);
  if (start < 0) return '';
  const end = lines.findIndex((line, i) => i > start && /^#{1,2}\s/.test(line));
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n');
}

function entries(doc, name) {
  return section(doc, name).split('\n').map(line => line.trim()).filter(line => /^[-*]\s/.test(line))
    .map(line => line.slice(2).trim().replace(/^`([^`]+)`$/, '$1'));
}

function approvedRepos(root, doc) {
  const canonical = fs.realpathSync(root);
  const repos = new Map();
  for (const entry of entries(doc, 'Additional repositories')) {
    if (!entry || path.isAbsolute(entry)) throw new Error('Additional repositories must be paths relative to the primary repository.');
    const dir = path.resolve(root, entry);
    const real = fs.realpathSync(dir);
    const top = c.repoRoot(real);
    const base = top === real && c.git(real, ['rev-parse', 'HEAD'])?.trim();
    if (!base || real === canonical || c.relative(canonical, real) !== entry.replace(/\\/g, '/')) {
      throw new Error('Not a canonical additional Git repository with a commit: ' + entry);
    }
    repos.set(real, { root: real, key: entry.replace(/\\/g, '/'), base, branch: c.git(real, ['symbolic-ref', '-q', 'HEAD'])?.trim() });
  }
  return [...repos.values()];
}

function repositories(root, state) {
  return [{ root, key: '', base: state.base }, ...(state.approvedPlan?.repositories || [])];
}

const qualified = (repo, rel) => repo.key ? repo.key + '/' + rel : rel;
const submoduleAt = (root, state, repo, rel) => repositories(root, state).find(extra =>
  extra.key === qualified(repo, rel) && path.resolve(repo.root, rel) === extra.root && fs.existsSync(extra.root));
const gitlinkIndex = (repo, rel) => /^160000 ([0-9a-f]+) 0\t/.exec(
  c.git(repo.root, ['ls-files', '--stage', '--', ':(literal)' + rel]) || '')?.[1];
function mirroredGitlink(root, state, repo, rel) {
  if (!submoduleAt(root, state, repo, rel)) return false;
  const literal = ':(literal)' + rel;
  const index = gitlinkIndex(repo, rel);
  const pin = ref => /^160000 commit ([0-9a-f]+)\t/.exec(c.git(repo.root, ['ls-tree', ref, '--', literal]) || '')?.[1];
  return !!index && index === pin(repo.base || 'HEAD') && index === pin('HEAD');
}

function approvedFinalGitlink(root, state, config, repo, rel) {
  if (state.phase !== 'final') return false;
  const child = submoduleAt(root, state, repo, rel);
  if (!child || c.repoRoot(child.root) !== child.root) return false;
  const pin = gitlinkIndex(repo, rel);
  if (!pin || pin !== c.git(child.root, ['rev-parse', 'HEAD'])?.trim()) return false;
  return c.scopeFiles(child.root, child.base, config).every(file =>
    scoped(state, config, qualified(child, file.path)));
}
const changedFiles = (root, state, config) => repositories(root, state)
  .flatMap(repo => c.scopeFiles(repo.root, repo.base, config)
    .filter(item => !mirroredGitlink(root, state, repo, item.path)).map(item => ({
    ...item, path: qualified(repo, item.path), ...(repo.key ? { repository: repo.key, relativePath: item.path } : {})
  })));
const diffLines = (root, state, config) => repositories(root, state)
  .reduce((total, repo) => total + c.diffLines(repo.root, repo.base, config), 0);
const harness = (root, state, config, options) => Object.fromEntries(repositories(root, state)
  .flatMap(repo => Object.entries(c.testHarness(repo.root, state, config, options))
    .map(([rel, hash]) => [qualified(repo, rel), hash])));

function fingerprint(root, state, config, includeDocs = false) {
  return createHash('sha1').update(JSON.stringify(repositories(root, state).map(repo => {
    const dirty = c.snapshot(repo.root, config);
    return [repo.key, repo.base, c.scopeFiles(repo.root, repo.base, config)
      .filter(({ path: rel }) => (includeDocs || !c.isDocs(rel)) && !/^\.claude\//i.test(rel) &&
        !mirroredGitlink(root, state, repo, rel))
      .map(({ path: rel, status }) => [rel, dirty[rel] ??
        (status === 'D' ? 'DELETED' : c.git(repo.root, ['rev-parse', 'HEAD:' + rel])?.trim()),
      status === 'D' ? null : fs.lstatSync(path.join(repo.root, rel)).mode & 0o170111])];
  }))).digest('hex');
}

function codeFingerprint(root, state, config = c.loadConfig(root)) {
  return state.approvedPlan?.repositories?.length ? fingerprint(root, state, config) : c.codeFingerprint(root, config);
}

function generatedInputsFingerprint(root, state, config) {
  const hash = createHash('sha1');
  let count = 0;
  let bytes = 0;
  for (const repo of repositories(root, state)) {
    const list = flags => c.git(repo.root, ['ls-files', '-z', '--others', '--exclude-standard', ...flags]);
    const ignored = list(['--ignored']);
    const untracked = list([]);
    if (ignored === null || untracked === null) return null;
    const files = new Set([...ignored.split('\0'), ...untracked.split('\0')
      .filter(rel => c.matchesAny(rel, config.ignoreUntracked || [], ''))]);
    for (const rel of [...files].sort()) {
      if (!rel || c.isWorkflow(rel)) continue;
      try {
        const file = path.join(repo.root, rel);
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || ++count > 512 || (bytes += stat.size) > 16 * 1024 * 1024) return null;
        const data = fs.readFileSync(file);
        if (data.length !== stat.size) return null;
        hash.update(JSON.stringify([repo.key, rel, stat.mode & 0o111, stat.size])).update(data);
      } catch {
        return null;
      }
    }
  }
  return hash.digest('hex');
}

function scoped(state, config, rel) {
  if (!state.auto || !state.approvedPlan) return true;
  return c.matchesAny(rel, state.approvedPlan.scope || [], '');
}

function relatedCommands(root, state, config) {
  if (!['implement', 'refactor', 'run', 'review', 'verify', 'docs'].includes(state.phase)) return null;
  const files = changedFiles(root, state, config).filter(file => file.path !== state.approvedPlan?.plan);
  const mappings = Object.entries(config.relatedTests).filter(([glob, cmd]) => typeof cmd === 'string' && cmd.trim() &&
    files.some(file => c.matchesAny(file.path, [glob], '')));
  if (!mappings.length || files.some(file => !mappings.some(([glob]) => c.matchesAny(file.path, [glob], '')))) return null;
  return [...new Set(mappings.map(([, cmd]) => cmd))];
}

module.exports = { section, entries, approvedRepos, repositories, qualified, mirroredGitlink, approvedFinalGitlink, changedFiles, diffLines, harness,
  fingerprint, codeFingerprint, generatedInputsFingerprint, scoped, relatedCommands };
