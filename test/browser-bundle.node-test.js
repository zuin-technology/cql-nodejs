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
    'host_name : "brian*"',
    'NOT (src = "1.1.1.1")',
    'bytes_in = 1~5',
    'host_name = brian',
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
