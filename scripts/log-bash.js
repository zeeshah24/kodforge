'use strict';

const fs = require('node:fs');
const c = require('./core');
const { hook } = require('./shell');
const fix = 'Undo only those changes (check git diff <path>; delete new untracked files), move back to a phase that allows them, or, if they are generated build output, add a glob to ignoreUntracked in kodforge.config.json (developer edit).';

function warn(root, state) {
  try {
    const config = c.loadConfig(root);
    if (!config.instantWarnings) return;
    const before = c.loadSnapshot(root);
    const after = c.snapshot(root, config);
    const paths = c.phaseExitPaths(root, state, config, before, after).map(c.redact);
    const file = c.workflow(root, 'warnings.json');
    let current;
    try { current = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    const reset = current?.phase !== state.phase || !Array.isArray(current.paths);
    const warned = reset ? [] : current.paths.filter(path => typeof path === 'string');
    const fresh = paths.filter(path => !warned.includes(path));
    if (!reset && !fresh.length) return;
    c.writeJson(file, { phase: state.phase, paths: [...new Set([...warned, ...fresh])] });
    if (!fresh.length) return;
    const shown = fresh.slice(0, 10).join(', ') + (fresh.length > 10 ? ' and ' + (fresh.length - 10) + ' more' : '');
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse',
      additionalContext: 'kodforge: ' + state.phase + ' does not allow changes to ' + shown +
        '; this will block the next PHASE set. ' + fix } }));
  } catch {
    return;
  }
}

hook(({ tool_name: tool, tool_input: input = {}, tool_response: result }, cwd, root, state) => {
  if (!state || state.phase === 'reported') return;
  const clean = c.redact(result ?? '');
  const text = typeof clean === 'string' ? clean : JSON.stringify(clean);
  const response = text.length > 4000 ? text.slice(0, 2000) + '\n…\n' + text.slice(-2000) : text;
  c.appendJsonl(c.workflow(root, 'run-log.jsonl'), { ts: new Date().toISOString(), phase: state.phase, command: input.command, response });
  if (['Bash', 'PowerShell'].includes(tool)) warn(root, state);
}, { onError: 'report' });
