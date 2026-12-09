'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const vm = require('vm');
const { build, OUT } = require('../scripts/build-browser');
const cql = require('..');

test('dist/cql.js is up to date with lib/ (run npm run build)', () => {
  assert.strictEqual(fs.readFileSync(OUT, 'utf8'), build());
});

test('bundle runs without Node globals and matches the Node module', () => {
  const sandbox = {};
  sandbox.globalThis = sandbox;
  vm.runInNewContext(fs.readFileSync(OUT, 'utf8'), sandbox);
  const fields = { host_name: 'string', status: 'number', src: 'ip', is_blocked: 'boolean' };
  const inputs = [
    '(status = (401, 403)) AND (NOT src : "192.168.0.0/16")',
    'host_name : "john*"',
    'NOT (src = "1.1.1.1")',
    'bytes_in = 1~5',
    'host_name = john',
    'status = "404"',
    'host_name =~ "^web\\d+$"',
    '"mimikatz"',
  ];
  for (const input of inputs) {
    // JSON round-trip: objects from another vm context have a different prototype.
    assert.deepStrictEqual(JSON.parse(JSON.stringify(sandbox.CQL.check(input, fields))),
      JSON.parse(JSON.stringify(cql.check(input, fields))), input);
  }
  assert.strictEqual(typeof sandbox.CQL.stringify, 'function');
});

// The demo page shows this, so the number on the page is the one of the code it runs.
test('bundle says which version of the package it was built from', () => {
  const sandbox = {};
  sandbox.globalThis = sandbox;
  vm.runInNewContext(fs.readFileSync(OUT, 'utf8'), sandbox);
  assert.strictEqual(sandbox.CQL_VERSION, require('../package.json').version);
  // CQL itself stays what the package exports.
  assert.deepStrictEqual(Object.keys(sandbox.CQL).sort(), Object.keys(cql).sort());
});
