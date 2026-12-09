'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parse, toClickHouse, CqlError } = require('..');
const { cidrRange } = require('../lib/cjs/clickhouse');

const FIELDS = { host_name: 'string', uri_path: 'string', status: 'number', score: 'number', src: 'ip', is_blocked: 'boolean', 'doc.subject': 'string' };
const ch = (q) => toClickHouse(parse(q), FIELDS);

test('= is equality; several values are IN; values are always parameters', () => {
  assert.deepEqual(ch('host_name = "john*"'), { sql: '(`host_name` = {p0:String})', params: { p0: 'john*' } });
  assert.deepEqual(ch('status = (401, 403)'), { sql: '(`status` IN ({p0:Int64}, {p1:Int64}))', params: { p0: 401, p1: 403 } });
  assert.deepEqual(ch('score = 1.5'), { sql: '(`score` = {p0:Float64})', params: { p0: 1.5 } });
  assert.deepEqual(ch('is_blocked = false'), { sql: '(`is_blocked` = {p0:Bool})', params: { p0: false } });
  assert.deepEqual(ch('uri_path = "C:\\\\x \' OR 1=1 --"'), { sql: '(`uri_path` = {p0:String})', params: { p0: "C:\\x ' OR 1=1 --" } });
});

test(': on a string is LIKE with a wildcard (LIKE characters escaped), otherwise equality', () => {
  assert.deepEqual(ch('host_name : "web*"'), { sql: '(`host_name` LIKE {p0:String})', params: { p0: 'web%' } });
  assert.deepEqual(ch('host_name : "50%_\\\\*"'), { sql: '(`host_name` LIKE {p0:String})', params: { p0: '50\\%\\_\\\\%' } });
  assert.deepEqual(ch('host_name : "a\\*"'), { sql: '(`host_name` = {p0:String})', params: { p0: 'a*' } });
  assert.deepEqual(ch('host_name : "a\\\\*"'), { sql: '(`host_name` LIKE {p0:String})', params: { p0: 'a\\\\%' } });
  assert.deepEqual(ch('host_name : ("a*", "b")'), {
    sql: '((`host_name` LIKE {p0:String}) OR (`host_name` = {p1:String}))', params: { p0: 'a%', p1: 'b' },
  });
});

test('ip fields go through toIPv6; a CIDR is a BETWEEN range', () => {
  assert.deepEqual(ch('src = "1.2.3.4"'), { sql: '(`src` = toIPv6({p0:String}))', params: { p0: '1.2.3.4' } });
  assert.deepEqual(ch('src : "1.2.3.4"'), { sql: '(`src` = toIPv6({p0:String}))', params: { p0: '1.2.3.4' } });
  assert.deepEqual(ch('src : "10.1.2.3/16"'), {
    sql: '(`src` BETWEEN toIPv6({p0:String}) AND toIPv6({p1:String}))', params: { p0: '10.1.0.0', p1: '10.1.255.255' },
  });
  assert.deepEqual(ch('src < "10.0.0.1"'), { sql: '(`src` < toIPv6({p0:String}))', params: { p0: '10.0.0.1' } });
});

test('cidrRange covers IPv4 and IPv6 edges', () => {
  assert.deepEqual(cidrRange('0.0.0.0/0'), ['0.0.0.0', '255.255.255.255']);
  assert.deepEqual(cidrRange('1.2.3.4/32'), ['1.2.3.4', '1.2.3.4']);
  assert.deepEqual(cidrRange('10.20.30.40/13'), ['10.16.0.0', '10.23.255.255']);
  assert.deepEqual(cidrRange('2001:db8::/32'), ['2001:db8:0:0:0:0:0:0', '2001:db8:ffff:ffff:ffff:ffff:ffff:ffff']);
  assert.deepEqual(cidrRange('::/0'), ['0:0:0:0:0:0:0:0', 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff']);
  assert.deepEqual(cidrRange('::ffff:10.0.0.0/104'), ['0:0:0:0:0:ffff:a00:0', '0:0:0:0:0:ffff:aff:ffff']);
  assert.deepEqual(cidrRange('fe80::1:2/127'), ['fe80:0:0:0:0:0:1:2', 'fe80:0:0:0:0:0:1:3']);
  assert.equal(cidrRange('1.2.3.4'), null);
  assert.equal(cidrRange('x/8'), null);
});

test('=~ is match() anchored to the whole value', () => {
  assert.deepEqual(ch('host_name =~ "web[0-9]+"'), { sql: '(match(`host_name`, {p0:String}))', params: { p0: '(?s)^(?:web[0-9]+)$' } });
  assert.deepEqual(ch('host_name =~ ("a|b", "c")'), {
    sql: '((match(`host_name`, {p0:String})) OR (match(`host_name`, {p1:String})))',
    params: { p0: '(?s)^(?:a|b)$', p1: '(?s)^(?:c)$' },
  });
});

test('untyped raw. fields are String columns named as written: numbers and IPs are converted for comparisons', () => {
  assert.deepEqual(ch('raw.Port > 1024'), { sql: '(toFloat64OrNull(`raw.Port`) > {p0:Float64})', params: { p0: 1024 } });
  assert.deepEqual(ch('raw.ip >= "10.0.0.1"'), { sql: '(toIPv6OrNull(`raw.ip`) >= toIPv6({p0:String}))', params: { p0: '10.0.0.1' } });
  assert.deepEqual(ch('raw.ip : "10.0.0.0/8"').sql, '(toIPv6OrNull(`raw.ip`) BETWEEN toIPv6({p0:String}) AND toIPv6({p1:String}))');
  assert.deepEqual(ch('raw.path : "/api/*"'), { sql: '(`raw.path` LIKE {p0:String})', params: { p0: '/api/%' } });
  assert.deepEqual(ch('raw.path : "/api"'), { sql: '(`raw.path` = {p0:String})', params: { p0: '/api' } });
  assert.deepEqual(ch('raw.x = ("a", 5, true)'), {
    sql: '((`raw.x` IN ({p0:String}, {p1:String})) OR (toFloat64OrNull(`raw.x`) = {p2:Float64}))',
    params: { p0: 'a', p1: 'true', p2: 5 },
  });
  assert.deepEqual(ch('raw.x =~ "a.*"').params, { p0: '(?s)^(?:a.*)$' });
});

test('exists, logic and quoted column names', () => {
  assert.deepEqual(ch('((status = 1) OR (status = 2)) AND (NOT host_name EXISTS)'), {
    sql: '(((`status` = {p0:Int64}) OR (`status` = {p1:Int64})) AND (NOT ifNull((`host_name` IS NOT NULL), 0)))', params: { p0: 1, p1: 2 },
  });
  assert.equal(ch('doc.subject = "x"').sql, '(`doc.subject` = {p0:String})');
});

test('the SQL is always parenthesized, so it can be joined with the caller\'s own conditions', () => {
  // Without the outer parentheses, `tenant = X AND <sql>` would read as `(tenant = X AND a) OR b`.
  assert.equal(ch('(status = 1) OR (status = 2)').sql, '((`status` = {p0:Int64}) OR (`status` = {p1:Int64}))');
  assert.equal(ch('host_name : ("a*", "b")').sql, '((`host_name` LIKE {p0:String}) OR (`host_name` = {p1:String}))');
  assert.equal(ch('host_name =~ ("a", "b")').sql, '((match(`host_name`, {p0:String})) OR (match(`host_name`, {p1:String})))');
});

test('NOT treats NULL as no match, so NOT keeps the row (as OpenSearch must_not does)', () => {
  // Nullable column: host_name NULL → `host_name = 'a'` is NULL → ifNull gives 0 → NOT gives 1.
  assert.equal(ch('(NOT host_name = "a")').sql, '(NOT ifNull((`host_name` = {p0:String}), 0))');
  // raw value that is not a number: toFloat64OrNull is NULL, so `0 OR NULL` is NULL.
  assert.equal(ch('(NOT raw.x = ("a", 5))').sql,
    '(NOT ifNull(((`raw.x` = {p0:String}) OR (toFloat64OrNull(`raw.x`) = {p1:Float64})), 0))');
  assert.equal(ch('(NOT (NOT status = 1))').sql, '(NOT ifNull((NOT ifNull((`status` = {p0:Int64}), 0)), 0))');
});

test('paramPrefix renames the parameters; a bad prefix is a TypeError', () => {
  assert.deepEqual(toClickHouse(parse('status = (1, 2)'), FIELDS, { paramPrefix: 'cql_' }),
    { sql: '(`status` IN ({cql_0:Int64}, {cql_1:Int64}))', params: { cql_0: 1, cql_1: 2 } });
  for (const paramPrefix of ['', '1p', 'p-', 'p}', 'p:String', 5]) {
    assert.throws(() => toClickHouse(parse('status = 1'), FIELDS, { paramPrefix }), TypeError, String(paramPrefix));
  }
});

test('hand-built empty AND / OR: AND of nothing matches every row, OR of nothing none', () => {
  assert.deepEqual(toClickHouse({ type: 'and', items: [], start: 1, end: 1 }, FIELDS), { sql: '(1)', params: {} });
  assert.deepEqual(toClickHouse({ type: 'or', items: [], start: 1, end: 1 }, FIELDS), { sql: '(0)', params: {} });
});

test('an invalid tree is refused', () => {
  assert.throws(() => ch('status = "404"'), (e) => e instanceof CqlError && e.code === 'value_type');
});

test('cidrRange accepts only what isCidr accepts', () => {
  for (const bad of ['10.0.0.0/', '::/', '10.1.2.3/0x10', '10.0.0.0/ 8', '10.0.0.0/08', '10.0.0.0/8 ', '1.2.3.4/33', '1.2.3.4/8/8']) {
    assert.equal(cidrRange(bad), null, bad);
  }
});

test('raw. with : only treats a well-formed CIDR as an address range', () => {
  assert.deepEqual(ch('raw.x : "::/"'), { sql: '(`raw.x` = {p0:String})', params: { p0: '::/' } });
  assert.deepEqual(ch('raw.x : "10.0.0.0/"'), { sql: '(`raw.x` = {p0:String})', params: { p0: '10.0.0.0/' } });
  assert.deepEqual(ch('raw.x : "10.1.2.3/0x10"').sql, '(`raw.x` = {p0:String})');
});

test('columns are named as the field list spells them', () => {
  const fields = { userAgent: 'string', SrcIP: 'ip' };
  assert.deepEqual(toClickHouse(parse('(USERAGENT = "x") AND (srcip : "10.0.0.0/8") AND (useragent EXISTS)'), fields).sql,
    '((`userAgent` = {p0:String}) AND (`SrcIP` BETWEEN toIPv6({p1:String}) AND toIPv6({p2:String})) AND (`userAgent` IS NOT NULL))');
  assert.equal(toClickHouse(parse('raw.UserAgent = "x"'), fields).sql, '(`raw.UserAgent` = {p0:String})');
});

test('by default a raw. field is a String column, typed or not; fieldMap can give the column its type', () => {
  const rawFields = { 'raw.port': 'number', 'raw.src': 'ip', 'raw.ok': 'boolean', 'raw.name': 'string' };
  const q = (cql, fieldMap) => toClickHouse(parse(cql), FIELDS, { rawFields, fieldMap });
  // The same column: giving raw.port a type does not change what the column is assumed to be.
  assert.deepEqual(q('raw.port > 1024'), toClickHouse(parse('raw.port > 1024'), FIELDS));
  assert.deepEqual(q('raw.port > 1024'), { sql: '(toFloat64OrNull(`raw.port`) > {p0:Float64})', params: { p0: 1024 } });
  assert.deepEqual(q('raw.port = (80, 1.5)'), { sql: '(toFloat64OrNull(`raw.port`) IN ({p0:Float64}, {p1:Float64}))', params: { p0: 80, p1: 1.5 } });
  assert.equal(q('raw.src : "10.0.0.0/8"').sql, '(toIPv6OrNull(`raw.src`) BETWEEN toIPv6({p0:String}) AND toIPv6({p1:String}))');
  assert.deepEqual(q('raw.ok = true'), { sql: '(`raw.ok` = {p0:String})', params: { p0: 'true' } });
  assert.deepEqual(q('raw.name : "10.0.0.0/8"'), { sql: '(`raw.name` = {p0:String})', params: { p0: '10.0.0.0/8' } });
  // A table whose raw columns have the types themselves says so in fieldMap.
  const own = { number: 'numeric', ip: 'IPv6', boolean: 'Bool', string: 'String' };
  const typed = (f) => ({ column: f.name, columnType: own[f.type] ?? null });
  assert.deepEqual(q('raw.port = (80, 1.5)', typed), { sql: '(`raw.port` IN ({p0:Int64}, {p1:Float64}))', params: { p0: 80, p1: 1.5 } });
  assert.equal(q('raw.src : "10.0.0.0/8"', typed).sql, '(`raw.src` BETWEEN toIPv6({p0:String}) AND toIPv6({p1:String}))');
  assert.deepEqual(q('raw.ok = true', typed), { sql: '(`raw.ok` = {p0:Bool})', params: { p0: true } });
  assert.deepEqual(q('raw.x = 1', typed), { sql: '(toFloat64OrNull(`raw.x`) = {p0:Float64})', params: { p0: 1 } });
});

// Rename the columns, and give some fields a column type of their own.
const textColumns = (types) => (f) => ({ column: 'c_' + f.name, columnType: types[f.field] });

test('fieldMap: a String column holding a number field is read through toFloat64OrNull', () => {
  const q = (cql) => toClickHouse(parse(cql), FIELDS, { fieldMap: textColumns({ status: 'String' }) });
  assert.deepEqual(q('status = (401, 1.5)'), { sql: '(toFloat64OrNull(`c_status`) IN ({p0:Float64}, {p1:Float64}))', params: { p0: 401, p1: 1.5 } });
  assert.deepEqual(q('status >= -1'), { sql: '(toFloat64OrNull(`c_status`) >= {p0:Float64})', params: { p0: -1 } });
  assert.equal(q('(NOT status EXISTS)').sql, '(NOT ifNull((`c_status` IS NOT NULL), 0))');
});

test('fieldMap: a String column holding an ip field is read through toIPv6OrNull', () => {
  const q = (cql) => toClickHouse(parse(cql), FIELDS, { fieldMap: textColumns({ src: 'String' }) });
  assert.deepEqual(q('src = ("1.1.1.1", "::1")'), {
    sql: '(toIPv6OrNull(`c_src`) IN (toIPv6({p0:String}), toIPv6({p1:String})))', params: { p0: '1.1.1.1', p1: '::1' },
  });
  assert.equal(q('src : "10.0.0.0/8"').sql, '(toIPv6OrNull(`c_src`) BETWEEN toIPv6({p0:String}) AND toIPv6({p1:String}))');
  assert.equal(q('src : "1.1.1.1"').sql, '(toIPv6OrNull(`c_src`) = toIPv6({p0:String}))');
  assert.equal(q('src < "10.0.0.5"').sql, '(toIPv6OrNull(`c_src`) < toIPv6({p0:String}))');
  assert.equal(q('src EXISTS').sql, '(`c_src` IS NOT NULL)');
});

test('fieldMap: a String column holding a boolean field is compared as the text true or false', () => {
  const q = (cql) => toClickHouse(parse(cql), FIELDS, { fieldMap: textColumns({ is_blocked: 'String' }) });
  assert.deepEqual(q('is_blocked = (true, false)'), { sql: '(`c_is_blocked` IN ({p0:String}, {p1:String}))', params: { p0: 'true', p1: 'false' } });
});

test('fieldMap: a column type equal to the default gives the default SQL', () => {
  const queries = ['host_name : ("a*", "b")', 'host_name =~ "a.*"', 'status = (1, 2.5)', 'status > 1', 'is_blocked = true',
    'src : "10.0.0.0/8"', 'src >= "1.1.1.1"', 'raw.x = ("a", 5)', 'raw.x : "10.0.0.0/8"', 'raw.x > 5', 'raw.x < "1.1.1.1"', '(NOT src EXISTS)'];
  const natural = { host_name: 'String', status: 'numeric', is_blocked: 'Bool', src: 'IPv6', 'raw.x': 'String' };
  for (const q of queries) {
    const plain = toClickHouse(parse(q), FIELDS);
    assert.deepEqual(toClickHouse(parse(q), FIELDS, { fieldMap: (f) => ({ column: f.name, columnType: natural[f.field] }) }), plain, q);
    assert.deepEqual(toClickHouse(parse(q), FIELDS, { fieldMap: (f) => ({ column: f.name, columnType: null }) }), plain, q);
    assert.deepEqual(toClickHouse(parse(q), FIELDS, { fieldMap: (f) => ({ column: f.name, nested: null }) }), plain, q);
  }
});

test('fieldMap: the column is one quoted identifier', () => {
  const q = toClickHouse(parse('(host_name = "a") AND (status EXISTS)'), FIELDS, { fieldMap: (f) => ({ column: 'a.`b\\' + f.name }) });
  assert.equal(q.sql, '((`a.\\`b\\\\host_name` = {p0:String}) AND (`a.\\`b\\\\status` IS NOT NULL))');
});

test('fieldMap: any other (CQL type, column type) pair is a TypeError for a listed field, raw_column_type for a raw one; EXISTS works', () => {
  const cases = {
    'host_name = "a"': ['numeric', 'Bool', 'IPv6'],
    'status = 1': ['Bool', 'IPv6'],
    'is_blocked = true': ['numeric', 'IPv6'],
    'src = "1.1.1.1"': ['numeric', 'Bool'],
    'raw.x = "a"': ['numeric', 'Bool', 'IPv6'],
  };
  let n = 0;
  for (const [cql, types] of Object.entries(cases)) {
    for (const columnType of types) {
      const fieldMap = (f) => ({ column: f.name, columnType });
      const field = cql.split(' ')[0];
      if (field.startsWith('raw.')) {
        assert.throws(() => toClickHouse(parse(cql), FIELDS, { fieldMap }),
          (e) => e instanceof CqlError && e.code === 'raw_column_type' && e.start === 1 && e.end === 5, `${cql} ${columnType}`);
      } else {
        assert.throws(() => toClickHouse(parse(cql), FIELDS, { fieldMap }), /^TypeError: Cannot read an? [a-z]+ field from an? \w+ column \(/, `${cql} ${columnType}`);
      }
      // EXISTS only asks whether there is a value, so any column will do.
      assert.equal(toClickHouse(parse(`(NOT ${field} EXISTS)`), FIELDS, { fieldMap }).sql, `(NOT ifNull((\`${field}\` IS NOT NULL), 0))`);
      n++;
    }
  }
  assert.equal(n, 12); // 5 kinds of field × 4 column types, less the 8 pairs that work
});

test('a raw field typed in the query that its column cannot hold is a query error, not a TypeError', () => {
  const { CqlCompiler } = require('..');
  // A table whose raw.port column is numeric, where the query's author picks the raw types.
  const fieldMap = (f) => (f.field === 'raw.port' ? { column: 'port', columnType: 'numeric' } : { column: f.name });
  const c = new CqlCompiler({ host_name: 'string' });
  const codes = (q) => c.convert(q, 'clickhouse', { fieldMap }).errors.map((e) => [e.code, e.start, e.end]);
  assert.deepEqual(codes('(host_name = "a") AND (raw.port > 1)'), [['raw_column_type', 24, 31]]);
  assert.match(c.convert('raw.port > 1', 'clickhouse', { fieldMap }).errors[0].message, /要先指定 raw\.port 的型別/);
  assert.deepEqual(c.convert('raw.port EXISTS', 'clickhouse', { fieldMap }).query, { sql: '(`port` IS NOT NULL)', params: {} });
  c.setRawFields({ 'raw.port': 'ip' });
  assert.deepEqual(codes('raw.port = "1.1.1.1"'), [['raw_column_type', 1, 8]]);
  assert.match(c.convert('raw.port = "1.1.1.1"', 'clickhouse', { fieldMap }).errors[0].message, /不能當成IP查詢/);
  c.setRawFields({ 'raw.port': 'number' });
  assert.deepEqual(c.convert('raw.port > 1', 'clickhouse', { fieldMap }), { ok: true, query: { sql: '(`port` > {p0:Int64})', params: { p0: 1 } }, errors: [] });
});

test('fieldMap is given a copy: changing it does not change the SQL', () => {
  const fieldMap = (f) => { const type = f.type; f.type = 'string'; f.name = 'x'; return { column: 'c_' + type, columnType: 'String' }; };
  assert.deepEqual(toClickHouse(parse('status > 1'), FIELDS, { fieldMap }), { sql: '(toFloat64OrNull(`c_number`) > {p0:Float64})', params: { p0: 1 } });
});

test('a bad fieldMap or a bad value from it is a TypeError', () => {
  for (const fieldMap of ['x', 5, {}]) {
    assert.throws(() => ch2('status = 1', { fieldMap }), /fieldMap must be a function/);
  }
  const bad = [undefined, null, 'status', {}, { column: '' }, { column: 5 }, { name: 'status' },
    { column: 'a', columnType: 'Int64' }, { column: 'a', columnType: 'string' }, { column: 'a', columnType: 5 }];
  for (const value of bad) {
    assert.throws(() => ch2('status = 1', { fieldMap: () => value }), TypeError, JSON.stringify(value));
    assert.throws(() => ch2('status EXISTS', { fieldMap: () => value }), TypeError, JSON.stringify(value));
  }
  assert.throws(() => ch2('status = 1', { fieldMap: () => ({ column: 'a', nested: 'entries' }) }), /no nested queries/);
  assert.throws(() => ch2('src = "1.1.1.1"', { fieldMap: (f) => ({ column: f.name, columnType: 'Bool' }) }),
    { message: 'Cannot read an ip field from a Bool column (src); see ClickHouseColumn.columnType' });
  assert.throws(() => ch2('status = 1', { fieldMap: () => () => 1 }), { message: 'fieldMap must return { column, columnType? } with a non-empty column; got a function for status' });
  assert.throws(() => ch2('status = 1', { fieldMap: async (f) => ({ column: f.name }) }), /got a Promise \(it must not be async\) for status/);
  assert.throws(() => ch2('status = 1', { paramPrefix: Promise.resolve('q') }), /^TypeError: paramPrefix .* got a Promise/);
});

test('an unknown option is a TypeError, even for an invalid tree', () => {
  assert.throws(() => ch2('status = 1', { alert: true }), /Unknown option "alert" for toClickHouse/);
  assert.throws(() => ch2('status = "x"', { alert: true }), TypeError);
  assert.throws(() => ch2('status = "x"', { fieldMap: 'x' }), TypeError);
  assert.throws(() => ch2('status = 1', 'p'), /options must be an object/);
  assert.deepEqual(ch2('status = 1', { alert: undefined, fieldMap: undefined }), { sql: '(`status` = {p0:Int64})', params: { p0: 1 } });
});

function ch2(cql, options) {
  return toClickHouse(parse(cql), FIELDS, options);
}

test('null options are the defaults', () => {
  const { validate } = require('..');
  assert.deepEqual(toClickHouse(parse('status = 1'), FIELDS, null), { sql: '(`status` = {p0:Int64})', params: { p0: 1 } });
  assert.deepEqual(validate(parse('status = 1'), FIELDS, null), []);
});
