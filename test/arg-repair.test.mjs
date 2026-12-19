import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { repairDsmlContaminatedArgs } from '../lib/arg-repair.js';
import { readFixture, tools } from './helpers.mjs';

const cases = [
  {
    seq: 2125,
    keys: ['code', 'description'],
    codeLen: 130,
    timeoutMs: undefined,
    description: 'Check the sample ledger totals before generating the report',
  },
  {
    seq: 3341,
    keys: ['code', 'description', 'timeoutMs'],
    codeLen: 342,
    timeoutMs: 10000,
    description: 'Inspect missing quantity rows in the sample inventory export',
  },
  {
    seq: 3448,
    keys: ['code', 'description', 'timeoutMs'],
    codeLen: 433,
    timeoutMs: 60000,
    description: 'Resume the sample export, patch its config parser, and recheck output',
  },
  {
    seq: 3451,
    keys: ['code', 'description', 'timeoutMs'],
    codeLen: 436,
    timeoutMs: 60000,
    description: 'Fix the missing summary category and verify the sample totals',
  },
];

for (const fixture of cases) {
  test(`repairs invalid_${fixture.seq}_args with schema validation`, () => {
    const raw = readFixture(`invalid_${fixture.seq}_args.txt`);
    assert.throws(() => JSON.parse(raw));
    const result = repairDsmlContaminatedArgs(raw, 'run_code', tools);
    assert.equal(result.ok, true, result.why);
    assert.deepEqual(Object.keys(result.args), fixture.keys);
    assert.equal(result.args.code.length, fixture.codeLen);
    assert.equal(result.args.description, fixture.description);
    assert.equal(result.args.timeoutMs, fixture.timeoutMs);
    assert.equal(/DSML/.test(result.args.code), false);
    assert.doesNotThrow(() => new vm.Script(`(async()=>{\n${result.args.code}\n})`));
  });
}

test('repair fails closed without a marker or a declared tool', () => {
  const raw = readFixture('invalid_2125_args.txt');
  assert.equal(repairDsmlContaminatedArgs('{"code":"x"}', 'run_code', tools).ok, false);
  assert.equal(repairDsmlContaminatedArgs(raw, 'not_declared', tools).ok, false);
  assert.equal(repairDsmlContaminatedArgs(raw, undefined, tools).ok, false);
});

test('repair fails closed when Ajv rejects a recovered field type', () => {
  const raw = readFixture('invalid_2125_args.txt').replace(
    'name=\\"description\\" string=\\"true\\"',
    'name=\\"timeoutMs\\" string=\\"true\\"',
  );
  const result = repairDsmlContaminatedArgs(raw, 'run_code', tools);
  assert.equal(result.ok, false);
  assert.match(result.why, /schema|required|type/);
});
