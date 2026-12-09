import { CqlError } from './errors.js';
import { parse } from './parser.js';
import { format, indentUnit } from './stringify.js';
import type { FormatOptions } from './stringify.js';
import { allowRawOption, fieldEntries, fieldResolver, normalizeRawFields, normalizeSchema, validate } from './validator.js';
import { applySuggestion, finishValue, suggest, typeChar } from './autocomplete.js';
import type { SuggestOption, Suggestion, TextEdit } from './autocomplete.js';
import type { CqlErrorJSON, FieldRef, FieldType, Fields, Node } from './types.js';

export interface CompilerOptions {
  /**
   * Allow `raw.` fields, which need not be listed (default true). When false,
   * only the listed fields and the raw fields given a type by setRawFields may
   * be used: any other `raw.` field is a `raw_not_allowed` error, and
   * autocomplete does not offer `raw.`.
   */
  allowRaw?: boolean;
}

/**
 * What `CqlCompiler#parse` returns. Check `ok` first: when it is true, `ast`
 * is the tree and `errors` is empty. When it is false, `errors` has one
 * syntax error (`ast` is null) or every field and value error (`ast` is the
 * tree that has them).
 */
export type ParseResult =
  | { ok: true; ast: Node; errors: CqlErrorJSON[] }
  | { ok: false; ast: Node | null; errors: CqlErrorJSON[] };

/**
 * Parses and checks CQL, and helps typing it, for one field mapping. It builds
 * no backend query: the service that runs the query does, from the tree
 * (see resolveField).
 *
 *   const compiler = new CqlCompiler({ host_name: 'string', status: 'number', src: 'ip' });
 *   compiler.parse('(status >= 400) AND (NOT src : "10.0.0.0/8")');
 *   compiler.suggest('host_name ', 10).options; // NOT, =, :, =~, EXISTS
 *
 *   new CqlCompiler(fields, { allowRaw: false }); // only the listed fields, no raw.*
 *   compiler.setRawFields({ 'raw.original_src': 'ip' }); // check raw.original_src as an ip field
 *
 * No method throws for bad CQL; errors come back in the result. A `cql`
 * that is not a string is a TypeError.
 */
export class CqlCompiler {
  /**
   * Field name (lowercase) → type. A copy for reading: changing it has no effect.
   * It does not have the names as given, so do not pass it on as a field list
   * (e.g. to fieldResolver); resolveField knows them.
   */
  readonly fields: ReadonlyMap<string, FieldType>;
  /** The field list as given (a copy); used for all checks, and keeps the name case. */
  private readonly source: ReadonlyMap<string, FieldType>;
  /** Whether `raw.` fields are allowed (CompilerOptions.allowRaw). Fixed: assigning to it throws (strict mode) or does nothing. */
  declare readonly allowRaw: boolean;
  /** The types set by setRawFields, keyed with `raw.` in lowercase. */
  private raw: ReadonlyMap<string, FieldType> = new Map();
  /** For resolveField; made when first needed, and again after setRawFields. */
  private resolver: ((field: string) => FieldRef) | null = null;

  /**
   * @param fields field name → type: string, number, ip, boolean, time or date.
   *   Names are case-insensitive. `raw.` fields need not be listed (unless allowRaw is false);
   *   give them types with setRawFields.
   * @param options `allowRaw` (default true): false allows only the listed fields
   * @throws TypeError for an unknown type, a name listed twice, an allowRaw that is not a boolean
   *   or a rawFields option (a mistake in the code, not in a query)
   */
  constructor(fields: Fields, options?: CompilerOptions | null) {
    if ((options as { rawFields?: unknown } | null | undefined)?.rawFields !== undefined) {
      throw new TypeError('rawFields is set with setRawFields, not when creating the CqlCompiler');
    }
    this.fields = normalizeSchema(fields);
    this.source = new Map(fieldEntries(fields) as [string, FieldType][]);
    // Not writable from JS either: a strict compiler must stay strict.
    Object.defineProperty(this, 'allowRaw', { value: allowRawOption(options), enumerable: true });
  }

  /**
   * Give types to `raw.` fields, e.g. `{ 'raw.original_src': 'ip' }`: a listed raw
   * field is then checked and suggested as a field of that type, and
   * may be used even when allowRaw is false. Each call replaces the whole list
   * set before (nothing is kept from it); null or `{}` clears it. Names are
   * `raw.` (any case) plus the field name, which is case-sensitive.
   * @throws TypeError when rawFields is not an object or a Map (an array is not one), for a
   *   name that is not a raw field, an unknown type or a name listed twice; the list set
   *   before is then kept
   */
  setRawFields(rawFields: Fields | null | undefined): void {
    this.raw = normalizeRawFields(rawFields);
    this.resolver = null;
  }

  /** A copy of the types set by setRawFields, keyed with `raw.` in lowercase; changing it has no effect. */
  get rawFields(): Map<string, FieldType> {
    return new Map(this.raw);
  }

  /**
   * CQL → AST, with every error found. Does not throw for bad CQL.
   * @throws TypeError when `cql` is not a string
   */
  parse(cql: string): ParseResult {
    let ast: Node;
    try {
      ast = parse(cql);
    } catch (e) {
      if (e instanceof CqlError) return { ok: false, ast: null, errors: [e.toJSON()] };
      throw e;
    }
    const errors = validate(ast, this.source, { source: cql, allowRaw: this.allowRaw, rawFields: this.raw });
    return errors.length ? { ok: false, ast, errors } : { ok: true, ast, errors };
  }

  /**
   * For the service that builds a backend query from a tree `parse` returned
   * with `ok`: how this compiler's lists know a field (a node's `field`): the
   * name as given to the constructor, whether it is a `raw.` field, and its
   * type as set now. See fieldResolver.
   * @throws TypeError for a field `parse` refuses, or a `field` that is not a string
   */
  resolveField(field: string): FieldRef {
    this.resolver ??= fieldResolver(this.source, { allowRaw: this.allowRaw, rawFields: this.raw });
    return this.resolver(field);
  }

  /**
   * Autocomplete choices at the caret (0-based UTF-16, e.g. a textarea's selectionStart).
   * See `suggest` in README.
   * @throws TypeError for a non-string text or a caret outside it
   */
  suggest(cql: string, caret: number): Suggestion {
    return suggest(cql, caret, this.source, { allowRaw: this.allowRaw, rawFields: this.raw });
  }

  /** Insert an option `suggest` returned for the same text and caret. */
  applySuggestion(cql: string, caret: number, option: SuggestOption): TextEdit {
    return applySuggestion(cql, caret, this.source, option, { allowRaw: this.allowRaw, rawFields: this.raw });
  }

  /** For Enter in a value: close it and move on to AND/OR. Null when not after a value. */
  finishValue(cql: string, caret: number): TextEdit | null {
    return finishValue(cql, caret, this.source, { allowRaw: this.allowRaw, rawFields: this.raw });
  }

  /** For a typed character: auto-closing pairs and value lists. Null to type it as usual. See `typeChar` in README. */
  typeChar(cql: string, caret: number, ch: string): TextEdit | null {
    return typeChar(cql, caret, this.source, ch, { allowRaw: this.allowRaw, rawFields: this.raw });
  }

  /**
   * The query over several lines (see `format`), or null when it has a syntax error.
   * Field and value errors do not matter: only the syntax is needed.
   * @throws TypeError when `cql` is not a string or indent is not spaces and tabs
   */
  format(cql: string, options?: FormatOptions | null): string | null {
    indentUnit(options); // bad options throw even when cql does not parse
    let ast: Node;
    try {
      ast = parse(cql);
    } catch (e) {
      if (e instanceof CqlError) return null;
      throw e;
    }
    return format(ast, options);
  }
}
