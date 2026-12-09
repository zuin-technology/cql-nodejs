'use strict';

// fieldResolver: what a query builder outside this package needs to know
// about each field of a validated tree.

const test = require('node:test');
const assert = require('node:assert/strict');
const cql = require('..');
const { CqlCompiler, check, fieldResolver } = cql;

test('a listed field resolves to the field list\'s spelling and its type', () => {
  const field = fieldResolver({ Status: 'number', userAgent: 'string', src: 'ip', is_blocked: 'boolean' });
  assert.deepEqual(field('status'), { field: 'status', name: 'Status', raw: false, type: 'number' });
  assert.deepEqual(field('useragent'), { field: 'useragent', name: 'userAgent', raw: false, type: 'string' });
  assert.deepEqual(field('src'), { field: 'src', name: 'src', raw: false, type: 'ip' });
  assert.deepEqual(field('is_blocked'), { field: 'is_blocked', name: 'is_blocked', raw: false, type: 'boolean' });
});

test('a raw. field resolves to its own name; its type comes from rawFields only', () => {
  const field = fieldResolver({ 'raw.listed': 'ip' }, { rawFields: { 'RAW.Port': 'number' } });
  assert.deepEqual(field('raw.Port'), { field: 'raw.Port', name: 'raw.Port', raw: true, type: 'number' });
  assert.deepEqual(field('raw.port'), { field: 'raw.port', name: 'raw.port', raw: true, type: null });
  // A raw. name in the field list gives no type, as in validate.
  assert.deepEqual(field('raw.listed'), { field: 'raw.listed', name: 'raw.listed', raw: true, type: null });
});

test('it takes the names the parser writes, for every field of a checked query', () => {
  const fields = { Host_Name: 'string', status: 'number' };
  const rawFields = { 'raw.original_src': 'ip' };
  const r = check('(HOST_NAME : "web*") AND (NOT Raw.original_src EXISTS) AND (status >= 400)', fields, { rawFields });
  assert.equal(r.ok, true);
  const field = fieldResolver(fields, { rawFields });
  const [host, not, status] = r.tree.items;
  assert.deepEqual(field(host.field), { field: 'host_name', name: 'Host_Name', raw: false, type: 'string' });
  assert.deepEqual(field(not.item.field), { field: 'raw.original_src', name: 'raw.original_src', raw: true, type: 'ip' });
  assert.deepEqual(field(status.field), { field: 'status', name: 'status', raw: false, type: 'number' });
});

test('it works with the lists a CqlCompiler holds', () => {
  const fields = new Map([['Status', 'number']]);
  const compiler = new CqlCompiler(fields);
  compiler.setRawFields({ 'raw.ok': 'boolean' });
  const field = fieldResolver(fields, { rawFields: compiler.rawFields });
  assert.deepEqual(field('status'), { field: 'status', name: 'Status', raw: false, type: 'number' });
  assert.deepEqual(field('raw.ok'), { field: 'raw.ok', name: 'raw.ok', raw: true, type: 'boolean' });
});

test('a field that validation refuses is a TypeError: the tree was not checked against these lists', () => {
  const field = fieldResolver({ status: 'number', '@timestamp': 'time', day: 'date' }, { rawFields: { 'raw.at': 'time' } });
  assert.throws(() => field('nope'), /nope is not in the field list/);
  assert.throws(() => field('@timestamp'), /@timestamp is a time field/);
  assert.throws(() => field('day'), /day is a date field/);
  assert.throws(() => field('raw.at'), /raw\.at is a time field/);
  assert.throws(() => field(5), TypeError);
});

test('a bad field list or rawFields list is a TypeError when the resolver is made', () => {
  assert.throws(() => fieldResolver({ status: 'keyword' }), TypeError);
  assert.throws(() => fieldResolver({ a: 'string', A: 'string' }), TypeError);
  assert.throws(() => fieldResolver({}, { rawFields: { port: 'number' } }), TypeError);
  assert.throws(() => fieldResolver({}, { rawFields: [] }), TypeError);
  assert.equal(typeof fieldResolver({}, null), 'function');
});

test('the lists are read once: later changes to them do not change the resolver', () => {
  const fields = { status: 'number' };
  const field = fieldResolver(fields);
  fields.status = 'string';
  fields.added = 'string';
  assert.equal(field('status').type, 'number');
  assert.throws(() => field('added'), TypeError);
});

test('the README examples: the tree of the basic example and the fieldResolver example', () => {
  const compiler = new CqlCompiler({ host_name: 'string', status: 'number', src: 'ip' });
  const basic = compiler.parse('(status >= 400) AND (src : "10.0.0.0/8")');
  assert.deepEqual([basic.ok, basic.errors, basic.ast.type], [true, [], 'and']);
  assert.deepEqual(basic.ast.items.map((n) => [n.type, n.field, n.op, n.values]),
    [['compare', 'status', '>=', [400]], ['compare', 'src', ':', ['10.0.0.0/8']]]);

  const fields = { userAgent: 'string', status: 'number' };
  const rawFields = { 'raw.port': 'number' };
  const field = fieldResolver(fields, { rawFields });
  const r = check('(USERAGENT : "curl*") AND (raw.port > 1024)', fields, { rawFields });
  assert.equal(r.ok && r.tree.type === 'and', true);
  assert.deepEqual(r.tree.items.map((node) => node.type === 'compare' && field(node.field)), [
    { field: 'useragent', name: 'userAgent', raw: false, type: 'string' },
    { field: 'raw.port', name: 'raw.port', raw: true, type: 'number' },
  ]);
  assert.deepEqual(field('raw.other'), { field: 'raw.other', name: 'raw.other', raw: true, type: null });
});

test('the README: how string values are stored in the tree, by operator', () => {
  const value = (q) => cql.parse(q).values[0];
  assert.equal(value('a = "x\\*y\\\\z"'), 'x*y\\z');      // the text to match
  assert.equal(value('a : "x\\*y\\\\z*"'), 'x\\*y\\\\z*'); // a pattern: \* is a star, \\ a backslash, * a wildcard
  assert.equal(value('a =~ "x\\.y.*"'), 'x\\.y.*');       // the regex as written
});
