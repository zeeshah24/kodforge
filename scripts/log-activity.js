'use strict';

const c = require('./core');
const { hook } = require('./shell');

hook(({ tool_name: tool, tool_input: input = {}, tool_response: result }, cwd, root, state) => {
  if (!state || state.phase === 'reported') return;
  const row = { ts: new Date().toISOString(), phase: state.phase };
  if (tool === 'AskUserQuestion') {
    if (!result || typeof result !== 'object' || Array.isArray(result) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(result)) || Object.hasOwn(result, 'afkTimeoutMs')) return;
    const answers = result.answers;
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return;
    const answered = Object.entries(answers).filter(([question, answer]) => {
      if (typeof answer !== 'string' || !answer.trim() || answer.trim() === '[No preference]') return false;
      const annotation = result.annotations?.[question];
      return !annotation || !Object.hasOwn(annotation, 'unanswered');
    });
    if (!answered.length) return;
    const approvalAnswer = answered.find(([question]) => question === 'Approve the kodforge plan?')?.[1];
    const approval = approvalAnswer === undefined ? {} : {
      approval: approvalAnswer === 'Approve',
      ...(state.track === 'bugfix' ? {} : c.approvalHashes(root, state))
    };
    Object.assign(row, { kind: 'ask', ...approval });
  } else if (tool === 'Skill' && input.skill) {
    Object.assign(row, { kind: 'skill', name: input.skill.split(':').at(-1), fingerprint: c.codeFingerprint(root) });
  } else if (['Agent', 'Task'].includes(tool) && input.subagent_type) {
    const name = input.subagent_type.split(':').at(-1);
    if (typeof result === 'string' ? name !== 'requirements-verifier'
      : result?.status && result.status !== 'completed') return;
    Object.assign(row, { kind: 'agent', name, model: input.model || null,
      fingerprint: c.codeFingerprint(root) });
    if (name === 'requirements-verifier') {
      try { row.verification = c.parseVerification(result); }
      catch (error) { row.verificationError = (error.message || 'invalid answer').slice(0, 120); }
    }
  } else return;
  c.appendActivity(root, row);
}, { onError: 'report' });
