import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig } from '../lib/config.js';
import { createTurnGuard } from '../lib/turn-guard.js';

function agentWithInject(injected, { throwOnInject = false } = {}) {
  return {
    id: 'session-guard-test',
    inject(message) {
      if (throwOnInject) throw new Error('inject seam failed');
      injected.push(message);
    },
  };
}

const activeSignal = () => new AbortController().signal;

test('turn-guard injects one runtime-context correction and caps the turn at one by default', () => {
  const guard = createTurnGuard(normalizeConfig({}));
  const injected = [];
  const agent = agentWithInject(injected);

  guard.noteIncident('session-guard-test', { kind: 'unclosed' });
  guard.handleTurnStopping({ agent, turn: 1, signal: activeSignal() });
  assert.equal(injected.length, 1);
  const message = injected[0];
  assert.equal(message.role, 'user');
  assert.deepEqual(message.source, { kind: 'runtime-context' });
  assert.equal(typeof message.id, 'string');
  assert.ok(message.id.length > 10);
  assert.equal(Array.isArray(message.content), true);
  assert.equal(message.content[0].type, 'text');
  assert.match(message.content[0].text, /原生工具调用/);
  assert.match(message.content[0].text, /没有执行/);
  assert.equal(Object.isFrozen(message), true);

  guard.noteIncident('session-guard-test', { kind: 'unclosed' });
  guard.handleTurnStopping({ agent, turn: 1, signal: activeSignal() });
  assert.equal(injected.length, 1);
  assert.equal(guard._counts.get('session-guard-test').count, 1);
});

test('maxCorrectionsPerTurn=2 gives one bounded escalation and then stops', () => {
  const guard = createTurnGuard(normalizeConfig({ maxCorrectionsPerTurn: 2 }));
  const injected = [];
  const agent = agentWithInject(injected);
  for (let i = 0; i < 3; i += 1) {
    guard.noteIncident('session-guard-test', { kind: 'parse-rejected' });
    guard.handleTurnStopping({ agent, turn: 7, signal: activeSignal() });
  }
  assert.equal(injected.length, 2);
  assert.match(injected[1].content[0].text, /第二次纠正/);
  assert.equal(guard._counts.get('session-guard-test').count, 2);
  assert.equal(guard._pending.size, 0);
});

test('a committed tool-call clears the pending incident before turn-stopping', () => {
  const guard = createTurnGuard(normalizeConfig({}));
  const injected = [];
  const agent = agentWithInject(injected);
  guard.noteIncident('session-guard-test', { kind: 'unclosed' });
  guard.observeSessionEvent({ id: 'session-guard-test' }, {
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'tool-call' }] } },
  });
  guard.handleTurnStopping({ agent, turn: 1, signal: activeSignal() });
  assert.equal(injected.length, 0);
  assert.equal(guard._pending.size, 0);
});

test('a non-tool assistant message does not clear the incident', () => {
  const guard = createTurnGuard(normalizeConfig({}));
  const injected = [];
  const agent = agentWithInject(injected);
  guard.noteIncident('session-guard-test', { kind: 'unclosed' });
  guard.observeSessionEvent({ id: 'session-guard-test' }, {
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: 'plain' }] } },
  });
  guard.handleTurnStopping({ agent, turn: 1, signal: activeSignal() });
  assert.equal(injected.length, 1);
});

test('turn boundaries clear incidents and reset the per-turn budget', () => {
  const guard = createTurnGuard(normalizeConfig({}));
  const injected = [];
  const agent = agentWithInject(injected);
  guard.noteIncident('session-guard-test', { kind: 'unclosed' });
  guard.handleTurnStopping({ agent, turn: 1, signal: activeSignal() });
  assert.equal(injected.length, 1);

  guard.noteIncident('session-guard-test', { kind: 'unclosed' });
  guard.observeSessionEvent({ id: 'session-guard-test' }, { type: 'turn/end', data: { turn: 1 } });
  assert.equal(guard._pending.size, 0);

  guard.observeSessionEvent({ id: 'session-guard-test' }, { type: 'turn/start', data: { turn: 2 } });
  guard.noteIncident('session-guard-test', { kind: 'unclosed' });
  guard.handleTurnStopping({ agent, turn: 2, signal: activeSignal() });
  assert.equal(injected.length, 2);
  assert.deepEqual(guard._counts.get('session-guard-test'), { turn: 2, count: 1 });
});

test('inject failures are contained and still count against the bound', () => {
  const reports = [];
  const guard2 = createTurnGuard(normalizeConfig({}), { report: (event) => reports.push(event) });
  const failing = agentWithInject([], { throwOnInject: true });
  guard2.noteIncident('session-guard-test', { kind: 'unclosed' });
  assert.doesNotThrow(() => guard2.handleTurnStopping({ agent: failing, turn: 1, signal: activeSignal() }));
  assert.equal(guard2._counts.get('session-guard-test').count, 1);
  assert.equal(guard2._pending.size, 0);
  assert.equal(reports.some((event) => event.status === 'correction-error'), true);

  guard2.noteIncident('session-guard-test', { kind: 'unclosed' });
  guard2.handleTurnStopping({ agent: failing, turn: 1, signal: activeSignal() });
  assert.equal(guard2._counts.get('session-guard-test').count, 1);
});

test('disabled self-heal or zero budget stores no incident; aborted turns do not inject', () => {
  const disabled = createTurnGuard(normalizeConfig({ selfHealOnSilentCompletion: false }));
  disabled.noteIncident('session-guard-test', { kind: 'unclosed' });
  assert.equal(disabled._pending.size, 0);

  const zero = createTurnGuard(normalizeConfig({ maxCorrectionsPerTurn: 0 }));
  zero.noteIncident('session-guard-test', { kind: 'unclosed' });
  assert.equal(zero._pending.size, 0);

  const guard = createTurnGuard(normalizeConfig({}));
  const injected = [];
  const agent = agentWithInject(injected);
  const abort = new AbortController();
  abort.abort();
  guard.noteIncident('session-guard-test', { kind: 'unclosed' });
  guard.handleTurnStopping({ agent, turn: 1, signal: abort.signal });
  assert.equal(injected.length, 0);
  assert.equal(guard._pending.size, 0);
});

test('agent.session.id is a fallback when agent.id is absent', () => {
  const guard = createTurnGuard(normalizeConfig({}));
  const injected = [];
  const agent = {
    session: { id: 'session-guard-test' },
    inject(message) { injected.push(message); },
  };
  guard.noteIncident('session-guard-test', { kind: 'unclosed' });
  guard.handleTurnStopping({ agent, turn: 1, signal: activeSignal() });
  assert.equal(injected.length, 1);
});
