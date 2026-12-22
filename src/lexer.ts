import { CqlError } from './errors.js';
import { quoteText } from './quote.js';
import type { Op } from './types.js';

export type Keyword = 'AND' | 'OR' | 'NOT' | 'EXISTS';

const KEYWORDS = new Map<string, Keyword>([
  ['and', 'AND'],
  ['or', 'OR'],
  ['not', 'NOT'],
  ['exists', 'EXISTS'],
]);

interface Span {
  start: number;
  end: number;
}

export type Token =
  | (Span & { type: 'eof' | 'lparen' | 'rparen' | 'comma' | 'tilde' | 'bare' })
  /** `raw` is the text between the quotes; `rawStart` is its first position. */
  | (Span & { type: 'string'; raw: string; rawStart: number })
  | (Span & { type: 'op'; op: Op })
  | (Span & { type: 'number'; value: number; text: string })
  | (Span & { type: 'bool'; value: boolean; text: string })
  | (Span & { type: 'keyword'; kw: Keyword; text: string })
  | (Span & { type: 'ident'; text: string });

const MAX_FRACTION_DIGITS = 20;

const isSpace = (c: string): boolean => /\s/u.test(c);
const isDigit = (c: string): boolean => c >= '0' && c <= '9';
const isAsciiLetter = (c: string): boolean => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
const isNameStart = (c: string): boolean => isAsciiLetter(c) || c === '_' || c === '@';
const isNameChar = (c: string): boolean => isAsciiLetter(c) || isDigit(c) || c === '_';
const isOtherLetter = (c: string): boolean => /\p{L}/u.test(c);

/**
 * Single-quoted text after `:`, double-quoted. The valid escapes `\\`, `\*`
 * and `\"` keep their meaning (a `\*` stays a literal star, a bare `*` stays a
 * wildcard); any other backslash, including a trailing one, becomes literal.
 */
function requotePattern(cs: string[]): string {
  let out = '';
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i];
    const n = cs[i + 1];
    if (c === '\\' && (n === '\\' || n === '*' || n === '"')) {
      out += c + n;
      i++;
    } else if (c === '\\') out += '\\\\';
    else if (c === '"') out += '\\"';
    else out += c;
  }
  return '"' + out + '"';
}

/**
 * Single-quoted text after `=~`, double-quoted. A regex string is kept raw, so
 * each backslash pair stays as written and only a bare `"` gets escaped. A
 * trailing lone backslash is not a valid regex: no suggestion (null).
 */
function requoteRegex(cs: string[]): string | null {
  let out = '';
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i];
    if (c === '\\') {
      if (i + 1 >= cs.length) return null;
      out += c + cs[++i];
    } else if (c === '"') out += '\\"';
    else out += c;
  }
  return '"' + out + '"';
}

/** Characters that end a "bare word" (an unquoted value we report as an error). */
const BARE_STOP = new Set(['(', ')', '"', ',', '，', '~']);

/**
 * On-demand tokenizer. The parser pulls one token at a time, so the first
 * error reported is the first one in reading order, whether it is a lexical
 * error (e.g. `'`) or a grammar error that comes before it.
 *
 * Works on code points so positions count characters, not UTF-16 units.
 */
export class Lexer {
  readonly chars: string[];
  /** Number of tokens taken with next(). */
  consumed = 0;
  private i = 0;
  private buf: Token | null = null;
  /** The last operator read, reset by a field name, keyword or `)`; picks the single-quote suggestion. */
  private lastOp: Op | null = null;

  constructor(input: string) {
    this.chars = Array.from(input);
  }

  peek(): Token {
    if (this.buf === null) {
      const t = this.read();
      if (t.type === 'op') this.lastOp = t.op;
      else if (t.type === 'ident' || t.type === 'keyword' || t.type === 'rparen') this.lastOp = null;
      this.buf = t;
    }
    return this.buf;
  }

  next(): Token {
    const t = this.peek();
    this.buf = null;
    this.consumed++;
    return t;
  }

  /** Source text between 1-based inclusive positions. */
  slice(start: number, end: number): string {
    return this.chars.slice(start - 1, end).join('');
  }

  /** The source with [start, end] (1-based, inclusive) replaced by `text`. */
  replace(start: number, end: number, text: string): string {
    return this.chars.slice(0, start - 1).join('') + text + this.chars.slice(end).join('');
  }

  /** 1-based inclusive end of the whitespace right after position `end` (`end` itself if none). */
  spaceEnd(end: number): number {
    let j = end;
    while (j < this.chars.length && isSpace(this.chars[j])) j++;
    return j;
  }

  /** 1-based inclusive end of the bare word that starts at `start`. */
  bareEnd(start: number): number {
    let j = start - 1;
    while (j < this.chars.length && !isSpace(this.chars[j]) && !BARE_STOP.has(this.chars[j])) j++;
    return Math.max(j, start);
  }

  private read(): Token {
    const cs = this.chars;
    while (this.i < cs.length && isSpace(cs[this.i])) this.i++;
    const s = this.i;
    const pos = s + 1;
    if (s >= cs.length) return { type: 'eof', start: pos, end: pos };

    const c = cs[s];
    const n = cs[s + 1];

    if (c === '(') { this.i++; return { type: 'lparen', start: pos, end: pos }; }
    if (c === ')') { this.i++; return { type: 'rparen', start: pos, end: pos }; }
    if (c === ',') { this.i++; return { type: 'comma', start: pos, end: pos }; }
    if (c === '~') { this.i++; return { type: 'tilde', start: pos, end: pos }; }
    if (c === '"') return this.readString();
    if (c === "'") this.singleQuote(s);

    if (c === '=') {
      if (n === '~') { this.i += 2; return { type: 'op', op: '=~', start: pos, end: pos + 1 }; }
      this.i++;
      return { type: 'op', op: '=', start: pos, end: pos };
    }
    if (c === ':') { this.i++; return { type: 'op', op: ':', start: pos, end: pos }; }
    if (c === '>' || c === '<') {
      if (n === '=') { this.i += 2; return { type: 'op', op: c === '>' ? '>=' : '<=', start: pos, end: pos + 1 }; }
      this.i++;
      return { type: 'op', op: c, start: pos, end: pos };
    }

    if (isDigit(c) || (c === '-' && n !== undefined && isDigit(n))) return this.readNumber();
    if (isNameStart(c)) return this.readName();
    if (isOtherLetter(c)) {
      const end = this.bareEnd(pos);
      this.i = end;
      return { type: 'bare', start: pos, end };
    }

    return this.unexpectedChar(s);
  }

  private readString(): Token {
    const cs = this.chars;
    const s = this.i;
    let j = s + 1;
    while (j < cs.length && cs[j] !== '"') {
      j += cs[j] === '\\' ? 2 : 1;
    }
    if (j >= cs.length) {
      // An odd run of backslashes right before the last `"` escapes it.
      let message = '字串沒有結束，少了結尾的 "';
      if (cs[cs.length - 1] === '"' && cs.length - 1 > s) {
        message += '。結尾的 \\" 是跳脫的雙引號，不會結束字串；要比對反斜線請寫 \\\\';
      }
      throw new CqlError('unterminated_string', s + 1, cs.length, message);
    }
    this.i = j + 1;
    return {
      type: 'string',
      raw: cs.slice(s + 1, j).join(''),
      rawStart: s + 2,
      start: s + 1,
      end: j + 1,
    };
  }

  private readNumber(): Token {
    const cs = this.chars;
    const s = this.i;
    let j = s;
    if (cs[j] === '-') j++;
    while (j < cs.length && isDigit(cs[j])) j++;
    if (cs[j] === '.' && j + 1 < cs.length && isDigit(cs[j + 1])) {
      j++;
      while (j < cs.length && isDigit(cs[j])) j++;
    }
    this.i = j;
    const text = cs.slice(s, j).join('');
    const value = Number(text);
    // Limits keep every accepted number exact enough to round-trip through stringify.
    if (Math.abs(value) > Number.MAX_SAFE_INTEGER) {
      throw new CqlError('invalid_number', s + 1, j, `數字 ${text} 太大，只支援到 ±${Number.MAX_SAFE_INTEGER}`);
    }
    const dot = text.indexOf('.');
    if (dot !== -1 && text.length - dot - 1 > MAX_FRACTION_DIGITS) {
      throw new CqlError('invalid_number', s + 1, j, `數字 ${text} 的小數最多 ${MAX_FRACTION_DIGITS} 位`);
    }
    // -0 is written back as 0, so store it as 0.
    return { type: 'number', value: value === 0 ? 0 : value, text, start: s + 1, end: j };
  }

  private readName(): Token {
    const cs = this.chars;
    const s = this.i;
    let j = s + 1;
    while (j < cs.length && isNameChar(cs[j])) j++;
    // After "raw." a part may also start with a digit: raw.2fa_enabled
    const isRaw = cs.slice(s, j).join('').toLowerCase() === 'raw';
    // field = name { "." name }
    while (cs[j] === '.' && j + 1 < cs.length && (isNameStart(cs[j + 1]) || (isRaw && isDigit(cs[j + 1])))) {
      j += 2;
      while (j < cs.length && isNameChar(cs[j])) j++;
    }
    this.i = j;
    const text = cs.slice(s, j).join('');
    const start = s + 1;
    const end = j;
    if (text === 'true' || text === 'false') return { type: 'bool', value: text === 'true', text, start, end };
    const kw = text.includes('.') ? undefined : KEYWORDS.get(text.toLowerCase());
    if (kw) return { type: 'keyword', kw, text, start, end };
    return { type: 'ident', text, start, end };
  }

  private singleQuote(s: number): never {
    const cs = this.chars;
    const close = cs.indexOf("'", s + 1);
    let suggestion: string | undefined;
    if (close !== -1) {
      const text = cs.slice(s + 1, close);
      const quoted = this.lastOp === ':' ? requotePattern(text)
        : this.lastOp === '=~' ? requoteRegex(text)
        : quoteText(text.join(''));
      if (quoted !== null) suggestion = this.replace(s + 1, close + 1, quoted);
    }
    throw new CqlError('single_quote', s + 1, s + 1, "不能用單引號 '，字串請用雙引號 \"", suggestion);
  }

  private unexpectedChar(s: number): never {
    const c = this.chars[s];
    let hint = '';
    if (c === '，') {
      throw new CqlError('unexpected_char', s + 1, s + 1, '不認得的字元 ，（全形逗號），多個值之間請用半形逗號 ,',
        this.replace(s + 1, s + 1, ','));
    }
    if (c === '/') hint = '。Regex 請寫成 field =~ "..."，路徑請加雙引號';
    else if (c === '!' && this.chars[s + 1] === '=') hint = '。沒有 !=，否定請寫成 (NOT field = value)';
    else if (c === '*') hint = '。萬用字元請寫成 field : "abc*"';
    throw new CqlError('unexpected_char', s + 1, s + 1, `不認得的字元 ${c}${hint}`);
  }
}
