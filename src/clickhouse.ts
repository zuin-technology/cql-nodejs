import { fieldNames, normalizeRawFields, normalizeSchema, validate } from './validator.js';
import { CqlError } from './errors.js';
import { isCidr, isIP } from './ip.js';
import type { CompareNode, Fields, Node, Value } from './types.js';

/**
 * A ClickHouse WHERE condition with its query parameters. Values are never
 * written into `sql`; they are referenced as `{p0:Type}` and passed in
 * `params` (ClickHouse query parameters, e.g. `param_p0=...` over HTTP).
 */
export interface ClickHouseQuery {
  /** Always wrapped in parentheses, so it can be joined with AND/OR as is. */
  sql: string;
  params: Record<string, string | number | boolean>;
}

export interface ClickHouseOptions {
  /**
   * Parameter names are this prefix plus 0, 1, 2…; default `p`. Use a
   * different prefix when the same SQL already has parameters with those
   * names (e.g. two converted conditions in one query).
   */
  paramPrefix?: string;
  /** Allow `raw.` fields (default true); see ValidateOptions. */
  allowRaw?: boolean;
  /** Types for some `raw.` fields; see ValidateOptions. */
  rawFields?: Fields | null;
}

/**
 * Convert a parsed CQL tree into a ClickHouse WHERE condition.
 *
 * Assumed table layout (no real schema yet; see README):
 *   - each CQL field is a column with the same name, cased as in the field list;
 *     `raw.x` is the column `raw_x`
 *   - string fields are `String`, number fields numeric, boolean fields `Bool`
 *   - ip fields are `IPv6` (IPv4 addresses stored as ::ffff:a.b.c.d)
 *   - `raw_*` columns are `String`, also for a raw field with a type in
 *     rawFields: an ip one is read through toIPv6OrNull, a number one through
 *     toFloat64OrNull, a boolean one is compared as the text true or false
 *   - columns may be Nullable; `EXISTS` is IS NOT NULL
 *
 *   =   equality; several values → IN
 *   :   string → LIKE when the value has a `*`, otherwise equality;
 *       ip → BETWEEN the first and last address of the CIDR
 *   =~  match() anchored to the whole value (CQL regexes match whole values)
 *   > >= < <=  comparison (ip values through toIPv6)
 *   NOT  NOT ifNull(..., 0): a NULL (missing value, or a raw value that is not
 *        a number or IP) counts as "no match", so NOT keeps the row, as
 *        OpenSearch must_not does
 *
 * The tree is validated first; an invalid tree throws the first CqlError.
 */
export function toClickHouse(tree: Node, fields: Fields, options?: ClickHouseOptions | null): ClickHouseQuery {
  const prefix = paramPrefix(options);
  const errors = validate(tree, fields, { allowRaw: options?.allowRaw, rawFields: options?.rawFields });
  if (errors.length) {
    const e = errors[0];
    throw new CqlError(e.code, e.start, e.end, e.message, e.suggestion);
  }
  const schema = normalizeSchema(fields);
  const rawSchema = normalizeRawFields(options?.rawFields);
  const names = fieldNames(fields);
  const params: ClickHouseQuery['params'] = {};
  let n = 0;

  /** Add a parameter and return its placeholder. */
  const param = (value: string | number | boolean, type: string): string => {
    const name = `${prefix}${n++}`;
    params[name] = value;
    return `{${name}:${type}}`;
  };
  const str = (v: string): string => param(v, 'String');
  const num = (v: number): string => param(v, Number.isInteger(v) ? 'Int64' : 'Float64');
  const ip = (v: string): string => `toIPv6(${str(v)})`;

  /** The column for a CQL field, named as the field list spells it. */
  function column(field: string): string {
    const name = field.startsWith('raw.') ? 'raw_' + field.slice(4) : names.get(field) ?? field;
    return '`' + name.replace(/[`\\]/g, (c) => '\\' + c) + '`';
  }

  /** `col = a` or `col IN (a, b)`. */
  function equalsAny(col: string, placeholders: string[]): string {
    return placeholders.length === 1 ? `${col} = ${placeholders[0]}` : `${col} IN (${placeholders.join(', ')})`;
  }

  const anyOf = (parts: string[]): string => (parts.length === 1 ? parts[0] : parts.map((p) => `(${p})`).join(' OR '));

  function convertCompare(node: CompareNode): string {
    let col = column(node.field);
    const raw = node.field.startsWith('raw.');
    // A raw field is untyped ('raw') unless rawFields gives it a type.
    const type = raw ? rawSchema.get(node.field) ?? 'raw' : schema.get(node.field);
    const op = node.op;

    if (raw && type !== 'raw') {
      // raw_* columns are String: read a typed one as its type (NULL when the text is not one).
      if (type === 'ip') col = `toIPv6OrNull(${col})`;
      else if (type === 'number') {
        const target = `toFloat64OrNull(${col})`;
        const nums = node.values.map((v) => param(v as number, 'Float64'));
        return op === '=' ? equalsAny(target, nums) : `${target} ${op} ${nums[0]}`;
      } else if (type === 'boolean') {
        return equalsAny(col, node.values.map((v) => str(String(v))));
      }
    }

    if (op === '=~') {
      // match() finds the regex anywhere; CQL regexes must match the whole value.
      // (?s): . also matches a newline, as in OpenSearch.
      return anyOf(node.values.map((v) => `match(${col}, ${str(`(?s)^(?:${String(v)})$`)})`));
    }

    if (op === ':') {
      return anyOf(node.values.map((v) => {
        const p = pattern(v as string);
        if (type === 'ip') return cidrCondition(col, p.literal);
        if (p.like !== null) return `${col} LIKE ${str(p.like)}`;
        // Untyped raw. fields: an IP or CIDR value is a range on the address, otherwise text.
        if (type === 'raw' && (isIP(p.literal) || isCidr(p.literal))) {
          return cidrCondition(`toIPv6OrNull(${col})`, p.literal);
        }
        return `${col} = ${str(p.literal)}`;
      }));
    }

    if (op === '=') {
      if (type === 'ip') return equalsAny(col, node.values.map((v) => ip(v as string)));
      if (type === 'raw') {
        // raw_* columns are String: compare numbers as numbers, everything else as text.
        const nums = node.values.filter((v): v is number => typeof v === 'number');
        const texts = node.values.filter((v) => typeof v !== 'number').map((v) => str(String(v)));
        const parts: string[] = [];
        if (texts.length) parts.push(equalsAny(col, texts));
        if (nums.length) parts.push(equalsAny(`toFloat64OrNull(${col})`, nums.map((v) => param(v, 'Float64'))));
        return anyOf(parts);
      }
      return equalsAny(col, node.values.map((v) => value(v)));
    }

    // > >= < <=: a single number or IP.
    const v = node.values[0];
    if (type === 'ip') return `${col} ${op} ${ip(v as string)}`;
    if (type === 'raw') {
      return typeof v === 'number'
        ? `toFloat64OrNull(${col}) ${op} ${param(v, 'Float64')}`
        : `toIPv6OrNull(${col}) ${op} ${ip(String(v))}`;
    }
    return `${col} ${op} ${value(v)}`;
  }

  function value(v: Value): string {
    if (typeof v === 'number') return num(v);
    if (typeof v === 'boolean') return param(v, 'Bool');
    return str(v);
  }

  /** An IP is equality; a CIDR is the range of addresses it covers. */
  function cidrCondition(col: string, text: string): string {
    if (isIP(text)) return `${col} = ${ip(text)}`;
    const r = cidrRange(text);
    if (!r) throw new Error(`not a CIDR: ${text}`); // validation guarantees one
    return `${col} BETWEEN ${ip(r[0])} AND ${ip(r[1])}`;
  }

  function convert(node: Node): string {
    switch (node.type) {
      case 'and':
      case 'or':
        // An empty list (only in hand-built trees): AND of nothing matches everything, OR nothing.
        if (!node.items.length) return node.type === 'and' ? '1' : '0';
        return node.items.map((i) => `(${convert(i)})`).join(node.type === 'and' ? ' AND ' : ' OR ');
      case 'not':
        return `NOT ifNull((${convert(node.item)}), 0)`;
      case 'compare':
        return convertCompare(node);
      case 'exists':
        return `${column(node.field)} IS NOT NULL`;
      default:
        throw new Error(`unknown node type ${(node as { type?: unknown }).type}`);
    }
  }

  return { sql: `(${convert(tree)})`, params };
}

/** The parameter-name prefix from the options; TypeError if it is not a valid name start. */
export function paramPrefix(options: ClickHouseOptions | null | undefined): string {
  const prefix = options?.paramPrefix ?? 'p';
  if (typeof prefix !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(prefix)) {
    throw new TypeError(`paramPrefix must be letters, digits or _ and not start with a digit; got ${JSON.stringify(prefix)}`);
  }
  return prefix;
}

/**
 * A `:` pattern as stored by the parser (`*` wildcard, `\*` literal star,
 * `\\` literal backslash). `like` is the LIKE pattern when there is a
 * wildcard (with LIKE's `%`, `_` and `\` escaped), otherwise null.
 */
function pattern(text: string): { literal: string; like: string | null } {
  let literal = '';
  let like = '';
  let wild = false;
  const cs = Array.from(text);
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i];
    if (c === '\\') {
      const n = cs[++i];
      literal += n;
      like += n === '\\' ? '\\\\' : n;
    } else if (c === '*') {
      wild = true;
      like += '%';
    } else {
      literal += c;
      like += c === '%' || c === '_' ? '\\' + c : c;
    }
  }
  return { literal, like: wild ? like : null };
}

/** First and last address of a CIDR, as text; null if it is not one (same rules as isCidr). */
export function cidrRange(cidr: string): [string, string] | null {
  if (!isCidr(cidr)) return null;
  const slash = cidr.indexOf('/');
  const addr = cidr.slice(0, slash);
  const prefix = Number(cidr.slice(slash + 1));
  const version = isIP(addr);
  if (version === 4) {
    if (!(prefix >= 0 && prefix <= 32)) return null;
    const bytes = addr.split('.').map(Number);
    return [v4(bytes, prefix, 0), v4(bytes, prefix, 255)];
  }
  if (version === 6) {
    if (!(prefix >= 0 && prefix <= 128)) return null;
    const bytes = v6Bytes(addr);
    return [v6(bytes, prefix, 0), v6(bytes, prefix, 255)];
  }
  return null;
}

/** Keep the first `prefix` bits of `bytes`, fill the rest with `fill` (0 or 255). */
function masked(bytes: number[], prefix: number, fill: number): number[] {
  return bytes.map((b, i) => {
    const keep = Math.max(0, Math.min(8, prefix - i * 8));
    const mask = (0xff << (8 - keep)) & 0xff;
    return (b & mask) | (fill & ~mask & 0xff);
  });
}

const v4 = (bytes: number[], prefix: number, fill: number): string => masked(bytes, prefix, fill).join('.');

function v6(bytes: number[], prefix: number, fill: number): string {
  const m = masked(bytes, prefix, fill);
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(((m[i] << 8) | m[i + 1]).toString(16));
  return groups.join(':');
}

/** The 16 bytes of a valid IPv6 address (with :: and an embedded IPv4 allowed). */
function v6Bytes(addr: string): number[] {
  let text = addr;
  const tail: number[] = [];
  const lastColon = text.lastIndexOf(':');
  if (text.slice(lastColon + 1).includes('.')) {
    tail.push(...text.slice(lastColon + 1).split('.').map(Number));
    text = text.slice(0, lastColon + 1) + '0:0';
  }
  const [head, rest] = text.includes('::') ? text.split('::') : [text, null];
  const hs = head ? head.split(':') : [];
  const rs = rest ? rest.split(':') : [];
  const groups = rest === null ? hs : [...hs, ...Array(8 - hs.length - rs.length).fill('0'), ...rs];
  const bytes: number[] = [];
  for (const g of groups) {
    const v = parseInt(g, 16);
    bytes.push(v >> 8, v & 0xff);
  }
  if (tail.length) bytes.splice(12, 4, ...tail);
  return bytes;
}
