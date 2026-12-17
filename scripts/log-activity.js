'use strict';

const c = require('./core');
const { hook } = require('./shell');

hook(({ tool_name: tool, tool_input: input = {}, tool_response: result = {} }, cwd, root, state) => {
  if (!state || state.phase === 'reported') return;
  const row = { ts: new Date().toISOString(), phase: state.phase };
  if (tool === 'AskUserQuestion') {
    const answers = result?.answers || input.answers;
    if (!answers || !Object.values(answers).some(answer => typeof answer === 'string' && answer.trim())) return;
    const approvalAnswer = answers['Approve the kodforge plan?'];
    Object.assign(row, { kind: 'ask', ...(approvalAnswer === undefined ? {} : { approval: approvalAnswer === 'Approve' }) });
  } else if (tool === 'Skill' && input.skill) {
    Object.assign(row, { kind: 'skill', name: input.skill.split(':').at(-1), fingerprint: c.codeFingerprint(root) });
  } else if (['Agent', 'Task'].includes(tool) && input.subagent_type && typeof result !== 'string' &&
      (!result?.status || result.status === 'completed')) {
    Object.assign(row, { kind: 'agent', name: input.subagent_type.split(':').at(-1), fingerprint: c.codeFingerprint(root) });
  } else return;
  c.appendActivity(root, row);
});
