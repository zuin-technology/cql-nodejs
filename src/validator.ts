import { CqlError } from './errors.js';
import { quoteText } from './quote.js';
import { isIP, isCidr } from './ip.js';
import { checkRegex } from './regex-check.js';
import type { CompareNode, CqlErrorJSON, ExistsNode, FieldRef, FieldType, Fields, Loc, Node, Op, Value } from './types.js';

type SupportedType = 'string' | 'number' | 'ip' | 'boolean';
/** What a value must look like for one operator. */
type ValueKind = 'string' | 'pattern' | 'regex' | 'number' | 'boolean' | 'ip' | 'cidr' | 'any' | 'number_or_ip';

const TYPE_LABEL: Record<SupportedType, string> = { string: '字串', number: '數字', ip: 'IP', boolean: '布林' };
const UNSUPPORTED_TYPES = new Set<string>(['time', 'date']);

/**
 * What each operator expects, by field type. Missing entry = operator not allowed.
 * See "Field & Operator 說明" in cql.md.
 */
const RULES: Record<SupportedType, Partial<Record<Op, ValueKind>>> = {
  string: { '=': 'string', ':': 'pattern', '=~': 'regex' },
  number: { '=': 'number', '>': 'number', '>=': 'number', '<': 'number', '<=': 'number' },
  ip: { '=': 'ip', '>': 'ip', '>=': 'ip', '<': 'ip', '<=': 'ip', ':': 'cidr' },
  boolean: { '=': 'boolean' },
};

const COMPARE_OPS = new Set<Op>(['>', '>=', '<', '<=']);

/** A plain decimal written in quotes, which can be fixed by removing them. */
const looksNumeric = (s: string): boolean =>
  /^-?\d+(\.\d{1,20})?$/.test(s) && Math.abs(Number(s)) <= Number.MAX_SAFE_INTEGER;

/**
 * `raw.` fields have no known type (unless rawFields gives one): every operator
 * is allowed, and each value only has to fit the operator (cql.md decision 9). `:` takes any
 * string: a wildcard pattern on a text field, an IP or CIDR on an ip field.
 */
const RAW_RULES: Record<Op, ValueKind> = {
  '=': 'any', ':': 'pattern', '=~': 'regex', '>': 'number_or_ip', '>=': 'number_or_ip', '<': 'number_or_ip', '<=': 'number_or_ip',
};

/** Own-property check, so types like "toString" or "__proto__" are not taken from Object.prototype. */
const own = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);

/**
 * The [name, type] pairs of a field list: a Map (also from another realm,
 * e.g. an iframe), any object with Map's entries()/get(), or a plain object.
 * (A plain object cannot be mistaken for a Map: its values must be type names.)
 */
export function fieldEntries(fields: Fields | null | undefined): [string, unknown][] {
  if (!fields) return [];
  const m = fields as { entries?: unknown; get?: unknown };
  if (typeof m.entries === 'function' && typeof m.get === 'function') {
    return [...(fields as ReadonlyMap<string, unknown>).entries()];
  }
  return Object.entries(fields);
}

/**
 * Lowercase the names and check the types. Throws a TypeError for an unknown
 * type or a name listed twice, since the field list comes from code, not from
 * the user's query.
 */
export function normalizeSchema(fields: Fields | null | undefined): Map<string, FieldType> {
  const entries = fieldEntries(fields);
  const schema = new Map<string, FieldType>();
  for (const [name, type] of entries) {
    assertFieldType(name, type);
    const key = name.toLowerCase();
    if (schema.has(key)) {
      throw new TypeError(`Field "${name}" is listed twice (names are case-insensitive)`);
    }
    // raw. fields are not looked up here: their types come from rawFields (see normalizeRawFields).
    schema.set(key, type);
  }
  return schema;
}

function assertFieldType(name: string, type: unknown): asserts type is FieldType {
  if (typeof type !== 'string' || (!own(RULES, type) && !UNSUPPORTED_TYPES.has(type))) {
    throw new TypeError(`Unknown field type "${String(type)}" for "${name}"; use string, number, ip, boolean, time or date`);
  }
}

/** A whole raw field name, as the parser reads names: raw { "." [A-Za-z0-9_@][A-Za-z0-9_]* }. */
export const RAW_NAME = /^raw(\.[A-Za-z0-9_@][A-Za-z0-9_]*)+$/i;

/**
 * True when `name` is a valid `raw.` field name (matching what `setRawFields` and `parse` accept).
 * The `raw.` prefix is case-insensitive (`RAW.port` is valid and normalized to `raw.port` by
 * `setRawFields`, `parse`, `stringify`, and `format`); the part after `raw.` is case-sensitive.
 * Accepts any value so callers need not check the type.
 */
export function isRawFieldName(name: unknown): boolean {
  return typeof name === 'string' && RAW_NAME.test(name);
}

/**
 * The types given for `raw.` fields, keyed as the parser writes the name:
 * `raw.` in lowercase, the rest as given (it is case-sensitive). Throws a
 * TypeError for a name that is not a raw field, an unknown type, or a name
 * listed twice. A null or empty list declares nothing.
 */
export function normalizeRawFields(rawFields: Fields | null | undefined): Map<string, FieldType> {
  if (rawFields !== undefined && rawFields !== null && (typeof rawFields !== 'object' || Array.isArray(rawFields))) {
    throw new TypeError(`rawFields must be an object or a Map, not ${Array.isArray(rawFields) ? 'an array' : String(rawFields)}`);
  }
  const schema = new Map<string, FieldType>();
  for (const [name, type] of fieldEntries(rawFields)) {
    if (typeof name !== 'string' || !RAW_NAME.test(name)) {
      throw new TypeError(`"${String(name)}" is not a raw field; rawFields names start with raw., e.g. raw.original_src`);
    }
    assertFieldType(name, type);
    const key = 'raw' + name.slice(3);
    if (schema.has(key)) {
      throw new TypeError(`Raw field "${name}" is listed twice (only the raw. prefix is case-insensitive)`);
    }
    schema.set(key, type);
  }
  return schema;
}

/**
 * Lowercase field name → the name as written in the field list. The parser
 * lowercases field names; fieldResolver gives the real name back.
 */
export function fieldNames(fields: Fields | null | undefined): Map<string, string> {
  return new Map(fieldEntries(fields).map(([name]): [string, string] => [name.toLowerCase(), name]));
}

/**
 * For the service that runs a query: a function that says, for each field of
 * a validated tree (a node's `field`), how the lists know it. This package
 * builds no backend query, because where a field is stored (its name, type
 * and nesting there) belongs to that service; this is what it needs from the
 * lists to build one. Pass the lists and the allowRaw the tree was validated
 * with; they are read once, here. With a CqlCompiler, use its resolveField:
 * `compiler.fields` has the names in lowercase, so it is not the list to pass.
 * @throws TypeError for a bad field list, rawFields list or allowRaw, as
 *   validate does. The returned function throws a TypeError for a field
 *   validation refuses (not listed and not a `raw.` field, a time or date
 *   field, or with allowRaw false a `raw.` field with no type): the tree was
 *   not validated with these lists.
 */
export function fieldResolver(
  fields: Fields,
  options?: Pick<ValidateOptions, 'allowRaw' | 'rawFields'> | null,
): (field: string) => FieldRef {
  const schema = normalizeSchema(fields);
  const names = fieldNames(fields);
  const allowRaw = allowRawOption(options);
  const rawSchema = normalizeRawFields(options?.rawFields);
  return (field) => {
    if (typeof field !== 'string') throw new TypeError(`field must be a node's field name, not ${typeof field}`);
    // The parser writes the raw. prefix in lowercase; a raw. name in the field list gives no type (see validate).
    const raw = field.startsWith('raw.');
    const type = raw ? rawSchema.get(field) : schema.get(field);
    if (!raw && type === undefined) {
      throw new TypeError(`${field} is not in the field list; resolve the fields of a tree that passed validate with the same lists`);
    }
    if (type === undefined && !allowRaw) {
      throw new TypeError(`${field} has no type in rawFields and allowRaw is false; validate refuses it`);
    }
    if (type === 'time' || type === 'date') {
      throw new TypeError(`${field} is a ${type} field, which queries cannot use; validate refuses it`);
    }
    return { field, name: raw ? field : names.get(field) ?? field, raw, type: type ?? null };
  };
}

/** Errors after this many come without a suggestion. */
export const MAX_SUGGESTIONS = 10;

export interface ValidateOptions {
  /** The original text; when given, errors carry a suggested rewrite where one is obvious. */
  source?: string;
  /**
   * Allow `raw.` fields, which need not be listed (default true). When false,
   * only listed fields and the raw fields in rawFields may be used; any other
   * `raw.` field is a `raw_not_allowed` error.
   */
  allowRaw?: boolean;
  /**
   * Types for some `raw.` fields, e.g. `{ 'raw.original_src': 'ip' }`. A listed
   * raw field is checked as a field of that type instead of by the operator only,
   * and may be used even when allowRaw is false. See normalizeRawFields.
   */
  rawFields?: Fields | null;
}

/** The allowRaw option: true unless it is false; anything other than a boolean is a TypeError. */
export function allowRawOption(options: { allowRaw?: unknown } | null | undefined): boolean {
  // A non-object (e.g. false passed for { allowRaw: false }) must not quietly mean "allowed".
  if (options !== undefined && options !== null && typeof options !== 'object') {
    throw new TypeError(`options must be an object, not ${JSON.stringify(options)}`);
  }
  const value = options?.allowRaw;
  if (value === undefined) return true;
  if (typeof value !== 'boolean') throw new TypeError(`allowRaw must be true or false, not ${JSON.stringify(value)}`);
  return value;
}

/**
 * Check a parsed tree against the field list. Returns every error found
 * (an empty array means valid).
 */
export function validate(tree: Node, fields: Fields, options?: ValidateOptions | null): CqlErrorJSON[] {
  const schema = normalizeSchema(fields);
  const allowRaw = allowRawOption(options);
  const rawSchema = normalizeRawFields(options?.rawFields);
  const source = options?.source;
  const chars = typeof source === 'string' ? Array.from(source) : null;
  const errors: CqlErrorJSON[] = [];
  const cidrReported = new Set<CompareNode>();

  // Each suggestion is a full copy of the query, so only the first few get one;
  // otherwise a query with thousands of errors costs errors × length.
  let suggestions = 0;
  const replace = (loc: Loc, text: string): string | undefined => {
    if (!chars || suggestions >= MAX_SUGGESTIONS) return undefined;
    suggestions++;
    return chars.slice(0, loc.start - 1).join('') + text + chars.slice(loc.end).join('');
  };
  const locOf = (loc: Loc | undefined, fallback: Loc): Loc => loc ?? { start: fallback.start ?? 1, end: fallback.end ?? 1 };
  const report = (code: string, loc: Loc, message: string, suggestion?: string): void => {
    errors.push(new CqlError(code, loc.start, loc.end, message, suggestion).toJSON());
  };

  function fieldType(node: CompareNode | ExistsNode): SupportedType | 'raw' | null {
    const loc = locOf(node.fieldLoc, node);
    // raw.* may name fields the system does not list; unless rawFields gives a type,
    // it is unknown, whatever the field list says, so values are checked against
    // the operator only.
    let type: FieldType | undefined;
    if (node.field.startsWith('raw.')) {
      type = rawSchema.get(node.field);
      if (type === undefined) {
        if (allowRaw) return 'raw';
        report('raw_not_allowed', loc, `不能用 raw. 欄位 ${node.field}，只能用系統提供的欄位`);
        return null;
      }
    } else {
      type = schema.get(node.field);
    }
    if (type === undefined) {
      report('unknown_field', loc, allowRaw
        ? `不認得的欄位 ${node.field}；系統沒有提供的欄位請用 raw. 前綴`
        : `不認得的欄位 ${node.field}`);
      return null;
    }
    if (type === 'time' || type === 'date') {
      report('unsupported_field_type', loc, `不支援時間類型的欄位 ${node.field}`);
      return null;
    }
    return type;
  }

  /** `untyped`: a raw. field with no type in rawFields, so only the operator decides. */
  function checkValue(node: CompareNode, kind: ValueKind, value: Value, loc: Loc, untyped: boolean): void {
    // : keeps strings in escaped pattern form; show the text as the user means it.
    const shown = (v: string): string => (node.op === ':' ? v.replace(/\\(.)/gu, '$1') : v);
    switch (kind) {
      case 'string':
      case 'pattern':
      case 'regex':
        if (typeof value !== 'string') {
          // Quote the text as written: 007 must stay 007, not become 7.
          const written = chars ? chars.slice(loc.start - 1, loc.end).join('') : String(value);
          // On a raw. field the type is unknown; only the operator needs a string.
          const message = !untyped ? '字串欄位的值要加雙引號'
            : kind === 'regex' ? 'Regex 要加雙引號'
              : ': 的值要加雙引號（萬用字元、IP 或網段）';
          report('value_type', loc, message, replace(loc, quoteText(written)));
          return;
        }
        if (kind === 'regex') {
          const err = checkRegex(value);
          // loc.start is the opening quote; the regex is the raw text right after it.
          if (err) {
            report('unsupported_regex', { start: loc.start + 1 + err.index, end: loc.start + err.index + err.length }, err.message);
          }
        }
        return;
      case 'number':
        if (typeof value === 'number') return;
        if (typeof value === 'string' && looksNumeric(value)) {
          report('value_type', loc, '數字欄位的值不能加引號', replace(loc, value));
        } else if (typeof value === 'string') {
          report('value_type', loc, '數字欄位的值要是數字，不加引號');
        } else {
          report('value_type', loc, '數字欄位的值要是數字');
        }
        return;
      case 'boolean':
        if (typeof value === 'boolean') return;
        if (value === 'true' || value === 'false') {
          report('value_type', loc, '布林欄位的值不能加引號', replace(loc, value));
        } else {
          report('value_type', loc, '布林欄位的值只能是 true 或 false');
        }
        return;
      case 'ip':
        if (typeof value !== 'string') {
          report('value_type', loc, `${TYPE_LABEL.ip} 欄位的值要加雙引號`);
          return;
        }
        if (isIP(value)) return;
        if (isCidr(value)) {
          if (COMPARE_OPS.has(node.op)) {
            report('invalid_ip', loc, '大小比較只接單一 IP；網段請用 :');
          } else if (!cidrReported.has(node)) {
            // The fix is the operator, so report it once even with several CIDR values.
            cidrReported.add(node);
            const opLoc = locOf(node.opLoc, node);
            report('cidr_requires_colon', opLoc, '= 只接單一 IP，網段要用 :', replace(opLoc, ':'));
          }
          return;
        }
        report('invalid_ip', loc, `${shown(value)} 不是合法的 IP`);
        return;
      case 'any':
        return;
      case 'number_or_ip':
        if (typeof value === 'number') return;
        if (typeof value !== 'string') {
          report('value_type', loc, '大小比較要接數字或單一 IP');
        } else if (looksNumeric(value)) {
          report('value_type', loc, '大小比較的數字不能加引號', replace(loc, value));
        } else if (!isIP(value)) {
          report('invalid_ip', loc, `${value} 不是數字也不是合法的單一 IP；大小比較要接數字或單一 IP`);
        }
        return;
      case 'cidr':
        if (typeof value !== 'string') {
          report('value_type', loc, '網段或 IP 要加雙引號');
          return;
        }
        if (!isIP(value) && !isCidr(value)) report('invalid_cidr', loc, `${shown(value)} 不是合法的網段或 IP`);
        return;
      default: {
        const never: never = kind;
        throw new Error(`unhandled value kind ${String(never)}`);
      }
    }
  }

  function checkCompare(node: CompareNode): void {
    const type = fieldType(node);
    if (!type) return;
    const opLoc = locOf(node.opLoc, node);
    const kind = type === 'raw' ? RAW_RULES[node.op] : RULES[type][node.op];
    if (!kind) {
      // raw. fields allow every operator, so only a typed field gets here.
      const label = type === 'raw' ? 'raw.' : TYPE_LABEL[type];
      let message: string;
      if (node.op === '=~') message = `=~ 不能用在${label}欄位，Regex 只能用在字串欄位`;
      else if (COMPARE_OPS.has(node.op)) message = `大小比較不能用在${label}欄位`;
      else message = `${node.op} 不能用在${label}欄位`;
      report('operator_not_allowed', opLoc, message);
      return;
    }
    if (!Array.isArray(node.values) || node.values.length === 0) {
      report('missing_value', opLoc, '運算子後面少了值');
      return;
    }
    if (COMPARE_OPS.has(node.op) && node.values.length > 1) {
      report('multi_value_compare', locOf(node.valueLocs?.[1], opLoc), '大小比較不能接多個值');
      return;
    }
    node.values.forEach((v, i) => checkValue(node, kind, v, locOf(node.valueLocs?.[i], opLoc), type === 'raw'));
  }

  function walk(node: Node): void {
    switch (node.type) {
      case 'and':
      case 'or':
        node.items.forEach(walk);
        break;
      case 'not':
        walk(node.item);
        break;
      case 'compare':
        checkCompare(node);
        break;
      case 'exists':
        fieldType(node);
        break;
      default:
        // Trees from outside TypeScript may hold anything.
        throw new Error(`unknown node type ${(node as { type?: unknown }).type}`);
    }
  }

  walk(tree);
  return errors;
}
