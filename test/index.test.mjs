import test from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../index.js';
import {
  collect,
  iterableFrom,
  joinTextDeltas,
  tools,
} from './helpers.mjs';

function makeContext() {
  const handlers = {};
  const logs = [];
  return {
    handlers,
    logs,
    logger: { info(message) { logs.push(message); } },
    on(name, handler) {
      (handlers[name] ||= []).push(handler);
      return () => {
        const index = handlers[name].indexOf(handler);
        if (index >= 0) handlers[name].splice(index, 1);
      };
    },
  };
}

function consume(handler, options, source) {
  let calls = 0;
  const result = handler(options, () => {
    calls += 1;
    return source;
  });
  return { result, calls };
}

test('apply registers all three seams and llm/stream returns an AsyncIterable synchronously', async () => {
  const ctx = makeContext();
  apply(ctx, {});
  assert.equal(ctx.handlers['llm/stream'].length, 1);
  assert.equal(ctx.handlers['session/event'].length, 1);
  assert.equal(ctx.handlers['agent/turn-stopping'].length, 1);

  const source = (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: 'plain' };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'plain' } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();
  const { result, calls } = consume(ctx.handlers['llm/stream'][0], {
    model: 'deepseek-flash', provider: 'opencode-go', sessionId: 's1', tools,
  }, source);
  assert.equal(calls, 1);
  assert.equal(typeof result.then, 'undefined');
  assert.equal(typeof result[Symbol.asyncIterator], 'function');
  const chunks = await collect(result);
  assert.equal(chunks.length, 4);
});

test('purpose requests and non-deepseek models are passed through without wrapping', () => {
  const ctx = makeContext();
  apply(ctx, {});
  const handler = ctx.handlers['llm/stream'][0];
  const source = (async function* () { /* empty */ })();

  const auxiliary = consume(handler, {
    model: 'deepseek-flash', provider: 'opencode-go', purpose: 'session-title',
  }, source);
  assert.equal(auxiliary.calls, 1);
  assert.equal(auxiliary.result, source);

  const otherModel = consume(handler, {
    model: 'qwen4-35b-a3b-balanced', provider: 'local', sessionId: 's1', tools,
  }, source);
  assert.equal(otherModel.calls, 1);
  assert.equal(otherModel.result, source);
});

test('enabled=false registers nothing', () => {
  const ctx = makeContext();
  apply(ctx, { enabled: false });
  assert.deepEqual(ctx.handlers, {});
  assert.equal(ctx.logs.some((line) => line.includes('status=disabled')), true);
});

test('an unrecovered text leak flows through session/event into agent.inject', async () => {
  const ctx = makeContext();
  apply(ctx, {});
  const [llmHandler] = ctx.handlers['llm/stream'];
  const [eventHandler] = ctx.handlers['session/event'];
  const [stopHandler] = ctx.handlers['agent/turn-stopping'];
  const sessionId = 'session-wired';
  const text = 'Let me call.\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="run_code">\n<｜DSML｜ parameter name="code" string="true">inspect(1)';
  const stream = iterableFrom([
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);
  const { result } = consume(llmHandler, {
    model: 'deepseek-flash', provider: 'opencode-go', sessionId, tools,
  }, stream);
  const chunks = await collect(result);
  assert.equal(joinTextDeltas(chunks, 'text'), 'Let me call.\n');

  eventHandler({ id: sessionId }, {
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Let me call.\n' }] } },
  });
  const injected = [];
  stopHandler({
    agent: { id: sessionId, inject: (message) => injected.push(message) },
    turn: 1,
    signal: new AbortController().signal,
  });
  assert.equal(injected.length, 1);
  assert.deepEqual(injected[0].source, { kind: 'runtime-context' });
  assert.match(injected[0].content[0].text, /原生工具调用/);
  // Logs carry statuses only: no model text or argument contents.
  assert.equal(ctx.logs.some((line) => line.includes('Let me call')), false);
  assert.equal(ctx.logs.some((line) => line.includes('inspect(1)')), false);
  assert.equal(ctx.logs.some((line) => line.includes('status=incident')), true);
  assert.equal(ctx.logs.some((line) => line.includes('status=correction-injected')), true);
});
