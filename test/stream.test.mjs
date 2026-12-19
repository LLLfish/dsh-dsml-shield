import test from 'node:test';
import assert from 'node:assert/strict';
import { shieldStream } from '../lib/stream.js';
import { normalizeConfig } from '../lib/config.js';
import {
  VALID_REPLAY,
  collect,
  findBlockEnd,
  invalidToolArgumentsError,
  invalidToolArgumentsFinish,
  iterableFrom,
  joinTextDeltas,
  legacyMalformedResponseError,
  legacyMalformedResponseFinish,
  makeDsml,
  readFixture,
  splitReasoning,
  splitText,
  tools,
} from './helpers.mjs';

async function run(chunks, { terminalError = null, overrides = {}, options = {} } = {}) {
  const reports = [];
  const incidents = [];
  const config = normalizeConfig(overrides);
  const out = await collect(shieldStream(
    iterableFrom(chunks, terminalError),
    {
      tools,
      model: 'deepseek-flash',
      provider: 'opencode-go',
      sessionId: 'session-shield-test',
      ...options,
    },
    config,
    { report: (event) => reports.push(event), onIncident: (event) => incidents.push(event) },
  ));
  return { out, reports, incidents };
}

test('recovers a complete reasoning DSML block into a native tool call', async () => {
  const dsml = makeDsml();
  const reasoning = `I should call the tool.\n${dsml}`;
  const chunks = [{ type: 'block-start', index: 0, blockType: 'reasoning' }];
  splitReasoning(chunks, reasoning, 5);
  chunks.push(
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 20 } },
    { type: 'finish', reason: { kind: 'stop' }, replayState: VALID_REPLAY },
  );

  const { out, reports, incidents } = await run(chunks);
  const reasoningEnd = findBlockEnd(out, 0, 'reasoning');
  assert.ok(reasoningEnd);
  assert.equal(reasoningEnd.block.text, 'I should call the tool.\n');
  assert.equal(joinTextDeltas(out, 'reasoning'), 'I should call the tool.\n');
  assert.equal(/DSML/.test(reasoningEnd.block.text), false);

  const toolStart = out.find((chunk) => chunk.type === 'block-start' && chunk.blockType === 'tool-call');
  const toolDelta = out.find((chunk) => chunk.type === 'tool-call-delta');
  const toolEnd = out.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call');
  assert.ok(toolStart && toolDelta && toolEnd);
  assert.ok(toolStart.index > 0);
  assert.equal(toolStart.index, toolDelta.index);
  assert.equal(toolStart.index, toolEnd.index);
  assert.match(toolDelta.id, /^call_dsml_/);
  const args = JSON.parse(toolEnd.block.arguments);
  assert.equal(args.code, 'inspect(1)');
  assert.equal(args.description, 'Inspect the numeric value');
  assert.equal(toolDelta.argumentsDelta, toolEnd.block.arguments);

  const finish = out.at(-1);
  assert.deepEqual(finish, { type: 'finish', reason: { kind: 'tool-calls' } });
  assert.equal(Object.hasOwn(finish, 'replayState'), false);
  assert.equal(reports.some((event) => event.status === 'recovered'), true);
  assert.equal(incidents.length, 0);
});

test('text_2236 recovers through lenient parsing from small stream chunks', async () => {
  const raw = readFixture('text_2236.txt');
  const rootAt = raw.indexOf('<｜DSML｜ calls>');
  const chunks = [{ type: 'block-start', index: 0, blockType: 'text' }];
  splitText(chunks, raw, 11);
  chunks.push(
    { type: 'block-end', index: 0, block: { type: 'text', text: raw } },
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } },
    { type: 'finish', reason: { kind: 'stop' }, replayState: VALID_REPLAY },
  );

  const { out, reports, incidents } = await run(chunks);
  const textEnd = findBlockEnd(out, 0, 'text');
  assert.ok(textEnd);
  assert.equal(textEnd.block.text, raw.slice(0, rootAt));
  assert.equal(joinTextDeltas(out, 'text'), raw.slice(0, rootAt));
  assert.equal(/DSML/.test(textEnd.block.text), false);

  const toolEnd = out.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call');
  assert.ok(toolEnd);
  const args = JSON.parse(toolEnd.block.arguments);
  assert.equal(args.code.length, 251);
  assert.match(args.code, /export\.log/);
  assert.equal(args.timeoutMs, 10000);
  assert.deepEqual(out.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });
  assert.equal(reports.find((event) => event.status === 'recovered')?.lenient, true);
  assert.equal(incidents.length, 0);
});

test('normal text and native tool streams pass through byte-for-byte', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'plain ' },
    { type: 'text-delta', index: 0, text: 'answer' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'plain answer' } },
    { type: 'usage', usage: { inputTokens: 3, outputTokens: 4 } },
    { type: 'finish', reason: { kind: 'stop' }, replayState: VALID_REPLAY },
  ];
  const { out, incidents } = await run(chunks);
  assert.deepEqual(out, chunks);
  assert.equal(incidents.length, 0);

  const toolArgs = '{"code":"inspect(1)","description":"Inspect the value"}';
  const native = [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'call_native', name: 'run_code', argumentsDelta: toolArgs },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_native', name: 'run_code', arguments: toolArgs } },
    { type: 'finish', reason: { kind: 'tool-calls' }, replayState: VALID_REPLAY },
  ];
  const nativeResult = await run(native);
  assert.deepEqual(nativeResult.out, native);
  assert.equal(nativeResult.incidents.length, 0);
});

test('fenced DSML and explicit examples remain untouched', async () => {
  const text = `以下为 DSML 语法示例：\n${makeDsml()}\n\`\`\`text\n${makeDsml({ marker: '||DSML||' })}\n\`\`\`\n`;
  const chunks = [{ type: 'block-start', index: 0, blockType: 'text' }];
  splitText(chunks, text, 13);
  chunks.push(
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' }, replayState: VALID_REPLAY },
  );
  const { out, incidents } = await run(chunks);
  assert.deepEqual(out, chunks);
  assert.equal(incidents.length, 0);
});

test('orphan closing tags are cleaned, replayState is dropped, and an incident is raised', async () => {
  const raw = 'Done</｜DSML｜ parameter>';
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'Done<' },
    { type: 'text-delta', index: 0, text: '｜DSML｜ parameter>' },
    { type: 'block-end', index: 0, block: { type: 'text', text: raw } },
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } },
    { type: 'finish', reason: { kind: 'stop' }, replayState: VALID_REPLAY },
  ];
  const { out, reports, incidents } = await run(chunks);
  const textEnd = findBlockEnd(out, 0, 'text');
  assert.equal(textEnd.block.text, 'Done');
  assert.equal(joinTextDeltas(out, 'text'), 'Done');
  assert.equal(out.some((chunk) => JSON.stringify(chunk).includes('DSML')), false);
  assert.deepEqual(out.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  assert.equal(reports.some((event) => event.status === 'cleaned'), true);
  assert.deepEqual(incidents.map((event) => event.kind), ['orphan-cleaned']);
});

test('unclosed DSML is hidden, finishes successfully, and becomes a turn-guard incident', async () => {
  const text = [
    'Let me call.',
    '<｜DSML｜ calls>',
    '<｜DSML｜ invoke name="run_code">',
    '<｜DSML｜ parameter name="code" string="true">inspect(1)',
  ].join('\n');
  const chunks = [{ type: 'block-start', index: 0, blockType: 'text' }];
  splitText(chunks, text, 9);
  chunks.push(
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } },
    { type: 'finish', reason: { kind: 'stop' }, replayState: VALID_REPLAY },
  );

  const { out, reports, incidents } = await run(chunks);
  const textEnd = findBlockEnd(out, 0, 'text');
  assert.equal(textEnd.block.text, 'Let me call.\n');
  assert.equal(joinTextDeltas(out, 'text'), 'Let me call.\n');
  assert.equal(out.some((chunk) => JSON.stringify(chunk).includes('DSML')), false);
  const finish = out.at(-1);
  assert.deepEqual(finish, { type: 'finish', reason: { kind: 'stop' } });
  assert.equal(Object.hasOwn(finish, 'replayState'), false);
  assert.equal(out.some((chunk) => chunk.type === 'block-start' && chunk.blockType === 'tool-call'), false);
  assert.equal(reports.some((event) => event.status === 'unclosed'), true);
  assert.deepEqual(incidents.map((event) => event.kind), ['unclosed']);
});

test('a complete but schema-invalid DSML block is cleaned and left to turn-guard', async () => {
  const text = `Try this:\n${makeDsml({ tool: 'not_a_declared_tool' })}`;
  const chunks = [{ type: 'block-start', index: 0, blockType: 'text' }];
  splitText(chunks, text, 11);
  chunks.push(
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } },
    { type: 'finish', reason: { kind: 'stop' }, replayState: VALID_REPLAY },
  );
  const { out, incidents } = await run(chunks);
  const textEnd = findBlockEnd(out, 0, 'text');
  assert.equal(textEnd.block.text, 'Try this:\n');
  assert.equal(joinTextDeltas(out, 'text'), 'Try this:\n');
  assert.deepEqual(out.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  assert.equal(out.some((chunk) => chunk.type === 'tool-call-delta'), false);
  assert.deepEqual(incidents.map((event) => event.kind), ['parse-rejected']);
});

for (const [seq, codeLen, expectsDescription] of [
  [2125, 130, true],
  [3341, 342, true],
  [3448, 433, true],
  [3451, 436, true],
]) {
  test(`INVALID_TOOL_ARGUMENTS catch repairs invalid_${seq}_args and appends finish{tool-calls}`, async () => {
    const raw = readFixture(`invalid_${seq}_args.txt`);
    const chunks = [
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: `call_fixture_${seq}`, name: 'run_code', argumentsDelta: raw },
      { type: 'usage', usage: { inputTokens: 5, outputTokens: 6 } },
    ];
    const error = invalidToolArgumentsError();
    const { out, reports, incidents } = await run(chunks, { terminalError: error });

    const blockEnds = out.filter((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call');
    assert.equal(blockEnds.length, 1);
    const blockEnd = blockEnds[0];
    assert.equal(blockEnd.index, 0);
    assert.equal(blockEnd.block.id, `call_fixture_${seq}`);
    assert.equal(blockEnd.block.name, 'run_code');
    const args = JSON.parse(blockEnd.block.arguments);
    assert.equal(args.code.length, codeLen);
    assert.equal(typeof args.description, 'string');
    if (expectsDescription) assert.ok(args.description.length > 0);
    assert.equal(args.timeoutMs, seq === 2125 ? undefined : (seq === 3341 ? 10000 : 60000));
    assert.equal(/DSML/.test(args.code), false);
    assert.deepEqual(out.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });
    assert.equal(out.filter((chunk) => chunk.type === 'tool-call-delta').length, 1);
    assert.equal(reports.some((event) => event.status === 'repaired-args'), true);
    assert.equal(incidents.length, 0);
  });
}

for (const [seq, codeLen] of [[2125, 130], [3341, 342], [3448, 433], [3451, 436]]) {
  test(`runtime-converted INVALID_TOOL_ARGUMENTS finish chunk repairs invalid_${seq}_args`, async () => {
    const raw = readFixture(`invalid_${seq}_args.txt`);
    const chunks = [
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: `call_terminal_${seq}`, name: 'run_code', argumentsDelta: raw },
      { type: 'usage', usage: { inputTokens: 5, outputTokens: 6 } },
      invalidToolArgumentsFinish(),
    ];
    const { out, reports, incidents } = await run(chunks);
    const blockEnds = out.filter((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call');
    assert.equal(blockEnds.length, 1);
    assert.equal(blockEnds[0].block.id, `call_terminal_${seq}`);
    const args = JSON.parse(blockEnds[0].block.arguments);
    assert.equal(args.code.length, codeLen);
    assert.ok(args.description.length > 0);
    assert.deepEqual(out.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });
    assert.equal(out.some((chunk) => chunk.type === 'finish' && chunk.reason.kind === 'error'), false);
    assert.equal(reports.some((event) => event.status === 'repaired-args'), true);
    assert.equal(incidents.length, 0);
  });
}

test('a block-end with invalid JSON and DSML is repaired before it is yielded', async () => {
  const raw = readFixture('invalid_2125_args.txt');
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'call_fixture', name: 'run_code', argumentsDelta: raw },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_fixture', name: 'run_code', arguments: raw } },
    { type: 'finish', reason: { kind: 'tool-calls' }, replayState: VALID_REPLAY },
  ];
  const { out, reports } = await run(chunks);
  const blockEnd = out.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call');
  assert.equal(JSON.parse(blockEnd.block.arguments).code.length, 130);
  assert.equal(reports.some((event) => event.status === 'repaired-args'), true);
  assert.equal(Object.hasOwn(out.at(-1), 'replayState'), false);
});

test('legacy 0.2.1/0.2.2 MALFORMED_RESPONSE finish chunk repairs a DSML-contaminated tool call', async () => {
  const raw = readFixture('invalid_2125_args.txt');
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'call_legacy_finish', name: 'run_code', argumentsDelta: raw },
    { type: 'usage', usage: { inputTokens: 5, outputTokens: 6 } },
    legacyMalformedResponseFinish(),
  ];
  const { out, reports, incidents } = await run(chunks);
  const blockEnd = out.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call');
  assert.ok(blockEnd);
  assert.equal(blockEnd.block.id, 'call_legacy_finish');
  assert.equal(JSON.parse(blockEnd.block.arguments).code.length, 130);
  assert.deepEqual(out.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });
  assert.equal(reports.some((event) => event.status === 'repaired-args'), true);
  assert.equal(incidents.length, 0);
});

test('legacy MALFORMED_RESPONSE thrown by a custom/early adapter also uses the same repair gate', async () => {
  const raw = readFixture('invalid_3341_args.txt');
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'call_legacy_throw', name: 'run_code', argumentsDelta: raw },
  ];
  const { out, reports } = await run(chunks, { terminalError: legacyMalformedResponseError() });
  const blockEnd = out.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call');
  assert.ok(blockEnd);
  assert.equal(JSON.parse(blockEnd.block.arguments).code.length, 342);
  assert.deepEqual(out.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });
  assert.equal(reports.some((event) => event.status === 'repaired-args'), true);
});

test('legacy MALFORMED_RESPONSE with no open tool call is passed through untouched', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'plain' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'plain' } },
    legacyMalformedResponseFinish(),
  ];
  const { out, reports, incidents } = await run(chunks);
  assert.deepEqual(out, chunks);
  assert.equal(reports.some((event) => event.status === 'repaired-args'), false);
  assert.equal(incidents.length, 0);
});

test('unrepairable INVALID_TOOL_ARGUMENTS is rethrown and recorded for turn-guard', async () => {
  const error = invalidToolArgumentsError();
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'call_bad', name: 'run_code', argumentsDelta: '{"code":"x</｜DSML｜ junk' },
  ];
  const incidents = [];
  const reports = [];
  const config = normalizeConfig({});
  await assert.rejects(
    async () => collect(shieldStream(iterableFrom(chunks, error), {
      tools, model: 'deepseek-flash', provider: 'opencode-go', sessionId: 'session-shield-test',
    }, config, {
      report: (event) => reports.push(event),
      onIncident: (event) => incidents.push(event),
    })),
    (thrown) => thrown === error,
  );
  assert.deepEqual(incidents.map((event) => event.kind), ['args-unrepaired']);
  assert.equal(reports.some((event) => event.status === 'rejected-args'), true);
});

test('disabling reasoning recovery cleans and reports instead of executing a call', async () => {
  const dsml = makeDsml();
  const reasoning = `Should call.\n${dsml}`;
  const chunks = [{ type: 'block-start', index: 0, blockType: 'reasoning' }];
  splitReasoning(chunks, reasoning, 23);
  chunks.push(
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } },
    { type: 'finish', reason: { kind: 'stop' }, replayState: VALID_REPLAY },
  );
  const { out, incidents } = await run(chunks, { overrides: { recoverToolCallsFromReasoning: false } });
  assert.equal(out.some((chunk) => chunk.type === 'tool-call-delta'), false);
  assert.equal(findBlockEnd(out, 0, 'reasoning').block.text, 'Should call.\n');
  assert.deepEqual(out.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  assert.deepEqual(incidents.map((event) => event.kind), ['parse-rejected']);
});

test('disabling residual cleanup leaves orphan markup untouched', async () => {
  const raw = 'Done</｜DSML｜ parameter>';
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: raw },
    { type: 'block-end', index: 0, block: { type: 'text', text: raw } },
    { type: 'finish', reason: { kind: 'stop' }, replayState: VALID_REPLAY },
  ];
  const { out, incidents } = await run(chunks, { overrides: { sanitizeResidualMarkup: false } });
  assert.deepEqual(out, chunks);
  assert.equal(incidents.length, 0);
});
