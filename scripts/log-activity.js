'use strict';

const c = require('./core');
const ws = require('./workspace');
const { hook } = require('./shell');

function agentEvidence(root, state, name, result, model, agentId, start, requireStart = false) {
  const evidence = { kind: 'agent', name, model: model || null, fingerprint: ws.codeFingerprint(root, state),
    ...(agentId ? { agentId } : {}) };
  if (name === 'requirements-verifier') {
    if ((start || requireStart) && evidence.fingerprint !== start?.fingerprint) evidence.fingerprint = null;
    try { evidence.verification = c.parseVerification(result); }
    catch (error) { evidence.verificationError = (error.message || 'invalid answer').slice(0, 120); }
  } else if (['code-reviewer', 'security-reviewer'].includes(name)) {
    evidence.reviewVerdict = /(?:^|\n)kodforge-review: (clean|findings)$/.exec(c.resultText(result).trim())?.[1] ?? null;
  }
  return evidence;
}

function finalAnswer(message, entries) {
  if (typeof message === 'string' && message.trim()) return message;
  const last = entries.findLast(entry => entry?.type === 'assistant' &&
    c.resultText(entry.message?.content).trim());
  return c.resultText(last?.message?.content);
}

function observedModel(value) {
  return typeof value === 'string' && /^[\w][\w.:/@+\[\]-]*$/.test(value) && value.toLowerCase() !== 'unknown'
    ? value : null;
}

hook((event, cwd, root, state) => {
  if (!state || state.phase === 'reported') return;
  const { tool_name: tool, tool_input: input = {}, tool_response: result } = event;
  const row = { ts: new Date().toISOString(), phase: state.phase, sessionId: event.session_id };
  function agentRun(agentId) {
    if (!agentId) return [];
    const rows = c.readActivity(root).filter(item => item.sessionId === event.session_id && item.agentId === agentId);
    return rows.slice(Math.max(0, rows.findLastIndex(item => item.kind === 'agent-start')));
  }
  if (event.hook_event_name === 'SubagentStart') {
    if (!event.agent_id || !event.agent_type) return;
    const name = event.agent_type.split(':').at(-1);
    Object.assign(row, { kind: 'agent-start', name, agentId: event.agent_id });
    if (name === 'requirements-verifier') row.fingerprint = ws.codeFingerprint(root, state);
  } else if (event.hook_event_name === 'SubagentStop') {
    if (!event.agent_type) return;
    const name = event.agent_type.split(':').at(-1);
    const run = agentRun(event.agent_id);
    const handback = run.findLast(item => item.kind === 'agent-handback');
    const entries = event.agent_transcript_path ? c.readJsonl(event.agent_transcript_path) : [];
    const answer = handback?.answer ?? finalAnswer(event.last_assistant_message, entries);
    if (!answer) return;
    const last = entries.findLast(entry => entry?.type === 'assistant' && observedModel(entry.message?.model));
    const actualModel = observedModel(last?.message?.model);
    const start = run.find(item => item.kind === 'agent-start' && item.name === name);
    Object.assign(row, agentEvidence(root, state, name, answer, null, event.agent_id, start, true), { answer, actualModel });
  } else if (tool === 'SubagentHandback') {
    if (!event.agent_id || typeof input.message !== 'string' || !input.message.trim()) return;
    Object.assign(row, { kind: 'agent-handback', agentId: event.agent_id, answer: input.message });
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
    const riskAnswer = answered.find(([question]) => question === 'Continue the kodforge run despite the reported risk?')?.[1];
    if (state.auto && riskAnswer !== undefined) Object.assign(row, {
      riskApproved: riskAnswer === 'Continue', fingerprint: ws.codeFingerprint(root, state)
    });
  } else if (tool === 'Skill' && input.skill) {
    Object.assign(row, { kind: 'skill', name: input.skill.split(':').at(-1), fingerprint: ws.codeFingerprint(root, state) });
  } else if (['Agent', 'Task'].includes(tool) && input.subagent_type) {
    const name = input.subagent_type.split(':').at(-1);
    if (typeof result === 'string' ? name !== 'requirements-verifier'
      : result?.status && result.status !== 'completed') return;
    const agentId = result?.agentId ?? result?.agent_id;
    const run = agentRun(agentId);
    const start = run.find(item => item.kind === 'agent-start' && item.name === name);
    const stopped = run.findLast(item => item.kind === 'agent' && item.name === name && item.answer !== undefined);
    const actualModel = stopped?.actualModel || observedModel(result?.resolvedModel);
    if (!start && !stopped && name === 'requirements-verifier' && c.readActivity(root).some(item =>
      item.kind === 'agent-start' && item.name === name && item.sessionId === event.session_id &&
      item.phase === state.phase)) return;
    if (stopped && !stopped.verificationError) {
      const model = input.model || stopped.model;
      if (stopped.model === model && stopped.actualModel === actualModel) return;
      Object.assign(row, stopped, { model, actualModel });
    } else {
      Object.assign(row, agentEvidence(root, state, name, result, input.model, agentId, start), { actualModel });
      if (stopped) Object.assign(row, { ts: stopped.ts, phase: stopped.phase, fingerprint: stopped.fingerprint });
    }
  } else return;
  c.appendActivity(root, row);
}, { onError: 'report' });
