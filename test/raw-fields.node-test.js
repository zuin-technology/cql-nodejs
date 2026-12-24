'use strict';

// rawFields / CqlCompiler#setRawFields: types for raw. fields.

const test = require('node:test');
const assert = require('node:assert/strict');
const cql = require('..');
const { CqlCompiler, check, parse, validate, fieldResolver, suggest } = cql;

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
    { 'raw.-a': 'ip' },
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
  assert.equal(check('raw.x = "a"', F, { allowRaw: false, rawFields: { 'raw.x': 'string' } }).ok, true);
});

test('raw. names in the field list still give no type', () => {
  const c = new CqlCompiler({ 'raw.x': 'ip' });
  assert.equal(c.parse('raw.x : "a*"').ok, true);
  assert.equal(suggest('raw.x ', 6, { 'raw.x': 'ip' }).field.type, 'raw');
});

test('validate and check take rawFields as an option', () => {
  const rawFields = { 'raw.src': 'ip' };
  const tree = parse('raw.src : "a*"');
  assert.deepEqual(validate(tree, F).length, 0);
  assert.deepEqual(validate(tree, F, { rawFields }).map((e) => e.code), ['invalid_cidr']);
  assert.equal(check('raw.src : "a*"', F, { rawFields }).ok, false);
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

test('validate and fieldResolver take rawFields as a plain object, prefix in any case', () => {
  const rawFields = { 'RAW.port': 'number', 'raw.src': 'ip' };
  assert.deepEqual(validate(parse('(raw.port > 1) AND (raw.src = "::1")'), F, { rawFields }), []);
  assert.deepEqual(validate(parse('raw.port > "::1"'), F, { rawFields }).map((e) => e.code), ['value_type']);
  const field = fieldResolver(F, { rawFields });
  assert.deepEqual([field('raw.port').type, field('raw.src').type, field('raw.other').type], ['number', 'ip', null]);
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

test('the README setRawFields example', () => {
  const compiler = new CqlCompiler({ host_name: 'string' });
  compiler.setRawFields({ 'raw.original_src': 'ip' });
  assert.deepEqual(codes(compiler.parse('raw.original_src : "abc*"')), ['invalid_cidr']);
  compiler.setRawFields({ 'raw.port': 'number' });
  assert.equal(compiler.parse('raw.original_src : "abc*"').ok, true);
});

test('a raw. name part may start with a digit, other fields may not', () => {
  for (const q of ['raw.2fa_enabled = true', 'raw.a.2fa : "x"', 'RAW.2fa EXISTS']) {
    assert.doesNotThrow(() => cql.parse(q), q);
  }
  assert.throws(() => cql.parse('host.2fa = 1'), { code: 'unexpected_char' });
  const s = cql.suggest('raw.2fa', 7, { status: 'number' });
  assert.ok(s.options.some((o) => o.value === 'raw.2fa' && o.code === 'raw_field'));
  assert.equal(cql.highlight('raw.2fa = 1')[0].kind, 'field');
});

test('isRawFieldName and RAW_NAME match what setRawFields accepts, and RAW. prefix normalizes to lowercase', () => {
  const { isRawFieldName, RAW_NAME, format, stringify } = cql;
  assert.ok(RAW_NAME instanceof RegExp);
  for (const ok of ['raw.port', 'RAW.port', 'Raw.Original_Src', 'raw.2fa_enabled', 'raw.a.b', 'raw.@ts', 'raw._x']) {
    assert.equal(isRawFieldName(ok), true, ok);
    assert.equal(RAW_NAME.test(ok), true, ok);
  }
  for (const bad of ['port', 'raw.', 'raw', 'rawx.a', 'raw.a-b', 'raw.a.', 'raw..a', 'raw.a b', 'raw.中文', '', null, undefined, 123, {}]) {
    assert.equal(isRawFieldName(bad), false, String(bad));
  }
  // Prefix RAW. is normalized to lowercase raw. by setRawFields, parse, stringify, and format (rest keeps case).
  const compiler = new CqlCompiler(F);
  compiler.setRawFields({ 'RAW.Original_Src': 'ip' });
  assert.deepEqual([...compiler.rawFields], [['raw.Original_Src', 'ip']]);
  assert.equal(stringify(parse('RAW.Original_Src = "1.1.1.1"')), 'raw.Original_Src = "1.1.1.1"');
  assert.equal(format(parse('RAW.Original_Src = "1.1.1.1"')), 'raw.Original_Src = "1.1.1.1"');
});
