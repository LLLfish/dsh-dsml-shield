import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDsml, parseLenientDsml } from '../lib/parser.js';
import { extractRootTail, makeDsml, readFixture, tools } from './helpers.mjs';

test('fresh tool definitions can reuse a schema ID across requests', () => {
  const input = extractRootTail(readFixture('reasoning_3556.txt'));
  for (let i = 0; i < 2; i++) {
    const requestTools = structuredClone(tools);
    const tool = requestTools.find(({ name }) => name === 'run_code');
    tool.parameters.$id = 'https://example.org/run-code';
    assert.equal(parseDsml(input, requestTools).length, 1);
  }
});

const reasoningFixtures = [
  'reasoning_3556.txt',
  'reasoning_3589.txt',
  'reasoning_3661.txt',
  'reasoning_3674.txt',
  'reasoning_3687.txt',
];

for (const fixture of reasoningFixtures) {
  test(`strict parser recovers ${fixture}`, () => {
    const input = extractRootTail(readFixture(fixture));
    const calls = parseDsml(input, tools);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'run_code');
    const args = JSON.parse(calls[0].arguments);
    assert.equal(typeof args.code, 'string');
    assert.ok(args.code.length > 100);
    assert.equal(typeof args.description, 'string');
    assert.equal(/[｜|]{1,2}[ \t]*DSML[ \t]*[｜|]{1,2}/.test(args.code), false);
  });
}

test('text_2236 fails strict but recovers through the lenient parser', () => {
  const input = extractRootTail(readFixture('text_2236.txt'));
  assert.throws(() => parseDsml(input, tools), /parameter|schema|未闭合/);

  const calls = parseLenientDsml(input, tools);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'run_code');
  const args = JSON.parse(calls[0].arguments);
  assert.deepEqual(Object.keys(args), ['code', 'description', 'timeoutMs']);
  assert.equal(args.code.length, 251);
  assert.match(args.code, /export\.log/);
  assert.match(args.description, /Quick read/);
  assert.equal(args.timeoutMs, 10000);
  assert.equal(/[｜|]{1,2}[ \t]*DSML[ \t]*[｜|]{1,2}/.test(args.code), false);
});

for (const marker of ['｜DSML｜', '｜｜DSML｜｜', '|DSML|', '||DSML||', '| DSML |', '｜|DSML|｜']) {
  test(`strict parser accepts marker variant ${marker}`, () => {
    const calls = parseDsml(makeDsml({ marker }), tools);
    assert.equal(calls.length, 1);
    const args = JSON.parse(calls[0].arguments);
    assert.equal(args.code, 'inspect(1)');
    assert.equal(args.description, 'Inspect the numeric value');
  });
}

test('strict parser rejects an undeclared tool', () => {
  assert.throws(() => parseDsml(makeDsml({ tool: 'not_a_declared_tool' }), tools), /未在当前请求声明/);
});

test('strict parser rejects a schema violation without returning the call', () => {
  const bad = [
    '<｜DSML｜ calls>',
    '<｜DSML｜ invoke name="run_code">',
    '<｜DSML｜ parameter name="code" string="true">inspect(1)</｜DSML｜ parameter>',
    '<｜DSML｜ parameter name="description" string="true">Inspect</｜DSML｜ parameter>',
    '<｜DSML｜ parameter name="timeoutMs" string="false">"not-a-number"</｜DSML｜ parameter>',
    '</｜DSML｜ invoke>',
    '</｜DSML｜ calls>',
  ].join('\n');
  assert.throws(() => parseDsml(bad, tools), /不符合 schema/);
  assert.throws(() => parseLenientDsml(bad, tools), /不符合 schema/);
});

test('strict parser rejects trailing prose after the root', () => {
  assert.throws(() => parseDsml(`${makeDsml()}\nextra`, tools), /尾部正文/);
});

test('lenient parser still requires a strict root and valid schema', () => {
  const strictRootMissing = makeDsml().replace('<｜DSML｜ calls>', '｜DSML｜ calls>');
  assert.throws(() => parseLenientDsml(strictRootMissing, tools), /根标签/);
  const wrongType = [
    '<｜DSML｜ calls>',
    '<｜DSML｜ invoke name="run_code">',
    '<｜DSML｜ parameter name="code" string="true">inspect(1)</｜DSML｜ parameter>',
    '<｜DSML｜ parameter name="description" string="true">Inspect</｜DSML｜ parameter>',
    '<｜DSML｜ parameter name="timeoutMs" string="false">"not-a-number"</｜DSML｜ parameter>',
    '</｜DSML｜ invoke>',
    '</｜DSML｜ calls>',
  ].join('\n');
  assert.throws(() => parseLenientDsml(wrongType, tools), /不符合 schema/);
});
