import test from 'node:test';
import assert from 'node:assert/strict';
import { DsmlTextBuffer, OrphanDsmlSuffixBuffer } from '../lib/text-buffer.js';
import { makeDsml } from './helpers.mjs';

for (const marker of ['｜DSML｜', '｜｜DSML｜｜', '|DSML|', '||DSML||', '| DSML |']) {
  test(`DsmlTextBuffer captures ${marker} across single-character chunks`, () => {
    const input = `prefix\n${makeDsml({ marker })}\nafter`;
    const buffer = new DsmlTextBuffer(20000);
    let visible = '';
    for (const char of input) visible += buffer.push(char);
    visible += buffer.end();
    assert.equal(visible, 'prefix\n');
    assert.equal(buffer.completed, true);
    assert.ok(buffer.captured.startsWith(`<${marker} calls>`));
    assert.ok(buffer.captured.endsWith(`</${marker} calls>`));
  });
}

test('DsmlTextBuffer does not open a root inside a fenced code block', () => {
  const input = `\`\`\`text\n${makeDsml()}\n\`\`\`\n`;
  const buffer = new DsmlTextBuffer(20000);
  let visible = '';
  for (const char of input) visible += buffer.push(char);
  visible += buffer.end();
  assert.equal(visible, input);
  assert.equal(buffer.captured, '');
  assert.equal(buffer.completed, false);
});

test('DsmlTextBuffer does not open after an explicit DSML example', () => {
  const input = `以下为 DSML 语法示例：\n${makeDsml()}\n`;
  const buffer = new DsmlTextBuffer(20000);
  let visible = '';
  for (const char of input) visible += buffer.push(char);
  visible += buffer.end();
  assert.equal(visible, input);
  assert.equal(buffer.captured, '');
});

test('DsmlTextBuffer leaves inline mentions alone but captures a line-start root', () => {
  const inline = new DsmlTextBuffer(20000);
  const inlineText = 'mention <｜DSML｜ calls> inside a sentence';
  assert.equal(inline.push(inlineText) + inline.end(), inlineText);
  assert.equal(inline.captured, '');

  const lineStart = new DsmlTextBuffer(20000);
  const suffix = makeDsml();
  assert.equal(lineStart.push(`text\n${suffix}`) + lineStart.end(), 'text\n');
  assert.equal(lineStart.completed, true);
  assert.equal(lineStart.captured, suffix);
});

test('orphan filter removes complete DSML tags across chunk boundaries', () => {
  const filter = new OrphanDsmlSuffixBuffer(20000);
  let visible = '';
  for (const chunk of ['Done<', '｜DSML｜ parameter name="x"', '>', ' tail']) visible += filter.push(chunk);
  visible += filter.end();
  assert.equal(visible, 'Done tail');
  assert.equal(filter.removed, true);
  assert.equal(/DSML/.test(visible), false);
});

test('orphan filter removes opening and closing marker tags for all bar widths', () => {
  for (const marker of ['｜DSML｜', '｜｜DSML｜｜', '|DSML|', '||DSML||']) {
    const filter = new OrphanDsmlSuffixBuffer(20000);
    const visible = filter.push(`A<${marker} invoke name="x">B</${marker}>C`) + filter.end();
    assert.equal(visible, 'ABC');
    assert.equal(filter.removed, true);
  }
});

test('orphan filter preserves unrelated XML and DSML inside code fences', () => {
  const ordinary = new OrphanDsmlSuffixBuffer(20000);
  assert.equal(ordinary.push('<invoke>ok</invoke>') + ordinary.end(), '<invoke>ok</invoke>');
  assert.equal(ordinary.removed, false);

  const fencedText = `\`\`\`text\nA<｜DSML｜>B</｜DSML｜>\n\`\`\``;
  const fenced = new OrphanDsmlSuffixBuffer(20000);
  assert.equal(fenced.push(fencedText) + fenced.end(), fencedText);
  assert.equal(fenced.removed, false);
});
