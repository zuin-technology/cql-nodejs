'use strict';

// The grammar of cql.md ("文法"), written by hand as a recognizer: one method per
// syntax rule, one pattern per word, and the rules the grammar leaves to prose.
// It is not the parser and shares no code with it: grammar.node-test.js checks that
// the two accept the same queries. When the grammar changes, change this with it.

/** The rules of the EBNF block in cql.md, in its order. */
const RULES = [
  'query', 'and_tail', 'or_tail', 'group', 'negation', 'filter', 'values', 'value', 'compare_op', 'match_op',
  'field', 'raw_field', 'raw_name', 'name', 'name_start', 'name_char', 'number', 'string', 'plain_char', 'escape', 'letter', 'digit',
];

// field, number and string. Each is read as the longest text that fits.
const FIELD = /(?:[Rr][Aa][Ww](?:\.[A-Za-z0-9_@][A-Za-z0-9_]*)+|[A-Za-z_@][A-Za-z0-9_]*(?:\.[A-Za-z_@][A-Za-z0-9_]*)*)/y;
const NUMBER = /-?[0-9]+(?:\.[0-9]+)?/y;
const STRING = /"(?:[^"\\]|\\.)*"/suy;

/** Whitespace, by code point. */
const SPACE = new Set([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680,
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
  0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
]);

/** Longest first: `=~` is never `=` followed by something else. */
const SYMBOLS = ['=~', '>=', '<=', '=', ':', '>', '<', '(', ')', ','];
const COMPARE_OPS = ['>', '>=', '<', '<='];
const MATCH_OPS = ['=', ':', '=~'];

const RESERVED = new Set(['and', 'or', 'not', 'exists', 'true', 'false']);
const MAX_NUMBER = 9007199254740991;
const MAX_FRACTION_DIGITS = 20;
const MAX_DEPTH = 100;

class Recognizer {
  constructor(text) {
    this.text = text;
    this.i = 0;
    this.depth = 0;
  }

  /** Run a rule; on failure go back to where it started. */
  attempt(rule) {
    const from = this.i;
    if (rule()) return true;
    this.i = from;
    return false;
  }

  space() {
    while (this.i < this.text.length && SPACE.has(this.text.codePointAt(this.i))) this.i++;
  }

  /** The longest text matching `pattern` at the next word, or null. Does not move. */
  word(pattern) {
    this.space();
    pattern.lastIndex = this.i;
    const m = pattern.exec(this.text);
    return m ? m[0] : null;
  }

  /** One of `symbols`, if it is the longest symbol here. Returns it, or null. */
  symbol(symbols) {
    this.space();
    const found = SYMBOLS.find((s) => this.text.startsWith(s, this.i));
    if (found === undefined || !symbols.includes(found)) return null;
    this.i += found.length;
    return found;
  }

  /** A word that is exactly this keyword. AND, OR and NOT are in any case. */
  keyword(kw) {
    const w = this.word(FIELD);
    if (w === null) return false;
    const same = kw === 'EXISTS' || kw === 'true' || kw === 'false' ? w === kw : w.toUpperCase() === kw;
    if (same) this.i += w.length;
    return same;
  }

  // query = filter | group , [ and_tail | or_tail ] ;
  query() {
    return this.attempt(() => this.filter())
      || this.attempt(() => this.group() && (this.and_tail() || this.or_tail() || true));
  }

  // and_tail = "AND" , group , { "AND" , group } ;
  and_tail() { return this.tail('AND'); }

  // or_tail = "OR" , group , { "OR" , group } ;
  or_tail() { return this.tail('OR'); }

  tail(kw) {
    const one = () => this.attempt(() => this.keyword(kw) && this.group());
    if (!one()) return false;
    while (one());
    return true;
  }

  // group = "(" , ( negation | query ) , ")" ;   At most MAX_DEPTH deep.
  group() {
    return this.attempt(() => {
      if (!this.symbol(['('])) return false;
      this.depth++;
      const ok = this.depth <= MAX_DEPTH && (this.negation() || this.query()) && !!this.symbol([')']);
      this.depth--;
      return ok;
    });
  }

  // negation = "NOT" , ( filter | group ) ;
  negation() {
    return this.attempt(() => this.keyword('NOT') && (this.filter() || this.group()));
  }

  // filter = field , "EXISTS" | field , compare_op , value | field , match_op , ( value | values ) ;
  filter() {
    return this.attempt(() => this.field() && this.keyword('EXISTS'))
      || this.attempt(() => {
        if (!this.field()) return false;
        const op = this.symbol(COMPARE_OPS);
        return op !== null && this.value(op);
      })
      || this.attempt(() => {
        if (!this.field()) return false;
        const op = this.symbol(MATCH_OPS);
        return op !== null && (this.value(op) || this.values(op));
      });
  }

  // values = "(" , value , "," , value , { "," , value } , ")" ;
  values(op) {
    return this.attempt(() => {
      const more = () => this.attempt(() => !!this.symbol([',']) && this.value(op));
      if (!this.symbol(['(']) || !this.value(op) || !more()) return false;
      while (more());
      return !!this.symbol([')']);
    });
  }

  // value = string | number | "true" | "false" ;
  value(op) {
    return this.string(op) || this.number() || this.keyword('true') || this.keyword('false');
  }

  // field = name , { "." , name } | raw_field ;   Not a reserved word.
  field() {
    const w = this.word(FIELD);
    if (w === null || RESERVED.has(w.toLowerCase())) return false;
    this.i += w.length;
    return true;
  }

  // number = [ "-" ] , digit , { digit } , [ "." , digit , { digit } ] ;   Within the limits.
  number() {
    const w = this.word(NUMBER);
    if (w === null) return false;
    const dot = w.indexOf('.');
    if (Math.abs(Number(w)) > MAX_NUMBER || (dot !== -1 && w.length - dot - 1 > MAX_FRACTION_DIGITS)) return false;
    this.i += w.length;
    return true;
  }

  // string = '"' , { plain_char | escape } , '"' ;   After =~ any escape; elsewhere \\ \" \* only.
  string(op) {
    const w = this.word(STRING);
    if (w === null) return false;
    if (op !== '=~' && /\\[^\\"*]/su.test(w.replace(/\\[\\"*]/g, ''))) return false;
    this.i += w.length;
    return true;
  }
}

/** Whether the grammar accepts `text` as a whole query. */
function accepts(text) {
  const r = new Recognizer(text);
  if (!r.query()) return false;
  r.space();
  return r.i === text.length;
}

module.exports = { accepts, RULES, SPACE };
