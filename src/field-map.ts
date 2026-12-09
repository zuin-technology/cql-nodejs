import type { FieldRef, FieldType } from './types.js';

/**
 * The FieldRef for a field name as the parser wrote it. `names` maps the
 * lowercase name to the field list's spelling (see fieldNames); the schemas
 * give the types (see normalizeSchema and normalizeRawFields).
 */
export function fieldRef(
  field: string,
  names: ReadonlyMap<string, string>,
  schema: ReadonlyMap<string, FieldType>,
  rawSchema: ReadonlyMap<string, FieldType>,
): FieldRef {
  // The parser writes the raw. prefix in lowercase.
  const raw = field.startsWith('raw.');
  // Validation runs before any conversion and refuses time and date fields.
  const type = (raw ? rawSchema.get(field) : schema.get(field)) as FieldRef['type'] | undefined;
  return { field, name: raw ? field : names.get(field) ?? field, raw, type: type ?? null };
}

/**
 * Refuse options a function does not take, so a misspelt or removed option
 * fails loudly instead of being ignored. Only the object's own properties are
 * checked; an option set to undefined counts as left out.
 */
export function checkOptions(options: unknown, allowed: readonly string[], where: string): void {
  if (options === undefined || options === null) return;
  if (typeof options !== 'object') throw new TypeError(`options must be an object, not ${show(options)}`);
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key) && (options as Record<string, unknown>)[key] !== undefined) {
      throw new TypeError(`Unknown option "${key}" for ${where}; the options are ${allowed.join(', ')}`);
    }
  }
}

/** The fieldMap option: a function, or null for the default. Anything else is a TypeError. */
export function fieldMapOption<T>(options: { fieldMap?: unknown } | null | undefined): ((field: FieldRef) => T) | null {
  const fieldMap = options?.fieldMap;
  if (fieldMap === undefined || fieldMap === null) return null;
  if (typeof fieldMap !== 'function') throw new TypeError(`fieldMap must be a function, not ${show(fieldMap)}`);
  return fieldMap as (field: FieldRef) => T;
}

/** A value for an error message. */
export function show(value: unknown): string {
  if (typeof value === 'function') return 'a function';
  if (typeof (value as { then?: unknown } | null)?.then === 'function') return 'a Promise (it must not be async)';
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
