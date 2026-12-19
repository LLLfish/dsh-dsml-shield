/**
 * Real `@deepseek-ai/dsh-llm` compatibility matrix, installed side by side by
 * `npm install --prefix <dir> @deepseek-ai/dsh-llm@<version>` under the
 * sibling `dsml-shield-compat/llm-<version>` directory.
 *
 *   node --test test/compat-matrix.test.mjs
 *   DSH_SHIELD_COMPAT_ROOT=C:\path\to\compat node --test test/compat-matrix.test.mjs
 *
 * Missing versions are reported as skipped rather than silently claimed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { shieldStream } from '../lib/stream.js';
import { normalizeConfig } from '../lib/config.js';
import {
  pluginRoot,
  readFixture,
  splitReasoning,
  collect,
  invalidToolArgumentsFinish,
  legacyMalformedResponseFinish,
  makeDsml,
  tools,
  VALID_REPLAY,
  iterableFrom,
} from './helpers.mjs';

const config = normalizeConfig({});
const optionsFor = (version) => ({
  tools,
  model: 'deepseek-flash',
  provider: 'opencode-go',
  sessionId: `session-compat-${version}`,
});

async function assemble(BlockAssembler, version, chunks, terminalError = null) {
  const out = await collect(shieldStream(
    iterableFrom(chunks, terminalError),
    optionsFor(version),
    config,
    {},
  ));
  const assembler = new BlockAssembler();
  for (const chunk of out) assembler.push(chunk);
  return { out, assembler, blocks: assembler.blocks() };
}

const compatRoot = process.env.DSH_SHIELD_COMPAT_ROOT
  || path.resolve(pluginRoot, '..', 'dsml-shield-compat');
const versions = [
  ['0.2.1-rc.5', legacyMalformedResponseFinish()],
  ['0.2.2-rc.5', legacyMalformedResponseFinish()],
  ['0.3.0-rc.2', invalidToolArgumentsFinish()],
  ['0.3.0-rc.3', invalidToolArgumentsFinish()],
  ['0.3.0-rc.4', invalidToolArgumentsFinish()],
];

for (const [version, terminalFinish] of versions) {
  const packageDir = path.join(
    compatRoot,
    `llm-${version}`,
    'node_modules',
    '@deepseek-ai',
    'dsh-llm',
  );
  const manifestPath = path.join(packageDir, 'package.json');
  const assemblerPath = path.join(packageDir, 'lib', 'types', 'assembler.js');
  if (!fs.existsSync(manifestPath) || !fs.existsSync(assemblerPath)) {
    test(`BlockAssembler ${version} compatibility`, {
      skip: `missing ${manifestPath}; install @deepseek-ai/dsh-llm@${version} into the sibling dsml-shield-compat directory`,
    }, () => {});
    continue;
  }
  let BlockAssembler;
  try {
    ({ BlockAssembler } = await import(pathToFileURL(assemblerPath).href));
  } catch (error) {
    test(`BlockAssembler ${version} compatibility`, {
      skip: `could not import ${assemblerPath}: ${String(error?.message || error)}`,
    }, () => {});
    continue;
  }

  test(`${version}: real BlockAssembler recovers reasoning DSML and drops replayState`, async () => {
    const installed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).version;
    assert.equal(installed, version);
    const reasoning = `I should call.\n${makeDsml({ marker: '||DSML||' })}`;
    const chunks = [{ type: 'block-start', index: 0, blockType: 'reasoning' }];
    splitReasoning(chunks, reasoning, 7);
    chunks.push(
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } },
      { type: 'finish', reason: { kind: 'stop' }, replayState: VALID_REPLAY },
    );
    const { assembler, blocks } = await assemble(BlockAssembler, version, chunks);
    assert.equal(assembler.finish.kind, 'tool-calls');
    assert.equal(assembler.replayState, undefined);
    assert.equal(blocks.find((block) => block.type === 'reasoning').text, 'I should call.\n');
    assert.equal(JSON.parse(blocks.find((block) => block.type === 'tool-call').arguments).code, 'inspect(1)');
  });

  test(`${version}: real BlockAssembler assembles lenient text_2236`, async () => {
    const raw = readFixture('text_2236.txt');
    const rootAt = raw.indexOf('<｜DSML｜ calls>');
    const chunks = [{ type: 'block-start', index: 0, blockType: 'text' }];
    for (let i = 0; i < raw.length; i += 19) chunks.push({ type: 'text-delta', index: 0, text: raw.slice(i, i + 19) });
    chunks.push(
      { type: 'block-end', index: 0, block: { type: 'text', text: raw } },
      { type: 'finish', reason: { kind: 'stop' }, replayState: VALID_REPLAY },
    );
    const { assembler, blocks } = await assemble(BlockAssembler, version, chunks);
    assert.equal(assembler.finish.kind, 'tool-calls');
    assert.equal(assembler.replayState, undefined);
    assert.equal(blocks.find((block) => block.type === 'text').text, raw.slice(0, rootAt));
    const args = JSON.parse(blocks.find((block) => block.type === 'tool-call').arguments);
    assert.equal(args.code.length, 251);
    assert.equal(args.timeoutMs, 10000);
  });

  test(`${version}: real BlockAssembler accepts all four repaired INVALID args fixtures`, async () => {
    for (const [seq, codeLen] of [[2125, 130], [3341, 342], [3448, 433], [3451, 436]]) {
      const raw = readFixture(`invalid_${seq}_args.txt`);
      const chunks = [
        { type: 'block-start', index: 0, blockType: 'tool-call' },
        { type: 'tool-call-delta', index: 0, id: `call_compat_${version}_${seq}`, name: 'run_code', argumentsDelta: raw },
        { type: 'usage', usage: { inputTokens: 2, outputTokens: 3 } },
        terminalFinish,
      ];
      const { assembler, blocks } = await assemble(BlockAssembler, version, chunks);
      assert.equal(assembler.finish.kind, 'tool-calls', `${version} fixture ${seq}`);
      assert.equal(assembler.replayState, undefined);
      assert.equal(blocks.length, 1, `${version} fixture ${seq}`);
      assert.equal(blocks[0].type, 'tool-call');
      const args = JSON.parse(blocks[0].arguments);
      assert.equal(args.code.length, codeLen, `${version} fixture ${seq}`);
      assert.ok(args.description.length > 0, `${version} fixture ${seq}`);
    }
  });

  test(`${version}: real BlockAssembler keeps replayState on untouched stream`, async () => {
    const chunks = [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'plain' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'plain' } },
      { type: 'finish', reason: { kind: 'stop' }, replayState: VALID_REPLAY },
    ];
    const { assembler, blocks } = await assemble(BlockAssembler, version, chunks);
    assert.equal(blocks[0].text, 'plain');
    assert.deepEqual(assembler.replayState, VALID_REPLAY);
  });
}
