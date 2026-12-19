/**
 * Repair tool-call arguments whose JSON was cut by a DSML block appended to a
 * string value. The algorithm is the handoff prototype ported into the plugin;
 * success requires a parseable JSON prefix, complete DSML parameter tail and
 * Ajv validation against the current request's declared tool schema.
 *
 * Never logs or executes argument text. A failed repair leaves the original
 * host error/retry path intact.
 */
import { MARKER_PATTERN, hasDsmlMarker, stripDsmlTags } from './markers.js';
import { findTool, validateToolArgs } from './schema.js';

const FIRST_MARKER = new RegExp(`<\\/?\\s*${MARKER_PATTERN}`);
const TOKEN_SOURCE = `<([\\/]?)\\s*${MARKER_PATTERN}\\s*([^>]*)>`;

function attrValue(content, key) {
  const match = new RegExp(`${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(content);
  return match ? (match[1] ?? match[2]) : undefined;
}

function extractParams(tail, tool) {
  const out = Object.create(null);
  const tokenRe = new RegExp(TOKEN_SOURCE, 'g');
  const tokens = [];
  let match;
  while ((match = tokenRe.exec(tail))) {
    const content = match[2].trim();
    tokens.push({
      idx: match.index,
      end: match.index + match[0].length,
      closing: match[1] === '/',
      content,
      name: (content.match(/^([A-Za-z_]+)/) || [])[1] || '',
    });
  }

  let current = null;
  const closeCurrent = (endIndex) => {
    if (!current) return;
    const value = tail.slice(current.end, endIndex).replace(/^\n/, '').replace(/\n$/, '');
    if (Object.hasOwn(out, current.name)) throw new Error('duplicate parameter');
    const property = tool?.parameters?.properties?.[current.name];
    if (current.string === 'true' || (current.string === undefined && property?.type === 'string')) {
      out[current.name] = value;
    } else {
      const trimmed = value.trim();
      if (trimmed !== '' && Number.isFinite(Number(trimmed))) out[current.name] = Number(trimmed);
      else {
        try { out[current.name] = JSON.parse(trimmed); }
        catch { out[current.name] = value; }
      }
    }
    current = null;
  };

  for (const token of tokens) {
    if (current) closeCurrent(token.idx);
    const isParameterTag = token.name === 'parameter';
    const name = isParameterTag ? attrValue(token.content, 'name') : undefined;
    // A leaked `</marker parameter name=...>` is not a legal closing tag
    // (closing tags have no attributes); in the observed relay corruption it
    // is an opening parameter with a stray slash. Recover it as an opening so
    // a required field such as description is not dropped.
    if (isParameterTag && (!token.closing || name !== undefined)) {
      if (!name) throw new Error('parameter missing name');
      const string = attrValue(token.content, 'string');
      if (string !== undefined && !['true', 'false'].includes(string)) throw new Error('invalid string attribute');
      current = { name, string, end: token.end };
    }
  }
  if (current) throw new Error('parameter tail unclosed');
  return out;
}

export function repairDsmlContaminatedArgs(raw, toolName, tools = []) {
  if (typeof raw !== 'string' || !raw) return { ok: false, why: 'arguments are not a non-empty string' };
  const marker = FIRST_MARKER.exec(raw);
  if (!marker) return { ok: false, why: 'no DSML marker' };
  const tool = findTool(tools, toolName);
  if (!tool) return { ok: false, why: 'unknown tool' };

  const prefix = raw.slice(0, marker.index);
  let base = null;
  for (const candidate of [prefix + '"}', prefix + '" }', prefix + '"},', prefix]) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        base = parsed;
        break;
      }
    } catch {
      // Try the next boundary spelling.
    }
  }
  if (!base) return { ok: false, why: 'prefix is not parseable JSON' };

  if (typeof base.code === 'string') {
    base.code = stripDsmlTags(base.code).replace(/[ \t]+\n/g, '\n').trimEnd();
  }

  let tail = raw.slice(marker.index).replace(/\\"/g, '"').replace(/\\n/g, '\n');
  tail = tail.replace(/(?<![<\/])([｜|]{1,2}[ \t]*DSML[ \t]*[｜|]{1,2})/g, '<$1');

  let additions;
  try {
    additions = extractParams(tail, tool);
  } catch (error) {
    return { ok: false, why: String(error?.message || error) };
  }

  const merged = Object.create(null);
  for (const [key, value] of Object.entries(base)) merged[key] = value;
  for (const [key, value] of Object.entries(additions)) merged[key] = value;
  if (typeof merged.code === 'string') {
    merged.code = stripDsmlTags(merged.code).replace(/[ \t]+\n/g, '\n').trimEnd();
  }

  let serialized;
  try {
    serialized = JSON.stringify(merged);
  } catch {
    return { ok: false, why: 'merged arguments are not serializable' };
  }
  if (hasDsmlMarker(serialized)) return { ok: false, why: 'DSML marker remains in repaired arguments' };

  const validation = validateToolArgs(tool, merged);
  if (!validation.ok) return { ok: false, why: validation.why };
  return { ok: true, args: JSON.parse(serialized) };
}
