/**
 * These tests must import the real BlockAssembler from the running 0.3.0-rc.3
 * app.asar. Plain Node cannot read app.asar, so this file is run through
 * Electron-as-Node by `npm run test:runtime` (or it is skipped under plain Node).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { shieldStream } from '../lib/stream.js';
import { normalizeConfig } from '../lib/config.js';
import {
  VALID_REPLAY,
  collect,
  invalidToolArgumentsError,
  invalidToolArgumentsFinish,
  iterableFrom,
  makeDsml,
  readFixture,
  splitReasoning,
  tools,
} from './helpers.mjs';

const candidates = [];
if (process.env.DSH_INSTALL_DIR) {
  candidates.push(path.resolve(
    process.env.DSH_INSTALL_DIR,
    '..',
    'dsh-llm',
    'lib',
    'types',
    'assembler.js',
  ));
}
if (process.env.DSH_NODE_EXECUTABLE) {
  candidates.push(path.resolve(
    path.dirname(process.env.DSH_NODE_EXECUTABLE),
    'resources',
    'app.asar',
    'dsh',
    'node_modules',
    '@deepseek-ai',
    'dsh-llm',
    'lib',
    'types',
    'assembler.js',
  ));
}

let BlockAssembler = null;
let unavailableReason = '';
for (const candidate of candidates) {
  try {
    if (!fs.existsSync(candidate)) continue;
    const module = await import(pathToFileURL(candidate).href);
    if (module.BlockAssembler) {
      BlockAssembler = module.BlockAssembler;
      break;
    }
  } catch (error) {
    unavailableReason = String(error?.message || error);
  }
}
if (!BlockAssembler && !unavailableReason) unavailableReason = 'no readable app.asar from plain Node';
const skip = BlockAssembler ? false : `real BlockAssembler unavailable; run npm run test:runtime (${unavailableReason})`;

const config = normalizeConfig({});
const options = {
  tools,
  model: 'deepseek-flash',
  provider: 'opencode-go',
  sessionId: 'session-runtime-test',
};

async function assemble(chunks, terminalError = null) {
  const out = await collect(shieldStream(iterableFrom(chunks, terminalError), options, config, {}));
  const assembler = new BlockAssembler();
  for (const chunk of out) assembler.push(chunk);
  return { out, assembler, blocks: assembler.blocks() };
}

test('real 0.3.0-rc.3 BlockAssembler turns recovered reasoning into a tool-call block', {
  skip,
}, async () => {
  const dsml = makeDsml();
  const reasoning = `I should call the tool.\n${dsml}`;
  const chunks = [{ type: 'block-start', index: 0, blockType: 'reasoning' }];
  splitReasoning(chunks, reasoning, 6);
  chunks.push(
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 20 } },
    { type: 'finish', reason: { kind: 'stop' }, replayState: VALID_REPLAY },
  );
  const { assembler, blocks } = await assemble(chunks);
  assert.equal(assembler.finish.kind, 'tool-calls');
  assert.equal(assembler.replayState, undefined);
  const reasoningBlock = blocks.find((block) => block.type === 'reasoning');
  assert.equal(reasoningBlock.text, 'I should call the tool.\n');
  const call = blocks.find((block) => block.type === 'tool-call');
  assert.ok(call);
  assert.match(call.id, /^call_dsml_/);
  assert.equal(JSON.parse(call.arguments).code, 'inspect(1)');
  const message = assembler.message({ provider: 'opencode-go', model: 'deepseek-flash' });
  assert.equal(message.role, 'assistant');
  assert.equal(message.source.kind, 'model');
  assert.equal(message.content.some((block) => block.type === 'tool-call'), true);
});

test('real BlockAssembler accepts lenient text_2236 recovery without leaking markup', {
  skip,
}, async () => {
  const raw = readFixture('text_2236.txt');
  const rootAt = raw.indexOf('<｜DSML｜ calls>');
  const chunks = [{ type: 'block-start', index: 0, blockType: 'text' }];
  for (let i = 0; i < raw.length; i += 19) {
    chunks.push({ type: 'text-delta', index: 0, text: raw.slice(i, i + 19) });
  }
  chunks.push(
    { type: 'block-end', index: 0, block: { type: 'text', text: raw } },
    { type: 'finish', reason: { kind: 'stop' }, replayState: VALID_REPLAY },
  );
  const { assembler, blocks } = await assemble(chunks);
  assert.equal(assembler.finish.kind, 'tool-calls');
  assert.equal(assembler.replayState, undefined);
  const textBlock = blocks.find((block) => block.type === 'text');
  assert.equal(textBlock.text, raw.slice(0, rootAt));
  assert.equal(/DSML/.test(textBlock.text), false);
  const call = blocks.find((block) => block.type === 'tool-call');
  const args = JSON.parse(call.arguments);
  assert.equal(args.code.length, 251);
  assert.equal(args.timeoutMs, 10000);
});

for (const [seq, codeLen] of [[2125, 130], [3341, 342], [3448, 433], [3451, 436]]) {
  test(`real BlockAssembler accepts runtime-converted INVALID_TOOL_ARGUMENTS for invalid_${seq}_args`, { skip }, async () => {
    const raw = readFixture(`invalid_${seq}_args.txt`);
    const chunks = [
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: `call_fixture_${seq}`, name: 'run_code', argumentsDelta: raw },
      { type: 'usage', usage: { inputTokens: 5, outputTokens: 6 } },
      invalidToolArgumentsFinish(),
    ];
    const { assembler, blocks } = await assemble(chunks);
    assert.equal(assembler.finish.kind, 'tool-calls');
    assert.equal(assembler.replayState, undefined);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].type, 'tool-call');
    assert.equal(blocks[0].id, `call_fixture_${seq}`);
    const args = JSON.parse(blocks[0].arguments);
    assert.equal(args.code.length, codeLen);
    assert.ok(args.description.length > 0);
  });
}

test('real BlockAssembler also accepts a directly thrown INVALID_TOOL_ARGUMENTS after catch repair', { skip }, async () => {
  const raw = readFixture('invalid_2125_args.txt');
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'call_fixture_2125', name: 'run_code', argumentsDelta: raw },
    { type: 'usage', usage: { inputTokens: 5, outputTokens: 6 } },
  ];
  const { assembler, blocks } = await assemble(chunks, invalidToolArgumentsError());
  assert.equal(assembler.finish.kind, 'tool-calls');
  assert.equal(JSON.parse(blocks[0].arguments).code.length, 130);
});

test('real BlockAssembler preserves replayState for an untouched stream', { skip }, async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'plain' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'plain' } },
    { type: 'finish', reason: { kind: 'stop' }, replayState: VALID_REPLAY },
  ];
  const { assembler, blocks } = await assemble(chunks);
  assert.equal(blocks[0].text, 'plain');
  assert.deepEqual(assembler.replayState, VALID_REPLAY);
});
