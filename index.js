/**
 * dsh-dsml-shield Host plugin.
 *
 * One transformer owns the DSML story for every deepseek model stream:
 * recover reasoning/text calls, repair contaminated tool arguments, clean
 * residual markup, and inject a bounded turn-stopping correction when needed.
 */
import { normalizeConfig, shouldShieldRequest } from './lib/config.js';
import { shieldStream } from './lib/stream.js';
import { createTurnGuard } from './lib/turn-guard.js';

export { Config } from './lib/config.js';

export const name = 'dsh-dsml-shield';
export const inject = ['llm'];

function makeLogger(ctx) {
  return (event) => {
    try {
      if (!event || typeof event.status !== 'string') return;
      const fields = [`status=${event.status}`];
      for (const key of ['kind', 'channel', 'category']) {
        if (typeof event[key] === 'string' && /^[a-z-]+$/.test(event[key])) fields.push(`${key}=${event[key]}`);
      }
      for (const key of ['count', 'turn']) {
        if (Number.isSafeInteger(event[key])) fields.push(`${key}=${event[key]}`);
      }
      if (typeof event.lenient === 'boolean') fields.push(`lenient=${event.lenient}`);
      // Never log event.message, tool names, arguments, reasoning, or text.
      ctx.logger?.info?.(`[dsml-shield] ${fields.join(' ')}`);
    } catch {
      /* logging is best-effort and cannot affect any stream */
    }
  };
}

export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig);
  const log = makeLogger(ctx);
  if (!config.enabled) {
    log({ status: 'disabled' });
    return;
  }

  const turnGuard = createTurnGuard(config, { report: log });

  // llm/stream is synchronous: return AsyncIterable, never Promise<AsyncIterable>.
  ctx.on('llm/stream', (options, next) => {
    if (!shouldShieldRequest(options, config)) return next();
    const source = next();
    if (!source || typeof source[Symbol.asyncIterator] !== 'function') return source;
    return shieldStream(source, options, config, {
      report: log,
      onIncident: (incident) => turnGuard.noteIncident(options?.sessionId, incident),
    });
  });

  ctx.on('session/event', (session, event) => {
    turnGuard.observeSessionEvent(session, event);
  });

  ctx.on('agent/turn-stopping', (payload) => {
    turnGuard.handleTurnStopping(payload);
  });
}
