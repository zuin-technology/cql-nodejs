import { CqlError } from './errors.js';
import { Lexer } from './lexer.js';
import type { Keyword, Token } from './lexer.js';
import { quoteText } from './quote.js';
import type { CompareNode, ExistsNode, Loc, LogicNode, Node, NotNode, Op, Value } from './types.js';

type StringMode = 'exact' | 'pattern' | 'regex';
type TokenOf<T extends Token['type']> = Extract<Token, { type: T }>;
type Filter = CompareNode | ExistsNode;

/** A parsed node plus the span including its parentheses. */
interface Operand {
  node: Node;
  start: number;
  end: number;
}

interface ParsedValue extends Loc {
  value: Value;
}

/** Operators that may take a multi-value group `( v , v ... )`. */
const MATCH_OPS = new Set<Op>(['=', ':', '=~']);

/** How a string literal is read, by operator. See the escape table in cql.md. */
const STRING_MODE: Record<Op, StringMode> = {
  '=': 'exact',
  ':': 'pattern',
  '=~': 'regex',
  '>': 'exact',
  '>=': 'exact',
  '<': 'exact',
  '<=': 'exact',
};

/** Characters that, glued to a number, mean the value was an unquoted string (e.g. an IP). */
const BARE_TAIL = /[A-Za-z0-9_.:/*@\\-]|\p{L}/u;

/** Deeper nesting is refused so the recursive parser cannot overflow the call stack. */
const MAX_DEPTH = 100;

const MISSING_FIELD = '少了欄位：條件要寫成「欄位 運算子 值」，例如 host_name = "john"；不支援全文搜尋';

// The guard names the keyword, so a false result does not rule out other keywords.
const isKw = <K extends Keyword>(t: Token, kw: K): t is TokenOf<'keyword'> & { kw: K } =>
  t.type === 'keyword' && t.kw === kw;

/** Field names are case-insensitive, except the part after `raw.`. */
export function normalizeField(text: string): string {
  const dot = text.indexOf('.');
  if (dot !== -1 && text.slice(0, dot).toLowerCase() === 'raw') return 'raw' + text.slice(dot);
  return text.toLowerCase();
}

class Parser {
  private readonly lx: Lexer;
  private depth = 0;
  /** Parsing the filter right after NOT. */
  private negating = false;
  /** Operator token of the filter being read. */
  private op: TokenOf<'op'> | null = null;

  constructor(input: string) {
    if (typeof input !== 'string') throw new TypeError('CQL input must be a string');
    this.lx = new Lexer(input);
  }

  private fail(code: string, start: number, end: number, message: string, suggestion?: string): never {
    throw new CqlError(code, start, end, message, suggestion);
  }

  parse(): Node {
    const node = this.parseQuery();
    const t = this.lx.peek();
    if (t.type !== 'eof') this.unexpected(t);
    return node;
  }

  // query = filter | operand , [ and_tail | or_tail ]
  private parseQuery(): Node {
    const t = this.lx.peek();
    if (isKw(t, 'NOT')) this.notOutsideParen(t);
    if (t.type === 'lparen') return this.parseOperandList();
    const f = this.parseFilter();
    const n = this.lx.peek();
    if (isKw(n, 'AND') || isKw(n, 'OR')) {
      this.fail('unparenthesized', f.start, f.end,
        `用了 ${n.kw} 時，每個條件都要用括號包起來，例如 (host_name = "john") ${n.kw} (status = 404)`);
    }
    return f;
  }

  private parseOperandList(): Node {
    const first = this.parseOperand();
    let k = this.lx.peek();
    if (!isKw(k, 'AND') && !isKw(k, 'OR')) return first.node;

    const op = k.kw;
    const items = [first.node];
    let last = first;
    while (isKw(k, 'AND') || isKw(k, 'OR')) {
      this.lx.next();
      if (k.kw !== op) {
        this.fail('mixed_and_or', k.start, k.end, '同一層括號裡不能混用 AND 和 OR，請用括號分組');
      }
      last = this.parseOperand(k);
      items.push(last.node);
      k = this.lx.peek();
    }
    const node: LogicNode = { type: op === 'AND' ? 'and' : 'or', items, start: first.start, end: last.end };
    return node;
  }

  // operand = "(" , ( "NOT" , ( filter | operand ) | query ) , ")"
  private parseOperand(afterKw?: TokenOf<'keyword'>): Operand {
    const t = this.lx.peek();
    if (t.type === 'lparen') return this.parseGroup();
    if (isKw(t, 'NOT')) this.notOutsideParen(t);

    // Only reachable after AND / OR: the first operand always starts with (.
    const kw = afterKw ? afterKw.kw : '';
    if (t.type === 'eof') this.fail('unexpected_end', t.start, t.end, `${kw} 後面少了條件`);
    return this.fail('unparenthesized', t.start, t.end, `${kw} 後面的條件要用括號包起來`);
  }

  private parseGroup(): Operand {
    const lp = this.lx.next();
    if (++this.depth > MAX_DEPTH) this.fail('too_deep', lp.start, lp.end, `括號最多 ${MAX_DEPTH} 層`);
    const first = this.lx.peek();
    if (first.type === 'rparen') this.fail('empty_parens', first.start, first.end, '空的括號');
    const node = isKw(first, 'NOT') ? this.parseNot() : this.parseQuery();
    const t = this.lx.peek();
    if (t.type === 'rparen') {
      this.lx.next();
      this.depth--;
      return { node, start: lp.start, end: t.end };
    }
    if (t.type === 'eof') this.fail('missing_rparen', t.start, t.end, '少右括號 )');
    if (node.type === 'not' && (isKw(t, 'AND') || isKw(t, 'OR'))) {
      this.fail('not_scope', t.start, t.end,
        `NOT 只否定緊接在後面的一個條件，同一層括號裡不能再接 ${t.kw}；` +
        `要否定整組請寫成 (NOT ((a = 1) ${t.kw} (b = 2)))，只否定一個請寫成 ((NOT a = 1) ${t.kw} (b = 2))`);
    }
    return this.unexpected(t);
  }

  // The first word inside "(": NOT , ( filter | operand )
  private parseNot(): NotNode {
    const kw = this.lx.next();
    const p = this.lx.peek();
    let item: Node;
    let end: number;
    if (p.type === 'lparen') {
      const g = this.parseGroup();
      item = g.node;
      end = g.end;
    } else if (p.type === 'eof') {
      this.fail('unexpected_end', p.start, p.end, 'NOT 後面少了條件');
    } else if (p.type === 'rparen') {
      this.fail('unexpected_token', p.start, p.end, 'NOT 後面少了條件');
    } else if (isKw(p, 'NOT')) {
      this.fail('unexpected_token', p.start, p.end, 'NOT 後面不能直接再接 NOT；要否定兩次請寫成 (NOT (NOT a = 1))');
    } else {
      this.negating = true;
      item = this.parseFilter();
      this.negating = false;
      end = item.end;
    }
    return { type: 'not', item, start: kw.start, end };
  }

  /**
   * NOT outside parentheses (at the start, or after AND / OR). Suggest moving
   * it inside when what follows parses: NOT (x) → (NOT x), NOT x → (NOT x).
   */
  private notOutsideParen(kw: TokenOf<'keyword'>): never {
    let suggestion: string | undefined;
    try {
      this.lx.next();
      const p = this.lx.peek();
      if (p.type === 'lparen') {
        const g = this.parseGroup();
        // An AND / OR / NOT group keeps its own parentheses; a filter moves inside.
        const inner = g.node.type !== 'compare' && g.node.type !== 'exists'
          ? this.lx.slice(g.start, g.end)
          : this.lx.slice(g.start + 1, g.end - 1).trim();
        suggestion = this.lx.replace(kw.start, g.end, `(NOT ${inner})`);
      } else if (!isKw(p, 'NOT')) {
        const f = this.parseFilter();
        suggestion = this.lx.replace(kw.start, f.end, `(NOT ${this.lx.slice(f.start, f.end)})`);
      }
    } catch (e) {
      if (!(e instanceof CqlError)) throw e;
    }
    return this.fail('not_outside_paren', kw.start, kw.end,
      'NOT 要放在括號裡的第一個，例如 (NOT host_name = "john")', suggestion);
  }

  // filter = field compare value | field match values | field "EXISTS" (uppercase only)
  private parseFilter(): Filter {
    const t = this.lx.peek();
    switch (t.type) {
      case 'string':
        return this.fail('missing_field', t.start, t.end, MISSING_FIELD);
      case 'number':
        if (/[A-Za-z_]/.test(this.lx.chars[t.end] ?? '')) {
          return this.fail('invalid_field', t.start, this.lx.bareEnd(t.start), '欄位名稱不能用數字開頭');
        }
        // Cover a whole IP-like word such as 1.2.3.4, not just the number 1.2.
        return this.fail('missing_field', t.start, this.lx.bareEnd(t.start), MISSING_FIELD);
      case 'ident':
        return this.parseFieldFilter(t);
      case 'bool':
        return this.fail('reserved_word', t.start, t.end, `${t.text} 是保留字，不能當欄位名稱`);
      case 'bare': {
        this.lx.next();
        const text = this.lx.slice(t.start, t.end);
        const o = this.lx.peek();
        if (!/[=:<>]/.test(text) && o.type !== 'op' && !isKw(o, 'EXISTS')) {
          const hint = o.type === 'eof' && this.lx.consumed === 1 ? '；不支援全文搜尋' : '';
          return this.fail('missing_operator', o.start, o.end, `${text} 後面少運算子（= : =~ > >= < <= EXISTS）${hint}`);
        }
        return this.fail('invalid_field', t.start, t.end, '欄位名稱只能有英文字母、數字、_，用 . 分段');
      }
      case 'eof':
        if (this.lx.consumed === 0) this.fail('empty_query', t.start, t.end, '查詢是空的');
        return this.fail('unexpected_end', t.start, t.end, '少了條件');
      case 'keyword':
        return this.fail('unexpected_token', t.start, t.end, `這裡要接條件，不能是 ${t.kw}`);
      default:
        return this.unexpected(t);
    }
  }

  private parseFieldFilter(f: TokenOf<'ident'>): Filter {
    this.lx.next();
    const lower = f.text.toLowerCase();
    if (lower === 'true' || lower === 'false') {
      this.fail('reserved_word', f.start, f.end, `${f.text} 是保留字，不能當欄位名稱`);
    }
    const field = normalizeField(f.text);
    const fieldLoc = { start: f.start, end: f.end };

    const o = this.lx.peek();
    if (isKw(o, 'EXISTS')) {
      // EXISTS is the one keyword that must be uppercase (AND, OR, NOT are not).
      if (o.text !== 'EXISTS') {
        this.fail('exists_case', o.start, o.end, `${o.text} 要寫成大寫 EXISTS`, uppercaseExists(this.lx.chars));
      }
      this.lx.next();
      return { type: 'exists', field, start: f.start, end: o.end, fieldLoc };
    }
    if (o.type !== 'op') {
      // A lone word may have been meant as full-text search.
      const hint = o.type === 'eof' && this.lx.consumed === 1 ? '；不支援全文搜尋' : '';
      return this.fail('missing_operator', o.start, o.end, `${f.text} 後面少運算子（= : =~ > >= < <= EXISTS）${hint}`);
    }
    this.lx.next();
    const opLoc = { start: o.start, end: o.end };
    const mode = STRING_MODE[o.op];
    this.op = o;

    const p = this.lx.peek();
    if (p.type === 'lparen') {
      if (!MATCH_OPS.has(o.op)) this.fail('multi_value_compare', p.start, p.end, '大小比較不能接多個值');
      const g = this.parseValues(mode);
      return {
        type: 'compare', field, op: o.op, values: g.values,
        start: f.start, end: g.end, fieldLoc, opLoc, valueLocs: g.locs,
      };
    }
    const v = this.parseValue(mode);
    const n = this.lx.peek();
    if (n.type === 'tilde') this.rangeNotSupported(f, o, v, n);
    return {
      type: 'compare', field, op: o.op, values: [v.value],
      start: f.start, end: v.end, fieldLoc, opLoc, valueLocs: [{ start: v.start, end: v.end }],
    };
  }

  /**
   * `field = a~b` is not supported. For `=` with two numbers, suggest the
   * same range written with >= and <= (in its own parentheses right after NOT).
   */
  private rangeNotSupported(f: TokenOf<'ident'>, o: TokenOf<'op'>, lo: ParsedValue, tilde: Token): never {
    let suggestion: string | undefined;
    let hi: Token | null = null;
    this.lx.next();
    try {
      hi = this.lx.peek();
    } catch (e) {
      // A bad character after ~ comes later in reading order; report the ~ first.
      if (!(e instanceof CqlError)) throw e;
    }
    if (o.op === '=' && typeof lo.value === 'number' && hi && hi.type === 'number' && lo.value <= hi.value) {
      const cs = this.lx.chars;
      const after = cs[hi.end];
      const next = cs[this.lx.spaceEnd(hi.end)]; // first character after the spaces
      if ((after === undefined || !BARE_TAIL.test(after)) && next !== '~') {
        const name = f.text;
        let text = `(${name} >= ${this.lx.slice(lo.start, lo.end)}) AND (${name} <= ${this.lx.slice(hi.start, hi.end)})`;
        if (this.negating) text = `(${text})`;
        suggestion = this.lx.replace(f.start, hi.end, text);
      }
    }
    return this.fail('range_not_supported', tilde.start, tilde.end,
      '不支援範圍 a~b，請用 >= 和 <=，例如 (bytes_in >= 100) AND (bytes_in <= 500)', suggestion);
  }

  // values = "(" , value , "," , value , { "," , value } , ")"
  private parseValues(mode: StringMode): { values: Value[]; locs: Loc[]; end: number } {
    const lp = this.lx.next();
    const vals = [this.parseValue(mode, true)];
    if (this.lx.peek().type === 'rparen') {
      this.fail('values_too_few', lp.start, lp.end, '多個值至少要兩個；只有一個值時不要加括號');
    }
    // `OR` between values (the old syntax) is read on so that one suggestion
    // can fix every `OR` in the list; the error is still the first `OR`.
    const ors: { tok: Token; from: number; to: number }[] = [];
    let orErr: CqlError | null = null;
    const orError = (withFix: boolean): CqlError => {
      let fix: string | undefined;
      if (withFix) {
        // Replace from the end of each value through the spaces after its OR.
        const cs = this.lx.chars;
        fix = '';
        let at = 0;
        for (const o of ors) {
          fix += cs.slice(at, o.from - 1).join('') + ', ';
          at = o.to;
        }
        fix += cs.slice(at).join('');
      }
      orErr = new CqlError('values_separator', ors[0].tok.start, ors[0].tok.end,
        '多個值之間要用逗號 , 分隔，不能用 OR，例如 status = (401, 403)', fix);
      return orErr;
    };
    try {
      for (;;) {
        const t = this.lx.peek();
        if (t.type === 'comma' || isKw(t, 'OR')) {
          if (isKw(t, 'OR')) {
            ors.push({ tok: t, from: vals[vals.length - 1].end + 1, to: this.lx.spaceEnd(t.end) });
          }
          this.lx.next();
          const n = this.lx.peek();
          if (n.type === 'rparen' || n.type === 'comma') {
            this.fail('missing_value', n.start, n.end, '逗號後面少了值');
          }
          vals.push(this.parseValue(mode, true));
          continue;
        }
        if (t.type === 'rparen') {
          if (ors.length) throw orError(true);
          this.lx.next();
          return {
            values: vals.map((v) => v.value),
            locs: vals.map((v) => ({ start: v.start, end: v.end })),
            end: t.end,
          };
        }
        if (t.type === 'tilde') {
          this.fail('range_not_supported', t.start, t.end, '不支援範圍 a~b，請用 >= 和 <=，例如 (bytes_in >= 100) AND (bytes_in <= 500)');
        }
        if (isKw(t, 'AND') || isKw(t, 'NOT')) {
          this.fail('values_separator', t.start, t.end, `多個值之間要用逗號 , 分隔，不能用 ${t.kw}`);
        }
        if (t.type === 'eof') this.fail('missing_rparen', t.start, t.end, '少右括號 )');
        if (t.type === 'string' || t.type === 'number' || t.type === 'bool') {
          const prev = vals[vals.length - 1];
          this.fail('unexpected_token', t.start, t.end, '值之間少了逗號 ,',
            this.lx.replace(prev.end + 1, t.start - 1, ', '));
        }
        this.fail('unexpected_token', t.start, t.end, '多個值之間要用逗號 , 分隔');
      }
    } catch (e) {
      // A later error in the same list: still report the OR first, without a rewrite
      // (the rest of the list is broken, so replacing the ORs would not fix it).
      if (ors.length && e instanceof CqlError && e !== orErr) throw orError(false);
      throw e;
    }
  }

  // value = string | number | "true" | "false"
  private parseValue(mode: StringMode, inList = false): ParsedValue {
    const t = this.lx.peek();
    switch (t.type) {
      case 'string':
        this.lx.next();
        return { value: this.decode(t, mode), start: t.start, end: t.end };
      case 'number': {
        const after = this.lx.chars[t.end];
        if (after !== undefined && BARE_TAIL.test(after)) this.unquoted(t.start, '字串要加雙引號', inList);
        this.lx.next();
        return { value: t.value, start: t.start, end: t.end };
      }
      case 'bool':
        this.lx.next();
        return { value: t.value, start: t.start, end: t.end };
      case 'ident': {
        const lower = t.text.toLowerCase();
        if (lower === 'true' || lower === 'false') {
          this.fail('unquoted_string', t.start, t.end, '布林值只認小寫的 true、false',
            this.lx.replace(t.start, t.end, lower));
        }
        return this.unquoted(t.start, '字串要加雙引號', inList);
      }
      case 'bare':
        return this.unquoted(t.start, '字串要加雙引號', inList);
      case 'eof':
        return this.fail('missing_value', t.start, t.end, '運算子後面少了值');
      case 'lparen':
        return this.fail('missing_value', t.start, t.end, '多個值的括號裡只能放值，不能再放括號');
      case 'comma':
        return this.fail('missing_value', t.start, t.end, '逗號前面少了值');
      default:
        return this.fail('missing_value', t.start, t.end, '運算子後面要接值（字串、數字、true 或 false）');
    }
  }

  /**
   * Report an unquoted value. A rewrite is suggested only when quoting the
   * word is clearly right: not for the escapes of the earlier syntax (`\*`, `\,`), and not for a word
   * cut at `,` outside a `( … )` value list.
   */
  private unquoted(start: number, message: string, inList = false): never {
    const cs = this.lx.chars;
    const end = this.lx.bareEnd(start);
    const text = this.lx.slice(start, end);
    let j = end;
    while (j < cs.length && /\s/u.test(cs[j])) j++;
    // Before ~ the word was meant as a range start: quoting it would not fix the range.
    // (A word after ~ is never read: the ~ is reported first.)
    if (cs[j] === '~') {
      this.fail('range_not_supported', start, end,
        '不支援範圍 a~b；請用 >= 和 <=，IP 寫成 (field >= "a") AND (field <= "b")');
    }
    // The earlier syntax wrote wildcards as = john*; a wildcard now needs :, which has the same length.
    // Not for a word that starts like a number or IP (: has no wildcard there).
    const op = this.op;
    const wildcard = !!op && op.op === '=' && text.includes('*') && !/^[0-9-]/.test(text);
    if (wildcard) message += '；萬用字元要用 :，例如 host_name : ("john*", "jane*")';
    const ambiguous = text.includes('\\') || (cs[end] === ',' && !inList);
    if (ambiguous) this.fail('unquoted_string', start, end, message);
    let suggestion: string | undefined = this.lx.replace(start, end, quoteText(text));
    if (op && wildcard) {
      if (inList) {
        // Quoting alone would make the * literal, and switching to : would turn a *
        // in the other values into a wildcard too: no rewrite.
        suggestion = undefined;
      } else {
        const cs2 = Array.from(suggestion); // positions count code points
        cs2[op.start - 1] = ':';
        suggestion = cs2.join('');
      }
    }
    return this.fail('unquoted_string', start, end, message, suggestion);
  }

  private unexpected(t: Token): never {
    let what: string;
    switch (t.type) {
      case 'string': what = '多出來的字串'; break;
      case 'number': what = '多出來的數字'; break;
      case 'rparen': what = '多出來的右括號 )'; break;
      case 'lparen': what = '多出來的左括號 ('; break;
      case 'tilde': what = '不支援範圍 a~b，請用 >= 和 <=，例如 (bytes_in >= 100) AND (bytes_in <= 500)'; break;
      case 'comma': what = '多出來的逗號 ,；逗號只用來分隔括號裡的多個值，例如 status = (401, 403)'; break;
      case 'op': what = `多出來的運算子 ${t.op}`; break;
      case 'keyword': what = `這裡不能用 ${t.kw}`; break;
      default: what = `多出來的 ${this.lx.slice(t.start, t.end)}`;
    }
    return this.fail('unexpected_token', t.start, t.end, what);
  }

  /**
   * Read a string token according to the operator. Every mode knows `\\`,
   * `\"` and `\*`:
   * - exact (`=`, comparisons): `\\` → `\`, `\"` → `"`, `\*` → `*`.
   * - pattern (`:`): `\"` → `"`; `\\` and `\*` are kept escaped, so in
   *   the result `*` is a wildcard, `\*` a literal star, `\\` a literal backslash.
   * - regex (`=~`): kept exactly as written; the regex rules apply.
   * Any other backslash is an error.
   */
  private decode(tok: TokenOf<'string'>, mode: StringMode): string {
    if (mode === 'regex') return tok.raw;
    const cs = Array.from(tok.raw);
    let out = '';
    for (let i = 0; i < cs.length; i++) {
      const c = cs[i];
      if (c !== '\\') { out += c; continue; }
      const n = cs[i + 1];
      if (n === '\\') out += mode === 'pattern' ? '\\\\' : '\\';
      else if (n === '"') out += '"';
      else if (n === '*') out += mode === 'pattern' ? '\\*' : '*';
      else {
        const at = tok.rawStart + i;
        const known = '\\\\、\\" 和 \\*';
        this.fail('unknown_escape', at, at + 1,
          `認不得的跳脫 \\${n}，這裡只認得 ${known}；反斜線本身請寫 \\\\`,
          this.lx.replace(tok.start, tok.end, '"' + fixEscapes(cs) + '"'));
      }
      i++;
    }
    return out;
  }
}

/**
 * Suggested rewrite for a string with an unknown escape: keep `\"` and `\*`, make
 * every other backslash literal. A `\\` pair becomes two literal backslashes too:
 * once one escape is wrong we cannot tell which backslashes were meant as escapes.
 */
function fixEscapes(cs: string[]): string {
  let out = '';
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i];
    const n = cs[i + 1];
    if (c === '\\' && n === '\\') {
      // Pair backslashes the way the lexer does; both are literal here.
      out += '\\\\\\\\';
      i++;
    } else if (c === '\\' && (n === '"' || n === '*')) {
      out += c + n;
      i++;
    } else if (c === '\\') {
      out += '\\\\';
    } else {
      out += c;
    }
  }
  return out;
}

/**
 * Suggested rewrite for exists_case: every `exists` written after a field name in
 * any other casing becomes `EXISTS`, so one click fixes them all. Scanning stops
 * at the first lexical error. Every casing is 6 characters, so positions hold.
 */
function uppercaseExists(chars: string[]): string {
  const out = chars.slice();
  const lx = new Lexer(chars.join(''));
  let prev: Token | null = null;
  try {
    for (let t = lx.next(); t.type !== 'eof'; prev = t, t = lx.next()) {
      if (prev?.type === 'ident' && isKw(t, 'EXISTS') && t.text !== 'EXISTS') {
        for (let k = 0; k < 6; k++) out[t.start - 1 + k] = 'EXISTS'[k];
      }
    }
  } catch (e) {
    if (!(e instanceof CqlError)) throw e;
  }
  return out.join('');
}

/** Parse CQL text into a tree. Throws CqlError at the first error. */
export function parse(input: string): Node {
  return new Parser(input).parse();
}
