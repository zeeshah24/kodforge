'use strict';

const c = require('./lib');
const { hook } = require('./shell');

hook(({ tool_input: input = {}, tool_response: result }, cwd, root, state) => {
  if (!state || state.phase === 'reported') return;
  const text = typeof result === 'string' ? result : JSON.stringify(result ?? '');
  const response = text.length > 4000 ? text.slice(0, 2000) + '\n…\n' + text.slice(-2000) : text;
  c.appendJsonl(c.workflow(root, 'run-log.jsonl'), { ts: new Date().toISOString(), phase: state.phase, command: input.command, response });
}, { onError: 'report' });
