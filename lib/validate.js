import { badRequest } from './errors.js';

/**
 * Tiny declarative validator.
 * schema: { field: { type: 'string'|'number'|'int'|'bool'|'enum'|'email'|'phone'|'date', required, min, max, maxLen, values } }
 * Returns a cleaned object; throws 400 with per-field messages when invalid.
 */
export function validate(input, schema, { prefix = '' } = {}) {
  const errors = {};
  const out = {};
  const src = input && typeof input === 'object' ? input : {};
  for (const [key, rule] of Object.entries(schema)) {
    const label = rule.label || key;
    let v = src[key];
    if (typeof v === 'string') v = v.trim();
    const empty = v === undefined || v === null || v === '';
    if (empty) {
      if (rule.required) errors[prefix + key] = `${label} is required.`;
      else if (rule.default !== undefined) out[key] = rule.default;
      else out[key] = null;
      continue;
    }
    switch (rule.type) {
      case 'number':
      case 'int': {
        const n = Number(v);
        if (!Number.isFinite(n) || (rule.type === 'int' && !Number.isInteger(n))) {
          errors[prefix + key] = `${label} must be a ${rule.type === 'int' ? 'whole number' : 'number'}.`;
        } else if (rule.min !== undefined && n < rule.min) {
          errors[prefix + key] = `${label} must be at least ${rule.min}.`;
        } else if (rule.max !== undefined && n > rule.max) {
          errors[prefix + key] = `${label} must be at most ${rule.max}.`;
        } else out[key] = n;
        break;
      }
      case 'bool':
        out[key] = v === true || v === 'true' || v === 1 || v === '1' || v === 'on';
        break;
      case 'enum':
        if (!rule.values.includes(v)) errors[prefix + key] = `${label} must be one of: ${rule.values.join(', ')}.`;
        else out[key] = v;
        break;
      case 'email':
        if (typeof v !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v) || v.length > 190) errors[prefix + key] = `${label} must be a valid email address.`;
        else out[key] = v.toLowerCase();
        break;
      case 'phone':
        if (typeof v !== 'string' || !/^\+?[0-9][0-9 \-]{6,18}$/.test(v)) errors[prefix + key] = `${label} must be a valid phone number (digits, spaces, dashes).`;
        else out[key] = v;
        break;
      case 'date':
        if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) errors[prefix + key] = `${label} must be a date (YYYY-MM-DD).`;
        else out[key] = v;
        break;
      default: {
        if (typeof v !== 'string') { errors[prefix + key] = `${label} must be text.`; break; }
        if (rule.minLen && v.length < rule.minLen) errors[prefix + key] = `${label} must be at least ${rule.minLen} characters.`;
        else if (v.length > (rule.maxLen || 255)) errors[prefix + key] = `${label} must be at most ${rule.maxLen || 255} characters.`;
        else if (rule.pattern && !rule.pattern.test(v)) errors[prefix + key] = rule.patternMessage || `${label} is invalid.`;
        else out[key] = v;
      }
    }
  }
  return { out, errors };
}

export function check(input, schema) {
  const { out, errors } = validate(input, schema);
  if (Object.keys(errors).length) throw badRequest('Please correct the highlighted fields.', errors);
  return out;
}

export function idParam(value, label = 'id') {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw badRequest(`Invalid ${label}.`);
  return n;
}

export const PASSWORD_RULE = {
  type: 'string', required: true, minLen: 8, maxLen: 72, label: 'Password',
  pattern: /^(?=.*[A-Za-z])(?=.*\d).+$/, patternMessage: 'Password must contain at least one letter and one number.',
};
