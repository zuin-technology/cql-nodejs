import { RAW_NAME, allowRawOption, fieldEntries, normalizeRawFields, normalizeSchema } from './validator.js';
import type { FieldType, Fields } from './types.js';

/**
 * CQL autocomplete: from the text before the caret, work out what the query is
 * waiting for (a field, an operator, a value, or AND/OR), list the choices, and
 * say how to insert one. The step is read from the text before the caret (the
 * text after it only decides whether choices fit there), with no full parse,
 * so the result is a hint: check the query with `check` or `validate`.
 *
 * Positions here are 0-based UTF-16 offsets, the same as a textarea's
 * `selectionStart` (unlike error positions, which are 1-based code points).
 */

/** What the text before the caret is waiting for. */
export type SuggestStep = 'field' | 'operator' | 'value' | 'next' | 'none';

/** A field's type for autocomplete; `raw` is a `raw.` field with no type in rawFields, which takes every operator. */
export type SuggestFieldType = Exclude<FieldType, 'time' | 'date'> | 'raw';

export interface SuggestOption {
  kind: 'field' | 'operator' | 'value' | 'logic';
  /** What gets inserted (for a field, its name as listed). */
  value: string;
  /** Key for translating `detail`, e.g. `op_gte`; absent when there is no detail text. */
  code?: string;
  /** A short description in Traditional Chinese; for a field, its type. */
  detail?: string;
  /** For a field option: its type. */
  fieldType?: SuggestFieldType;
  /**
   * For AND/OR: `plain` joins the level, `all` wraps every condition before
   * it, `last` wraps only the last condition (offered when the level already
   * uses the other one, since AND and OR cannot be mixed in one level).
   */
  mode?: 'plain' | 'all' | 'last';
}

export interface SuggestHint {
  /** Key for translating `message`. */
  code: string;
  /** In Traditional Chinese. */
  message: string;
}

export interface Suggestion {
  step: SuggestStep;
  /** Where the word a choice replaces starts (the caret is its end); anchor a dropdown here. */
  replaceStart: number;
  /** The partly typed word, used to filter the options. */
  keyword: string;
  /** The condition's field as written, '' before it. */
  fieldName: string;
  /** The field as listed (name case from the list) and its type; null when not listed or not supported. */
  field: { name: string; type: SuggestFieldType } | null;
  /** The condition's operator, '' before it. */
  operator: string;
  options: SuggestOption[];
  hints: SuggestHint[];
}

export interface SuggestOptions {
  /** Offer `raw.` fields (default true); false matches CompilerOptions.allowRaw: false. */
  allowRaw?: boolean;
  /** Types for some `raw.` fields: they are offered as fields of that type (see ValidateOptions). */
  rawFields?: Fields | null;
}

/** The text after an edit and where to put the caret. */
export interface TextEdit {
  text: string;
  caret: number;
}

interface Context {
  step: SuggestStep;
  keyword: string;
  keywordStart: number;
  segmentStart: number;
  fieldName: string;
  fieldEnd: number;
  field: { name: string; type: SuggestFieldType } | null;
  /** Why `field` is null for a written field name: not listed, a time/date type, or raw. not allowed. */
  fieldHint: 'unknown_field' | 'unsupported_field' | 'raw_not_allowed';
  not: boolean;
  operator: string;
  operatorStart: number;
  operatorEnd: number;
  valueStart: number;
  inQuote: boolean;
}

interface LogicPlan {
  text: string;
  position: number;
  levelStart: number;
  levelEnd: number;
  operandStart: number;
  grouped: boolean;
  logic: 'AND' | 'OR' | null;
}

/** The listed fields (given order and name case), whether raw.* is allowed, and the raw fields with a type. */
interface Env {
  list: ReadonlyArray<readonly [string, FieldType]>;
  allowRaw: boolean;
  raw: ReadonlyMap<string, FieldType>;
}

const OPERATOR_PATTERN = '=~|>=|<=|=|:|>|<';
const OPERATOR_AT_START = new RegExp(`^(${OPERATOR_PATTERN})\\s*`);
/** AND/OR as a word: not part of a field name such as raw.or or a.and_b. */
const LOGIC_WORD = /(^|[^\w.@])(AND|OR)(?![\w.@])/gi;
const LOGIC_AT = /(AND|OR)\s/iy;
const MULTI_VALUE = ['=', ':', '=~'];
const MAX_FIELDS = 50;
const UNSUPPORTED = new Set<string>(['time', 'date']);
const PAREN_DEPTH: Record<string, number> = { '(': 1, ')': -1 };

const OPERATORS: Record<SuggestFieldType, string[]> = {
  string: ['=', ':', '=~'],
  number: ['=', '>', '>=', '<', '<='],
  ip: ['=', ':', '>', '>=', '<', '<='],
  boolean: ['='],
  raw: ['=', ':', '=~', '>', '>=', '<', '<='],
};

const DETAIL = {
  not: '排除符合這個條件的資料',
  exists: '欄位存在',
  op_equal: '等於',
  op_regex: 'Regex，要符合整個值',
  op_gt: '大於',
  op_gte: '大於等於',
  op_lt: '小於',
  op_lte: '小於等於',
  op_wildcard: '萬用字元，* 代表任意字元',
  op_cidr: '網段 CIDR',
  op_wildcard_or_cidr: '萬用字元，或 IP、網段',
  and: '兩個條件都要符合',
  or: '符合其中一個就好',
  wrap_all: '包住前面全部條件',
  wrap_last: '只接最後一個條件',
  raw_field: 'raw 欄位',
  raw_prefix: '未列出的欄位',
} as const;
type DetailCode = keyof typeof DETAIL;

const OPERATOR_CODE: Record<string, DetailCode> = {
  '=': 'op_equal', '=~': 'op_regex', '>': 'op_gt', '>=': 'op_gte', '<': 'op_lt', '<=': 'op_lte',
};
const COLON_CODE: Record<SuggestFieldType, DetailCode> = {
  string: 'op_wildcard', ip: 'op_cidr', raw: 'op_wildcard_or_cidr', number: 'op_wildcard', boolean: 'op_wildcard',
};

const HINT = {
  raw_name: '輸入 raw. 後面的欄位名稱，名稱區分大小寫',
  no_field: '找不到符合的欄位',
  unknown_field: '欄位清單沒有這個欄位；未列出的欄位請用 raw. 開頭',
  unsupported_field: '不支援時間類型的欄位',
  raw_not_allowed: '不能用 raw. 欄位，只能用欄位清單裡的欄位',
  value_string: '完全相等，* 是一般字元',
  value_wildcard: '* 代表任意字元，例如 *admin*；字面上的 * 寫 \\*',
  value_regex: 'Regex 要符合整個值，例如 .*admin.*',
  value_number: '數字，不加引號，可以有負號、小數',
  value_ip: '完整的 IP，例如 192.168.0.1',
  value_cidr: '網段，例如 192.168.0.0/24',
  value_boolean: 'true 或 false，不加引號',
  value_raw_equal: '字串加雙引號；數字和 true、false 不加',
  value_raw_wildcard: '字串：* 是萬用字元，也可以是 IP 或網段',
  value_raw_compare: '數字，或單一 IP 字串',
  multi_value: '在引號外輸入逗號，可再加一個值',
} as const;
type HintCode = keyof typeof HINT;

const hint = (code: HintCode, env?: Env): SuggestHint =>
  ({ code, message: code === 'unknown_field' && env && !env.allowRaw ? '欄位清單沒有這個欄位' : HINT[code] });

function detailed(kind: SuggestOption['kind'], value: string, code: DetailCode, mode?: SuggestOption['mode']): SuggestOption {
  const option: SuggestOption = { kind, value, code, detail: DETAIL[code] };
  if (mode) option.mode = mode;
  return option;
}

/** The field list and options; a bad type or allowRaw is a TypeError, as in `validate`. */
function makeEnv(fields: Fields | null | undefined, options: SuggestOptions | null | undefined): Env {
  normalizeSchema(fields ?? {});
  const allowRaw = allowRawOption(options);
  return { list: fieldEntries(fields) as [string, FieldType][], allowRaw, raw: normalizeRawFields(options?.rawFields) };
}

function assertArgs(text: unknown, caret: unknown): void {
  if (typeof text !== 'string') throw new TypeError('CQL must be a string');
  if (typeof caret !== 'number' || !Number.isInteger(caret) || caret < 0 || caret > text.length) {
    throw new TypeError(`caret must be an integer from 0 to the text length (${text.length})`);
  }
}

// ---- reading the text before the caret ----

/** Same length as text; everything inside double quotes becomes "_", escapes included. */
function maskQuotes(text: string): { masked: string; inQuote: boolean } {
  let masked = '';
  let inQuote = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuote && ch === '\\') {
      masked += i + 1 < text.length ? '__' : '_';
      i++;
      continue;
    }
    if (ch === '"') inQuote = !inQuote;
    masked += inQuote && ch !== '"' ? '_' : ch;
  }
  return { masked, inQuote };
}

/** A "(" at masked[i] right after an operator opens a value list, not a group. */
function isValueParen(masked: string, i: number): boolean {
  let j = i - 1;
  while (j >= 0 && /\s/.test(masked[j])) j--;
  const ch = masked[j];
  return ch === '=' || ch === ':' || ch === '<' || ch === '>' || (ch === '~' && masked[j - 1] === '=');
}

function skipSpaces(text: string, index: number): number {
  while (index < text.length && /\s/.test(text[index])) index++;
  return index;
}

/** Where the condition at the end of masked starts, and whether it follows a closed group. */
function findSegment(masked: string): { segmentStart: number; afterGroup: boolean } {
  let segmentStart = 0;
  let afterGroup = false;
  const parens: boolean[] = [];
  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i];
    if (ch === '(') {
      const isValues = isValueParen(masked, i);
      parens.push(isValues);
      if (!isValues) segmentStart = i + 1;
      afterGroup = isValues && afterGroup;
    } else if (ch === ')') {
      const isGroupEnd = !parens.pop();
      if (isGroupEnd) segmentStart = i + 1;
      afterGroup = isGroupEnd || afterGroup;
    } else {
      let logic: RegExpExecArray | null = null;
      if (i === 0 || /[\s)]/.test(masked[i - 1])) {
        LOGIC_AT.lastIndex = i;
        logic = LOGIC_AT.exec(masked);
      }
      if (logic) segmentStart = i + logic[0].length;
      afterGroup = !logic && afterGroup;
    }
  }
  return { segmentStart: skipSpaces(masked, segmentStart), afterGroup };
}

function findField(env: Env, name: string): Pick<Context, 'field' | 'fieldHint'> {
  if (/^raw\./i.test(name)) {
    const key = 'raw' + name.slice(3);
    const type = env.raw.get(key);
    if (type !== undefined) {
      if (UNSUPPORTED.has(type)) return { field: null, fieldHint: 'unsupported_field' };
      return { field: { name: key, type: type as SuggestFieldType }, fieldHint: 'unknown_field' };
    }
    if (!env.allowRaw) return { field: null, fieldHint: 'raw_not_allowed' };
    return { field: name.length > 4 ? { name, type: 'raw' } : null, fieldHint: 'unknown_field' };
  }
  const lower = name.toLowerCase();
  const found = env.list.find(([n]) => n.toLowerCase() === lower);
  if (!found) return { field: null, fieldHint: 'unknown_field' };
  if (UNSUPPORTED.has(found[1])) return { field: null, fieldHint: 'unsupported_field' };
  return { field: { name: found[0], type: found[1] as SuggestFieldType }, fieldHint: 'unknown_field' };
}

function isQuoted(field: Context['field'], operator: string): boolean {
  if (!field) return false;
  if (field.type === 'raw') return operator === ':' || operator === '=~';
  return field.type === 'string' || field.type === 'ip';
}

function withKeyword(before: string, ctx: Context, step: SuggestStep, keyword: string): Context {
  return { ...ctx, step, keyword, keywordStart: before.length - keyword.length };
}

function lastWord(value: string): string {
  let start = value.length;
  while (start > 0 && !/[\s"(,]/.test(value[start - 1])) start--;
  return value.slice(start);
}

function parseValue(before: string, masked: string, ctx: Context): Context {
  const value = masked.slice(ctx.valueStart);
  const complete = /^("[^"]*"|\([^)]*\)|[^\s"(]+)\s+(\S*)$/.exec(value);
  // The word as typed: masked hides the text of quotes (host_name = "a" "bc|).
  if (complete) return withKeyword(before, ctx, 'next', before.slice(before.length - complete[2].length));
  return withKeyword(before, ctx, 'value', ctx.inQuote ? '' : lastWord(value));
}

function parseOperator(before: string, masked: string, ctx: Context, start: number): Context {
  const afterField = before.slice(start);
  const exists = /^EXISTS\s+(\S*)$/i.exec(afterField);
  if (exists) {
    return withKeyword(before, { ...ctx, operator: 'EXISTS', operatorStart: start, operatorEnd: start + 6 }, 'next', exists[1]);
  }
  const op = OPERATOR_AT_START.exec(afterField);
  if (op) {
    return parseValue(before, masked, {
      ...ctx,
      operator: op[1],
      operatorStart: start,
      operatorEnd: start + op[1].length,
      valueStart: start + op[0].length,
    });
  }
  if (/^\S*$/.test(afterField)) return { ...ctx, step: 'operator', keyword: afterField, keywordStart: start };
  return ctx;
}

const NON_ASCII_WORD = /^[^\x00-\x7F\s\p{P}\p{S}]+$/u;

function parseCondition(before: string, masked: string, ctx: Context, env: Env): Context {
  const not = /^NOT\s+/i.exec(before.slice(ctx.segmentStart));
  const offset = ctx.segmentStart + (not ? not[0].length : 0);
  const rest = before.slice(offset);
  const withNot = { ...ctx, not: !!not };
  if (/^[\w.@]*$/.test(rest)) return { ...withNot, step: 'field', keyword: rest, keywordStart: offset };
  // Non-English text (e.g. a translated field name) alone in the field position is still a field keyword.
  if (NON_ASCII_WORD.test(rest)) return { ...withNot, step: 'field', keyword: rest, keywordStart: offset };
  const name = /^([\w.@]+)(\s+|(?=[=:<>]))/.exec(rest);
  if (!name) return withNot;
  const withField = { ...withNot, fieldName: name[1], fieldEnd: offset + name[1].length, ...findField(env, name[1]) };
  return parseOperator(before, masked, withField, offset + name[0].length);
}

function getContext(text: string, caret: number, env: Env): Context {
  const before = text.slice(0, caret);
  const { masked, inQuote } = maskQuotes(before);
  const { segmentStart, afterGroup } = findSegment(masked);
  const ctx: Context = {
    step: 'none', keyword: '', keywordStart: before.length, segmentStart,
    fieldName: '', fieldEnd: segmentStart, field: null, fieldHint: 'unknown_field', not: false,
    operator: '', operatorStart: before.length, operatorEnd: before.length, valueStart: before.length, inQuote,
  };
  if (!afterGroup) return parseCondition(before, masked, ctx, env);
  const segment = before.slice(segmentStart);
  if (!/^\S*$/.test(segment)) return ctx;
  return { ...ctx, step: 'next', keyword: segment, keywordStart: segmentStart };
}

// ---- AND / OR: which level the caret is in and which logic that level uses ----

/** Text with quotes masked and everything inside parentheses blanked out. */
function flatten(text: string): string {
  let depth = 0;
  let flat = '';
  for (const ch of maskQuotes(text).masked) {
    const d = PAREN_DEPTH[ch] ?? 0;
    depth += Math.max(d, 0);
    flat += depth === 0 && ch !== ')' ? ch : ' ';
    depth += Math.min(d, 0);
  }
  return flat;
}

function topLevelLogic(text: string): 'AND' | 'OR' | null {
  LOGIC_WORD.lastIndex = 0;
  const m = LOGIC_WORD.exec(flatten(text));
  return m ? (m[2].toUpperCase() as 'AND' | 'OR') : null;
}

function findClose(masked: string, from: number): number {
  let depth = 0;
  for (let i = from; i < masked.length; i++) {
    depth += PAREN_DEPTH[masked[i]] ?? 0;
    if (depth < 0) return i;
  }
  return masked.length;
}

function findLevel(text: string, position: number): { levelStart: number; levelEnd: number; grouped: boolean } {
  const masked = maskQuotes(text).masked;
  const parens: boolean[] = [];
  const groups: number[] = [];
  for (let i = 0; i < position; i++) {
    if (masked[i] === '(') {
      const isValues = isValueParen(masked, i);
      parens.push(isValues);
      if (!isValues) groups.push(i);
    } else if (masked[i] === ')') {
      if (!parens.pop()) groups.pop();
    }
  }
  if (!groups.length) return { levelStart: 0, levelEnd: text.length, grouped: false };
  return { levelStart: groups[groups.length - 1] + 1, levelEnd: findClose(masked, position), grouped: true };
}

function toPlan(text: string, position: number): LogicPlan {
  const { levelStart, levelEnd, grouped } = findLevel(text, position);
  const flat = flatten(text.slice(levelStart, position));
  let last: RegExpExecArray | null = null;
  LOGIC_WORD.lastIndex = 0;
  for (let m = LOGIC_WORD.exec(flat); m; m = LOGIC_WORD.exec(flat)) last = m;
  const operandStart = last ? levelStart + last.index + last[0].length : levelStart;
  return {
    text, position, levelEnd, grouped,
    levelStart: skipSpaces(text, levelStart),
    operandStart: skipSpaces(text, operandStart),
    logic: topLevelLogic(text.slice(levelStart, levelEnd)),
  };
}

/** The caret sits at the end of a group that holds one condition, e.g. (a = 1|): AND/OR goes after it. */
function isConditionGroup(plan: LogicPlan): boolean {
  return plan.grouped && !plan.logic && plan.text[plan.levelStart] !== '(' &&
    !plan.text.slice(plan.position, plan.levelEnd).trim() &&
    // (NOT (a = 1|)) and ((a = 1|)): the user's own group, which AND / OR goes into.
    !/(\bNOT|\()\s*\(\s*$/i.test(maskQuotes(plan.text.slice(0, plan.levelStart)).masked);
}

/** The text without the typed keyword, and where AND/OR would go in it. */
function planLogic(text: string, start: number, end: number): LogicPlan {
  const head = text.slice(0, start).replace(/\s+$/, '');
  const full = head + text.slice(end);
  const plan = toPlan(full, head.length);
  return isConditionGroup(plan) ? toPlan(full, plan.levelEnd + 1) : plan;
}

function wrapGroup(chunk: string): string {
  const closed = chunk[0] === '(' && findClose(maskQuotes(chunk).masked, 1) === chunk.length - 1;
  return closed ? chunk : `( ${chunk} )`;
}

// ---- options ----

function fieldOptions(ctx: Context, env: Env): SuggestOption[] {
  const keyword = ctx.keyword.toLowerCase();
  const starts: SuggestOption[] = [];
  const contains: SuggestOption[] = [];
  // raw. names in the field list are skipped: only rawFields gives a raw field a type.
  const listed = env.list.filter(([name]) => !/^raw\./i.test(name));
  for (const [name, type] of [...listed, ...env.raw]) {
    if (UNSUPPORTED.has(type)) continue;
    const at = name.toLowerCase().indexOf(keyword);
    if (at < 0) continue;
    (at === 0 ? starts : contains).push({ kind: 'field', value: name, detail: type, fieldType: type as SuggestFieldType });
  }
  // Raw names are case-sensitive after raw.: raw.x is an exact match for raw.x, not raw.X.
  const isRaw = /^raw\./i.test(ctx.keyword);
  const rawKey = 'raw' + ctx.keyword.slice(3);
  const exact = starts.findIndex((o) => (isRaw ? o.value === rawKey : o.value.toLowerCase() === keyword));
  if (exact > 0) starts.unshift(...starts.splice(exact, 1));
  const options = starts.concat(contains).slice(0, MAX_FIELDS);
  if (!env.allowRaw) return options;
  if (RAW_NAME.test(ctx.keyword)) {
    // A raw field with a type is already offered as that type.
    if (env.raw.has('raw' + ctx.keyword.slice(3))) return options;
    options.unshift({ kind: 'field', value: ctx.keyword, code: 'raw_field', detail: DETAIL.raw_field, fieldType: 'raw' });
  } else if (keyword.length < 4 && 'raw.'.startsWith(keyword)) {
    options.push({ kind: 'field', value: 'raw.', code: 'raw_prefix', detail: DETAIL.raw_prefix });
  }
  return options.slice(0, MAX_FIELDS);
}

function operatorOptions(ctx: Context): SuggestOption[] {
  if (!ctx.field) return [];
  const type = ctx.field.type;
  const options = OPERATORS[type].map((op) => detailed('operator', op, op === ':' ? COLON_CODE[type] : OPERATOR_CODE[op]));
  options.push(detailed('operator', 'EXISTS', 'exists'));
  if (!ctx.not) options.unshift(detailed('operator', 'NOT', 'not'));
  const keyword = ctx.keyword.toUpperCase();
  return options.filter((o) => o.value.startsWith(keyword));
}

function valueOptions(ctx: Context, text: string, caret: number): SuggestOption[] {
  if (ctx.field?.type !== 'boolean' || ctx.inQuote) return [];
  // is_blocked = (true |: the item is done; "," adds one and Enter ends the list.
  const value = text.slice(ctx.valueStart, caret);
  if (value[0] === '(' && !ctx.keyword && !/[(,]\s*$/.test(value)) return [];
  return ['true', 'false'].filter((v) => v.startsWith(ctx.keyword)).map((value) => ({ kind: 'value', value }));
}

function logicOptions(text: string, caret: number, ctx: Context): SuggestOption[] {
  const plan = planLogic(text, ctx.keywordStart, caret);
  const used = plan.logic;
  // With more conditions after the caret, wrapping only the ones before it would mix AND and OR.
  const restOfLevel = plan.text.slice(plan.position, plan.levelEnd).trim();
  // (a = 1) AND| (b = 2): the word is an existing AND/OR joining the next condition; picking would split them.
  if (ctx.keyword && restOfLevel) return [];
  const keyword = ctx.keyword.toUpperCase();
  const options: SuggestOption[] = [];
  for (const logic of ['AND', 'OR'] as const) {
    if (!logic.startsWith(keyword)) continue;
    if (!used || used === logic) {
      options.push(detailed('logic', logic, logic === 'AND' ? 'and' : 'or', 'plain'));
    } else {
      if (!restOfLevel) options.push(detailed('logic', logic, 'wrap_all', 'all'));
      options.push(detailed('logic', logic, 'wrap_last', 'last'));
    }
  }
  return options;
}

/** The caret is not followed by more of a word, so a choice would not run into existing text. */
const atWordEnd = (text: string, caret: number): boolean => caret >= text.length || /[\s)]/.test(text[caret]);

function valueHint(ctx: Context): HintCode {
  const type = ctx.field?.type;
  const op = ctx.operator;
  if (type === 'raw') {
    if (op === '=') return 'value_raw_equal';
    if (op === ':') return 'value_raw_wildcard';
    if (op === '=~') return 'value_regex';
    return 'value_raw_compare';
  }
  if (op === ':') return type === 'ip' ? 'value_cidr' : 'value_wildcard';
  if (op === '=~') return 'value_regex';
  if (type === 'number') return 'value_number';
  if (type === 'ip') return 'value_ip';
  if (type === 'boolean') return 'value_boolean';
  return 'value_string';
}

/**
 * What the text before the caret is waiting for, the choices for it (already
 * filtered by the partly typed word) and hints to show with them.
 *
 *   suggest('host_name ', 10, fields).options.map((o) => o.value)
 *   // ['NOT', '=', ':', '=~', 'EXISTS']
 *
 * @param caret 0-based UTF-16 offset, e.g. a textarea's selectionStart
 * @throws TypeError for a bad field list, a non-string text or a caret outside it
 */
export function suggest(text: string, caret: number, fields: Fields, options?: SuggestOptions | null): Suggestion {
  assertArgs(text, caret);
  const env = makeEnv(fields, options);
  const ctx = getContext(text, caret, env);
  let choices: SuggestOption[] = [];
  const hints: SuggestHint[] = [];
  switch (ctx.step) {
    case 'field':
      choices = fieldOptions(ctx, env);
      if (/^raw\./i.test(ctx.keyword) && !env.allowRaw) {
        // Raw fields with a type are allowed even then; the hint is for a name that is not one.
        const found = findField(env, ctx.keyword);
        if (found.fieldHint === 'unsupported_field') {
          if (!choices.length) hints.push(hint('unsupported_field'));
        }
        else if (!found.field && !choices.some((o) => /^raw\./i.test(o.value))) hints.push(hint('raw_not_allowed'));
      } else if (/^raw\.$/i.test(ctx.keyword)) hints.push(hint('raw_name'));
      else if (!choices.length && !NON_ASCII_WORD.test(ctx.keyword)) hints.push(hint(findField(env, ctx.keyword).fieldHint === 'unsupported_field' ? 'unsupported_field' : 'no_field'));
      break;
    case 'operator':
      choices = operatorOptions(ctx);
      if (!ctx.field) hints.push(hint(ctx.fieldHint, env));
      break;
    case 'value':
      choices = valueOptions(ctx, text, caret);
      if (!ctx.field) {
        hints.push(hint(ctx.fieldHint, env));
        break;
      }
      hints.push(hint(valueHint(ctx)));
      if (MULTI_VALUE.includes(ctx.operator)) hints.push(hint('multi_value'));
      break;
    case 'next':
      choices = logicOptions(text, caret, ctx);
      break;
    default:
      break;
  }
  // E.g. |status = 404 or status |= 1: picking would merge into the text after the caret.
  // Field, operator and value choices go where nothing but ")" or the end follows (not before
  // is_blocked =| true); AND/OR may go before more conditions, since they join them.
  const fits = ctx.step === 'next' ? atWordEnd(text, caret) : /^\s*(\)|$)/.test(text.slice(caret));
  if (!fits) choices = [];
  return {
    step: ctx.step, replaceStart: ctx.keywordStart, keyword: ctx.keyword,
    fieldName: ctx.fieldName, field: ctx.field, operator: ctx.operator, options: choices, hints,
  };
}

// ---- edits ----

const OP_START_CHARS = new Set(['=', ':', '>', '<']);
const FIELD_BEFORE_OP = /(?:^|[^\w.@])([A-Za-z_@][\w.@]*)$/;
const RESERVED_WORD = /^(AND|OR|NOT|EXISTS|true|false)$/i;

/** Whether `s` (already emitted text outside quotes) ends with an operator, meaning a following `(` opens a value list. */
function endsWithOperator(s: string): boolean {
  let j = s.length - 1;
  while (j >= 0 && /\s/.test(s[j])) j--;
  const ch = s[j];
  return ch === '=' || ch === ':' || ch === '<' || ch === '>' || (ch === '~' && s[j - 1] === '=');
}

/**
 * Ensure a single space:
 * - before and after every operator (`=`, `:`, `=~`, `>`, `>=`, `<`, `<=`)
 * - after every value-list comma
 * - inside condition parentheses (`( host_name = "john" )`, `( NOT host_name = "john" )`),
 *   leaving value-list parentheses (`status = (401, 403)`) untouched
 * outside double quotes, keeping `caret` on the same logical spot.
 */
function normalizeSpacing(text: string, caret: number): { text: string; caret: number; changed: boolean } {
  let out = '';
  let nextCaret = caret;
  let changed = false;
  let inQuote = false;
  const parens: Array<'value' | 'not' | 'group'> = [];
  let lastClosed: 'value' | 'not' | 'group' | null = null;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (inQuote) {
      if (ch === '\\' && i + 1 < text.length) {
        out += text.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === '"') inQuote = false;
      out += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      lastClosed = null;
      out += ch;
      i++;
      continue;
    }

    if (ch === '(') {
      const kind: 'value' | 'not' | 'group' = endsWithOperator(out)
        ? 'value'
        : (/^\s*NOT(?![\w.@])/i.test(text.slice(i + 1)) ? 'not' : 'group');
      parens.push(kind);
      lastClosed = null;
      out += '(';
      const after = i + 1;
      if (kind !== 'value' && after < text.length && !/[\s()]/.test(text[after])) {
        out += ' ';
        changed = true;
        if (after <= caret) nextCaret++;
      }
      i = after;
      continue;
    }

    if (ch === ')') {
      const kind = parens.pop();
      const prevOut = out[out.length - 1];
      if (kind === 'not' && prevOut && !/[\s(]/.test(prevOut)) {
        out += ' ';
        changed = true;
        if (i < caret) nextCaret++;
      } else if (kind === 'group' && prevOut && !/[\s(]/.test(prevOut) && (prevOut !== ')' || lastClosed === 'value')) {
        out += ' ';
        changed = true;
        if (i < caret) nextCaret++;
      }
      out += ')';
      lastClosed = kind ?? null;
      i++;
      continue;
    }

    lastClosed = null;

    if (ch === ',') {
      out += ',';
      const after = i + 1;
      if (after < text.length && !/[\s)]/.test(text[after])) {
        out += ' ';
        changed = true;
        if (after <= caret) nextCaret++;
      }
      i = after;
      continue;
    }

    const two = text.slice(i, i + 2);
    const opLen = two === '=~' || two === '>=' || two === '<=' ? 2
      : OP_START_CHARS.has(ch) ? 1 : 0;
    if (opLen > 0) {
      const opStart = i;
      const opEnd = i + opLen;
      const beforeWord = FIELD_BEFORE_OP.exec(text.slice(0, opStart));
      const hasFieldBefore = !!beforeWord && !beforeWord[1].endsWith('.') && !RESERVED_WORD.test(beforeWord[1]);
      const isOperator = hasFieldBefore || (opStart > 0 && /\s/.test(text[opStart - 1]));

      if (hasFieldBefore) {
        out += ' ';
        changed = true;
        if (opStart < caret) nextCaret++;
      }

      out += text.slice(opStart, opEnd);

      if (isOperator) {
        const nextCh = text[opEnd];
        if ((opEnd < text.length && !/\s/.test(nextCh)) || (opEnd === text.length && opEnd === caret)) {
          out += ' ';
          changed = true;
          if (opEnd <= caret) nextCaret++;
        } else if (opEnd === caret && nextCh === ' ') {
          nextCaret++;
          changed = true;
        }
      }

      i = opEnd;
      continue;
    }

    out += ch;
    i++;
  }

  return { text: out, caret: nextCaret, changed };
}

function finalizeEdit(edit: TextEdit): TextEdit {
  const norm = normalizeSpacing(edit.text, edit.caret);
  return { text: norm.text, caret: norm.caret };
}

function replaceKeyword(text: string, caret: number, ctx: Context, value: string, caretOffset = 0): TextEdit {
  const head = text.slice(0, ctx.keywordStart) + value;
  let tail = text.slice(caret);
  if (value.endsWith(' ')) tail = tail.replace(/^ /, '');
  return { text: head + tail, caret: head.length + caretOffset };
}

function applyNot(text: string, caret: number, ctx: Context): TextEdit {
  const head = text.slice(0, ctx.segmentStart);
  const raw = text.slice(ctx.segmentStart, ctx.keywordStart);
  const condition = raw && !/\s$/.test(raw) ? `${raw} ` : raw;
  // Already the first thing in a group: ( a  ->  ( NOT a
  if (/\(\s*$/.test(head)) {
    const prefix = head.endsWith('(') ? `${head} ` : head;
    const open = `${prefix}NOT ${condition}`;
    return { text: open + text.slice(caret), caret: open.length };
  }
  const open = `${head}( NOT ${condition}`;
  return { text: `${open})${text.slice(caret)}`, caret: open.length };
}

function applyLogic(text: string, caret: number, ctx: Context, option: SuggestOption): TextEdit {
  const plan = planLogic(text, ctx.keywordStart, caret);
  const t = plan.text;
  const operand = wrapGroup(t.slice(plan.operandStart, plan.position).trim());
  const tail = t.slice(plan.position);
  let head: string;
  let close = ' )';
  if (option.mode === 'all') {
    head = `${t.slice(0, plan.levelStart)}(${t.slice(plan.levelStart, plan.operandStart)}${operand}) ${option.value} ( `;
  } else if (option.mode === 'last') {
    head = `${t.slice(0, plan.operandStart)}(${operand} ${option.value} ( `;
    close = ' ))';
  } else {
    head = `${t.slice(0, plan.operandStart)}${operand} ${option.value} ( `;
  }
  return { text: head + close + tail, caret: head.length };
}

/**
 * Insert an option that `suggest` returned for the same text and caret.
 * Picking AND/OR adds the parentheses CQL needs: `host_name = "a"` + AND
 * gives `( host_name = "a" ) AND ( | )`. Picking NOT gives `( NOT field |)`.
 * A string or IP operator adds `""` with the caret inside.
 *
 * @throws TypeError for a bad field list, a non-string text or a caret outside it
 */
export function applySuggestion(
  text: string, caret: number, fields: Fields, option: SuggestOption, options?: SuggestOptions | null,
): TextEdit {
  assertArgs(text, caret);
  const env = makeEnv(fields, options);
  const norm = normalizeSpacing(text, caret);
  text = norm.text;
  caret = norm.caret;
  const ctx = getContext(text, caret, env);
  switch (option.kind) {
    case 'logic':
      return finalizeEdit(applyLogic(text, caret, ctx, option));
    case 'operator': {
      if (option.value === 'NOT') return finalizeEdit(applyNot(text, caret, ctx));
      const lead = ctx.keywordStart > 0 && !/[\s(]/.test(text[ctx.keywordStart - 1]) ? ' ' : '';
      if (option.value === 'EXISTS') return finalizeEdit(replaceKeyword(text, caret, ctx, `${lead}EXISTS `));
      if (isQuoted(ctx.field, option.value)) return finalizeEdit(replaceKeyword(text, caret, ctx, `${lead}${option.value} ""`, -1));
      return finalizeEdit(replaceKeyword(text, caret, ctx, `${lead}${option.value} `));
    }
    case 'field': {
      // "raw." keeps the caret in the name so the rest can be typed.
      const value = option.value === 'raw.' ? option.value : `${option.value} `;
      const head = text.slice(0, ctx.segmentStart);
      // NOT st|  or  ( a = 1 ) AND st|  (typed without autocomplete): the condition needs its parentheses.
      if (!/\(\s*$/.test(head) && (ctx.not || /(^|[\s)])(AND|OR)\s+$/i.test(head))) {
        const open = `${head}( ${ctx.not ? 'NOT ' : ''}${value}`;
        return finalizeEdit({ text: `${open})${text.slice(caret)}`, caret: open.length });
      }
      return finalizeEdit(replaceKeyword(text, caret, ctx, value));
    }
    default: {
      const lead = ctx.keywordStart > ctx.valueStart && text[ctx.keywordStart - 1] === ',' ? ' ' : '';
      return finalizeEdit(replaceKeyword(text, caret, ctx, `${lead}${option.value} `));
    }
  }
}

/**
 * For Enter in a value: close the quote, the value list and a one-condition
 * group that end at the caret, then add a space so AND/OR come next.
 * Null when the caret is not after a value.
 *
 * @throws TypeError for a bad field list, a non-string text or a caret outside it
 */
export function finishValue(text: string, caret: number, fields: Fields, options?: SuggestOptions | null): TextEdit | null {
  assertArgs(text, caret);
  const env = makeEnv(fields, options);
  const norm = normalizeSpacing(text, caret);
  text = norm.text;
  caret = norm.caret;
  const ctx = getContext(text, caret, env);
  if (ctx.step !== 'value') return null;
  let inQuote = ctx.inQuote;
  if (inQuote) {
    // Only at the end of the string, and not right after a backslash (the quote would be escaped). A typed
    // opening quote that was never closed runs on over the ")" after it, (src = "10.0.0.1|): it ends at the caret.
    const unclosed = maskQuotes(text).inQuote && /^[\s)]*$/.test(text.slice(caret));
    if ((caret < text.length && text[caret] !== '"' && !unclosed) || maskQuotes(`${text.slice(0, caret)}"`).inQuote) return null;
  } else if (!atWordEnd(text, caret)) {
    return null;
  }
  const isList = text[ctx.valueStart] === '(';
  if (isList) {
    // Drop an empty last item: status = (401, |)  or  ("a", "|")
    const listText = text.slice(ctx.valueStart, caret);
    const empty = inQuote
      ? (listText.endsWith(', "') ? (text[caret] === '"' ? ', ""' : ', "') : '')
      : (/,\s*$/.exec(listText)?.[0] ?? '');
    if (empty) {
      const from = caret - (inQuote ? 3 : empty.length);
      text = text.slice(0, from) + text.slice(from + empty.length);
      caret = from;
      inQuote = false;
    }
  }
  if (!/[^\s(]/.test(text.slice(ctx.valueStart, caret))) return null;
  let pos = caret;
  if (inQuote) {
    if (text[pos] !== '"') text = `${text.slice(0, pos)}"${text.slice(pos)}`;
    pos++;
  }
  if (isList && !maskQuotes(text.slice(ctx.valueStart, pos)).masked.includes(')')) {
    const close = skipSpaces(text, pos);
    // More values after the caret, e.g. ("john|", "jane"): not the end of the value.
    if (close < text.length && text[close] !== ')') return null;
    // Where the last item ends: (1, 2 |  ->  the ")" goes right after 2.
    let end = pos;
    while (end > ctx.valueStart && /\s/.test(text[end - 1])) end--;
    if (maskQuotes(text.slice(ctx.valueStart + 1, pos)).masked.includes(',')) {
      // An existing ")" moves up to the last item: (true, false |)  ->  (true, false)
      text = `${text.slice(0, end)})${text.slice(close < text.length ? close + 1 : pos)}`;
      pos = end + 1;
    } else {
      // One value: (401) is not allowed, so drop the list parentheses and the spaces inside them.
      text = text.slice(0, end) + text.slice(close < text.length ? close + 1 : pos);
      const first = skipSpaces(text, ctx.valueStart + 1);
      text = text.slice(0, ctx.valueStart) + text.slice(first);
      pos = end - (first - ctx.valueStart);
    }
  }
  const groupClose = skipSpaces(text, pos);
  if (text[groupClose] === ')' && /\(\s*$/.test(text.slice(0, ctx.segmentStart))) {
    if (groupClose === pos) {
      text = `${text.slice(0, pos)} ${text.slice(pos)}`;
      pos = groupClose + 2;
    } else {
      pos = groupClose + 1;
    }
  }
  const head = `${text.slice(0, pos)} `;
  return { text: head + text.slice(pos).replace(/^ /, ''), caret: head.length };
}

/** For a comma: start or extend a value list. */
function addValue(text: string, caret: number, ctx: Context): TextEdit | null {
  // In a value, or right after one and a space: status = 401 ,
  const afterValue = ctx.step === 'next' && ctx.keyword === '' && ctx.valueStart < caret;
  if ((ctx.step !== 'value' && !afterValue) || ctx.inQuote || !MULTI_VALUE.includes(ctx.operator) || !atWordEnd(text, caret)) {
    return null;
  }
  const q = isQuoted(ctx.field, ctx.operator) ? '"' : '';
  const value = text.slice(ctx.valueStart, caret).replace(/\s+$/, '');
  if (value[0] === '(') {
    const masked = maskQuotes(value).masked;
    const close = masked.indexOf(')');
    // An empty item, e.g. status = (|  or  (401, |: a second comma would leave a gap.
    if (close < 0 && !/[^\s(,]/.test(masked.slice(Math.max(masked.lastIndexOf(','), 0)))) return { text, caret };
    const at = ctx.valueStart + (close < 0 ? value.length : close);
    const rest = close < 0 ? caret : at; // drops the spaces between the last item and the caret
    return { text: `${text.slice(0, at)}, ${q}${q}${text.slice(rest)}`, caret: at + 2 + q.length };
  }
  if (!value) return null;
  const head = `${text.slice(0, ctx.valueStart)}(${value}, ${q}`;
  return { text: `${head}${q})${text.slice(caret)}`, caret: head.length };
}

/** An open value list, e.g. status = (401, | */
/**
 * A space after a fully typed AND / OR / NOT: do what picking it does, so the
 * next condition gets its parentheses. (a = 1) AND|  ->  (a = 1) AND (|)
 * and  NOT|  ->  (NOT |). Null when the word is not one of these there.
 */
/**
 * A typed ")": steps over a ")" that is already there when the parentheses are balanced. At the end of a
 * group that AND / OR put in, ((a = 1) OR (b = 2|)), the user closes their own group, not that one.
 */
function closeGroup(text: string, caret: number): TextEdit | null {
  const masked = maskQuotes(text).masked;
  const balanced = masked.split('(').length <= masked.split(')').length;
  const closeAt = skipSpaces(text, caret);
  if (text[closeAt] !== ')') return null;
  const after = skipSpaces(text, closeAt + 1);
  if (isLogicGroupEnd(text, closeAt) && (!balanced || text[after] === ')')) {
    if (text[after] === ')' && balanced) return { text, caret: after + 1 };
    return { text: `${text.slice(0, closeAt + 1)})${text.slice(closeAt + 1)}`, caret: closeAt + 2 };
  }
  return balanced ? { text, caret: closeAt + 1 } : null;
}

/** The caret ends a group of one condition that follows AND / OR: (a = 1) OR (b = 2|). */
function isLogicGroupEnd(text: string, caret: number): boolean {
  const plan = toPlan(text, caret);
  if (!plan.grouped || plan.logic || plan.levelEnd !== caret) return false;
  const masked = maskQuotes(text.slice(0, plan.levelStart)).masked;
  return /(^|[\s)])(AND|OR)\s*\(\s*$/i.test(masked);
}

function typedKeyword(text: string, caret: number, ctx: Context): TextEdit | null {
  if (!atWordEnd(text, caret)) return null;
  const word = ctx.keyword.toUpperCase();
  if (ctx.step === 'next' && (word === 'AND' || word === 'OR')) {
    const option = logicOptions(text, caret, ctx).find((o) => o.value === word);
    return option ? applyLogic(text, caret, ctx, option) : null;
  }
  if (ctx.step === 'field' && word === 'NOT' && !ctx.not && /^\s*(\)|$)/.test(text.slice(caret))) {
    const head = text.slice(0, ctx.keywordStart);
    if (/\(\s*$/.test(head)) {
      const prefix = head.endsWith('(') ? `${head} ` : head;
      const open = `${prefix}NOT `;
      return { text: open + text.slice(caret), caret: open.length };
    }
    const open = `${head}( NOT `;
    return { text: `${open})${text.slice(caret)}`, caret: open.length };
  }
  return null;
}

/** Typed operator characters: keep a single space between field, operator, and value, and support >=, <=, =~. */
function typeOperator(text: string, caret: number, ctx: Context, ch: string): TextEdit | null {
  if (ctx.inQuote) return null;
  if (ctx.step === 'value' && ctx.valueStart === caret && atWordEnd(text, caret)) {
    const canExtend = (ch === '=' && (ctx.operator === '>' || ctx.operator === '<')) ||
      (ch === '~' && ctx.operator === '=');
    if (canExtend) {
      const spaceBefore = ctx.operatorStart > ctx.fieldEnd ? text.slice(ctx.fieldEnd, ctx.operatorStart) : ' ';
      const head = `${text.slice(0, ctx.fieldEnd)}${spaceBefore}${ctx.operator}${ch} `;
      const tail = text.slice(caret).replace(/^ /, '');
      return { text: head + tail, caret: head.length };
    }
  }
  if (!OP_START_CHARS.has(ch) || !atWordEnd(text, caret)) return null;
  if (ctx.step === 'field' && /^[A-Za-z_@][\w.@]*$/.test(ctx.keyword) &&
      !ctx.keyword.endsWith('.') && !RESERVED_WORD.test(ctx.keyword)) {
    const head = `${text.slice(0, caret)} ${ch} `;
    const tail = text.slice(caret).replace(/^ /, '');
    return { text: head + tail, caret: head.length };
  }
  if (ctx.step === 'operator' && ctx.keyword === '') {
    const lead = caret > 0 && !/\s/.test(text[caret - 1]) ? ' ' : '';
    const head = `${text.slice(0, caret)}${lead}${ch} `;
    const tail = text.slice(caret).replace(/^ /, '');
    return { text: head + tail, caret: head.length };
  }
  return null;
}

/** Right after the ( of an empty condition group (not a value list): (|)  or  (NOT |). */
/**
 * "(" typed in an empty group: (a = 1) AND (|) put in by AND / OR, or (NOT |), or ((|)). At the end of the
 * text the AND / OR group's ( becomes the user's and its ) goes, so the user's own parentheses come out as
 * typed: (a = 1) AND ((b = 2) OR (c = 3)). Elsewhere the ( is paired, so the parentheses stay balanced.
 */
function openGroup(text: string, caret: number, closeAt: number): TextEdit | null {
  const masked = maskQuotes(text.slice(0, caret)).masked;
  const open = /\((\s*NOT\s+)?\s*$/i.exec(masked);
  if (!open || isValueParen(masked, open.index)) return null;
  const rest = text.slice(closeAt + 1);
  if (!open[1] && /(^|[\s)])(AND|OR)\s*$/i.test(masked.slice(0, open.index)) && !rest.trim()) {
    const pos = open.index + 1;
    return { text: text.slice(0, pos) + rest, caret: pos };
  }
  const before = open[1] ? text.slice(0, caret) : text.slice(0, caret).replace(/\(\s+$/, '(');
  const trail = open[1] ? ' ' : '';
  return { text: `${before}()${trail}${text.slice(closeAt)}`, caret: before.length + 1 };
}

function inOpenList(text: string, caret: number, ctx: Context): boolean {
  const value = text.slice(ctx.valueStart, caret);
  return ctx.step === 'value' && value[0] === '(' && !maskQuotes(value).masked.includes(')');
}

/** Right after an empty string that starts a value, e.g. host_name = ""| or ("a", ""| */
function afterEmptyString(text: string, caret: number, ctx: Context): boolean {
  if (ctx.step !== 'value' || ctx.inQuote || !text.slice(0, caret).endsWith('""') || !atWordEnd(text, caret)) return false;
  const lead = text.slice(ctx.valueStart, caret - 2);
  return !lead || /[(,]\s*$/.test(lead);
}

/** After an empty string (see afterEmptyString) the user typed the opening quote themselves, so the character goes inside. */
function typeIntoEmptyString(text: string, caret: number, ctx: Context, ch: string): TextEdit | null {
  if (!afterEmptyString(text, caret, ctx)) return null;
  const head = text.slice(0, caret - 1) + ch;
  return { text: `${head}"${text.slice(caret)}`, caret: head.length };
}

/**
 * For a typed character, so the `""`, `()` and `, ` that autocomplete inserts
 * work like an editor's auto-closing pairs. Returns the edit to make instead of
 * typing the character (the text may be unchanged, which means: type nothing),
 * or null to type it as usual. See README for the rules.
 *
 * @throws TypeError for a bad field list, a non-string text or a caret outside it
 */
export function typeChar(
  text: string, caret: number, fields: Fields, ch: string, options?: SuggestOptions | null,
): TextEdit | null {
  assertArgs(text, caret);
  const env = makeEnv(fields, options);
  if (typeof ch !== 'string' || ch.length !== 1) return null;
  const ctx = getContext(text, caret, env);
  const before = text.slice(0, caret);
  const next = text[caret];
  const opEdit = typeOperator(text, caret, ctx, ch);
  if (opEdit) return finalizeEdit(opEdit);
  switch (ch) {
    case ',': {
      const edit = addValue(text, caret, ctx);
      if (edit) return finalizeEdit(edit);
      break;
    }
    case '"':
      // The closing quote of an empty string the user typed: it is already there.
      if (afterEmptyString(text, caret, ctx)) return finalizeEdit({ text, caret });
      // Move past the closing quote, unless this quote is escaped (\").
      if (ctx.inQuote && next === '"' && !maskQuotes(`${before}"`).inQuote) {
        return finalizeEdit({ text, caret: caret + 1 });
      }
      break;
    case ')':
      if (!ctx.inQuote) {
        const edit = closeGroup(text, caret);
        if (edit) return finalizeEdit(edit);
      }
      break;
    case '(': {
      const closeAt = skipSpaces(text, caret);
      if (!ctx.inQuote && text[closeAt] === ')') {
        const edit = openGroup(text, caret, closeAt);
        if (edit) return finalizeEdit(edit);
      }
      // In the empty "" that picking = or : inserted, ( starts a value list. In =~ it is a Regex group.
      const emptyQuotes = ctx.step === 'value' && ctx.inQuote && next === '"' && text.slice(ctx.valueStart, caret) === '"';
      if (emptyQuotes && (ctx.operator === '=' || ctx.operator === ':')) {
        const head = `${text.slice(0, ctx.valueStart)}("`;
        return finalizeEdit({ text: `${head}")${text.slice(caret + 1)}`, caret: head.length });
      }
      const into = typeIntoEmptyString(text, caret, ctx, ch);
      if (into) return finalizeEdit(into);
      break;
    }
    case ' ': {
      const typed = typedKeyword(text, caret, ctx);
      if (typed) return finalizeEdit(typed);
      if (ctx.step === 'value' && !ctx.inQuote && ctx.valueStart === caret) {
        if (ctx.operatorEnd === caret || (ctx.operatorEnd + 1 === caret && before[caret - 1] === ' ')) {
          return finalizeEdit({ text, caret });
        }
      }
      if (inOpenList(text, caret, ctx)) {
        if (!ctx.inQuote && before.endsWith(', ')) return finalizeEdit({ text, caret });
        if (ctx.inQuote && before.endsWith(', "') && next === '"') return finalizeEdit({ text, caret });
      }
      break;
    }
    default: {
      const into = typeIntoEmptyString(text, caret, ctx, ch);
      if (into) return finalizeEdit(into);
      break;
    }
  }
  if (atWordEnd(text, caret)) {
    const inserted = `${text.slice(0, caret)}${ch}${text.slice(caret)}`;
    const norm = normalizeSpacing(inserted, caret + 1);
    if (!norm.changed) return null;
    return { text: norm.text, caret: norm.caret };
  }
  const norm = normalizeSpacing(text, caret);
  if (!norm.changed) return null;
  return { text: `${norm.text.slice(0, norm.caret)}${ch}${norm.text.slice(norm.caret)}`, caret: norm.caret + 1 };
}
