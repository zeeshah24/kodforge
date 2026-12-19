'use strict';

const { PHASES } = require('./lib');
const { hook } = require('./shell');

hook(({ stop_hook_active: active }, cwd, root, state) => {
  if (state && !active && PHASES.slice(PHASES.indexOf('approved'), PHASES.indexOf('reported')).includes(state.phase)) {
    console.log(JSON.stringify({ decision: 'block', reason: 'Kodforge is still in ' + state.phase +
      '. Check phase status and continue if the developer has not requested a pause; never override a gate without approval.' }));
  }
}, { onError: 'open' });
