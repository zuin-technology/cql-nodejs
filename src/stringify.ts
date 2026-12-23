import { quoteText, quotePattern } from './quote.js';
import type { Node, Op, Value } from './types.js';

/**
 * A number written by String() with an exponent (1.5e-7, 1e+21), written out in full. Done on the digits
 * rather than with toLocaleString: Node 20 refuses maximumFractionDigits above 20.
 */
function withoutExponent(s: string): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/i.exec(s);
  if (!m) return s;
  const [, sign, int, frac = '', exp] = m;
  const digits = int + frac;
  const point = int.length + Number(exp); // where the decimal point goes in digits
  if (point <= 0) return `${sign}0.${'0'.repeat(-point)}${digits}`;
  if (point >= digits.length) return sign + digits + '0'.repeat(point - digits.length);
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

function formatValue(op: Op, v: Value): string {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new RangeError(`cannot write ${v} in CQL`);
    const s = String(v);
    if (!/e/i.test(s)) return s;
    // CQL has no exponent notation: 1e-7 → 0.0000001, 1e21 → 1000000000000000000000.
    const plain = withoutExponent(s);
    // At most 100 decimals, as toLocaleString wrote them before (5e-324 is refused).
    if (Number(plain) !== v || (plain.split('.')[1] ?? '').length > 100) throw new RangeError(`cannot write ${s} in CQL without exponent notation`);
    return plain;
  }
  if (typeof v === 'boolean') return String(v);
  if (op === '=~') return '"' + v + '"'; // regex is stored as written
  if (op === ':') return quotePattern(v);
  return quoteText(v);
}

/** Inside AND / OR every item needs parentheses; NOT already brings its own. */
function wrap(node: Node): string {
  return node.type === 'not' ? stringify(node) : '(' + stringify(node) + ')';
}

/** What follows NOT: a filter as is, an AND / OR group in its own parentheses. */
function negated(node: Node): string {
  return node.type === 'and' || node.type === 'or' ? '(' + stringify(node) + ')' : stringify(node);
}

/**
 * Write a tree back as canonical CQL. For a tree from parse, parse(stringify(tree))
 * gives the same tree (minus positions). A hand-built tree may hold numbers parse
 * would refuse (e.g. 1e21), which come out as text parse rejects.
 */
export function stringify(node: Node): string {
  switch (node.type) {
    case 'and':
    case 'or':
      return node.items.map(wrap).join(` ${node.type.toUpperCase()} `);
    case 'not':
      return `(NOT ${negated(node.item)})`;
    case 'compare': {
      const vals = node.values.map((v) => formatValue(node.op, v));
      const rhs = vals.length > 1 ? `(${vals.join(', ')})` : vals[0];
      return `${node.field} ${node.op} ${rhs}`;
    }
    case 'exists':
      return `${node.field} EXISTS`;
    default:
      // Trees from outside TypeScript may hold anything.
      throw new Error(`unknown node type ${(node as { type?: unknown }).type}`);
  }
}

export interface FormatOptions {
  /** One level of indentation: spaces or tabs only (default one tab). */
  indent?: string;
}

/**
 * Like stringify, but over several lines: each AND / OR condition on its own
 * line, the AND / OR at the end of the line before it, and a nested group
 * indented inside its parentheses. parse(format(tree)) gives the same tree as
 * parse(stringify(tree)).
 *
 *   ((host_name = "john") OR (host_name = "jane")) AND (status = 404)
 *   →
 *   (
 *   	( host_name = "john" ) OR
 *   	( host_name = "jane" )
 *   ) AND
 *   ( status = 404 )
 *
 * @throws TypeError when indent is not a string of spaces and tabs
 */
export function format(node: Node, options?: FormatOptions | null): string {
  return lines(node, '', indentUnit(options));
}

/**
 * The indent format() uses: options.indent, a tab when not given.
 * @throws TypeError when options is not an object or indent is not spaces / tabs
 */
export function indentUnit(options?: FormatOptions | null): string {
  if (options !== undefined && options !== null && typeof options !== 'object') {
    throw new TypeError(`options must be an object, not ${JSON.stringify(options)}`);
  }
  const unit = options?.indent ?? '\t';
  if (typeof unit !== 'string' || !/^[ \t]*$/.test(unit)) {
    throw new TypeError(`indent must be spaces or tabs, not ${JSON.stringify(unit)}`);
  }
  return unit;
}

/** A node at the start of a line indented by pad. */
function lines(node: Node, pad: string, unit: string): string {
  switch (node.type) {
    case 'and':
    case 'or': {
      const op = node.type.toUpperCase();
      return node.items.map((item) => member(item, pad, unit)).join(` ${op}\n${pad}`);
    }
    case 'not':
      return negation(node.item, pad, unit);
    default:
      return stringify(node);
  }
}

/** One AND / OR condition: in parentheses; a group opens its own indented block. */
function member(node: Node, pad: string, unit: string): string {
  if (node.type === 'not') return negation(node.item, pad, unit);
  if (node.type === 'and' || node.type === 'or') return group(node, pad, unit);
  return `( ${stringify(node)} )`;
}

function group(node: Node, pad: string, unit: string): string {
  const inner = pad + unit;
  return `(\n${inner}${lines(node, inner, unit)}\n${pad})`;
}

function negation(item: Node, pad: string, unit: string): string {
  if (item.type === 'and' || item.type === 'or') return `( NOT ${group(item, pad, unit)} )`;
  if (item.type === 'not') return `( NOT ${negation(item.item, pad, unit)} )`;
  return `( NOT ${stringify(item)} )`;
}
