/**
 * Syntax highlighting: split CQL into tokens with a kind, for coloring an
 * input as the user types. Works on any text, including half-typed or invalid
 * queries; it does not check the query (use `check` for that).
 *
 * A word after an operator, `(` of a value list or `,` is a value, otherwise
 * a field.
 */

export type HighlightKind =
  | 'field'
  | 'operator'
  | 'keyword'
  | 'string'
  | 'number'
  | 'boolean'
  | 'paren'
  | 'comma'
  | 'space'
  | 'invalid';

export interface HighlightToken {
  kind: HighlightKind;
  /** The token's text; joining every token's text gives the input back. */
  text: string;
}

/**
 * quoted string (possibly unterminated, escapes included) | operator | ( ) | , |
 * word | whitespace | anything else, one code point at a time (u flag: an emoji stays whole).
 */
const TOKEN = /("(?:\\[\s\S]?|[^"\\])*"?)|(=~|>=|<=|=|:|>|<)|([()])|(,)|([\w.@*\p{L}\u02D9-]+)|(\s+)|([\s\S])/gu;
/** A field name as the parser reads it: name { "." name }, name = [A-Za-z_@][A-Za-z0-9_]*;
 * after raw. a part may start with a digit. */
const FIELD = /^(raw(\.[A-Za-z0-9_@][A-Za-z0-9_]*)+|[A-Za-z_@][A-Za-z0-9_]*(\.[A-Za-z_@][A-Za-z0-9_]*)*)$/i;
/** Non-English (e.g. Chinese, Zhuyin, or mixed) field-search text while typing in the field position. */
const NON_ASCII_FIELD = /^(?=.*[^\x00-\x7F])[\w.@\p{L}\u02D9]+$/u;
const NUMBER = /^-?\d+(\.\d+)?$/;

/** What may come next: a field (or NOT), an operator (or EXISTS), a value, or AND / OR / ")". */
type Expect = 'field' | 'operator' | 'value' | 'logic';

/**
 * Split text into tokens: `field`, `operator` (= : =~ > >= < <=), `keyword`
 * (AND OR NOT in any case, EXISTS in upper case), `string`, `number`,
 * `boolean`, `paren`, `comma`, `space` and `invalid`: something the parser
 * would refuse at that place, e.g. an unquoted word as a value
 * (host_name = john), lower-case exists, a comma or OR between values
 * outside / inside a list, or a character CQL does not use.
 *
 *   highlight('status >= 500').map((t) => t.kind)
 *   // ['field', 'space', 'operator', 'space', 'number']
 *
 * It reads one token at a time and does not check the whole query (use
 * `check` for that), so it also colors half-typed text.
 *
 * @throws TypeError when text is not a string
 */
export function highlight(text: string): HighlightToken[] {
  if (typeof text !== 'string') throw new TypeError('CQL must be a string');
  const tokens: HighlightToken[] = [];
  let expect: Expect = 'field';
  let inList = false;
  TOKEN.lastIndex = 0;
  for (let m = TOKEN.exec(text); m; m = TOKEN.exec(text)) {
    const [t, quoted, op, paren, comma, word, space] = m;
    let kind: HighlightKind = 'invalid';
    if (space !== undefined) {
      kind = 'space';
    } else if (quoted !== undefined) {
      if (expect === 'value') kind = 'string';
      expect = 'logic';
    } else if (op !== undefined) {
      if (expect === 'operator') kind = 'operator';
      expect = 'value';
    } else if (paren !== undefined) {
      kind = 'paren';
      if (t === '(') {
        inList = expect === 'value';
        expect = inList ? 'value' : 'field';
      } else {
        inList = false;
        expect = 'logic';
      }
    } else if (comma !== undefined) {
      if (inList) kind = 'comma';
      expect = 'value'; // status = 401,403: the comma is wrong, 403 is still a value
    } else if (word !== undefined) {
      const upper = t.toUpperCase();
      if (expect === 'field') {
        if (upper === 'NOT') kind = 'keyword';
        else if ((FIELD.test(t) || NON_ASCII_FIELD.test(t)) && !/^(AND|OR|EXISTS|TRUE|FALSE)$/.test(upper)) kind = 'field';
        if (upper !== 'NOT') expect = 'operator';
      } else if (expect === 'operator') {
        if (t === 'EXISTS') {
          kind = 'keyword'; // upper case only
          expect = 'logic';
        } else if ((upper === 'AND' || upper === 'OR') && !inList) {
          // Recover when a bare word is followed directly by AND / OR (e.g. `威脅 AND msg : "x"`).
          kind = 'keyword';
          expect = 'field';
        } else {
          expect = upper === 'EXISTS' ? 'logic' : 'value';
        }
      } else if (expect === 'value') {
        if (NUMBER.test(t)) kind = 'number';
        else if (t === 'true' || t === 'false') kind = 'boolean';
        expect = 'logic';
      } else if (upper === 'AND' || upper === 'OR') {
        kind = inList ? 'invalid' : 'keyword'; // (401 OR 403): values are separated by commas
        expect = inList ? 'value' : 'field';
      }
    }
    tokens.push({ kind, text: t });
  }
  return tokens;
}
