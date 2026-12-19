import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const fixtureDir = path.join(pluginRoot, 'fixtures');
export const tools = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'tools.json'), 'utf8'));

export function readFixture(name) {
  return fs.readFileSync(path.join(fixtureDir, name), 'utf8');
}

const ROOT_START = /<[｜|]{1,2}[ \t]*DSML[ \t]*[｜|]{1,2}[ \t]*(?:calls|tool_calls|function_calls)\s*>/;

export function extractRootTail(raw) {
  const match = ROOT_START.exec(raw);
  if (!match) throw new Error('fixture has no DSML root');
  return raw.slice(match.index).trim();
}

export function makeDsml({
  marker = '｜DSML｜',
  tool = 'run_code',
  code = 'inspect(1)',
  description = 'Inspect the numeric value',
  timeoutMs,
} = {}) {
  return [
    `<${marker} calls>`,
    `<${marker} invoke name="${tool}">`,
    `<${marker} parameter name="code" string="true">${code}</${marker} parameter>`,
    `<${marker} parameter name="description" string="true">${description}</${marker} parameter>`,
    ...(timeoutMs === undefined
      ? []
      : [timeoutMs === null
        ? `<${marker} parameter name="timeoutMs" string="false">10000</${marker} parameter>`
        : `<${marker} parameter name="timeoutMs" string="false">${timeoutMs}</${marker} parameter>`]),
    `</${marker} invoke>`,
    `</${marker} calls>`,
  ].join('\n');
}

export function splitText(chunks, text, size = 17) {
  if (!text) return chunks;
  for (let i = 0; i < text.length; i += size) {
    chunks.push({ type: 'text-delta', index: 0, text: text.slice(i, i + size) });
  }
  return chunks;
}

export function splitReasoning(chunks, text, size = 17) {
  if (!text) return chunks;
  for (let i = 0; i < text.length; i += size) {
    chunks.push({ type: 'reasoning-delta', index: 0, text: text.slice(i, i + size) });
  }
  return chunks;
}

export async function collect(iterable) {
  const chunks = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

export async function* iterableFrom(chunks, terminalError = null) {
  for (const chunk of chunks) yield chunk;
  if (terminalError) throw terminalError;
}

export function invalidToolArgumentsError() {
  const error = new Error('Tool call "run_code": Unterminated string in JSON');
  error.code = 'INVALID_TOOL_ARGUMENTS';
  return error;
}

export function invalidToolArgumentsFinish() {
  return {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        code: 'INVALID_TOOL_ARGUMENTS',
        message: 'Tool call "run_code": Unterminated string in JSON',
      },
    },
  };
}

export function legacyMalformedResponseError() {
  const error = new Error('Tool call "run_code": Unterminated string in JSON');
  error.code = 'MALFORMED_RESPONSE';
  return error;
}

export function legacyMalformedResponseFinish() {
  return {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        code: 'MALFORMED_RESPONSE',
        message: 'Tool call "run_code": Unterminated string in JSON',
      },
    },
  };
}

export function joinTextDeltas(chunks, type) {
  return chunks
    .filter((chunk) => chunk.type === `${type}-delta`)
    .map((chunk) => chunk.text)
    .join('');
}

export function findBlockEnd(chunks, index, type = null) {
  return chunks.find((chunk) => chunk.type === 'block-end' && chunk.index === index
    && (type === null || chunk.block.type === type));
}

export const VALID_REPLAY = Object.freeze({
  response: { id: 'response-fixture' },
  blocks: [{ id: 'block-fixture' }],
});
