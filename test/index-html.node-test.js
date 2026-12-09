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

test('index.html examples are all valid', () => {
  const examples = literal('EXAMPLES');
  assert.ok(examples.length > 0);
  for (const q of examples) assert.deepEqual(cql.check(q, FIELDS).errors, [], q);
});

test('index.html only calls what the package has', () => {
  const compiler = new cql.CqlCompiler({});
  const called = [...html.matchAll(/\b(CQL|compiler)\.([A-Za-z]+)\(/g)].map((m) => [m[1], m[2]]);
  assert.ok(called.length > 0);
  for (const [owner, name] of called) {
    assert.equal(typeof (owner === 'CQL' ? cql : compiler)[name], 'function', `${owner}.${name}`);
  }
});

// Before the field names changed, the page saved its field list and query (for
// those names) under cql.fields and cql.query, and a setting that is gone under
// cql.alertMode. Read again, they give unknown_field on every example.
test('index.html does not read what the page saved for its earlier field names', () => {
  const keys = new Set([...html.matchAll(/\b(?:load|store)\('([^']+)'/g)].map((m) => m[1]));
  assert.ok(keys.has('cql.fields.v2') && keys.has('cql.query.v2'), [...keys].join(' '));
  for (const old of ['cql.fields', 'cql.query', 'cql.alertMode']) assert.ok(!keys.has(old), old);
  // The settings that still mean the same are kept.
  for (const kept of ['cql.rawFields', 'cql.autocomplete', 'cql.allowRaw']) assert.ok(keys.has(kept), kept);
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
