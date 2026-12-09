import { CqlError } from './errors.js';
import { parse } from './parser.js';
import { format, indentUnit } from './stringify.js';
import type { FormatOptions } from './stringify.js';
import { allowRawOption, fieldEntries, normalizeRawFields, normalizeSchema, validate } from './validator.js';
import { toOpenSearch } from './opensearch.js';
import { applySuggestion, finishValue, suggest, typeChar } from './autocomplete.js';
import type { SuggestOption, Suggestion, TextEdit } from './autocomplete.js';
import type { OpenSearchOptions, Query } from './opensearch.js';
import { paramPrefix, toClickHouse } from './clickhouse.js';
import { checkOptions, fieldMapOption, show } from './field-map.js';
import type { ClickHouseOptions, ClickHouseQuery } from './clickhouse.js';
import type { CqlErrorJSON, FieldType, Fields, Node } from './types.js';

export type Target = 'opensearch' | 'clickhouse';

export interface CompilerOptions {
  /**
   * Allow `raw.` fields, which need not be listed (default true). When false,
   * only the listed fields and the raw fields given a type by setRawFields may
   * be used: any other `raw.` field is a `raw_not_allowed` error, and
   * autocomplete does not offer `raw.`.
   */
  allowRaw?: boolean;
}

/** Options for one conversion; allowRaw and rawFields are set on the compiler instead. */
export type ConvertOptions<O> = Omit<O, 'allowRaw' | 'rawFields'>;

/**
 * What `CqlCompiler#parse` returns. Check `ok` first: when it is true, `ast`
 * is the tree and `errors` is empty. When it is false, `errors` has one
 * syntax error (`ast` is null) or every field and value error (`ast` is the
 * tree that has them).
 */
export type ParseResult =
  | { ok: true; ast: Node; errors: CqlErrorJSON[] }
  | { ok: false; ast: Node | null; errors: CqlErrorJSON[] };

/** What `CqlCompiler#convert` returns: the query when `ok`, otherwise null and the errors. */
export type ConvertResult<Q> =
  | { ok: true; query: Q; errors: CqlErrorJSON[] }
  | { ok: false; query: null; errors: CqlErrorJSON[] };

/**
 * Parses CQL and converts it to OpenSearch or ClickHouse, for one field mapping.
 *
 *   const compiler = new CqlCompiler({ host_name: 'string', status: 'number', src: 'ip' });
 *   compiler.parse('(status >= 400) AND (NOT src : "10.0.0.0/8")');
 *   compiler.convert('host_name : "web*"', 'opensearch');
 *   compiler.convert('host_name : "web*"', 'clickhouse');
 *   compiler.suggest('host_name ', 10).options; // NOT, =, :, =~, EXISTS
 *
 *   new CqlCompiler(fields, { allowRaw: false }); // only the listed fields, no raw.*
 *   compiler.setRawFields({ 'raw.original_src': 'ip' }); // check raw.original_src as an ip field
 *
 * No method throws for bad CQL; errors come back in the result. A `cql`
 * that is not a string is a TypeError.
 */
export class CqlCompiler {
  /** Field name (lowercase) → type. A copy for reading: changing it has no effect. */
  readonly fields: ReadonlyMap<string, FieldType>;
  /** The field list as given (a copy); used for all checks and conversions, and keeps the name case. */
  private readonly source: ReadonlyMap<string, FieldType>;
  /** Whether `raw.` fields are allowed (CompilerOptions.allowRaw). Fixed: assigning to it throws (strict mode) or does nothing. */
  declare readonly allowRaw: boolean;
  /** The types set by setRawFields, keyed with `raw.` in lowercase. */
  private raw: ReadonlyMap<string, FieldType> = new Map();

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
   * field is then checked, converted and suggested as a field of that type, and
   * may be used even when allowRaw is false. Each call replaces the whole list
   * set before (nothing is kept from it); null or `{}` clears it. Names are
   * `raw.` (any case) plus the field name, which is case-sensitive.
   * @throws TypeError when rawFields is not an object or a Map (an array is not one), for a
   *   name that is not a raw field, an unknown type or a name listed twice; the list set
   *   before is then kept
   */
  setRawFields(rawFields: Fields | null | undefined): void {
    this.raw = normalizeRawFields(rawFields);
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
   * CQL → OpenSearch query DSL, or a ClickHouse WHERE condition with parameters.
   * Options: `fieldMap` says where each field is stored (both targets);
   * `paramPrefix` (ClickHouse) names the parameters. See README.
   * @throws TypeError for an unknown target or option, a bad fieldMap or
   *   paramPrefix (also when the CQL is invalid), a fieldMap that returns no
   *   usable field, or a ClickHouse column type that a listed field's type
   *   does not fit. A `raw.` field whose type its column does not fit is a
   *   `raw_column_type` error in the result instead.
   */
  convert(cql: string, target: 'opensearch', options?: ConvertOptions<OpenSearchOptions> | null): ConvertResult<Query>;
  convert(cql: string, target: 'clickhouse', options?: ConvertOptions<ClickHouseOptions> | null): ConvertResult<ClickHouseQuery>;
  convert<T extends Target>(
    cql: string,
    target: T,
    options?: ConvertOptions<T extends 'opensearch' ? OpenSearchOptions : ClickHouseOptions> | null,
  ): ConvertResult<T extends 'opensearch' ? Query : ClickHouseQuery>;
  convert(
    cql: string,
    target: Target,
    options?: ConvertOptions<OpenSearchOptions> | ConvertOptions<ClickHouseOptions> | null,
  ): ConvertResult<Query | ClickHouseQuery> {
    if (target !== 'opensearch' && target !== 'clickhouse') {
      throw new TypeError(`Unknown target "${String(target)}"; use opensearch or clickhouse`);
    }
    if (options !== undefined && options !== null && typeof options !== 'object') {
      throw new TypeError(`options must be an object, not ${show(options)}`);
    }
    if ((options as { allowRaw?: unknown } | null | undefined)?.allowRaw !== undefined) {
      throw new TypeError('allowRaw is set when creating the CqlCompiler, not per convert call');
    }
    if ((options as { rawFields?: unknown } | null | undefined)?.rawFields !== undefined) {
      throw new TypeError('rawFields is set with setRawFields, not per convert call');
    }
    // Bad options are a TypeError whether or not the CQL is valid.
    checkOptions(options, target === 'opensearch' ? ['fieldMap'] : ['fieldMap', 'paramPrefix'], `convert to ${target}`);
    // Read the options as the converters do (an inherited fieldMap counts too), not by copying own properties.
    const fieldMap = fieldMapOption(options);
    const opts = target === 'opensearch'
      ? { fieldMap, allowRaw: this.allowRaw, rawFields: this.raw }
      : { fieldMap, paramPrefix: (options as ClickHouseOptions | null | undefined)?.paramPrefix, allowRaw: this.allowRaw, rawFields: this.raw };
    if (target === 'clickhouse') paramPrefix(opts as ClickHouseOptions);
    const r = this.parse(cql);
    if (!r.ok) return { ok: false, query: null, errors: r.errors };
    let query: Query | ClickHouseQuery;
    try {
      query = target === 'opensearch'
        ? toOpenSearch(r.ast, this.source, opts as OpenSearchOptions)
        : toClickHouse(r.ast, this.source, opts as ClickHouseOptions);
    } catch (e) {
      // A raw. field's type (which may come from the query) that its column cannot hold. Other errors,
      // e.g. from the caller's fieldMap, pass through.
      if (e instanceof CqlError && e.code === 'raw_column_type') return { ok: false, query: null, errors: [e.toJSON()] };
      throw e;
    }
    return { ok: true, query, errors: [] };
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
