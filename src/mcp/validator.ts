export interface JsonSchemaProperty {
  type: 'string' | 'number' | 'integer' | 'boolean';
  description?: string;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  enum?: readonly string[];
  default?: unknown;
}

export interface ToolJsonSchema {
  type: 'object';
  properties: Record<string, JsonSchemaProperty>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

export function validateToolArgs(
  schema: ToolJsonSchema,
  args: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const obj = args === undefined ? {} : args;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, error: 'Tool arguments must be a JSON object.' };
  }

  const record = obj as Record<string, unknown>;
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(record)) {
      if (!(key in schema.properties)) {
        return { ok: false, error: `Unknown parameter: "${key}".` };
      }
    }
  }

  for (const reqKey of schema.required ?? []) {
    if (record[reqKey] === undefined || record[reqKey] === null) {
      return { ok: false, error: `Missing required parameter: "${reqKey}".` };
    }
  }

  const out: Record<string, unknown> = {};
  for (const [key, prop] of Object.entries(schema.properties)) {
    const val = record[key];
    if (val === undefined) {
      if (prop.default !== undefined) {
        out[key] = prop.default;
      }
      continue;
    }

    if (prop.type === 'string') {
      if (typeof val !== 'string') {
        return { ok: false, error: `Parameter "${key}" must be a string.` };
      }
      if (prop.minLength !== undefined && val.length < prop.minLength) {
        return { ok: false, error: `Parameter "${key}" must be at least ${prop.minLength} characters.` };
      }
      if (prop.maxLength !== undefined && val.length > prop.maxLength) {
        return { ok: false, error: `Parameter "${key}" exceeds max length ${prop.maxLength}.` };
      }
      if (prop.enum && !prop.enum.includes(val)) {
        return { ok: false, error: `Parameter "${key}" must be one of: ${prop.enum.join(', ')}.` };
      }
      out[key] = val;
    } else if (prop.type === 'integer' || prop.type === 'number') {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        return { ok: false, error: `Parameter "${key}" must be a finite number.` };
      }
      if (prop.type === 'integer' && !Number.isInteger(val)) {
        return { ok: false, error: `Parameter "${key}" must be an integer.` };
      }
      if (prop.minimum !== undefined && val < prop.minimum) {
        return { ok: false, error: `Parameter "${key}" must be >= ${prop.minimum}.` };
      }
      if (prop.maximum !== undefined && val > prop.maximum) {
        return { ok: false, error: `Parameter "${key}" must be <= ${prop.maximum}.` };
      }
      out[key] = val;
    } else if (prop.type === 'boolean') {
      if (typeof val !== 'boolean') {
        return { ok: false, error: `Parameter "${key}" must be a boolean.` };
      }
      out[key] = val;
    }
  }

  return { ok: true, value: out };
}
