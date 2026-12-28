'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { redact } = require('./redact');

const PHASES = 'explore clarify plan approved scaffold tests implement refactor run review verify docs final reported'.split(' ');
const workflow = (root, file) => path.join(root, '.kodforge', file);
const slug = value => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'feature';
const relative = (root, file) => path.relative(root, path.resolve(file)).split(path.sep).join('/');
const findRoot = (start = process.cwd()) => {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(workflow(dir, 'state.json'))) return dir;
    const parent = path.dirname(dir);
    if (dir === parent) return null;
    dir = parent;
  }
};
const readState = root => JSON.parse(fs.readFileSync(workflow(root, 'state.json'), 'utf8'));
const writeJson = (file, value) => {
  const temp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(temp, file);
};
const writeState = (root, state) => writeJson(workflow(root, 'state.json'), state);
function readJsonl(file) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}
const appendJsonl = (file, item) => fs.appendFileSync(file, JSON.stringify(redact(item)) + '\n');
const reportName = state => 'report-' + (state.story || slug(state.feature)).toLowerCase() + '-v' + (1 + (state.reopens?.length || 0)) + '.md';
const archiveTag = state => state.story || slug(state.feature).slice(0, 10);
const normalizeCommand = command => command.trim().replace(/\s+/g, ' ');
const commandKey = command => createHash('sha256').update(command).digest('hex');
const sameCommand = (row, command, exact = false) => {
  const key = exact ? row.commandKey : row.normalizedCommandKey;
  if (key) return key === commandKey(exact ? command : normalizeCommand(command));
  return exact ? row.command === command : typeof row.command === 'string' && normalizeCommand(row.command) === normalizeCommand(command);
};
function main(callback) {
  Promise.resolve().then(callback).catch(error => {
    console.error('kodforge: ' + error.message);
    process.exitCode = 1;
  });
}
const requireRoot = () => {
  const root = findRoot();
  if (!root) throw new Error('No active kodforge workflow in this directory.');
  return root;
};

module.exports = { PHASES, workflow, slug, relative, findRoot, readState, writeState, writeJson, readJsonl,
  appendJsonl, reportName, archiveTag, normalizeCommand, commandKey, sameCommand, main, requireRoot, redact };
