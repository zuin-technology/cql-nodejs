import { fieldNames, normalizeRawFields, normalizeSchema, validate } from './validator.js';
import { CqlError } from './errors.js';
import { checkOptions, fieldMapOption, fieldRef, show } from './field-map.js';
import type { CompareNode, FieldRef, Fields, Node, Value } from './types.js';

/** An OpenSearch query clause, as plain JSON. */
export type Query = { [key: string]: unknown };

/** Where a CQL field is in the index; see OpenSearchOptions.fieldMap. */
export interface OpenSearchField {
  /** The OpenSearch field to query. */
  name: string;
  /** Wrap each condition on this field in a `nested` query with this path; null or left out for none. `name` must then start with `path.`. */
  nested?: string | null;
}

export interface OpenSearchOptions {
  /**
   * Where each CQL field is in the index: its OpenSearch name, and a nested
   * path when it is inside a nested field. Called for each condition. The
   * default is `f => ({ name: f.name })`: the field list's spelling of a
   * listed field, and the CQL name of a `raw.` field.
   */
  fieldMap?: ((field: FieldRef) => OpenSearchField) | null;
  /** Allow `raw.` fields (default true); see ValidateOptions. */
  allowRaw?: boolean;
  /** Types for some `raw.` fields: they check the query and are FieldRef.type; see ValidateOptions. */
  rawFields?: Fields | null;
}

const OPTIONS = ['fieldMap', 'allowRaw', 'rawFields'];

/** One value's clause: an exact term (which may join a terms query) or anything else. */
type Part = { term: Value } | { clause: Query };
const isTerm = (p: Part): p is { term: Value } => 'term' in p;

/**
 * Convert a parsed CQL tree into an OpenSearch query clause.
 *
 * The index must map the fields as their CQL types: string fields `keyword`,
 * number fields a numeric type, ip fields `ip`, boolean fields `boolean`.
 * Where each field is (its name and nested path) comes from `fieldMap`.
 *
 *   =   term (exact, case-sensitive) on every type; several values → terms
 *   :   string → wildcard when the value has a `*`, otherwise term;
 *       ip → term, which takes a CIDR; several values → terms
 *       (or bool.should when a value has a wildcard)
 *   =~  string → regexp (whole value, optional operators off)
 *   > >= < <=  number or ip → range
 *   EXISTS → exists; AND → bool.filter; OR → bool.should; NOT → bool.must_not
 *
 * By default field names are written as the field list spells them
 * (`{ userAgent: ... }` queries `userAgent`, whatever case the query used).
 * A field with a nested path gets its own `nested` query for each condition,
 * so two conditions may match different entries.
 *
 * A `raw.` field has no known type; its operators map as above (`:` with
 * a `*` → wildcard, otherwise term, so an IP or CIDR works on an ip field).
 * A type from rawFields only changes which queries are valid: the clauses
 * are the same, as the index mapping decides how the field is matched.
 *
 * The tree is validated first; an invalid tree throws the first CqlError.
 * A bad option, or a fieldMap that returns no usable field, is a TypeError.
 */
export function toOpenSearch(tree: Node, fields: Fields, options?: OpenSearchOptions | null): Query {
  checkOptions(options, OPTIONS, 'toOpenSearch');
  const fieldMap = fieldMapOption<OpenSearchField>(options);
  const errors = validate(tree, fields, { allowRaw: options?.allowRaw, rawFields: options?.rawFields });
  if (errors.length) {
    const e = errors[0];
    throw new CqlError(e.code, e.start, e.end, e.message, e.suggestion);
  }
  const names = fieldNames(fields);
  const schema = normalizeSchema(fields);
  const rawSchema = normalizeRawFields(options?.rawFields);

  /** CQL field name → OpenSearch field name and nested path, from fieldMap. */
  function target(field: string): { name: string; path: string | null } {
    const ref = fieldRef(field, names, schema, rawSchema);
    if (!fieldMap) return { name: ref.name, path: null };
    const t = fieldMap({ ...ref }); // a copy, so fieldMap cannot change what other fields are given
    if (typeof t !== 'object' || t === null || typeof t.name !== 'string' || t.name === '') {
      throw new TypeError(`fieldMap must return { name, nested? } with a non-empty name; got ${show(t)} for ${field}`);
    }
    const path = t.nested ?? null;
    if (path !== null && (typeof path !== 'string' || path === '')) {
      throw new TypeError(`fieldMap's nested must be a non-empty string or null; got ${show(t.nested)} for ${field}`);
    }
    // Inside a nested query OpenSearch wants the full path; any other name silently matches nothing.
    if (path !== null && !t.name.startsWith(path + '.')) {
      throw new TypeError(`fieldMap's name must be inside its nested path, e.g. ${path}.${t.name}; got ${show(t.name)} for ${field}`);
    }
    return { name: t.name, path };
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
