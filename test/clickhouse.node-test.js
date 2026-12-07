'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parse, toClickHouse, CqlError } = require('..');
const { cidrRange } = require('../lib/cjs/clickhouse');

const FIELDS = { host_name: 'string', uri_path: 'string', status: 'number', score: 'number', src: 'ip', is_blocked: 'boolean', 'alert.subject': 'string' };
const ch = (q) => toClickHouse(parse(q), FIELDS);

test('= is equality; several values are IN; values are always parameters', () => {
  assert.deepEqual(ch('host_name = "brian*"'), { sql: '(`host_name` = {p0:String})', params: { p0: 'brian*' } });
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

test('raw. fields are String columns: numbers and IPs are converted for comparisons', () => {
  assert.deepEqual(ch('raw.Port > 1024'), { sql: '(toFloat64OrNull(`raw_Port`) > {p0:Float64})', params: { p0: 1024 } });
  assert.deepEqual(ch('raw.ip >= "10.0.0.1"'), { sql: '(toIPv6OrNull(`raw_ip`) >= toIPv6({p0:String}))', params: { p0: '10.0.0.1' } });
  assert.deepEqual(ch('raw.ip : "10.0.0.0/8"').sql, '(toIPv6OrNull(`raw_ip`) BETWEEN toIPv6({p0:String}) AND toIPv6({p1:String}))');
  assert.deepEqual(ch('raw.path : "/api/*"'), { sql: '(`raw_path` LIKE {p0:String})', params: { p0: '/api/%' } });
  assert.deepEqual(ch('raw.path : "/api"'), { sql: '(`raw_path` = {p0:String})', params: { p0: '/api' } });
  assert.deepEqual(ch('raw.x = ("a", 5, true)'), {
    sql: '((`raw_x` IN ({p0:String}, {p1:String})) OR (toFloat64OrNull(`raw_x`) = {p2:Float64}))',
    params: { p0: 'a', p1: 'true', p2: 5 },
  });
  assert.deepEqual(ch('raw.x =~ "a.*"').params, { p0: '(?s)^(?:a.*)$' });
});

test('exists, logic and quoted column names', () => {
  assert.deepEqual(ch('((status = 1) OR (status = 2)) AND (NOT host_name EXISTS)'), {
    sql: '(((`status` = {p0:Int64}) OR (`status` = {p1:Int64})) AND (NOT ifNull((`host_name` IS NOT NULL), 0)))', params: { p0: 1, p1: 2 },
  });
  assert.equal(ch('alert.subject = "x"').sql, '(`alert.subject` = {p0:String})');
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
    '(NOT ifNull(((`raw_x` = {p0:String}) OR (toFloat64OrNull(`raw_x`) = {p1:Float64})), 0))');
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
  assert.deepEqual(ch('raw.x : "::/"'), { sql: '(`raw_x` = {p0:String})', params: { p0: '::/' } });
  assert.deepEqual(ch('raw.x : "10.0.0.0/"'), { sql: '(`raw_x` = {p0:String})', params: { p0: '10.0.0.0/' } });
  assert.deepEqual(ch('raw.x : "10.1.2.3/0x10"').sql, '(`raw_x` = {p0:String})');
});

test('columns are named as the field list spells them', () => {
  const fields = { userAgent: 'string', SrcIP: 'ip' };
  assert.deepEqual(toClickHouse(parse('(USERAGENT = "x") AND (srcip : "10.0.0.0/8") AND (useragent EXISTS)'), fields).sql,
    '((`userAgent` = {p0:String}) AND (`SrcIP` BETWEEN toIPv6({p1:String}) AND toIPv6({p2:String})) AND (`userAgent` IS NOT NULL))');
  assert.equal(toClickHouse(parse('raw.UserAgent = "x"'), fields).sql, '(`raw_UserAgent` = {p0:String})');
});

test('null options are the defaults', () => {
  const { validate } = require('..');
  assert.deepEqual(toClickHouse(parse('status = 1'), FIELDS, null), { sql: '(`status` = {p0:Int64})', params: { p0: 1 } });
  assert.deepEqual(validate(parse('status = 1'), FIELDS, null), []);
});
