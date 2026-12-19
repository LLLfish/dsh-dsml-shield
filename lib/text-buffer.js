/**
 * Character-level DSML candidate buffer with Markdown-context protection.
 *
 * Adapted from Nicolas-One/dsh-llm-sub2api-dsml text-buffer.js
 * (20973c9e76bd0df585c5784d29717c8a8109b6ce, MIT, Copyright (c) 2026 wwj):
 * accepts single/double and full-width/ASCII markers, and matches a root
 * closer using any marker variant. A root still only opens at a line start
 * outside fenced, inline, indented, quoted and explicitly discussed contexts.
 */
import { MARKER_PATTERN } from './markers.js';
import { MarkdownContext } from './markdown-context.js';
export { OrphanDsmlSuffixBuffer } from './orphan-buffer.js';

const ROOT_NAMES = ['calls', 'tool_calls', 'function_calls'];
const OPEN = new RegExp(`^<(${MARKER_PATTERN})\\s*(calls|tool_calls|function_calls)\\s*>$`);
const PENDING_HAS_MARKER = new RegExp(`^<${MARKER_PATTERN}`);

function isBar(char) {
  return char === '｜' || char === '|';
}

function isSpace(char) {
  return char === ' ' || char === '\t';
}

function possibleOpening(value) {
  if (!value.startsWith('<')) return false;
  let i = 1;
  if (i >= value.length) return true;

  let bars = 0;
  while (i < value.length && isBar(value[i]) && bars < 2) { bars += 1; i += 1; }
  if (bars === 0) return false;
  if (i < value.length && isBar(value[i])) return false;
  if (i >= value.length) return true;

  while (i < value.length && isSpace(value[i])) i += 1;
  if (i >= value.length) return true;
  for (const char of 'DSML') {
    if (i >= value.length) return true;
    if (value[i] !== char) return false;
    i += 1;
  }
  if (i >= value.length) return true;

  while (i < value.length && isSpace(value[i])) i += 1;
  if (i >= value.length) return true;
  let closeBars = 0;
  while (i < value.length && isBar(value[i]) && closeBars < 2) { closeBars += 1; i += 1; }
  if (closeBars === 0) return false;
  if (i < value.length && isBar(value[i])) return false;

  while (i < value.length && isSpace(value[i])) i += 1;
  if (i >= value.length) return true;
  const tail = value.slice(i);
  for (const name of ROOT_NAMES) {
    if (tail.startsWith(name)) {
      const after = tail.slice(name.length);
      if (after === '' || /^[ \t]*>?$/.test(after)) return true;
    } else if (name.startsWith(tail)) {
      return true;
    }
  }
  return false;
}

export class DsmlTextBuffer {
  mode = 'normal';
  pending = '';
  captured = '';
  completed = false;
  captureTail = '';
  rootName = '';
  closePattern = null;
  context = new MarkdownContext();

  constructor(limit) { this.limit = limit; }

  track(char) { this.context.push(char); }

  push(text) {
    let visible = '';
    for (const char of text) {
      if (this.completed) break;
      if (this.mode === 'capture') {
        this.captured += char;
        if (this.captured.length > this.limit) throw new Error('DSML 缓冲超过限制');
        this.captureTail = (this.captureTail + char).slice(-128);
        if (this.closePattern && this.closePattern.test(this.captureTail)) this.completed = true;
        continue;
      }
      if (this.mode === 'probe' || (char === '<' && this.context.lineStart && !this.context.protected)) {
        this.mode = 'probe';
        this.pending += char;
        const opening = OPEN.exec(this.pending);
        if (opening) {
          this.mode = 'capture';
          this.captured = this.pending;
          this.rootName = opening[2];
          // Any canonical marker variant may close the same root name.
          this.closePattern = new RegExp(`</\\s*(?:${MARKER_PATTERN}\\s*)?${this.rootName}\\s*>$`);
          this.pending = '';
        } else if (this.pending.length > 128 || !possibleOpening(this.pending)) {
          const literal = this.pending;
          this.pending = '';
          this.mode = 'normal';
          visible += literal;
          for (const value of literal) this.track(value);
        }
        continue;
      }
      visible += char;
      this.track(char);
    }
    return visible;
  }

  end() {
    if (PENDING_HAS_MARKER.test(this.pending)) {
      this.captured = this.pending;
      this.pending = '';
      return '';
    }
    const remainder = this.pending;
    this.pending = '';
    this.mode = 'normal';
    return remainder;
  }
}
