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
  if (verb === 'push') return 'git push is not allowed; ask the developer to push outside the active workflow.';
  if (verb === 'stash' && !['list', 'show'].includes(rest[0])) return 'git stash is not allowed; keep the changes in the working tree or ask the developer to handle stashing outside Claude.';
  if (verb === 'commit' && phase !== 'final') return 'git commit is allowed only in final, after developer approval; finish the workflow and get approval before committing.';
  if (verb === 'add' && (opts.some(arg => /^--all(?:$|=)|^-[^-]*[Au]/.test(arg)) || rest.some(arg => /^\.\/?$/.test(arg)))) {
    return 'Stage intended files by explicit name, not a bulk git add.';
  }
}
const mutators = /^(?:tee|mv|cp|rm|rename|install|truncate|touch|dd|ln|del|erase|move|copy|ren|set-content|add-content|clear-content|out-file|copy-item|move-item|remove-item|rename-item|new-item|set-item)$/i;
const evaluators = /^(?:node|python[23]?(?:\.\d+)?|perl|ruby|php|pwsh|powershell)$/i;
function mentionsProtected(text) {
  const normal = text.replace(/\\\\/g, '\\').replace(/\\/g, '/');
  return /(?:^|[\/\s"'=:])(?:state\.json|snapshot\.json|(?:activity|test-runs|run-log|gate-log)\.jsonl|approved\/(?:plan|requirements)\.md)(?=$|[\/\s"',;)])/i.test(normal)
    || /(?:^|[\/\s"'=:])\.claude\/(?:settings[^/\s"']*\.json|hooks(?:\/|$|[\s"']))/i.test(normal);
}
function mentionsRootConfig(text) {
  return /(?:^|[\/\s"'=:])kodforge\.config\.json(?=$|[\s"',;)])/i.test(text.replace(/\\/g, '/'));
}
function editProblem(phase, rel, config, greenfield) {
  const kind = c.isTestPath(rel, config) ? 'test file'
    : c.matchesAny(rel, config.testHarnessPaths || [], '') ? 'test setup'
      : c.isDocs(rel) ? 'docs' : c.isWorkflow(rel) || c.protectedPath(rel) ? 'other' : 'production code';
  let fix;
  if (kind === 'test file' && ['implement', 'refactor'].includes(phase)) {
    fix = 'Tests are frozen after the tests phase; if the test is wrong, return to tests with PHASE set tests and flag the edits for review.';
  } else if (c.isWorkflow(rel) || c.protectedPath(rel)) {
    fix = 'Use Kodforge workflow commands to change this protected path.';
  } else {
    const next = c.nextAllowedPhase(phase, rel, config, greenfield);
    if (next) fix = 'It becomes writable in ' + next + '; finish ' + phase + ' and run PHASE set ' + next + '.';
    else {
      const index = c.PHASES.indexOf(phase);
      const previous = c.PHASES.slice(0, Math.max(0, index)).reverse()
        .find(candidate => c.phaseAllows(candidate, rel, { config }));
      fix = previous ? 'Return to an earlier phase that allows it with PHASE set ' + previous + '.'
        : 'Ask the developer to make this change outside Claude.';
    }
  }
  return phase + ' cannot write ' + rel + ' (' + kind + '). ' + fix;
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
    const normalize = rel => String(rel).replace(/\\/g, '/').toLowerCase();
    const frozenPlan = normalize(state.approvedPlan?.plan || '');
    const frozenRequirements = normalize(c.relative(root, c.workflow(root, 'requirements.md')));
    if (['Edit', 'Write', 'NotebookEdit'].includes(tool) && state.approvedPlan &&
        c.PHASES.indexOf(phase) > c.PHASES.indexOf('approved') &&
        paths.some(rel => [frozenPlan, frozenRequirements].includes(normalize(rel)))) {
      return deny(phase + ': the approved plan and requirements are frozen; return to plan (PHASE set plan) to change them and get approval again.');
    }
    if (paths.some(rel => rel.toLowerCase() === 'kodforge.config.json')) {
      return deny('kodforge.config.json is developer-owned during a run; ask the developer to edit it outside Claude, then continue.');
    }
    const deniedPath = paths.find(rel => !c.phaseAllows(phase, rel, { config }));
    if (deniedPath) return deny(editProblem(phase, deniedPath, config, state.greenfield));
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
    if (redirects.some(mentionsRootConfig) || writes && args.some(mentionsRootConfig)) {
      return deny('kodforge.config.json is developer-owned during a run; ask the developer to edit it outside Claude, then continue.');
    }
    if (redirects.some(mentionsProtected) || (writes && args.some(mentionsProtected))) {
      return deny(phase + ': workflow state, evidence and Claude settings are protected; use the workflow scripts.');
    }
  }
}, { onError: 'deny' });
