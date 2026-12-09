'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const cql = require('..');
const { CqlCompiler, check, toOpenSearch, parse } = cql;

const FIELDS = { host_name: 'string', status: 'number', src: 'ip', is_blocked: 'boolean', '@timestamp': 'time' };

test('the constructor takes the field mapping and refuses unknown types', () => {
  const compiler = new CqlCompiler({ SRC: 'ip' });
  assert.equal(compiler.fields.get('src'), 'ip');
  assert.equal(compiler.parse('src = "1.1.1.1"').ok, true);
  assert.equal(new CqlCompiler(new Map([['src', 'ip']])).parse('src : "10.0.0.0/8"').ok, true);
  assert.throws(() => new CqlCompiler({ src: 'keyword' }), TypeError);
  // the mapping is read once: changing the object later does not change the instance
  const fields = { a: 'string' };
  const c = new CqlCompiler(fields);
  fields.b = 'string';
  assert.equal(c.parse('b EXISTS').errors[0].code, 'unknown_field');
});

test('names that differ only in case are refused; converters use the original case', () => {
  assert.throws(() => new CqlCompiler({ Host: 'string', host: 'number' }), TypeError);
  assert.throws(() => new CqlCompiler(new Map([['a', 'string'], ['A', 'string']])), TypeError);
  const mapping = { userAgent: 'string' };
  const compiler = new CqlCompiler(mapping);
  mapping.userAgent = 'number'; // later changes to the caller's object do not leak in
  assert.deepEqual(compiler.convert('useragent = "x"', 'opensearch').query, { term: { userAgent: { value: 'x' } } });
  assert.equal(compiler.convert('UserAgent = "x"', 'clickhouse').query.sql, '(`userAgent` = {p0:String})');
  assert.deepEqual([...compiler.fields], [['useragent', 'string']]);
});

test('parse returns the AST and every error, without throwing', () => {
  const compiler = new CqlCompiler(FIELDS);
  const ok = compiler.parse('(status >= 400) AND (NOT src : "10.0.0.0/8")');
  assert.equal(ok.ok, true);
  assert.equal(ok.ast.type, 'and');
  assert.deepEqual(ok.errors, []);

  // syntax error: no AST, one error with a suggestion
  const bad = compiler.parse('host_name = john');
  assert.deepEqual([bad.ok, bad.ast, bad.errors.map((e) => e.code)], [false, null, ['unquoted_string']]);
  assert.equal(bad.errors[0].suggestion, 'host_name = "john"');

  // field and value errors: the AST is kept, every error is listed
  const wrong = compiler.parse('(status = "404") AND (nope = 1) AND (@timestamp EXISTS)');
  assert.equal(wrong.ok, false);
  assert.equal(wrong.ast.type, 'and');
  assert.deepEqual(wrong.errors.map((e) => e.code), ['value_type', 'unknown_field', 'unsupported_field_type']);

  // same result as the functional API
  for (const q of ['host_name : "a*"', 'status = (1 OR 2)', '"x"', '']) {
    const a = compiler.parse(q);
    const b = check(q, FIELDS);
    assert.deepEqual([a.ok, a.ast, a.errors], [b.ok, b.tree, b.errors], q);
  }
  assert.throws(() => compiler.parse(5), TypeError);
});

test('convert to OpenSearch', () => {
  const compiler = new CqlCompiler(FIELDS);
  const r = compiler.convert('host_name : "web*"', 'opensearch');
  assert.deepEqual(r, { ok: true, query: { wildcard: { host_name: { value: 'web*' } } }, errors: [] });
  const q = '(status >= 400) AND (src = "1.1.1.1")';
  const fieldMap = (f) => ({ name: 'entries.' + f.name, nested: 'entries' });
  assert.deepEqual(compiler.convert(q, 'opensearch', { fieldMap }).query, toOpenSearch(parse(q), FIELDS, { fieldMap }));
  assert.equal(compiler.convert(q, 'opensearch', { fieldMap }).query.bool.filter[0].nested.path, 'entries');
  const bad = compiler.convert('status = "404"', 'opensearch');
  assert.deepEqual([bad.ok, bad.query, bad.errors.map((e) => e.code)], [false, null, ['value_type']]);
  assert.deepEqual(compiler.convert('status =', 'opensearch').errors.map((e) => e.code), ['missing_value']);
});

test('convert to ClickHouse', () => {
  const compiler = new CqlCompiler(FIELDS);
  assert.deepEqual(compiler.convert('host_name : "web*"', 'clickhouse'),
    { ok: true, query: { sql: '(`host_name` LIKE {p0:String})', params: { p0: 'web%' } }, errors: [] });
  assert.deepEqual(compiler.convert('host_name = "a"', 'clickhouse', { paramPrefix: 'q' }).query,
    { sql: '(`host_name` = {q0:String})', params: { q0: 'a' } });
  assert.equal(compiler.convert('host_name = "a"', 'opensearch', null).ok, true);
  assert.equal(compiler.convert('host_name = "a"', 'clickhouse', null).ok, true);
  const bad = compiler.convert('(NOT src = "x")', 'clickhouse');
  assert.deepEqual([bad.ok, bad.query, bad.errors.map((e) => e.code)], [false, null, ['invalid_ip']]);
});

test('convert refuses an unknown target', () => {
  assert.throws(() => new CqlCompiler(FIELDS).convert('status = 1', 'mysql'), TypeError);
});

test('convert refuses an unknown option or a bad fieldMap, even when the CQL is invalid', () => {
  const compiler = new CqlCompiler(FIELDS);
  for (const cql of ['status = 1', 'status = "x"', 'status =']) {
    assert.throws(() => compiler.convert(cql, 'clickhouse', { alert: true }), /Unknown option "alert" for convert to clickhouse/, cql);
    assert.throws(() => compiler.convert(cql, 'opensearch', { alert: true }), /Unknown option "alert" for convert to opensearch/, cql);
    assert.throws(() => compiler.convert(cql, 'opensearch', { paramPrefix: 'q' }), /Unknown option "paramPrefix"/, cql);
    assert.throws(() => compiler.convert(cql, 'opensearch', { fieldMap: 'x' }), /fieldMap must be a function/, cql);
    assert.throws(() => compiler.convert(cql, 'clickhouse', { fieldMap: {} }), /fieldMap must be a function/, cql);
  }
  assert.equal(compiler.convert('status = 1', 'opensearch', { alert: undefined, fieldMap: null }).ok, true);
  assert.throws(() => compiler.convert('status = 1', 'opensearch', () => 1), { message: 'options must be an object, not a function' });
});

test('convert reads options as the converters do: an inherited fieldMap or paramPrefix counts', () => {
  class Options {
    fieldMap(f) { return { name: 'log_' + f.name }; }
  }
  class ChOptions {
    get paramPrefix() { return 'q'; }
    fieldMap(f) { return { column: 'log_' + f.name }; }
  }
  const compiler = new CqlCompiler(FIELDS);
  assert.deepEqual(compiler.convert('status = 1', 'opensearch', new Options()).query, { term: { log_status: { value: 1 } } });
  assert.deepEqual(compiler.convert('status = 1', 'opensearch', new Options()).query, toOpenSearch(parse('status = 1'), FIELDS, new Options()));
  assert.deepEqual(compiler.convert('status = 1', 'clickhouse', new ChOptions()).query, { sql: '(`log_status` = {q0:Int64})', params: { q0: 1 } });
});

test('convert: fieldMap sees the types set with setRawFields and its column types', () => {
  const compiler = new CqlCompiler({ Status: 'number' });
  compiler.setRawFields({ 'raw.Port': 'number' });
  const seen = [];
  const fieldMap = (f) => { seen.push(f); return { column: f.raw ? 'extra_' + f.name.slice(4) : f.name, columnType: f.raw ? 'String' : null }; };
  assert.deepEqual(compiler.convert('(status = 1) AND (raw.Port > 2) AND (raw.x = 3)', 'clickhouse', { fieldMap, paramPrefix: 'q' }).query, {
    sql: '((`Status` = {q0:Int64}) AND (toFloat64OrNull(`extra_Port`) > {q1:Float64}) AND (toFloat64OrNull(`extra_x`) = {q2:Float64}))',
    params: { q0: 1, q1: 2, q2: 3 },
  });
  assert.deepEqual(seen, [
    { field: 'status', name: 'Status', raw: false, type: 'number' },
    { field: 'raw.Port', name: 'raw.Port', raw: true, type: 'number' },
    { field: 'raw.x', name: 'raw.x', raw: true, type: null },
  ]);
  // A CqlError from the caller's own fieldMap is not turned into a query error.
  const { CqlError } = cql;
  const mine = new CqlError('mine', 1, 1, 'x');
  assert.throws(() => compiler.convert('status = 1', 'clickhouse', { fieldMap: () => { throw mine; } }), (e) => e === mine);
  // A pair the column cannot hold is a TypeError from convert too.
  assert.throws(() => compiler.convert('status = 1', 'clickhouse', { fieldMap: (f) => ({ column: f.name, columnType: 'IPv6' }) }), TypeError);
});

test('field lists: Map from another realm, Map-like objects', () => {
  const vm = require('node:vm');
  const foreign = vm.runInNewContext('new Map([["Host", "string"]])');
  assert.equal(foreign instanceof Map, false);
  assert.deepEqual(new CqlCompiler(foreign).convert('host = "x"', 'opensearch').query, { term: { Host: { value: 'x' } } });
  const inner = new Map([['host', 'string']]);
  const mapLike = { get: (k) => inner.get(k), has: (k) => inner.has(k), entries: () => inner.entries(), keys: () => inner.keys(),
    values: () => inner.values(), forEach: (f) => inner.forEach(f), size: 1, [Symbol.iterator]: () => inner.entries() };
  assert.equal(new CqlCompiler(mapLike).parse('host = "x"').ok, true);
});

test('a bad paramPrefix is a TypeError even when the CQL is invalid', () => {
  const compiler = new CqlCompiler(FIELDS);
  assert.throws(() => compiler.convert('host_name = john', 'clickhouse', { paramPrefix: '1' }), TypeError);
  assert.throws(() => compiler.convert('host_name = "a"', 'clickhouse', { paramPrefix: '1' }), TypeError);
});

test('only the first 10 errors carry a suggestion, so huge queries stay fast', () => {
  const compiler = new CqlCompiler({ status: 'number' });
  const q = `status = (${Array(25000).fill('"1"').join(',')})`; // ~100 KB, 25k errors
  const t = Date.now();
  const r = compiler.parse(q);
  const ms = Date.now() - t;
  assert.equal(r.errors.length, 25000);
  assert.equal(r.errors.filter((e) => 'suggestion' in e).length, 10);
  assert.deepEqual(r.errors.slice(0, 10).map((e) => 'suggestion' in e), Array(10).fill(true));
  assert.ok(ms < 3000, `took ${ms} ms`);
});

test('changing compiler.fields has no effect on parse or convert', () => {
  const compiler = new CqlCompiler({ host_name: 'string' });
  compiler.fields.set('zzz', 'string');
  assert.equal(compiler.parse('zzz = "a"').ok, false);
  assert.equal(compiler.convert('zzz = "a"', 'opensearch').ok, false);
  assert.equal(compiler.parse('host_name = "a"').ok, true);
});

test('allowRaw: false allows only the listed fields, in parse, convert, check and the converters', () => {
  const F = { host_name: 'string', src: 'ip' };
  const strict = new CqlCompiler(F, { allowRaw: false });
  assert.equal(strict.allowRaw, false);
  assert.equal(new CqlCompiler(F).allowRaw, true);
  assert.equal(new CqlCompiler(F, { allowRaw: true }).allowRaw, true);

  const codes = (r) => r.errors.map((e) => e.code);
  assert.deepEqual(codes(strict.parse('raw.x = 1')), ['raw_not_allowed']);
  assert.deepEqual(codes(strict.parse('(host_name = "a") AND (NOT RAW.y EXISTS)')), ['raw_not_allowed']);
  assert.equal(strict.parse('status = 1').errors[0].message, '不認得的欄位 status');
  assert.match(new CqlCompiler(F).parse('status = 1').errors[0].message, /raw\./);
  for (const target of ['opensearch', 'clickhouse']) {
    const r = strict.convert('raw.x = 1', target);
    assert.equal(r.ok, false);
    assert.deepEqual(codes(r), ['raw_not_allowed']);
    assert.equal(new CqlCompiler(F).convert('raw.x = 1', target).ok, true);
  }
  assert.deepEqual(strict.convert('host_name = "a"', 'opensearch').query, { term: { host_name: { value: 'a' } } });

  assert.deepEqual(codes(cql.check('raw.x = 1', F, { allowRaw: false })), ['raw_not_allowed']);
  assert.equal(cql.check('raw.x = 1', F).ok, true);
  assert.throws(() => cql.toOpenSearch(cql.parse('raw.x = 1'), F, { allowRaw: false }), (e) => e.code === 'raw_not_allowed');
  assert.throws(() => cql.toClickHouse(cql.parse('raw.x = 1'), F, { allowRaw: false }), (e) => e.code === 'raw_not_allowed');
});

test('allowRaw must be a boolean, and is set on the compiler, not per convert call', () => {
  const F = { host_name: 'string' };
  for (const bad of ['false', 0, 1, null, 'true']) {
    assert.throws(() => new CqlCompiler(F, { allowRaw: bad }), TypeError, String(bad));
    assert.throws(() => cql.check('a = 1', F, { allowRaw: bad }), TypeError, String(bad));
  }
  assert.throws(() => new CqlCompiler(F).convert('host_name = "a"', 'opensearch', { allowRaw: false }), /set when creating/);
});

test('allowRaw cannot be switched on afterwards or by a bad options argument', () => {
  'use strict';
  const strict = new CqlCompiler({ x: 'string' }, { allowRaw: false });
  assert.throws(() => { strict.allowRaw = true; }, TypeError);
  assert.equal(strict.allowRaw, false);
  assert.equal(strict.parse('raw.x = 1').ok, false);
  for (const bad of [false, 0, 'no']) {
    assert.throws(() => new CqlCompiler({ x: 'string' }, bad), TypeError);
    assert.throws(() => cql.check('raw.x = 1', { x: 'string' }, bad), TypeError);
    assert.throws(() => cql.suggest('raw.', 4, { x: 'string' }, bad), TypeError);
    assert.throws(() => strict.convert('x = "a"', 'opensearch', bad), /options must be an object/);
  }
  assert.throws(() => strict.convert('x = "a"', 'opensearch', { allowRaw: true }), /creating the CqlCompiler/);
  assert.equal(strict.convert('x = "a"', 'opensearch', { allowRaw: undefined }).ok, true);
});
