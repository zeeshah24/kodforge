'use strict';

const { PHASES } = require('./lib');
const { hook } = require('./shell');
const { context } = require('./phase/gates');

hook(({ stop_hook_active: active }, cwd, root, state) => {
  if (state && !active && PHASES.slice(PHASES.indexOf('approved'), PHASES.indexOf('reported')).includes(state.phase)) {
    if (state.auto) {
      const ctx = context(root, state);
      if (ctx.autoPause() || ctx.writeProblem().length) return;
    }
    console.log(JSON.stringify({ decision: 'block', reason: 'Kodforge is still in ' + state.phase +
      '. Run PHASE status and continue if the developer has not requested a pause; never override a gate without approval.' }));
  }
}, { onError: 'open' });
