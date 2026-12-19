/**
 * Bounded same-turn self-heal for DSML leakage that could not be recovered.
 *
 * A stream-side incident is remembered per session. When the agent reaches
 * `agent/turn-stopping` with no injected work already pending, the guard
 * queues one short correction through `agent.inject()` (next-step without
 * waking the driver). The loop re-checks its inbox after the serial
 * turn-stopping dispatch and continues in the same turn. A tool-call commit
 * or the turn boundary clears the incident; the per-turn counter is capped.
 */
import { randomUUID } from 'node:crypto';
import { DEFAULT_CORRECTION_TEXT } from './config.js';

function correctionBody(incident, config, count) {
  const base = config.correctionText || DEFAULT_CORRECTION_TEXT;
  if (count > 0) {
    return `${base} 这是本 turn 内的第二次纠正，也是最后一次：这一步只发一个原生工具调用，不要解释。`;
  }
  return base;
}

function correctionMessage(text) {
  const block = Object.freeze({ type: 'text', text: String(text) });
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([block]),
    // Producer-owned kind accepted by the v4 session format. Never `plugin`.
    source: Object.freeze({ kind: 'runtime-context' }),
  });
}

function hasToolCall(message) {
  return Boolean(message && Array.isArray(message.content)
    && message.content.some((block) => block && block.type === 'tool-call'));
}

export function createTurnGuard(config, { report = () => {} } = {}) {
  const pending = new Map();
  const counts = new Map();
  const safeReport = (event) => {
    try { report(event); } catch { /* diagnostics must not affect the turn */ }
  };

  function clearIncident(sessionId, reason) {
    if (!sessionId) return;
    if (pending.delete(sessionId)) safeReport({ status: 'incident-cleared', reason });
  }

  function noteIncident(sessionId, incident = {}) {
    try {
      if (!config.selfHealOnSilentCompletion || config.maxCorrectionsPerTurn <= 0 || !sessionId) return;
      pending.set(sessionId, {
        kind: typeof incident.kind === 'string' ? incident.kind : 'unrecovered-dsml',
        at: Date.now(),
      });
      safeReport({ status: 'incident', kind: incident.kind || 'unrecovered-dsml' });
    } catch {
      /* an incident is advisory only */
    }
  }

  function observeSessionEvent(session, event) {
    try {
      const sessionId = session && typeof session.id === 'string' ? session.id : '';
      if (!sessionId || !event) return;
      if (event.type === 'turn/start' || event.type === 'turn/end') {
        pending.delete(sessionId);
        counts.delete(sessionId);
        return;
      }
      if (event.type === 'assistant/message') {
        const message = event.data && event.data.message;
        if (hasToolCall(message)) clearIncident(sessionId, 'tool-call-committed');
        return;
      }
      if (event.type === 'tool/call') clearIncident(sessionId, 'tool-call-observed');
    } catch {
      /* post-commit observer must never disturb the session feed */
    }
  }

  function handleTurnStopping(payload) {
    try {
      const agent = payload && payload.agent;
      if (!agent) return;
      const sessionId = typeof agent.id === 'string'
        ? agent.id
        : (agent.session && typeof agent.session.id === 'string' ? agent.session.id : '');
      if (!sessionId || !pending.has(sessionId)) return;
      const incident = pending.get(sessionId);

      if (payload.signal && payload.signal.aborted) {
        pending.delete(sessionId);
        return;
      }
      if (!config.selfHealOnSilentCompletion || config.maxCorrectionsPerTurn <= 0) {
        pending.delete(sessionId);
        return;
      }
      if (typeof agent.inject !== 'function') {
        pending.delete(sessionId);
        safeReport({ status: 'correction-unavailable', sessionId });
        return;
      }

      const turn = payload.turn;
      const used = counts.get(sessionId);
      const count = used && used.turn === turn ? used.count : 0;
      if (count >= config.maxCorrectionsPerTurn) {
        pending.delete(sessionId);
        safeReport({ status: 'correction-limit', turn, count });
        return;
      }

      const nextCount = count + 1;
      // Count an attempted injection even if agent.inject() throws, so a
      // broken seam cannot turn the guard into an unbounded retry loop.
      counts.set(sessionId, { turn, count: nextCount });
      pending.delete(sessionId);
      try {
        agent.inject(correctionMessage(correctionBody(incident, config, count)));
        safeReport({ status: 'correction-injected', turn, count: nextCount });
      } catch {
        safeReport({ status: 'correction-error', turn, count: nextCount });
      }
    } catch {
      safeReport({ status: 'turn-guard-error' });
    }
  }

  return {
    noteIncident,
    observeSessionEvent,
    handleTurnStopping,
    clearIncident,
    // Exposed for tests and read-only diagnostics only.
    _pending: pending,
    _counts: counts,
  };
}
