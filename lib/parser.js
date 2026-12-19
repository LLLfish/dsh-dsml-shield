/**
 * Strict and lenient DSML call parsers.
 *
 * Strict grammar is adapted from Nicolas-One/dsh-llm-sub2api-dsml parser.js
 * (20973c9e76bd0df585c5784d29717c8a8109b6ce, MIT, Copyright (c) 2026 wwj):
 * marker variants are widened, and every recovered call is schema-validated
 * before it is returned. A parser never executes a tool and never logs values.
 */
import { MARKER_PATTERN } from './markers.js';
import { findTool, validateToolArgs } from './schema.js';

const ROOT_OPEN = new RegExp(`^<(${MARKER_PATTERN})\\s*(calls|tool_calls|function_calls)\\s*>`);
const TAG_READER = new RegExp(`^<(\\/?)(?:${MARKER_PATTERN}\\s*)?([a-z_]+)\\b([^<>]*)>`);
const ROOT_NAMES = ['calls', 'tool_calls', 'function_calls'];

function readTag(input, expected, closing = false) {
  const match = TAG_READER.exec(input);
  if (!match || Boolean(match[1]) !== closing || match[2] !== expected) {
    throw new Error(`缺少 ${closing ? '/' : ''}${expected} 标签`);
  }
  const attributes = Object.create(null);
  let rest = match[3];
  while (rest.trim()) {
    const attr = /^\s+([a-z]+)\s*=\s*(?:"([^"<>]*)"|'([^'<>]*)')/.exec(rest);
    if (!attr || Object.hasOwn(attributes, attr[1])) throw new Error('标签属性不合法或重复');
    attributes[attr[1]] = attr[2] ?? attr[3];
    rest = rest.slice(attr[0].length);
  }
  if (closing && Object.keys(attributes).length) throw new Error('结束标签不能包含属性');
  return { length: match[0].length, attributes };
}

function checkAttributes(attributes, allowed, required) {
  if (Object.keys(attributes).some((key) => !allowed.includes(key))
    || required.some((key) => !Object.hasOwn(attributes, key))) throw new Error('标签属性不匹配');
}

function rootCloseRegex(rootName) {
  return new RegExp(`^</\\s*(?:${MARKER_PATTERN}\\s*)?${rootName}\\s*>`);
}

export function parseDsml(input, tools = []) {
  if (typeof input !== 'string') throw new Error('DSML 输入不是字符串');
  const root = ROOT_OPEN.exec(input);
  if (!root) throw new Error('缺少 DSML 根标签');
  const rootName = root[2];
  const endRoot = rootCloseRegex(rootName);
  let rest = input.slice(root[0].length).trimStart();
  const calls = [];
  while (!endRoot.test(rest)) {
    const invoke = readTag(rest, 'invoke');
    checkAttributes(invoke.attributes, ['name'], ['name']);
    const tool = findTool(tools, invoke.attributes.name);
    if (!tool) throw new Error('工具未在当前请求声明');
    rest = rest.slice(invoke.length).trimStart();
    const args = Object.create(null);
    const invokeCloseLead = new RegExp(`^<\\/\\s*(?:${MARKER_PATTERN}\\s*)?invoke\\b`);
    while (!invokeCloseLead.test(rest)) {
      const parameter = readTag(rest, 'parameter');
      checkAttributes(parameter.attributes, ['name', 'string'], ['name']);
      const { name, string } = parameter.attributes;
      if (Object.hasOwn(args, name)) throw new Error('参数重复');
      if (string !== undefined && !['true', 'false'].includes(string)) throw new Error('string 属性不合法');
      rest = rest.slice(parameter.length);
      const close = new RegExp(`<\\/\\s*(?:${MARKER_PATTERN}\\s*)?parameter\\s*>`).exec(rest);
      if (!close) throw new Error('parameter 未闭合');
      const raw = rest.slice(0, close.index);
      const property = tool.parameters?.properties?.[name];
      const inferredString = string === undefined && property?.type === 'string';
      if (string === 'true' || inferredString) args[name] = raw;
      else {
        try {
          args[name] = JSON.parse(raw);
        } catch {
          throw new Error('参数不是合法 JSON 值');
        }
      }
      rest = rest.slice(close.index + close[0].length).trimStart();
    }
    const close = readTag(rest, 'invoke', true);
    rest = rest.slice(close.length).trimStart();
    const validation = validateToolArgs(tool, args);
    if (!validation.ok) throw new Error(`工具 ${tool.name} 的参数不符合 schema: ${validation.why}`);
    calls.push({ name: tool.name, arguments: JSON.stringify(args) });
    if (calls.length > 64) throw new Error('DSML 调用超过 64 个');
  }
  rest = rest.slice(endRoot.exec(rest)[0].length);
  if (rest.trim() || !calls.length) throw new Error('DSML 为空或包含尾部正文');
  return calls;
}

function readAttributes(content) {
  const attributes = Object.create(null);
  const re = /([A-Za-z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = re.exec(content))) attributes[match[1]] = match[2] ?? match[3];
  return attributes;
}

function firstWord(content) {
  return (content.match(/^([A-Za-z_]+)/) || [])[1] || '';
}

function isStringSchema(property) {
  return property?.type === 'string'
    || (Array.isArray(property?.type) && property.type.includes('string'));
}

/**
 * Lenient recovery for the observed relay corruption: a missing `<` before a
 * marker, a missing `/` on a closing tag, and `</marker>` used as an unnamed
 * parameter boundary. The root itself must still be strict; only the inner
 * token state machine is permissive. Every recovered call is Ajv-validated.
 */
export function parseLenientDsml(input, tools = []) {
  if (typeof input !== 'string') throw new Error('DSML 输入不是字符串');
  const root = ROOT_OPEN.exec(input);
  if (!root) throw new Error('缺少 DSML 根标签');
  const rootName = root[2];
  let rest = input.slice(root[0].length).trimStart();

  // Do not turn an existing `</marker>` into `</<marker>`: the lookbehind
  // excludes both `<` and `/`, while a bare `marker` at line start gains `<`.
  rest = rest.replace(/(?<![<\/])([｜|]{1,2}[ \t]*DSML[ \t]*[｜|]{1,2})/g, '<$1');

  const tokenRe = new RegExp(`<([\\/]?)\\s*${MARKER_PATTERN}\\s*([^<>]*)>`, 'g');
  const tokens = [];
  let match;
  while ((match = tokenRe.exec(rest))) {
    tokens.push({
      start: match.index,
      end: tokenRe.lastIndex,
      slash: match[1] === '/',
      content: match[2].trim(),
    });
  }

  const prefix = rest.slice(0, tokens.length ? tokens[0].start : rest.length);
  if (prefix.trim()) throw new Error('DSML 根标签后含无法解析的文字');

  let i = 0;
  let currentTool = null;
  let callArgs = null;
  let openParam = null;
  let closedRoot = false;
  const calls = [];

  const closeParam = (endIndex) => {
    if (!openParam) return;
    const raw = rest.slice(openParam.valueStart, endIndex);
    let value;
    if (openParam.string === 'true') {
      value = raw;
    } else {
      const property = currentTool?.parameters?.properties?.[openParam.name];
      if (openParam.string === undefined && isStringSchema(property)) {
        value = raw;
      } else {
        const trimmed = raw.trim();
        if (!trimmed) throw new Error(`参数 ${openParam.name} 没有值`);
        try {
          value = JSON.parse(trimmed);
        } catch {
          // Let Ajv decide whether a non-JSON token can still be a string for
          // this particular schema. Numeric and object values must parse.
          value = raw;
        }
      }
    }
    if (Object.hasOwn(callArgs, openParam.name)) throw new Error('参数重复');
    callArgs[openParam.name] = value;
    openParam = null;
  };

  const finishCall = () => {
    const validation = validateToolArgs(currentTool, callArgs);
    if (!validation.ok) throw new Error(`工具 ${currentTool.name} 的参数不符合 schema: ${validation.why}`);
    calls.push({ name: currentTool.name, arguments: JSON.stringify(callArgs) });
    if (calls.length > 64) throw new Error('DSML 调用超过 64 个');
    currentTool = null;
    callArgs = null;
  };

  while (i < tokens.length) {
    const token = tokens[i];
    const word = firstWord(token.content);
    const attributes = readAttributes(token.content);
    if (openParam) closeParam(token.start);

    if (currentTool) {
      const closesInvoke = (token.slash && word === 'invoke')
        || (!token.slash && word === 'invoke' && !attributes.name);
      if (closesInvoke) {
        finishCall();
        i += 1;
        continue;
      }
      if (!token.slash && word === 'parameter' && attributes.name) {
        if (attributes.string !== undefined && !['true', 'false'].includes(attributes.string)) {
          throw new Error('string 属性不合法');
        }
        openParam = {
          name: attributes.name,
          string: attributes.string,
          valueStart: token.end,
        };
        i += 1;
        continue;
      }
      if (token.slash && word === 'parameter') { i += 1; continue; }
      if (token.content === '') { i += 1; continue; }
      if (word === rootName && !attributes.name) {
        // Missing `/` on the root closer while an invoke is still open.
        finishCall();
        closedRoot = true;
        i += 1;
        break;
      }
      throw new Error('DSML 结构不完整或无法识别');
    }

    if (word === rootName && token.content === rootName) {
      closedRoot = true;
      i += 1;
      break;
    }
    if (!token.slash && word === 'invoke' && attributes.name) {
      const tool = findTool(tools, attributes.name);
      if (!tool) throw new Error('工具未在当前请求声明');
      currentTool = tool;
      callArgs = Object.create(null);
      i += 1;
      continue;
    }
    if (!token.slash && word === 'invoke' && !attributes.name) throw new Error('invoke 缺少 name');
    if (token.content === '') { i += 1; continue; }
    throw new Error('DSML 结构不完整或无法识别');
  }

  if (openParam) throw new Error('parameter 未闭合');
  if (currentTool) throw new Error('invoke 未闭合');
  if (!closedRoot) throw new Error('DSML 根标签未闭合');
  const tailStart = i > 0 ? tokens[i - 1].end : 0;
  if (rest.slice(tailStart).trim()) throw new Error('DSML 根标签后含多余正文');
  if (calls.length === 0) throw new Error('DSML 为空');
  return calls;
}

export { ROOT_NAMES };
