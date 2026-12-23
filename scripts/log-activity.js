'use strict';

const c = require('./core');
const { hook } = require('./shell');

function agentEvidence(root, name, result, model, agentId) {
  const evidence = { kind: 'agent', name, model: model || null, fingerprint: c.codeFingerprint(root),
    ...(agentId ? { agentId } : {}) };
  if (name === 'requirements-verifier') {
    try { evidence.verification = c.parseVerification(result); }
    catch (error) { evidence.verificationError = (error.message || 'invalid answer').slice(0, 120); }
  }
  return evidence;
}

function finalAnswer(message, transcript) {
  if (typeof message === 'string' && message.trim()) return message;
  if (!transcript) return '';
  const last = c.readJsonl(transcript).findLast(entry => entry?.type === 'assistant' &&
    c.resultText(entry.message?.content).trim());
  return c.resultText(last?.message?.content);
}

hook((event, cwd, root, state) => {
  if (!state || state.phase === 'reported') return;
  const { tool_name: tool, tool_input: input = {}, tool_response: result } = event;
  const row = { ts: new Date().toISOString(), phase: state.phase };
  if (event.hook_event_name === 'SubagentStop') {
    if (!event.agent_type) return;
    const name = event.agent_type.split(':').at(-1);
    const handback = event.agent_id && c.readActivity(root).findLast(item => item.kind === 'agent-handback' &&
      item.sessionId === event.session_id && item.agentId === event.agent_id);
    const answer = handback?.answer ?? finalAnswer(event.last_assistant_message, event.agent_transcript_path);
    if (!answer) return;
    Object.assign(row, agentEvidence(root, name, answer, null, event.agent_id), { answer });
  } else if (tool === 'SubagentHandback') {
    if (!event.agent_id || typeof input.message !== 'string' || !input.message.trim()) return;
    Object.assign(row, { kind: 'agent-handback', sessionId: event.session_id, agentId: event.agent_id, answer: input.message });
  } else if (tool === 'AskUserQuestion') {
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
    const agentId = result?.agentId ?? result?.agent_id;
    const stopped = agentId && c.readActivity(root).findLast(item => item.kind === 'agent' &&
      item.agentId === agentId && item.name === name && item.answer !== undefined);
    if (stopped && !stopped.verificationError) {
      if (!input.model || stopped.model === input.model) return;
      Object.assign(row, stopped, { model: input.model });
    } else {
      Object.assign(row, agentEvidence(root, name, result, input.model, agentId));
      if (stopped) Object.assign(row, { ts: stopped.ts, phase: stopped.phase, fingerprint: stopped.fingerprint });
    }
  } else return;
  c.appendActivity(root, row);
}, { onError: 'report' });
