'use strict';

const path = require('node:path');
const fs = require('node:fs');
const c = require('./core');
const { simpleCommands, skipOptions, isShell, deny, hook } = require('./shell');

const gitOptions = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix'];
function gitProblem(args, phase) {
  const index = skipOptions(args, gitOptions);
  const [verb, ...rest] = args.slice(index);
  const opts = rest.slice(0, rest.includes('--') ? rest.indexOf('--') : rest.length);
  if (verb === 'push') return 'git push is not allowed.';
  if (verb === 'stash' && !['list', 'show'].includes(rest[0])) return 'git stash is not allowed.';
  if (verb === 'commit' && phase !== 'final') return 'git commit is allowed only in final, after developer approval.';
  if (verb === 'add' && (opts.some(arg => /^--all(?:$|=)|^-[^-]*[Au]/.test(arg)) || rest.some(arg => /^\.\/?$/.test(arg)))) {
    return 'Stage intended files by explicit name, not a bulk git add.';
  }
}
const mutators = /^(?:tee|mv|cp|rm|rename|install|truncate|touch|dd|ln|del|erase|move|copy|ren|set-content|add-content|clear-content|out-file|copy-item|move-item|remove-item|rename-item|new-item|set-item)$/i;
const evaluators = /^(?:node|python[23]?(?:\.\d+)?|perl|ruby|php|pwsh|powershell)$/i;
function mentionsProtected(text) {
  const normal = text.replace(/\\\\/g, '\\').replace(/\\/g, '/');
  return /(?:^|[\/\s"'=:])(?:state\.json|snapshot\.json|(?:activity|test-runs|run-log)\.jsonl)(?=$|[\/\s"',;)])/i.test(normal)
    || /(?:^|[\/\s"'=:])\.claude\/(?:settings[^/\s"']*\.json|hooks(?:\/|$|[\s"']))/i.test(normal);
}
function rootConfigPath(root, cwd, file) {
  return path.resolve(cwd, file) === path.resolve(root, 'kodforge.config.json');
}
function mentionsRootConfig(root, cwd, text) {
  const normal = text.replace(/\\/g, '/');
  return (normal.match(/(?:[^\s"'=:,;()]*\/)?kodforge\.config\.json/ig) || [])
    .some(file => rootConfigPath(root, cwd, file));
}
function editPath(root, cwd, file) {
  const absolute = path.resolve(cwd, file);
  const rel = c.relative(root, absolute);
  let part = absolute;
  while (!fs.existsSync(part) && part !== path.dirname(part)) part = path.dirname(part);
  const real = path.resolve(fs.realpathSync(part), path.relative(part, absolute));
  const actual = c.relative(fs.realpathSync(root), real);
  return [rel, actual];
}
hook(({ tool_name: tool, tool_input: input = {} }, cwd, root, state) => {
  if (!state) return;
  const config = c.loadConfig(root);
  const phase = state.phase;
  if (!isShell(tool)) {
    const file = input.file_path || input.notebook_path;
    const paths = file ? editPath(root, cwd, file) : [];
    if (paths.some(rel => rel.toLowerCase() === 'kodforge.config.json')) {
      return deny('ask the developer to change kodforge.config.json outside Claude');
    }
    if (paths.some(rel => !c.phaseAllows(phase, rel, { config }))) {
      return deny(phase + ' cannot write ' + file + '; use the workflow scripts or move to the phase that permits the edit.');
    }
    return;
  }
  const command = input.command || '';
  for (const { name, args, redirects } of simpleCommands(command, tool === 'PowerShell')) {
    if (name === 'git') {
      const problem = gitProblem(args, phase);
      if (problem) return deny(phase + ': ' + problem);
    }
    const gitVerb = name === 'git' ? args[skipOptions(args, gitOptions)] : '';
    const writes = mutators.test(name) || (['sed', 'perl'].includes(name) && args.some(arg => /^-[^-]*i/.test(arg)))
      || (evaluators.test(name) && args.some(arg => /^-[^-]*[ec]/i.test(arg))) || name === 'git' && /^(?:restore|checkout|rm|mv)$/.test(gitVerb);
    if (redirects.some(file => rootConfigPath(root, cwd, file)) || writes && args.some(arg => mentionsRootConfig(root, cwd, arg))) {
      return deny('ask the developer to change kodforge.config.json outside Claude');
    }
    if (redirects.some(mentionsProtected) || (writes && args.some(mentionsProtected))) {
      return deny(phase + ': workflow state, evidence and Claude settings are protected; use the workflow scripts.');
    }
  }
}, { onError: 'deny' });
