/**
 * The single DSML-aware `llm/stream` transformer.
 *
 * Three jobs live here:
 *   1. recover complete line-start DSML in reasoning/text into native tool
 *      call chunks (strict parser, then lenient relay-corruption parser);
 *   2. repair `INVALID_TOOL_ARGUMENTS` catch sites by adding the missing
 *      tool-call block-end + finish{tool-calls} (never re-send deltas);
 *   3. clean residual DSML and report unrecovered leakage to turn-guard.
 *
 * Layout and state-machine shape are adapted from Nicolas-One's
 * dsh-llm-sub2api-dsml stream.js (MIT). Unlike the reference, a failed
 * recovery does not end as an unhandled custom error before self-heal:
 * successful-looking leakage is cleaned and allowed to finish, so the agent
 * reaches turn-stopping and can inject a bounded correction. If the cleaned
 * result has no visible text and only orphan closers were removed, the
 * retryable EMPTY_RESPONSE finish remains the right host-level action.
 */
import { randomUUID } from 'node:crypto';
import { DsmlTextBuffer, OrphanDsmlSuffixBuffer } from './text-buffer.js';
import { parseDsml, parseLenientDsml } from './parser.js';
import { TagObserver } from './tag-observer.js';
import { repairDsmlContaminatedArgs } from './arg-repair.js';
import { hasDsmlMarker } from './markers.js';

// The tool-argument-vs-general-malformed error code was split in DSH
// 0.2.3-alpha.2. TUI-era 0.2.1/0.2.2 report this same condition as
// MALFORMED_RESPONSE. A legacy spelling is accepted only by the narrow
// tryRepairOpenCalls() gate: an open id/name tool-call, DSML-contaminated
// arguments, a successful repair and current-schema validation are all needed.
const TOOL_ARGUMENT_FAILURE_CODES = new Set(['INVALID_TOOL_ARGUMENTS', 'MALFORMED_RESPONSE']);
function isToolArgumentFailureCode(code) {
  return TOOL_ARGUMENT_FAILURE_CODES.has(code);
}

function isToolCallChunk(chunk) {
  return (chunk.type === 'block-start' && chunk.blockType === 'tool-call')
    || chunk.type === 'tool-call-delta'
    || (chunk.type === 'block-end' && chunk.block?.type === 'tool-call');
}

export async function* shieldStream(source, options, config, hooks = {}) {
  const maxBufferChars = config.maxBufferChars;
  const reportEvent = (event) => {
    try { hooks.report?.(event); } catch { /* diagnostics never break a stream */ }
  };
  const noteIncident = (event) => {
    try { hooks.onIncident?.(event); } catch { /* advisory only */ }
  };

  const blocks = new Map();
  const toolCalls = new Map();
  const observations = new Set();
  let maxIndex = -1;
  let native = false;
  let changed = false;
  let captureSize = 0;

  const failure = (message, code = 'DSML_INVALID_CALL') => ({
    type: 'finish',
    reason: { kind: 'error', failure: { code, message } },
  });

  const state = (index, type) => {
    if (!blocks.has(index)) {
      blocks.set(index, {
        type,
        visible: '',
        emitted: '',
        closed: false,
        observer: new TagObserver(reportEvent, observations),
        buffer: new DsmlTextBuffer(maxBufferChars),
        orphan: new OrphanDsmlSuffixBuffer(maxBufferChars),
        orphanRemoved: false,
      });
    }
    return blocks.get(index);
  };

  const residualPush = (block, text) => {
    if (!text) return '';
    if (!config.sanitizeResidualMarkup) {
      block.visible += text;
      return text;
    }
    const visible = block.orphan.push(text);
    block.visible += visible;
    if (block.orphan.removed) block.orphanRemoved = true;
    return visible;
  };

  const residualEnd = (block) => {
    if (!config.sanitizeResidualMarkup) return '';
    const tail = block.orphan.end();
    block.visible += tail;
    if (block.orphan.removed) block.orphanRemoved = true;
    return tail;
  };

  const emitOrphanEvent = (block, text) => residualPush(block, text);

  const ensureCall = (index, id, name) => {
    let call = toolCalls.get(index);
    if (!call) {
      call = { index, id: '', name: '', args: '', closed: false };
      toolCalls.set(index, call);
    }
    if (typeof id === 'string' && id) call.id = id;
    if (typeof name === 'string' && name) call.name = name;
    return call;
  };

  const canRecover = (type) => (type === 'reasoning'
    ? config.recoverToolCallsFromReasoning
    : config.recoverToolCallsFromText);

  /**
   * Repair every still-open native tool call. Returns the block-end chunks
   * (and closes the records) only when every open call can be repaired and
   * schema-validated; otherwise the caller keeps the host's original failure.
   */
  function tryRepairOpenCalls() {
    const open = [...toolCalls.values()].filter((call) => !call.closed);
    if (open.length === 0) return null;
    const repaired = open.map((call) => ({
      call,
      result: repairDsmlContaminatedArgs(call.args, call.name, options.tools),
    }));
    if (!repaired.every(({ call, result }) => call.id && call.name && result.ok)) {
      reportEvent({ status: 'rejected-args', count: open.length });
      noteIncident({ kind: 'args-unrepaired' });
      return null;
    }
    const chunks = [];
    for (const { call, result } of repaired) {
      call.closed = true;
      const argumentsText = JSON.stringify(result.args);
      call.args = argumentsText;
      // The block-start and all deltas were already yielded. BlockAssembler
      // adopts this authoritative block-end; never re-send the deltas.
      chunks.push({
        type: 'block-end',
        index: call.index,
        block: {
          type: 'tool-call',
          id: call.id,
          name: call.name,
          arguments: argumentsText,
        },
      });
    }
    reportEvent({ status: 'repaired-args', count: open.length });
    return chunks;
  }

  /**
   * Emit a recoverable DSML block as native tool-call chunks, or clean it and
   * finish normally so turn-guard gets a chance to inject a correction.
   *
   * `closeBlock` is true when we are committing mid-stream and must also close
   * the text/reasoning block ourselves. It is false after the upstream
   * authoritative block-end was already rewritten and yielded.
   */
  function* commit(block, index, closeBlock, { allowRecovery = true } = {}) {
    if (closeBlock) {
      const tail = residualEnd(block);
      if (tail) {
        block.emitted += tail;
        yield {
          type: `${block.type}-delta`,
          index,
          text: tail,
        };
      }
    }

    let calls = null;
    let lenient = false;
    let parseError = null;
    try {
      if ([...blocks.values()].filter((value) => value.buffer.captured).length !== 1) {
        throw new Error('多个文本块包含未完成的 DSML，不能确定调用边界');
      }
      if (!allowRecovery) throw new Error('当前通道的 DSML 恢复已禁用');
      try {
        calls = parseDsml(block.buffer.captured, options.tools);
      } catch (strictError) {
        try {
          calls = parseLenientDsml(block.buffer.captured, options.tools);
          lenient = true;
        } catch (lenientError) {
          throw new Error(`DSML 无法解析: ${lenientError.message}`);
        }
      }
    } catch (error) {
      parseError = error;
    }

    if (parseError) {
      reportEvent({ status: 'rejected', kind: block.type, message: parseError.message });
      noteIncident({ kind: 'parse-rejected', channel: block.type });
      if (closeBlock && !block.closed) {
        block.closed = true;
        yield { type: 'block-end', index, block: { type: block.type, text: block.visible } };
      }
      // Keep a successful-looking completion so the turn can reach
      // agent/turn-stopping. A non-retryable custom error would skip it.
      yield { type: 'finish', reason: { kind: 'stop' } };
      return;
    }

    if (closeBlock && !block.closed) {
      block.closed = true;
      yield { type: 'block-end', index, block: { type: block.type, text: block.visible } };
    }

    for (const call of calls) {
      const callIndex = ++maxIndex;
      const id = `call_dsml_${randomUUID()}`;
      yield { type: 'block-start', index: callIndex, blockType: 'tool-call' };
      yield {
        type: 'tool-call-delta',
        index: callIndex,
        id,
        name: call.name,
        argumentsDelta: call.arguments,
      };
      yield {
        type: 'block-end',
        index: callIndex,
        block: { type: 'tool-call', id, name: call.name, arguments: call.arguments },
      };
    }
    reportEvent({ status: 'recovered', count: calls.length, kind: block.type, lenient });
    // No replayState: the recovery changed the provider's block layout.
    yield { type: 'finish', reason: { kind: 'tool-calls' } };
  }

  try {
    for await (const chunk of source) {
      if (Number.isInteger(chunk.index)) maxIndex = Math.max(maxIndex, chunk.index);
      if (isToolCallChunk(chunk)) native = true;

      if (chunk.type === 'reasoning-delta' || chunk.type === 'text-delta') {
        const block = state(chunk.index, chunk.type === 'text-delta' ? 'text' : 'reasoning');
        let visible;
        try {
          const before = block.buffer.captured.length;
          block.observer.push(chunk.text);
          visible = block.buffer.push(chunk.text);
          captureSize += block.buffer.captured.length - before;
          if (captureSize > maxBufferChars) throw new Error('DSML 总缓冲超过限制');
        } catch (error) {
          reportEvent({ status: 'rejected', kind: block.type, message: error.message });
          noteIncident({ kind: 'buffer-error', channel: block.type });
          yield failure(error.message);
          return;
        }
        if (block.buffer.captured) changed = true;

        let clean;
        try {
          clean = emitOrphanEvent(block, visible);
        } catch (error) {
          reportEvent({ status: 'rejected', kind: block.type, message: error.message });
          noteIncident({ kind: 'buffer-error', channel: block.type });
          yield failure(error.message);
          return;
        }
        if (block.orphanRemoved) changed = true;
        if (clean) {
          block.emitted += clean;
          yield clean === chunk.text ? chunk : { ...chunk, text: clean };
        }

        if (block.buffer.completed && !native && !options.signal?.aborted) {
          yield* commit(block, chunk.index, true, { allowRecovery: canRecover(block.type) });
          return;
        }
        continue;
      }

      if (chunk.type === 'block-end' && (chunk.block?.type === 'reasoning' || chunk.block?.type === 'text')) {
        const block = state(chunk.index, chunk.block.type);
        const authoritative = new DsmlTextBuffer(maxBufferChars);
        let visible;
        try {
          new TagObserver(reportEvent, observations).push(chunk.block.text);
          visible = authoritative.push(chunk.block.text) + authoritative.end();
        } catch (error) {
          reportEvent({ status: 'rejected', kind: block.type, message: error.message });
          noteIncident({ kind: 'buffer-error', channel: block.type });
          yield failure(error.message);
          return;
        }

        let clean = visible;
        let orphan = null;
        try {
          if (config.sanitizeResidualMarkup) {
            orphan = new OrphanDsmlSuffixBuffer(maxBufferChars);
            clean = orphan.push(visible) + orphan.end();
          }
        } catch (error) {
          reportEvent({ status: 'rejected', kind: block.type, message: error.message });
          noteIncident({ kind: 'buffer-error', channel: block.type });
          yield failure(error.message);
          return;
        }

        block.buffer = authoritative;
        if (orphan) block.orphan = orphan;
        block.orphanRemoved = Boolean(orphan?.removed);
        block.visible = clean;
        block.closed = true;
        if (block.orphanRemoved || authoritative.captured) changed = true;
        if (clean !== chunk.block.text) changed = true;

        if (clean.startsWith(block.emitted)) {
          const remainder = clean.slice(block.emitted.length);
          if (remainder) yield { type: `${block.type}-delta`, index: chunk.index, text: remainder };
        } else if (clean !== block.emitted) {
          // Already-streamed text cannot be retracted. The authoritative
          // block-end below is still the clean version the host persists.
          reportEvent({ status: 'block-end-mismatch', kind: block.type });
        }
        block.emitted = clean;
        yield clean === chunk.block.text ? chunk : { ...chunk, block: { ...chunk.block, text: clean } };

        if (authoritative.completed && !native && !options.signal?.aborted) {
          yield* commit(block, chunk.index, false, { allowRecovery: canRecover(block.type) });
          return;
        }
        continue;
      }

      if (chunk.type === 'block-start' && chunk.blockType === 'tool-call') {
        ensureCall(chunk.index);
        yield chunk;
        continue;
      }

      if (chunk.type === 'tool-call-delta') {
        const call = ensureCall(chunk.index, chunk.id, chunk.name);
        if (typeof chunk.argumentsDelta === 'string') call.args += chunk.argumentsDelta;
        yield chunk;
        continue;
      }

      if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
        const call = ensureCall(chunk.index, chunk.block.id, chunk.block.name);
        call.closed = true;
        if (typeof chunk.block.arguments === 'string') {
          call.args = chunk.block.arguments;
          let validJson = true;
          try { JSON.parse(chunk.block.arguments); } catch { validJson = false; }
          if (!validJson && config.repairToolCallArguments && hasDsmlMarker(chunk.block.arguments)) {
            const repaired = repairDsmlContaminatedArgs(chunk.block.arguments, chunk.block.name, options.tools);
            if (repaired.ok) {
              const argumentsText = JSON.stringify(repaired.args);
              call.args = argumentsText;
              changed = true;
              reportEvent({ status: 'repaired-args', count: 1, name: chunk.block.name });
              yield { ...chunk, block: { ...chunk.block, arguments: argumentsText } };
              continue;
            }
            reportEvent({ status: 'rejected-args', name: chunk.block.name });
            noteIncident({ kind: 'args-unrepaired' });
          }
        }
        yield chunk;
        continue;
      }

      if (chunk.type === 'finish') {
        // Flush open text/reasoning blocks and make their block-end authoritative.
        for (const [index, block] of blocks) {
          if (block.closed) continue;
          try {
            const remainder = block.buffer.end();
            const visible = emitOrphanEvent(block, remainder);
            const tail = residualEnd(block);
            if (block.orphanRemoved || block.buffer.captured) changed = true;
            const clean = visible + tail;
            if (clean) {
              block.emitted += clean;
              yield { type: `${block.type}-delta`, index, text: clean };
            }
            block.closed = true;
            yield { type: 'block-end', index, block: { type: block.type, text: block.visible } };
          } catch (error) {
            reportEvent({ status: 'rejected', kind: block.type, message: error.message });
            noteIncident({ kind: 'buffer-error', channel: block.type });
            yield failure(error.message);
            return;
          }
        }

        const successful = ['stop', 'tool-calls'].includes(chunk.reason.kind) && !options.signal?.aborted;
        const captured = [...blocks.values()].filter((block) => block.buffer.captured);
        const orphanRemoved = [...blocks.values()].some((block) => block.orphanRemoved);
        const hasVisibleText = [...blocks.values()].some((block) => block.type === 'text' && block.visible.trim());

        // In DSH 0.3.0-rc.3, LlmRuntime.adapterStream catches adapter throws
        // and yields adapterFailureChunk(): a terminal error finish chunk whose
        // failure.code is still INVALID_TOOL_ARGUMENTS. Repair that delivery
        // shape too, not only the direct try/catch shape below.
        if (config.repairToolCallArguments
          && chunk.reason.kind === 'error'
          && isToolArgumentFailureCode(chunk.reason.failure?.code)) {
          const repairedChunks = tryRepairOpenCalls();
          if (repairedChunks) {
            for (const repairedChunk of repairedChunks) yield repairedChunk;
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
            return;
          }
        }

        if (captured.length && successful && !native) {
          reportEvent({ status: 'unclosed', kind: captured[0].type });
          noteIncident({ kind: 'unclosed', channel: captured[0].type });
          // Keep the cleaned successful finish; no replayState because the
          // original stream was modified.
          yield { type: 'finish', reason: chunk.reason };
          return;
        }

        if (orphanRemoved && hasVisibleText) reportEvent({ status: 'cleaned' });
        if (orphanRemoved && !hasVisibleText && !native && successful) {
          reportEvent({ status: 'orphan-empty' });
          noteIncident({ kind: 'orphan-empty' });
          yield failure('检测到孤立 DSML 标记，清理后没有可见正文', 'EMPTY_RESPONSE');
          return;
        }
        if (orphanRemoved && !native && successful) {
          noteIncident({ kind: 'orphan-cleaned' });
        }

        if (changed) {
          // Provider signatures/replay cursors refer to the unmodified stream.
          const { replayState: _discard, ...finish } = chunk;
          yield finish;
        } else {
          yield chunk;
        }
        return;
      }

      yield chunk;
    }

    // Source ended without a finish chunk. Do not invent a tool-call commit:
    // flush only ordinary text and report a captured DSML tail as an incident.
    for (const [index, block] of blocks) {
      if (block.closed) continue;
      try {
        const remainder = block.buffer.end();
        const visible = emitOrphanEvent(block, remainder);
        const tail = residualEnd(block);
        const clean = visible + tail;
        if (clean) {
          block.emitted += clean;
          yield { type: `${block.type}-delta`, index, text: clean };
        }
        block.closed = true;
        yield { type: 'block-end', index, block: { type: block.type, text: block.visible } };
      } catch (error) {
        reportEvent({ status: 'rejected', kind: block.type, message: error.message });
        return;
      }
    }
    const captured = [...blocks.values()].some((block) => block.buffer.captured);
    const orphanRemoved = [...blocks.values()].some((block) => block.orphanRemoved);
    if (captured && !native) {
      reportEvent({ status: 'unclosed' });
      noteIncident({ kind: 'stream-ended-without-finish' });
    } else if (orphanRemoved && !native) {
      reportEvent({ status: 'cleaned' });
      noteIncident({ kind: 'orphan-cleaned' });
    }
  } catch (error) {
    if (isToolArgumentFailureCode(error?.code) && config.repairToolCallArguments) {
      const repairedChunks = tryRepairOpenCalls();
      if (repairedChunks) {
        for (const repairedChunk of repairedChunks) yield repairedChunk;
        // The upstream error path omitted finish and replayState. Add only the
        // terminal tool-calls finish; no replayState can be valid after repair.
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }
    }
    throw error;
  }
}
