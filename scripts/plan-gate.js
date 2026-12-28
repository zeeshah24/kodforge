'use strict';

const path = require('node:path');
const fs = require('node:fs');
const c = require('./core');
const ws = require('./workspace');
const { context } = require('./phase/gates');
const { simpleCommands, skipOptions, isShell, deny, hook } = require('./shell');

const gitOptions = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix'];
function gitProblem(args) {
  const index = skipOptions(args, gitOptions);
  const [verb, ...rest] = args.slice(index);
  const opts = rest.slice(0, rest.includes('--') ? rest.indexOf('--') : rest.length);
  if (verb === 'push') return 'git push is not allowed; ask the developer to push outside the active workflow.';
  if (verb === 'stash' && !['list', 'show'].includes(rest[0])) return 'git stash is not allowed; keep the changes in the working tree or ask the developer to handle stashing outside Claude.';
  if (verb === 'add' && (opts.some(arg => /^--all(?:$|=)|^-[^-]*[Au]/.test(arg)) || rest.some(arg => /^\.\/?$/.test(arg)))) {
    return 'Stage intended files by explicit name, not a bulk git add.';
  }
}
function readOnlyGit(verb, args) {
  return ['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'cat-file'].includes(verb) ||
    verb === 'branch' && (args.length === 0 || args.every(arg => ['--list', '--show-current', '-a', '-r', '-v', '-vv'].includes(arg))) ||
    verb === 'remote' && (args.length === 0 || args.length === 1 && ['-v', '--verbose'].includes(args[0]) ||
      args[0] === 'get-url') ||
    verb === 'config' && /^--(?:get(?:-all|-regexp|-urlmatch)?|list)$/.test(args[0] || '');
}
function containsCredentials(rel, content) {
  if (rel.toLowerCase() === '.kodforge/state.json') {
    const state = JSON.parse(content);
    return JSON.stringify(c.redact(state)) !== JSON.stringify(state);
  }
  return c.redact(content) !== content;
}
function stagedCommitOnly(args, end, env) {
  if (Object.keys(env).some(key => /^GIT_/i.test(key))) return false;
  for (let i = 0; i < end; i += 2) if (args[i] !== '-C' || !args[i + 1]) return false;
  const message = args.slice(end + 1);
  if (!message.length) return false;
  for (let i = 0; i < message.length; i++) {
    if (message[i].startsWith('--message=')) continue;
    if (!['-m', '--message'].includes(message[i]) || !message[++i]) return false;
  }
  return true;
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
function realPath(cwd, file) {
  const absolute = path.resolve(cwd, file);
  let part = absolute;
  while (!fs.existsSync(part) && part !== path.dirname(part)) part = path.dirname(part);
  return path.resolve(fs.realpathSync(part), path.relative(part, absolute));
}
function owner(cwd, file) {
  let dir = realPath(cwd, file);
  while (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) dir = path.dirname(dir);
  return c.repoRoot(dir);
}
hook(({ tool_name: tool, tool_input: input = {} }, cwd, root, state) => {
  if (!state) return;
  const config = c.loadConfig(root);
  const phase = state.phase;
  const repos = ws.repositories(root, state);
  const known = dir => repos.find(repo => fs.realpathSync(repo.root) === dir);
  function writePath(file, from = cwd) {
    const repo = known(owner(from, file));
    if (!repo) return 'Cannot write ' + file + ' outside the primary or an approved repository. List it in the plan and get approval.';
    const actual = c.relative(fs.realpathSync(repo.root), realPath(from, file));
    const lexical = c.relative(repo.root, path.resolve(from, file));
    for (const rel of new Set([lexical, actual])) {
      if (rel.toLowerCase() === 'kodforge.config.json') return 'kodforge.config.json is developer-owned during a run; ask the developer to edit it outside Claude, then continue.';
      if (!repo.key && state.approvedPlan && c.PHASES.indexOf(phase) > c.PHASES.indexOf('approved') &&
          [state.approvedPlan.plan, c.relative(root, c.workflow(root, 'requirements.md'))].some(item => item.toLowerCase() === rel.toLowerCase())) {
        return phase + ': the approved plan and requirements are frozen; return to plan (PHASE set plan) to change them and get approval again.';
      }
      if (!c.phaseAllows(phase, rel, { config }) || repo.key && c.isWorkflow(rel)) return editProblem(phase, rel, config, state.greenfield);
      if (c.PHASES.indexOf(phase) >= c.PHASES.indexOf('approved') && !c.isWorkflow(rel) &&
          !ws.scoped(state, config, ws.qualified(repo, rel))) {
        return 'Outside approved scope: ' + ws.qualified(repo, rel) + '. Return to plan and get developer approval.';
      }
    }
  }
  if (!isShell(tool)) {
    const file = input.file_path || input.notebook_path;
    const problem = file && writePath(file);
    if (problem) return deny(problem);
    return;
  }
  const command = input.command || '';
  let commandCwd = cwd;
  const commands = simpleCommands(command, tool === 'PowerShell');
  for (const { name, args, redirects, env } of commands) {
    if (/^(?:cd|chdir|pushd|set-location)$/.test(name) && args[0]) {
      const target = path.resolve(commandCwd, args[0]);
      commandCwd = target;
    }
    if (name === 'git') {
      const problem = gitProblem(args);
      if (problem) return deny(phase + ': ' + problem);
      const end = skipOptions(args, gitOptions);
      let gitCwd = commandCwd;
      for (let i = 0; i < end; i++) if (args[i] === '-C' && args[i + 1]) gitCwd = path.resolve(gitCwd, args[++i]);
      const repo = known(owner(gitCwd, '.'));
      const explicitTree = [...args.slice(0, end).flatMap((arg, index) =>
        /^(?:--git-dir|--work-tree)$/.test(arg) ? [args[index + 1]] :
          /^(?:--git-dir|--work-tree)=/.test(arg) ? [arg.slice(arg.indexOf('=') + 1)] : []), env.GIT_DIR, env.GIT_WORK_TREE]
        .filter(Boolean);
      if (explicitTree.some(value => known(owner(gitCwd, value)) !== repo) || explicitTree.length && !repo) {
        return deny('Explicit Git directory or work tree must belong to the selected approved repository.');
      }
      const verb = args[end];
      if (!repo && !readOnlyGit(verb, args.slice(end + 1))) {
        return deny('Git repository is not listed in the approved plan: ' + gitCwd);
      }
      if (verb === 'commit') {
        const staged = c.git(repo.root, ['diff', '--cached', '--name-only', '--no-renames', '--ignore-submodules=none', '-z'])?.split('\0').filter(Boolean);
        if (phase !== 'final' || staged?.length && staged.every(c.isRecordedPath)) {
          if (commands.length !== 1 || redirects.length || !stagedCommitOnly(args, end, env) ||
              !staged?.length || !staged.every(c.isRecordedPath)) {
            return deny('Outside final, commit only explicitly staged recorded content in a standalone git commit -m command.');
          }
          for (const rel of staged) {
            const content = c.git(repo.root, ['show', ':' + rel]);
            const mode = c.git(repo.root, ['ls-files', '--stage', '--', ':(literal)' + rel]) || '';
            if (mode && (!/^100(?:644|755) /.test(mode) || content === null || containsCredentials(rel, content))) {
              return deny('Staged workflow content is not a regular file or appears to contain credentials: ' + rel);
            }
          }
          continue;
        }
      }
      if (verb === 'commit' && !state.auto) {
        const issues = context(root, state).finalCheckProblems();
        if (issues.length) return deny(issues.join('\n'));
      }
      if (verb === 'commit' && state.auto) {
        if (!stagedCommitOnly(args, end, env)) {
          return deny('Auto commit accepts message options only; stage intended files first, then use git commit -m "<message>".');
        }
        const ctx = context(root, state);
        const issues = [...ctx.writeProblem(), ...ctx.problemFor('reported'), ctx.autoPause()].filter(Boolean);
        const staged = c.git(repo.root, ['diff', '--cached', '--name-only', '-z'])?.split('\0').filter(Boolean);
        const unstaged = c.git(repo.root, ['diff', '--name-only', '-z'])?.split('\0');
        if (!staged?.length || !unstaged ||
            staged.some(rel => unstaged.includes(rel) || c.isWorkflow(rel) || c.protectedPath(rel) ||
              !(ws.finalGitlinkScope(root, state, config, repo, rel) ??
                ws.scoped(state, config, ws.qualified(repo, rel))))) {
          issues.push('Auto commit requires explicitly staged, fully checked files within the approved scope.');
        }
        if (issues.length) return deny(issues.join('\n'));
      }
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
    const destinations = [...redirects, ...(writes ? args.filter(arg => path.isAbsolute(arg) || /^\.\.[/\\]/.test(arg) ||
      (mutators.test(name) && !arg.startsWith('-'))) : [])];
    for (const file of destinations) {
      const repo = owner(commandCwd, file);
      if (repo && !known(repo)) return deny('Cannot write to a repository not listed in the approved plan: ' + file);
      if (repo && state.auto) {
        const issue = writePath(file, commandCwd);
        if (issue) return deny(issue);
      }
    }
  }
}, { onError: 'deny' });
