/**
 * Residual DSML tag filter.
 *
 * Based on Nicolas-One/dsh-llm-sub2api-dsml orphan-buffer.js
 * (20973c9e76bd0df585c5784d29717c8a8109b6ce, MIT, Copyright (c) 2026 wwj).
 * The original only removed orphan closing tags because it only had to
 * complement strict recovery. Shield also owns the cleanup channel, so this
 * version buffers and removes any complete DSML tag outside protected
 * Markdown; unrelated XML and code/quoted examples pass through unchanged.
 */
import { MARKER_PATTERN, hasDsmlMarker } from './markers.js';
import { MarkdownContext } from './markdown-context.js';

const COMPLETE_TAG = new RegExp(`^<\\/?\\s*${MARKER_PATTERN}\\s*[^<>]*>$`);

function isBar(char) {
  return char === '｜' || char === '|';
}

function isSpace(char) {
  return char === ' ' || char === '\t';
}

function possibleDsmlTagPrefix(value) {
  if (!value.startsWith('<')) return false;
  let i = 1;
  if (i >= value.length) return true;
  if (value[i] === '/') {
    i += 1;
    if (i >= value.length) return true;
  }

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
  // After a complete marker, the remainder may be a tag name or attributes;
  // it is a valid prefix until a second `<` invalidates the candidate.
  return !value.slice(i).includes('<');
}

export class OrphanDsmlSuffixBuffer {
  pending = '';
  removed = false;
  onlyWhitespace = true;
  context = new MarkdownContext();

  constructor(limit = 1048576) { this.limit = limit; }

  push(text) {
    let visible = '';
    const emit = (value) => {
      if (!value) return;
      visible += value;
      if (/\S/.test(value)) this.onlyWhitespace = false;
    };

    for (const char of text) {
      const protectedBefore = this.context.protected;
      this.context.push(char);
      if (this.pending) {
        this.pending += char;
        if (char === '>') {
          if (COMPLETE_TAG.test(this.pending)) this.removed = true;
          else emit(this.pending);
          this.pending = '';
        } else if (!possibleDsmlTagPrefix(this.pending) || this.pending.length > this.limit) {
          const previous = this.pending.slice(0, -1);
          this.pending = '';
          emit(previous);
          if (char === '<' && !protectedBefore) this.pending = '<';
          else emit(char);
        }
      } else if (char === '<' && !protectedBefore) {
        this.pending = '<';
      } else {
        emit(char);
      }
    }
    return visible;
  }

  end() {
    const tail = this.pending;
    this.pending = '';
    if (!tail) return '';
    if (hasDsmlMarker(tail)) {
      this.removed = true;
      return '';
    }
    if (/\S/.test(tail)) this.onlyWhitespace = false;
    return tail;
  }
}
