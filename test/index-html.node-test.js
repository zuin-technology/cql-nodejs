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

test('index.html examples are all valid and convert to OpenSearch', () => {
  const examples = literal('EXAMPLES');
  assert.ok(examples.length > 0);
  for (const q of examples) {
    const r = cql.check(q, FIELDS);
    assert.deepEqual(r.errors, [], q);
    cql.toOpenSearch(r.tree, FIELDS, { alert: true });
  }
});
