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
const changedFiles = (root, state, config) => repositories(root, state)
  .flatMap(repo => c.scopeFiles(repo.root, repo.base, config).map(item => ({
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
      .filter(({ path: rel }) => (includeDocs || !c.isDocs(rel)) && !/^\.claude\//i.test(rel))
      .map(({ path: rel, status }) => [rel, dirty[rel] ??
        (status === 'D' ? 'DELETED' : c.git(repo.root, ['rev-parse', 'HEAD:' + rel])?.trim()),
      status === 'D' ? null : fs.lstatSync(path.join(repo.root, rel)).mode & 0o170111])];
  }))).digest('hex');
}

function codeFingerprint(root, state, config = c.loadConfig(root)) {
  return state.approvedPlan?.repositories?.length ? fingerprint(root, state, config) : c.codeFingerprint(root, config);
}

function scoped(state, config, rel) {
  if (!state.auto || !state.approvedPlan) return true;
  return c.matchesAny(rel, state.approvedPlan.scope || [], '');
}

function relatedCommand(root, state, config) {
  if (!['implement', 'refactor', 'run', 'review', 'verify', 'docs'].includes(state.phase)) return null;
  const files = changedFiles(root, state, config).filter(file => file.path !== state.approvedPlan?.plan);
  const mappings = Object.entries(config.relatedTests).filter(([glob, cmd]) => typeof cmd === 'string' && cmd.trim() &&
    files.some(file => c.matchesAny(file.path, [glob], '')));
  if (!mappings.length || files.some(file => !mappings.some(([glob]) => c.matchesAny(file.path, [glob], '')))) return null;
  return [...new Set(mappings.map(([, cmd]) => cmd))].join(' && ');
}

module.exports = { section, entries, approvedRepos, repositories, qualified, changedFiles, diffLines, harness,
  fingerprint, codeFingerprint, scoped, relatedCommand };
