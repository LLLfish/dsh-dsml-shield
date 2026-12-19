/**
 * Bounded Markdown and explicit-discussion context; protects examples and
 * quoted syntax instead of trying to understand the answer semantically.
 *
 * Vendored from Nicolas-One/dsh-llm-sub2api-dsml
 * (20973c9e76bd0df585c5784d29717c8a8109b6ce, MIT, Copyright (c) 2026 wwj).
 * The matcher and behaviour are unchanged.
 */
const EXAMPLE = /(?:示例|例子|(?:讨论|引用|演示|以下|下面).*(?:标签|标记|语法)|\b(?:example|literal|syntax|discuss(?:ing)?|quot(?:e|ing)|following tags)\b)/i;

export class MarkdownContext {
  line = '';
  fence;
  inline = 0;
  ticks = 0;
  example = false;
  quoted = false;

  get protected() {
    return this.example || this.quoted || EXAMPLE.test(this.line) || Boolean(this.fence || this.inline || this.ticks)
      || /^(?: {0,3}>| {4}|\t| {0,3}(?:`{3,}|~{3,}))/.test(this.line);
  }

  get lineStart() { return /^[ \t\r]*$/.test(this.line); }

  push(char) {
    if (char === '`') this.ticks++;
    else if (this.ticks) {
      if (!this.inline) this.inline = this.ticks;
      else if (this.inline === this.ticks) this.inline = 0;
      this.ticks = 0;
    }
    if (char === '\n') {
      if (/^ {0,3}>/.test(this.line)) this.quoted = true;
      else if (!this.line.trim()) this.quoted = false;
      const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(this.line);
      if (match) {
        if (!this.fence) this.fence = match[1];
        else if (match[1][0] === this.fence[0] && match[1].length >= this.fence.length
          && !match[2].trim()) this.fence = undefined;
        this.inline = 0;
      }
      // After an explicit introduction of tags/syntax/example, keep the rest
      // of the block conservative so a discussion never turns into execution.
      if (!this.fence && EXAMPLE.test(this.line)) this.example = true;
      this.line = '';
    } else if (this.line.length < 512) this.line += char;
  }
}
