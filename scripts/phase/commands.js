'use strict';

const c = require('../core');
const ws = require('../workspace');
const { context } = require('./gates');
const { init } = require('./init');
const { status, save, move, transition, track } = require('./transitions');
const { fail, output, now, phaseIndex } = require('./util');

const reopenTargets = ['implement', 'tests', 'plan', 'clarify'];

function commands(ctx, [method, name, command, ...extra]) {
  const { state } = ctx;
  if (method === 'show') return output(state.commands);
  if (!['set', 'unset'].includes(method) || !c.commandNames.includes(name) || extra.length ||
      (method === 'set' ? !command?.trim() : command !== undefined)) fail('Use PHASE commands show|set|unset <test|typecheck|build|lint> ["command"].');
  if (phaseIndex(state.phase) > phaseIndex('approved') && !(state.greenfield && state.phase === 'scaffold') && !ctx.ask()) {
    fail('Ask the developer before changing commands in this phase.');
  }
  if (method === 'set') state.commands[name] = command;
  else delete state.commands[name];
  delete state.baseline[name];
  save(ctx, false);
  output(state.commands);
}

function reopen(ctx, [reason, ...args]) {
  const { root, state } = ctx;
  if (!['final', 'reported'].includes(state.phase)) fail('Reopen is only allowed from final or reported; finish the run through final before reopening.');
  if (!reason?.trim() || reason.startsWith('--')) fail('A reopen reason is required; use PHASE reopen "<reason>".');
  let to = 'implement', light = false;
  while (args.length) {
    const option = args.shift();
    if (option === '--to') to = args.shift();
    else if (option === '--light') light = true;
    else fail('Unknown option: ' + option + '. Use --to or --light.');
  }
  if (!reopenTargets.includes(to)) fail('Reopen target must be implement, tests, plan or clarify; choose one with --to.');
  if (light && to !== 'implement') fail('--light is only allowed when reopening to implement; use --to implement or omit --light.');
  if (light && state.auto) fail('Auto mode keeps the review and activity gates on reopen; omit --light.');
  if (ctx.writeProblem().length) fail(ctx.writeProblem().join('\n'));
  state.reopens ||= [];
  const ts = now();
  state.reopens.push({ ts, from: state.phase, to, light, reason });
  if (light) state.overrides.push({ phase: to, reason, problem: 'Light reopen: activity checks disabled; refactor and review may be skipped.', askedDeveloper: false, ts });
  state.repositoryHeads = Object.fromEntries(ws.repositories(root, state).filter(repo => repo.key)
    .map(repo => [repo.key, c.git(repo.root, ['rev-parse', 'HEAD'])?.trim()]));
  move(ctx, to);
  save(ctx);
  output(status(ctx));
}

function dispatch([method, ...args]) {
  if (method === 'init') return init(args);
  const root = c.requireRoot();
  const ctx = context(root, c.readState(root));
  if (method === 'status') return output(status(ctx));
  if (method === 'scope') return output(ctx.scope());
  if (method === 'story') return console.log(ctx.state.story);
  if (method === 'commands') return commands(ctx, args);
  if (method === 'track') return track(ctx, args);
  if (method === 'reopen') return reopen(ctx, args);
  if (['set', 'skip'].includes(method)) return transition(ctx, method, args);
  fail('Use PHASE init, story, commands, set, skip, reopen, track, scope or status.');
}

module.exports = { dispatch, commands, reopen };
