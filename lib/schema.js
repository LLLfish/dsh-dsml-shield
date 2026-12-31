/**
 * Tool-argument validation. This is the only schema authority in the plugin:
 * recovered calls and repaired arguments both pass through it before a
 * tool-call block is emitted.
 */
import Ajv from 'ajv';

const ajv = new Ajv({
  // Tool schemas are request-scoped and may reuse an $id across requests.
  addUsedSchema: false,
  allErrors: true,
  strict: false,
  strictSchema: false,
  strictTypes: false,
  allowUnionTypes: true,
  validateFormats: false,
});

const validators = new WeakMap();

export function findTool(tools, name) {
  if (!Array.isArray(tools) || typeof name !== 'string') return undefined;
  return tools.find((tool) => tool && tool.name === name && tool.parameters && typeof tool.parameters === 'object');
}

function describeAjvErrors(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return 'schema rejected';
  return errors.slice(0, 3).map((error) => {
    const where = error.instancePath || '(root)';
    const property = error.keyword === 'required' && error.params?.missingProperty
      ? ` required=${error.params.missingProperty}`
      : '';
    return `${where} ${error.keyword || 'invalid'}${property}`;
  }).join('; ');
}

export function validateToolArgs(tool, args) {
  if (!tool) return { ok: false, why: 'unknown tool' };
  let validate = validators.get(tool);
  if (!validate) {
    try {
      validate = ajv.compile(tool.parameters);
      validators.set(tool, validate);
    } catch (error) {
      return { ok: false, why: `schema cannot be compiled: ${String(error?.message || error).slice(0, 160)}` };
    }
  }
  try {
    if (validate(args)) return { ok: true };
  } catch (error) {
    return { ok: false, why: `schema validation threw: ${String(error?.message || error).slice(0, 160)}` };
  }
  return { ok: false, why: describeAjvErrors(validate.errors) };
}
