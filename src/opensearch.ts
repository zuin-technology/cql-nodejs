import { fieldNames, validate } from './validator.js';
import { CqlError } from './errors.js';
import type { CompareNode, Fields, Node, Value } from './types.js';

/** An OpenSearch query clause, as plain JSON. */
export type Query = { [key: string]: unknown };

export interface OpenSearchOptions {
  /**
   * Query the alert index: `alert.x` is the root field `x`, any other field
   * is `matches_values.x` inside a `nested` query. Each condition gets its
   * own `nested` query, so two conditions may match different entries.
   */
  alert?: boolean;
  /** Allow `raw.` fields (default true); see ValidateOptions. */
  allowRaw?: boolean;
  /** Types for some `raw.` fields, used only to check the query; see ValidateOptions. */
  rawFields?: Fields | null;
}

/** One value's clause: an exact term (which may join a terms query) or anything else. */
type Part = { term: Value } | { clause: Query };
const isTerm = (p: Part): p is { term: Value } => 'term' in p;

/**
 * Convert a parsed CQL tree into an OpenSearch query clause.
 *
 * Assumes the index mappings in opensearch-init-service: string fields are
 * `keyword`, IP fields are `ip`, and a `raw.x` field is stored as `raw_x`.
 *
 *   =   term (exact, case-sensitive) on every type; several values → terms
 *   :   string → wildcard when the value has a `*`, otherwise term;
 *       ip → term, which takes a CIDR; several values → terms
 *       (or bool.should when a value has a wildcard)
 *   =~  string → regexp (whole value, optional operators off)
 *   > >= < <=  number or ip → range
 *   EXISTS → exists; AND → bool.filter; OR → bool.should; NOT → bool.must_not
 *
 * Field names are written as the field list spells them (`{ userAgent: ... }`
 * queries `userAgent`, whatever case the query used).
 *
 * A `raw.` field has no known type; its operators map as above (`:` with
 * a `*` → wildcard, otherwise term, so an IP or CIDR works on an ip field).
 * A type from rawFields only changes which queries are valid: the clauses
 * are the same, as the index mapping decides how raw_x is matched.
 *
 * The tree is validated first; an invalid tree throws the first CqlError.
 */
export function toOpenSearch(tree: Node, fields: Fields, options?: OpenSearchOptions | null): Query {
  const errors = validate(tree, fields, { allowRaw: options?.allowRaw, rawFields: options?.rawFields });
  if (errors.length) {
    const e = errors[0];
    throw new CqlError(e.code, e.start, e.end, e.message, e.suggestion);
  }
  const alert = !!options?.alert;
  const names = fieldNames(fields);

  /** CQL field name → OpenSearch field name (as cased in the field list) and its nested path. */
  function target(field: string): { name: string; path: string | null } {
    const name = field.startsWith('raw.') ? 'raw_' + field.slice(4) : names.get(field) ?? field;
    if (!alert) return { name, path: null };
    // Test the parsed (lowercase) name: the list may spell the prefix `Alert.`.
    if (field.startsWith('alert.')) return { name: name.slice(6), path: null };
    return { name: 'matches_values.' + name, path: 'matches_values' };
  }

  function wrap(path: string | null, clause: Query): Query {
    return path ? { nested: { path, query: { bool: { filter: [clause] } } } } : clause;
  }

  const term = (name: string, value: Value): Query => ({ term: { [name]: { value } } });

  /** One clause per value; all-term lists collapse into one terms query. */
  function anyOf(name: string, parts: Part[]): Query {
    if (parts.length === 1) return isTerm(parts[0]) ? term(name, parts[0].term) : parts[0].clause;
    const terms = parts.filter(isTerm);
    if (terms.length === parts.length) return { terms: { [name]: terms.map((p) => p.term) } };
    return should(parts.map((p) => (isTerm(p) ? term(name, p.term) : p.clause)));
  }

  function convertCompare(node: CompareNode): Query {
    const { name, path } = target(node.field);
    switch (node.op) {
      case '=':
        return wrap(path, anyOf(name, node.values.map((v) => ({ term: v }))));
      case ':':
        // Validation guarantees strings: patterns on string fields, IPs or CIDRs on ip fields.
        return wrap(path, anyOf(name, node.values.map((v) => patternPart(name, v as string))));
      case '=~': {
        const clauses = node.values.map((v) => ({ regexp: { [name]: { value: v, flags: 'NONE' } } }));
        return wrap(path, clauses.length === 1 ? clauses[0] : should(clauses));
      }
      case '>': return wrap(path, { range: { [name]: { gt: node.values[0] } } });
      case '>=': return wrap(path, { range: { [name]: { gte: node.values[0] } } });
      case '<': return wrap(path, { range: { [name]: { lt: node.values[0] } } });
      case '<=': return wrap(path, { range: { [name]: { lte: node.values[0] } } });
      default:
        throw new Error(`unhandled operator ${(node as { op?: unknown }).op}`);
    }
  }

  function convert(node: Node): Query {
    switch (node.type) {
      case 'and': return { bool: { filter: node.items.map(convert) } };
      case 'or': return should(node.items.map(convert));
      case 'not': return { bool: { must_not: [convert(node.item)] } };
      case 'compare': return convertCompare(node);
      case 'exists': {
        const { name, path } = target(node.field);
        return wrap(path, { exists: { field: name } });
      }
      default: throw new Error(`unknown node type ${(node as { type?: unknown }).type}`);
    }
  }

  return convert(tree);
}

function should(clauses: Query[]): Query {
  return { bool: { should: clauses, minimum_should_match: 1 } };
}

/**
 * A `:` pattern as stored by the parser: `*` is a wildcard, `\*` a literal
 * star, `\\` a literal backslash. Without a wildcard it is an exact term.
 */
function patternPart(name: string, pattern: string): Part {
  let literal = '';
  let wildcard = '';
  let hasWildcard = false;
  const cs = Array.from(pattern);
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i];
    if (c === '\\') {
      // Parser output only has \\ and \* here; both stay escaped for Lucene.
      const n = cs[++i];
      literal += n;
      wildcard += '\\' + n;
    } else if (c === '*') {
      hasWildcard = true;
      wildcard += '*';
    } else if (c === '?') {
      // ? is a wildcard in OpenSearch but a plain character in CQL.
      literal += c;
      wildcard += '\\?';
    } else {
      literal += c;
      wildcard += c;
    }
  }
  return hasWildcard ? { clause: { wildcard: { [name]: { value: wildcard } } } } : { term: literal };
}
