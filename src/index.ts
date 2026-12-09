import { CqlError } from './errors.js';
import { parse } from './parser.js';
import { allowRawOption, normalizeRawFields, validate } from './validator.js';
import type { ValidateOptions } from './validator.js';
import { stringify, format } from './stringify.js';
import { quote } from './quote.js';
import { checkRegex } from './regex-check.js';
import { isIP, isCidr } from './ip.js';
import { toOpenSearch } from './opensearch.js';
import { toClickHouse } from './clickhouse.js';
import { CqlCompiler } from './compiler.js';
import { suggest, applySuggestion, finishValue, typeChar } from './autocomplete.js';
import { highlight } from './highlight.js';
import type { CqlErrorJSON, Fields, Node } from './types.js';

export type * from './types.js';
export type { ValidateOptions } from './validator.js';
export type { FormatOptions } from './stringify.js';
export type { CompilerOptions, ConvertOptions } from './compiler.js';
export type { HighlightKind, HighlightToken } from './highlight.js';
export type { OpenSearchField, OpenSearchOptions, Query } from './opensearch.js';
export type { ClickHouseColumn, ClickHouseColumnType, ClickHouseOptions, ClickHouseQuery } from './clickhouse.js';
export type { ConvertResult, ParseResult, Target } from './compiler.js';
export type { RegexError } from './regex-check.js';
export type { SuggestFieldType, SuggestHint, SuggestOption, SuggestOptions, SuggestStep, Suggestion, TextEdit } from './autocomplete.js';

/** What `check` returns; like ParseResult, check `ok` first. */
export type CheckResult =
  | { ok: true; tree: Node; errors: CqlErrorJSON[] }
  | { ok: false; tree: Node | null; errors: CqlErrorJSON[] };

/**
 * Parse and validate in one call. Never throws for bad CQL. (CqlCompiler#parse does the same with a fixed mapping.)
 * `allowRaw: false` allows only listed fields; `rawFields` gives types to `raw.` fields (see ValidateOptions).
 */
export function check(
  input: string,
  fields: Fields,
  options?: Pick<ValidateOptions, 'allowRaw' | 'rawFields'> | null,
): CheckResult {
  const allowRaw = allowRawOption(options);
  const rawFields = normalizeRawFields(options?.rawFields); // a bad list throws even when the CQL does not parse
  let tree: Node;
  try {
    tree = parse(input);
  } catch (e) {
    if (e instanceof CqlError) return { ok: false, tree: null, errors: [e.toJSON()] };
    throw e;
  }
  const errors = validate(tree, fields, { source: input, allowRaw, rawFields });
  return errors.length ? { ok: false, tree, errors } : { ok: true, tree, errors };
}

export {
  CqlCompiler, parse, validate, stringify, format, toOpenSearch, toClickHouse, quote, checkRegex, isIP, isCidr, CqlError,
  suggest, applySuggestion, finishValue, typeChar, highlight,
};
