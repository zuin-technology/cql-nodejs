'use strict';

// rawFields / CqlCompiler#setRawFields: types for raw. fields.

const test = require('node:test');
const assert = require('node:assert/strict');
const cql = require('..');
const { CqlCompiler, check, parse, validate, toOpenSearch, toClickHouse, suggest } = cql;

const F = { host_name: 'string' };
const codes = (r) => r.errors.map((e) => e.code);

test('a raw field with a type is checked as a field of that type', () => {
  const c = new CqlCompiler(F);
  c.setRawFields({ 'raw.original_src': 'ip' });
  assert.equal(c.parse('raw.original_src = "1.1.1.1"').ok, true);
  assert.equal(c.parse('raw.original_src : "10.0.0.0/8"').ok, true);
  assert.equal(c.parse('raw.original_src >= "10.0.0.5"').ok, true);
  assert.equal(c.parse('raw.original_src EXISTS').ok, true);
  assert.deepEqual(codes(c.parse('raw.original_src : "abc*"')), ['invalid_cidr']);
  assert.deepEqual(codes(c.parse('raw.original_src =~ "a.*"')), ['operator_not_allowed']);
  assert.deepEqual(codes(c.parse('raw.original_src = 5')), ['value_type']);
  const cidr = c.parse('raw.original_src = "10.0.0.0/8"').errors[0];
  assert.equal(cidr.code, 'cidr_requires_colon');
  assert.equal(cidr.suggestion, 'raw.original_src : "10.0.0.0/8"');

  // Without a type, the same queries are checked by the operator only.
  const untyped = new CqlCompiler(F);
  assert.equal(untyped.parse('raw.original_src : "abc*"').ok, true);
  assert.equal(untyped.parse('raw.original_src =~ "a.*"').ok, true);
  assert.equal(untyped.parse('raw.original_src = 5').ok, true);
});

test('each type uses its own rules and messages', () => {
  const c = new CqlCompiler(F);
  c.setRawFields({ 'raw.name': 'string', 'raw.port': 'number', 'raw.ok': 'boolean' });
  assert.equal(c.parse('raw.name : "10.0.0.0/8"').ok, true);
  assert.equal(c.parse('raw.name =~ "a.*"').ok, true);
  assert.deepEqual(codes(c.parse('raw.name > 5')), ['operator_not_allowed']);
  const str = c.parse('raw.name = 007').errors[0];
  assert.deepEqual([str.code, str.message, str.suggestion], ['value_type', '字串欄位的值要加雙引號', 'raw.name = "007"']);

  assert.equal(c.parse('raw.port = (80, 443)').ok, true);
  assert.equal(c.parse('raw.port < 1024').ok, true);
  assert.deepEqual(codes(c.parse('raw.port : "8*"')), ['operator_not_allowed']);
  const num = c.parse('raw.port = "80"').errors[0];
  assert.deepEqual([num.message, num.suggestion], ['數字欄位的值不能加引號', 'raw.port = 80']);
  assert.deepEqual(codes(c.parse('raw.port > "10.0.0.1"')), ['value_type']);

  assert.equal(c.parse('raw.ok = false').ok, true);
  assert.deepEqual(codes(c.parse('raw.ok = "true"')), ['value_type']);
  assert.deepEqual(codes(c.parse('raw.ok > 1')), ['operator_not_allowed']);

  // An untyped raw field keeps the raw. message.
  assert.equal(c.parse('raw.other =~ 5').errors[0].message, 'Regex 要加雙引號');
});

test('time and date raw fields are refused in queries, as listed fields are', () => {
  const c = new CqlCompiler(F);
  c.setRawFields({ 'raw.ts': 'time', 'raw.day': 'date' });
  assert.deepEqual(codes(c.parse('raw.ts EXISTS')), ['unsupported_field_type']);
  assert.deepEqual(codes(c.parse('raw.day = "2026-01-01"')), ['unsupported_field_type']);
  assert.equal(suggest('raw.ts ', 7, F, { rawFields: { 'raw.ts': 'time' } }).hints[0].code, 'unsupported_field');
});

test('each setRawFields call replaces the whole list; nothing is kept from the one before', () => {
  const c = new CqlCompiler(F);
  c.setRawFields({ 'raw.a': 'ip' });
  assert.equal(c.parse('raw.a : "x*"').ok, false);
  c.setRawFields({ 'raw.b': 'number' });
  assert.deepEqual([...c.rawFields], [['raw.b', 'number']]);
  assert.equal(c.parse('raw.a : "x*"').ok, true, 'raw.a is untyped again');
  assert.equal(c.parse('raw.b = "1"').ok, false);
  c.setRawFields({ 'raw.b': 'string' });
  assert.equal(c.parse('raw.b = "1"').ok, true, 'the new type replaces the old one');
  for (const empty of [null, undefined, {}, new Map()]) {
    c.setRawFields({ 'raw.b': 'number' });
    c.setRawFields(empty);
    assert.deepEqual([...c.rawFields], [], String(empty));
    assert.equal(c.parse('raw.b = "1"').ok, true);
  }
});

test('a bad list throws a TypeError and keeps the list set before', () => {
  const c = new CqlCompiler(F);
  c.setRawFields({ 'raw.a': 'ip' });
  const bad = [
    { original_src: 'ip' },
    { 'raw.': 'ip' },
    { 'raw.1a': 'ip' },
    { 'rawx.a': 'ip' },
    { 'raw.a-b': 'ip' },
    { 'raw.a': 'keyword' },
    { 'raw.a': 'toString' },
    { 'raw.a': 'ip', 'RAW.a': 'ip' },
    'raw.a',
    5,
    true,
  ];
  for (const list of bad) {
    assert.throws(() => c.setRawFields(list), TypeError, JSON.stringify(list));
    assert.throws(() => check('host_name = "a"', F, { rawFields: list }), TypeError, JSON.stringify(list));
    assert.throws(() => suggest('', 0, F, { rawFields: list }), TypeError, JSON.stringify(list));
  }
  assert.deepEqual([...c.rawFields], [['raw.a', 'ip']]);
  // A bad list is a mistake in the code: it throws even when the CQL has a syntax error.
  assert.throws(() => check('(((', F, { rawFields: { x: 'ip' } }), TypeError);
});

test('only the raw. prefix is case-insensitive; the rest of the name is case-sensitive', () => {
  const c = new CqlCompiler(F);
  c.setRawFields(new Map([['RAW.Original_Src', 'ip'], ['raw.a.b', 'number'], ['raw.@ts', 'string']]));
  assert.deepEqual([...c.rawFields], [['raw.Original_Src', 'ip'], ['raw.a.b', 'number'], ['raw.@ts', 'string']]);
  assert.equal(c.parse('raw.Original_Src : "x*"').ok, false);
  assert.equal(c.parse('Raw.Original_Src : "x*"').ok, false);
  assert.equal(c.parse('raw.original_src : "x*"').ok, true, 'another field, untyped');
  assert.equal(c.parse('raw.a.b = "1"').ok, false);
  assert.equal(c.parse('raw.@ts = 1').ok, false);
  // Two names that differ after the prefix are two fields.
  assert.doesNotThrow(() => c.setRawFields({ 'raw.x': 'ip', 'raw.X': 'number' }));
});

test('rawFields is a copy; changing it or the given object has no effect', () => {
  const c = new CqlCompiler(F);
  const list = { 'raw.a': 'ip' };
  c.setRawFields(list);
  list['raw.a'] = 'string';
  c.rawFields.set('raw.a', 'string');
  assert.equal(c.parse('raw.a : "x*"').ok, false);
});

test('raw fields with a type may be used when allowRaw is false; other raw fields may not', () => {
  const strict = new CqlCompiler(F, { allowRaw: false });
  strict.setRawFields({ 'raw.x': 'string' });
  assert.equal(strict.parse('raw.x = "a"').ok, true);
  assert.deepEqual(codes(strict.parse('raw.y = "a"')), ['raw_not_allowed']);
  assert.equal(strict.convert('raw.x = "a"', 'clickhouse').ok, true);
  assert.equal(check('raw.x = "a"', F, { allowRaw: false, rawFields: { 'raw.x': 'string' } }).ok, true);
});

test('raw. names in the field list still give no type', () => {
  const c = new CqlCompiler({ 'raw.x': 'ip' });
  assert.equal(c.parse('raw.x : "a*"').ok, true);
  assert.equal(suggest('raw.x ', 6, { 'raw.x': 'ip' }).field.type, 'raw');
});

test('rawFields is set on the compiler, not per convert call', () => {
  const c = new CqlCompiler(F);
  assert.throws(() => c.convert('host_name = "a"', 'opensearch', { rawFields: {} }), /setRawFields/);
  assert.throws(() => c.convert('host_name = "a"', 'clickhouse', { rawFields: null }), /setRawFields/);
  assert.equal(c.convert('host_name = "a"', 'clickhouse', { rawFields: undefined }).ok, true);
});

test('validate, check and the converters take rawFields as an option', () => {
  const rawFields = { 'raw.src': 'ip' };
  const tree = parse('raw.src : "a*"');
  assert.deepEqual(validate(tree, F).length, 0);
  assert.deepEqual(validate(tree, F, { rawFields }).map((e) => e.code), ['invalid_cidr']);
  assert.equal(check('raw.src : "a*"', F, { rawFields }).ok, false);
  assert.throws(() => toOpenSearch(tree, F, { rawFields }), (e) => e.code === 'invalid_cidr');
  assert.throws(() => toClickHouse(tree, F, { rawFields }), (e) => e.code === 'invalid_cidr');
});

test('ClickHouse reads a typed raw field\'s String column as its type', () => {
  const c = new CqlCompiler(F);
  c.setRawFields({ 'raw.src': 'ip', 'raw.port': 'number', 'raw.ok': 'boolean', 'raw.name': 'string' });
  const ch = (q) => c.convert(q, 'clickhouse').query;
  // String is the default for raw fields; saying so gives the same SQL.
  const fieldMap = (f) => (f.raw ? { column: f.name, columnType: 'String' } : { column: f.name });
  assert.deepEqual(c.convert('raw.port >= 1', 'clickhouse', { fieldMap }).query, ch('raw.port >= 1'));
  assert.deepEqual(ch('raw.src = ("1.1.1.1", "::1")'), {
    sql: '(toIPv6OrNull(`raw.src`) IN (toIPv6({p0:String}), toIPv6({p1:String})))',
    params: { p0: '1.1.1.1', p1: '::1' },
  });
  assert.deepEqual(ch('raw.src : "10.0.0.0/8"'), {
    sql: '(toIPv6OrNull(`raw.src`) BETWEEN toIPv6({p0:String}) AND toIPv6({p1:String}))',
    params: { p0: '10.0.0.0', p1: '10.255.255.255' },
  });
  assert.equal(ch('raw.src : "1.1.1.1"').sql, '(toIPv6OrNull(`raw.src`) = toIPv6({p0:String}))');
  assert.equal(ch('raw.src < "10.0.0.5"').sql, '(toIPv6OrNull(`raw.src`) < toIPv6({p0:String}))');
  assert.deepEqual(ch('raw.port = (80, 1.5)'), {
    sql: '(toFloat64OrNull(`raw.port`) IN ({p0:Float64}, {p1:Float64}))',
    params: { p0: 80, p1: 1.5 },
  });
  assert.deepEqual(ch('raw.port >= -1'), { sql: '(toFloat64OrNull(`raw.port`) >= {p0:Float64})', params: { p0: -1 } });
  assert.deepEqual(ch('raw.ok = (true, false)'), { sql: '(`raw.ok` IN ({p0:String}, {p1:String}))', params: { p0: 'true', p1: 'false' } });
  // A string raw field is text: an IP or CIDR value is not an address range.
  assert.deepEqual(ch('raw.name : "10.0.0.0/8"'), { sql: '(`raw.name` = {p0:String})', params: { p0: '10.0.0.0/8' } });
  assert.deepEqual(ch('raw.name : "a*"'), { sql: '(`raw.name` LIKE {p0:String})', params: { p0: 'a%' } });
  assert.deepEqual(ch('raw.name =~ "a.*"').sql, '(match(`raw.name`, {p0:String}))');
  // EXISTS and NOT keep the column itself.
  assert.equal(ch('(NOT raw.src EXISTS)').sql, '(NOT ifNull((`raw.src` IS NOT NULL), 0))');
  assert.equal(ch('(NOT raw.src = "1.1.1.1")').sql, '(NOT ifNull((toIPv6OrNull(`raw.src`) = toIPv6({p0:String})), 0))');
});

test('OpenSearch clauses do not change with the type', () => {
  const typed = new CqlCompiler(F);
  typed.setRawFields({ 'raw.src': 'ip', 'raw.port': 'number' });
  const untyped = new CqlCompiler(F);
  for (const q of ['raw.src : "10.0.0.0/8"', 'raw.src = "1.1.1.1"', 'raw.port >= 80', 'raw.port = (1, 2)', 'raw.src EXISTS']) {
    assert.deepEqual(typed.convert(q, 'opensearch').query, untyped.convert(q, 'opensearch').query, q);
  }
  const fieldMap = (f) => ({ name: 'entries.' + f.name, nested: 'entries' });
  assert.deepEqual(typed.convert('raw.src : "10.0.0.0/8"', 'opensearch', { fieldMap }).query,
    untyped.convert('raw.src : "10.0.0.0/8"', 'opensearch', { fieldMap }).query);
});

test('autocomplete offers typed raw fields with their type, operators and hints', () => {
  const c = new CqlCompiler({ host_name: 'string', '@timestamp': 'time' });
  c.setRawFields({ 'raw.port': 'number', 'raw.src': 'ip', 'raw.ts': 'time' });
  const values = (s) => s.options.map((o) => `${o.value}:${o.fieldType ?? ''}`);
  assert.deepEqual(values(c.suggest('', 0)), ['host_name:string', 'raw.port:number', 'raw.src:ip', 'raw.:']);
  assert.deepEqual(values(c.suggest('raw.p', 5)), ['raw.p:raw', 'raw.port:number']);
  // The typed field is not offered a second time as an untyped one.
  assert.deepEqual(values(c.suggest('raw.port', 8)), ['raw.port:number']);
  assert.deepEqual(values(c.suggest('RAW.port', 8)), ['raw.port:number']);
  const op = c.suggest('raw.src ', 8);
  assert.deepEqual(op.field, { name: 'raw.src', type: 'ip' });
  assert.deepEqual(op.options.map((o) => o.value), ['NOT', '=', ':', '>', '>=', '<', '<=', 'EXISTS']);
  assert.equal(op.options.find((o) => o.value === ':').code, 'op_cidr');
  assert.equal(c.suggest('raw.port = ', 11).hints[0].code, 'value_number');
  assert.equal(c.suggest('raw.src = ', 10).hints[0].code, 'value_ip');
  assert.equal(c.suggest('raw.other = ', 12).hints[0].code, 'value_raw_equal');
  // A comma after a value opens the next one quoted on an ip field, as on a listed one; untyped = does not know.
  assert.deepEqual(c.typeChar('raw.src = "1.1.1.1"', 19, ','), { text: 'raw.src = ("1.1.1.1", "")', caret: 23 });
  assert.deepEqual(c.typeChar('raw.x = "a"', 11, ','), { text: 'raw.x = ("a", )', caret: 14 });
  const picked = c.applySuggestion('raw.po', 6, c.suggest('raw.po', 6).options.find((o) => o.fieldType === 'number'));
  assert.deepEqual(picked, { text: 'raw.port ', caret: 9 });
});

test('autocomplete with allowRaw false offers only the typed raw fields', () => {
  const strict = new CqlCompiler(F, { allowRaw: false });
  assert.deepEqual(strict.suggest('raw.', 4).hints.map((h) => h.code), ['raw_not_allowed']);
  strict.setRawFields({ 'raw.x': 'string' });
  const s = strict.suggest('raw.', 4);
  assert.deepEqual(s.options.map((o) => o.value), ['raw.x']);
  assert.deepEqual(s.hints, []);
  assert.deepEqual(strict.suggest('raw.x ', 6).field, { name: 'raw.x', type: 'string' });
  assert.equal(strict.suggest('raw.y ', 6).hints[0].code, 'raw_not_allowed');
  assert.deepEqual(strict.suggest('raw.y', 5).hints.map((h) => h.code), ['raw_not_allowed']);
});

test('rawFields is not a constructor option', () => {
  assert.throws(() => new CqlCompiler(F, { rawFields: { 'raw.src': 'ip' } }), /setRawFields/);
  assert.throws(() => new CqlCompiler(F, { allowRaw: false, rawFields: null }), /setRawFields/);
  assert.doesNotThrow(() => new CqlCompiler(F, { rawFields: undefined }));
});

test('an array or a function is not a rawFields list', () => {
  const c = new CqlCompiler(F);
  assert.throws(() => c.setRawFields([]), /not an array/);
  assert.throws(() => c.setRawFields([['raw.a', 'ip']]), /not an array/);
  assert.throws(() => c.setRawFields(() => 1), TypeError);
});

test('the converters take rawFields as a plain object, prefix in any case', () => {
  const rawFields = { 'RAW.port': 'number', 'raw.src': 'ip' };
  assert.deepEqual(toClickHouse(parse('(raw.port > 1) AND (raw.src = "::1")'), F, { rawFields, paramPrefix: 'q' }), {
    sql: '((toFloat64OrNull(`raw.port`) > {q0:Float64}) AND (toIPv6OrNull(`raw.src`) = toIPv6({q1:String})))',
    params: { q0: 1, q1: '::1' },
  });
  assert.deepEqual(toOpenSearch(parse('raw.port > 1'), F, { rawFields }), { range: { 'raw.port': { gt: 1 } } });
});

test('autocomplete: raw names that differ only in case are two fields; the exact one comes first', () => {
  const rawFields = { 'raw.X': 'ip', 'raw.x': 'number' };
  const values = (s) => s.options.map((o) => `${o.value}:${o.fieldType}`);
  assert.deepEqual(values(suggest('raw.x', 5, F, { rawFields })), ['raw.x:number', 'raw.X:ip']);
  assert.deepEqual(values(suggest('raw.X', 5, F, { rawFields })), ['raw.X:ip', 'raw.x:number']);
  assert.deepEqual(values(suggest('raw.x', 5, F, { rawFields, allowRaw: false })), ['raw.x:number', 'raw.X:ip']);
  assert.equal(suggest('raw.X ', 6, F, { rawFields }).field.type, 'ip');
  assert.equal(suggest('raw.x ', 6, F, { rawFields }).field.type, 'number');
});

test('autocomplete inserts values as the type wants on a typed raw field', () => {
  const c = new CqlCompiler(F);
  c.setRawFields({ 'raw.src': 'ip', 'raw.port': 'number' });
  const pick = (text, value) => c.applySuggestion(text, text.length, c.suggest(text, text.length).options.find((o) => o.value === value));
  assert.deepEqual(pick('raw.src ', ':'), { text: 'raw.src : ""', caret: 11 });
  assert.deepEqual(pick('raw.port ', '>='), { text: 'raw.port >= ', caret: 12 });
  assert.deepEqual(c.finishValue('raw.src = "1.1.1.1', 18), { text: 'raw.src = "1.1.1.1" ', caret: 20 });
});

test('autocomplete hints with allowRaw false', () => {
  const strict = new CqlCompiler(F, { allowRaw: false });
  strict.setRawFields({ 'raw.t': 'time' });
  assert.deepEqual(strict.suggest('raw.t', 5).hints.map((h) => h.code), ['unsupported_field']);
  assert.deepEqual(strict.suggest('raw.u', 5).hints.map((h) => h.code), ['raw_not_allowed']);
  // A listed field whose name merely contains raw. does not hide the hint.
  assert.deepEqual(suggest('raw.', 4, { 'my.raw.x': 'string' }, { allowRaw: false }).hints.map((h) => h.code), ['raw_not_allowed']);
});

test('autocomplete with allowRaw false: no unsupported_field hint while a typed field is offered', () => {
  const rawFields = { 'raw.t': 'time', 'raw.tx': 'string' };
  const s = suggest('raw.t', 5, {}, { allowRaw: false, rawFields });
  assert.deepEqual(s.options.map((o) => o.value), ['raw.tx']);
  assert.deepEqual(s.hints, []);
  assert.deepEqual(suggest('raw.t', 5, {}, { allowRaw: true, rawFields }).hints, []);
});

test('the README fieldMap examples', () => {
  const logs = new CqlCompiler({ 'doc.subject': 'string', src: 'ip', status: 'number' });
  const nestedFields = (f) =>
    f.field.startsWith('doc.') ? { name: f.name.slice(4) } : { name: 'entries.' + f.name, nested: 'entries' };
  assert.deepEqual(logs.convert('(doc.subject = "x") AND (src = "1.1.1.1")', 'opensearch', { fieldMap: nestedFields }).query, {
    bool: { filter: [{ term: { subject: { value: 'x' } } },
      { nested: { path: 'entries', query: { bool: { filter: [{ term: { 'entries.src': { value: '1.1.1.1' } } }] } } } }] },
  });
  const textStatus = (f) => (f.field === 'status' ? { column: f.name, columnType: 'String' } : { column: f.name });
  assert.deepEqual(logs.convert('status >= 400', 'clickhouse', { fieldMap: textStatus }).query,
    { sql: '(toFloat64OrNull(`status`) >= {p0:Float64})', params: { p0: 400 } });
});

test('the README setRawFields example', () => {
  const compiler = new CqlCompiler({ host_name: 'string' });
  compiler.setRawFields({ 'raw.original_src': 'ip' });
  assert.deepEqual(codes(compiler.parse('raw.original_src : "abc*"')), ['invalid_cidr']);
  compiler.setRawFields({ 'raw.port': 'number' });
  assert.equal(compiler.parse('raw.original_src : "abc*"').ok, true);
});
