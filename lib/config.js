/**
 * Defaults and a dependency-free Standard Schema v1 adapter for the plugin row.
 *
 * Invalid values fall back to safe defaults instead of throwing, so a typo in
 * a profile patch cannot deactivate the guard for a whole session.
 */
export const DEFAULT_CORRECTION_TEXT = [
  '【DSML 纠正】上一步的 DSML 工具调用或参数泄漏没有被恢复为可执行的调用，因此没有执行。',
  '请立刻用原生工具调用重发刚才那次调用；不要把调用写成 DSML/XML 文本，不要复述整段思考，也不要声称已经完成。',
].join('');

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  modelPattern: 'deepseek',
  maxBufferChars: 1048576,
  recoverToolCallsFromReasoning: true,
  recoverToolCallsFromText: true,
  repairToolCallArguments: true,
  sanitizeResidualMarkup: true,
  selfHealOnSilentCompletion: true,
  maxCorrectionsPerTurn: 1,
  correctionText: '',
});

const BOOLEAN_KEYS = [
  'enabled',
  'recoverToolCallsFromReasoning',
  'recoverToolCallsFromText',
  'repairToolCallArguments',
  'sanitizeResidualMarkup',
  'selfHealOnSilentCompletion',
];

function asBoolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

export function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const config = { ...DEFAULT_CONFIG };
  for (const key of BOOLEAN_KEYS) config[key] = asBoolean(input[key], DEFAULT_CONFIG[key]);

  if (typeof input.modelPattern === 'string') {
    const value = input.modelPattern.trim();
    if (value) config.modelPattern = value.slice(0, 128);
  }

  if (Number.isSafeInteger(input.maxBufferChars)) {
    config.maxBufferChars = Math.min(8 * 1024 * 1024, Math.max(1024, input.maxBufferChars));
  }

  if (Number.isSafeInteger(input.maxCorrectionsPerTurn)) {
    config.maxCorrectionsPerTurn = Math.min(2, Math.max(0, input.maxCorrectionsPerTurn));
  }

  if (typeof input.correctionText === 'string') {
    config.correctionText = input.correctionText.trim().slice(0, 2000);
  }
  return config;
}

export function Config(raw) {
  return normalizeConfig(raw);
}

Config['~standard'] = {
  version: 1,
  vendor: 'dsh-dsml-shield',
  validate(value) {
    return { value: normalizeConfig(value) };
  },
};

function modelMatches(model, pattern) {
  const text = typeof model === 'string' ? model : '';
  if (!text) return false;
  try {
    return new RegExp(pattern, 'i').test(text);
  } catch {
    return text.toLowerCase().includes(pattern.toLowerCase());
  }
}

export function shouldShieldRequest(options, config) {
  if (!config.enabled || !options || options.purpose) return false;
  return modelMatches(options.model, config.modelPattern);
}
