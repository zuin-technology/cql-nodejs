'use strict';

// highlight (src/highlight.ts): token kinds for coloring an input.

const test = require('node:test');
const assert = require('node:assert/strict');
const { highlight } = require('..');

const kinds = (q) => highlight(q).filter((t) => t.kind !== 'space').map((t) => `${t.text}:${t.kind}`);

test('fields, operators, values, keywords and punctuation', () => {
  assert.deepEqual(kinds('(host_name : ("a*", "b")) AND (status >= 500)'), [
    '(:paren', 'host_name:field', '::operator', '(:paren', '"a*":string', ',:comma', '"b":string', '):paren', '):paren',
    'AND:keyword', '(:paren', 'status:field', '>=:operator', '500:number', '):paren',
  ]);
  assert.deepEqual(kinds('(NOT x EXISTS) or (is_blocked = true)'), [
    '(:paren', 'NOT:keyword', 'x:field', 'EXISTS:keyword', '):paren', 'or:keyword',
    '(:paren', 'is_blocked:field', '=:operator', 'true:boolean', '):paren',
  ]);
  assert.deepEqual(kinds('status = (401, -1.5)'), ['status:field', '=:operator', '(:paren', '401:number', ',:comma', '-1.5:number', '):paren']);
  assert.deepEqual(kinds('status=404'), ['status:field', '=:operator', '404:number']);
});

test('invalid: unquoted strings where a value goes, and characters CQL does not use', () => {
  assert.deepEqual(kinds('host_name = john'), ['host_name:field', '=:operator', 'john:invalid']);
  assert.deepEqual(kinds('a != 1'), ['a:field', '!:invalid', '=:operator', '1:number']);
  assert.deepEqual(kinds("host_name = 'a'"), ['host_name:field', '=:operator', "':invalid", 'a:invalid', "':invalid"]);
});

test('field names with and/or segments and keywords inside strings stay what they are', () => {
  assert.deepEqual(kinds('raw.or = "AND"'), ['raw.or:field', '=:operator', '"AND":string']);
  assert.deepEqual(kinds('doc.subject : "*x*"'), ['doc.subject:field', '::operator', '"*x*":string']);
});

test('half-typed text: open strings and escapes', () => {
  assert.deepEqual(kinds('x = "say \\"hi'), ['x:field', '=:operator', '"say \\"hi:string']);
  assert.deepEqual(kinds('x = "a\\'), ['x:field', '=:operator', '"a\\:string']);
  assert.deepEqual(kinds('(host_name = "a") AND ('), ['(:paren', 'host_name:field', '=:operator', '"a":string', '):paren', 'AND:keyword', '(:paren']);
});

test('the tokens join back to the input, for any text', () => {
  const parts = ['(', ')', '"', '\\', ',', ' ', '\n', 'AND', 'or', 'x', '=', '=~', '>=', ':', '1', '-', '.', '@', '*', 'é', '😀', '!', "'"];
  for (let i = 0; i < 3000; i++) {
    let q = '';
    for (let n = Math.floor(Math.random() * 20); n > 0; n--) q += parts[Math.floor(Math.random() * parts.length)];
    assert.equal(highlight(q).map((t) => t.text).join(''), q, JSON.stringify(q));
  }
  assert.deepEqual(highlight(''), []);
  assert.throws(() => highlight(null), TypeError);
});

test('kinds follow what the parser accepts at each place', () => {
  assert.deepEqual(kinds('x exists'), ['x:field', 'exists:invalid']);
  assert.deepEqual(kinds('status = 401,403'), ['status:field', '=:operator', '401:number', ',:invalid', '403:number']);
  assert.deepEqual(kinds('status = (401 OR 403)'), ['status:field', '=:operator', '(:paren', '401:number', 'OR:invalid', '403:number', '):paren']);
  assert.deepEqual(kinds('host-name = "a"'), ['host-name:invalid', '=:operator', '"a":string']);
  assert.deepEqual(kinds('host_name = "a" c'), ['host_name:field', '=:operator', '"a":string', 'c:invalid']);
  assert.deepEqual(kinds('and = 1'), ['and:invalid', '=:operator', '1:number']);
  assert.deepEqual(kinds('(a = 1) and (not b = 2)'), ['(:paren', 'a:field', '=:operator', '1:number', '):paren', 'and:keyword', '(:paren', 'not:keyword', 'b:field', '=:operator', '2:number', '):paren']);
});

test('an emoji is one token', () => {
  assert.deepEqual(highlight('x = 😀').map((t) => t.text), ['x', ' ', '=', ' ', '😀']);
});

test('non-English and mixed field keywords highlight like English fields', () => {
  assert.deepEqual(kinds('主機名稱'), ['主機名稱:field']);
  assert.deepEqual(kinds('ㄉㄜ˙'), ['ㄉㄜ˙:field']);
  assert.deepEqual(kinds('來源IP'), ['來源IP:field']);
  assert.deepEqual(kinds('HTTP方法'), ['HTTP方法:field']);
  assert.deepEqual(kinds('( status = 1 ) AND ( 威脅名稱'), [
    '(:paren', 'status:field', '=:operator', '1:number', '):paren', 'AND:keyword', '(:paren', '威脅名稱:field',
  ]);
  assert.deepEqual(kinds('( NOT 來源IP'), ['(:paren', 'NOT:keyword', '來源IP:field']);
  assert.deepEqual(kinds('host_name = 威脅'), ['host_name:field', '=:operator', '威脅:invalid']);
  assert.deepEqual(kinds('host_name = "威脅"'), ['host_name:field', '=:operator', '"威脅":string']);
  assert.deepEqual(kinds('主機-名稱 = "a"'), ['主機-名稱:invalid', '=:operator', '"a":string']);
  // Trailing AND / OR and following conditions keep their normal colors after a bare Chinese or English word.
  assert.deepEqual(kinds('威脅 AND msg : "x"'), ['威脅:field', 'AND:keyword', 'msg:field', '::operator', '"x":string']);
  assert.deepEqual(kinds('abc AND msg : "x"'), ['abc:field', 'AND:keyword', 'msg:field', '::operator', '"x":string']);
  assert.deepEqual(kinds('威脅 OR status >= 500'), ['威脅:field', 'OR:keyword', 'status:field', '>=:operator', '500:number']);
});
