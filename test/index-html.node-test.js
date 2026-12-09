'use strict';

// index.html is not run by the other tests; check what it hands to the library.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const cql = require('..');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const literal = (name) => vm.runInNewContext('(' + html.match(new RegExp(`var ${name} = (\\[[\\s\\S]*?\\]|\\{[\\s\\S]*?\\});`))[1] + ')');
const FIELDS = literal('DEFAULT_FIELDS');

test('the field-list check in index.html accepts the default fields and refuses a bad type', () => {
  const probe = html.match(/CQL\.validate\(([^;]*), f\);/)[1];
  const run = (f) => vm.runInNewContext(`CQL.validate(${probe}, f)`, { CQL: cql, f });
  assert.deepEqual(JSON.parse(JSON.stringify(run(FIELDS))), []);
  assert.throws(() => run({ a: 'keyword' }), /Unknown field type/);
});

test('index.html examples are all valid and convert to OpenSearch, with and without the nested example', () => {
  const examples = literal('EXAMPLES');
  assert.ok(examples.length > 0);
  const nestedFields = vm.runInNewContext('(' + html.match(/(function nestedFields\(f\) \{[\s\S]*?\n  \})/)[1] + ')');
  // The checkbox hands this function to convert.
  assert.match(html, /compiler\.convert\(text, 'opensearch', \$\('nestedMode'\)\.checked \? \{ fieldMap: nestedFields \} : null\)/);
  for (const q of examples) {
    const r = cql.check(q, FIELDS);
    assert.deepEqual(r.errors, [], q);
    cql.toOpenSearch(r.tree, FIELDS);
    cql.toOpenSearch(r.tree, FIELDS, { fieldMap: nestedFields });
  }
  const last = cql.toOpenSearch(cql.parse(examples[examples.length - 1]), FIELDS, { fieldMap: nestedFields });
  assert.deepEqual(last.bool.filter, [
    { wildcard: { subject: { value: '*brute*' } } },
    { nested: { path: 'entries', query: { bool: { filter: [{ term: { 'entries.src': { value: '192.168.1.65' } } }] } } } },
  ]);
});

test('the custom raw field form in index.html offers types setRawFields takes and checks names as it does', () => {
  const name = vm.runInNewContext(html.match(/var RAW_NAME = (\/.*\/);/)[1]);
  const types = literal('RAW_TYPES');
  const compiler = new cql.CqlCompiler({});
  for (const type of types) assert.doesNotThrow(() => compiler.setRawFields({ 'raw.x': type }), type);
  const names = ['x', 'original_src', '_a', '@ts', 'a.b', 'A1.b_2', 'a.@b', '1a', 'a.1b', 'a-b', 'a.', '.a', 'a..b', 'a b', '', 'é'];
  for (const n of names) {
    let accepted = true;
    try { compiler.setRawFields({ ['raw.' + n]: 'string' }); } catch { accepted = false; }
    assert.equal(name.test(n), accepted, n);
  }
});
