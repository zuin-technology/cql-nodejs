'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parse, toOpenSearch, CqlError } = require('..');

const FIELDS = {
  host_name: 'string',
  uri_path: 'string',
  status: 'number',
  bytes_in: 'number',
  src: 'ip',
  is_blocked: 'boolean',
  'alert.alert_subject': 'string',
};

const os = (cql, options) => toOpenSearch(parse(cql), FIELDS, options);

test('= on each field type is an exact term', () => {
  assert.deepEqual(os('host_name = "Brian"'), { term: { host_name: { value: 'Brian' } } });
  assert.deepEqual(os('status = 404'), { term: { status: { value: 404 } } });
  assert.deepEqual(os('src = "192.168.1.65"'), { term: { src: { value: '192.168.1.65' } } });
  assert.deepEqual(os('is_blocked = false'), { term: { is_blocked: { value: false } } });
  assert.deepEqual(os('host_name = ""'), { term: { host_name: { value: '' } } });
});

test('decoded string values are sent, not the escaped text', () => {
  assert.deepEqual(os('uri_path = "C:\\\\Windows"'), { term: { uri_path: { value: 'C:\\Windows' } } });
  assert.deepEqual(os('host_name = "say \\"hi\\""'), { term: { host_name: { value: 'say "hi"' } } });
  // with = both * and \* are a plain star, ? is always a plain character
  assert.deepEqual(os('uri_path = "a\\*b?"'), { term: { uri_path: { value: 'a*b?' } } });
  assert.deepEqual(os('host_name = "brian*"'), { term: { host_name: { value: 'brian*' } } });
});

test('several values with = become terms', () => {
  assert.deepEqual(os('status = (401, 403, 404)'), { terms: { status: [401, 403, 404] } });
  assert.deepEqual(os('host_name = ("a", "b")'), { terms: { host_name: ['a', 'b'] } });
});

test(': on a string field with * is a case-sensitive wildcard', () => {
  assert.deepEqual(os('host_name : "brian*"'), { wildcard: { host_name: { value: 'brian*' } } });
  // \* is a literal star, ? is literal in CQL and must be escaped for Lucene
  assert.deepEqual(os('host_name : "brian\\**"'), { wildcard: { host_name: { value: 'brian\\**' } } });
  assert.deepEqual(os('uri_path : "*?id=*"'), { wildcard: { uri_path: { value: '*\\?id=*' } } });
  assert.deepEqual(os('uri_path : "C:\\\\*"'), { wildcard: { uri_path: { value: 'C:\\\\*' } } });
});

test(': on a string field without * is an exact term of the decoded text', () => {
  assert.deepEqual(os('host_name : "brian\\*"'), { term: { host_name: { value: 'brian*' } } });
  assert.deepEqual(os('uri_path : "C:\\\\x?"'), { term: { uri_path: { value: 'C:\\x?' } } });
  assert.deepEqual(os('host_name : ("a", "b\\*")'), { terms: { host_name: ['a', 'b*'] } });
});

test(': with several values and a wildcard is a bool.should', () => {
  assert.deepEqual(os('host_name : ("brian*", "wayne")'), {
    bool: {
      should: [{ wildcard: { host_name: { value: 'brian*' } } }, { term: { host_name: { value: 'wayne' } } }],
      minimum_should_match: 1,
    },
  });
});

test('raw.x: the clause follows the operator and value', () => {
  assert.deepEqual(os('raw.x = "a*"'), { term: { raw_x: { value: 'a*' } } });
  assert.deepEqual(os('raw.x = 5'), { term: { raw_x: { value: 5 } } });
  assert.deepEqual(os('raw.x = ("a", 5)'), { terms: { raw_x: ['a', 5] } });
  assert.deepEqual(os('raw.x : "a*"'), { wildcard: { raw_x: { value: 'a*' } } });
  assert.deepEqual(os('raw.x >= "10.0.0.1"'), { range: { raw_x: { gte: '10.0.0.1' } } });
  assert.deepEqual(os('raw.x : "10.0.0.0/8"'), { term: { raw_x: { value: '10.0.0.0/8' } } });
});

test(': on an ip field is a term, which accepts a CIDR', () => {
  assert.deepEqual(os('src : "10.0.0.0/8"'), { term: { src: { value: '10.0.0.0/8' } } });
  assert.deepEqual(os('src : "2001:db8::/32"'), { term: { src: { value: '2001:db8::/32' } } });
  assert.deepEqual(os('src : ("10.0.0.0/8", "1.1.1.1")'), { terms: { src: ['10.0.0.0/8', '1.1.1.1'] } });
});

test('=~ is a regexp with the optional operators turned off', () => {
  assert.deepEqual(os('uri_path =~ ".*\\.php.*"'), { regexp: { uri_path: { value: '.*\\.php.*', flags: 'NONE' } } });
});

test('comparisons become range on numbers and ips', () => {
  assert.deepEqual(os('status > 499'), { range: { status: { gt: 499 } } });
  assert.deepEqual(os('status >= 500'), { range: { status: { gte: 500 } } });
  assert.deepEqual(os('bytes_in < -5'), { range: { bytes_in: { lt: -5 } } });
  assert.deepEqual(os('src <= "10.0.0.20"'), { range: { src: { lte: '10.0.0.20' } } });
});

test('exists and logic', () => {
  assert.deepEqual(os('(NOT src EXISTS)'), { bool: { must_not: [{ exists: { field: 'src' } }] } });
  assert.deepEqual(os('(NOT ((status = 1) OR (status = 2)))'), {
    bool: { must_not: [{ bool: { should: [{ term: { status: { value: 1 } } }, { term: { status: { value: 2 } } }], minimum_should_match: 1 } }] },
  });
  assert.deepEqual(os('((status = 401) OR (status = 403)) AND (NOT host_name = "a")'), {
    bool: {
      filter: [
        { bool: { should: [{ term: { status: { value: 401 } } }, { term: { status: { value: 403 } } }], minimum_should_match: 1 } },
        { bool: { must_not: [{ term: { host_name: { value: 'a' } } }] } },
      ],
    },
  });
});

test('raw.x is the raw_x field and keeps its case', () => {
  assert.deepEqual(os('raw.Remote_Addr = "1.2.3.4"'), { term: { raw_Remote_Addr: { value: '1.2.3.4' } } });
  assert.deepEqual(os('raw.remote_addr EXISTS'), { exists: { field: 'raw_remote_addr' } });
});

test('alert mode: alert.x is a root field, other fields are nested under matches_values', () => {
  const nested = (clause) => ({ nested: { path: 'matches_values', query: { bool: { filter: [clause] } } } });
  assert.deepEqual(os('alert.alert_subject = "brute force"', { alert: true }), { term: { alert_subject: { value: 'brute force' } } });
  assert.deepEqual(os('src : "10.0.0.0/8"', { alert: true }), nested({ term: { 'matches_values.src': { value: '10.0.0.0/8' } } }));
  assert.deepEqual(os('(NOT status = 404)', { alert: true }),
    { bool: { must_not: [nested({ term: { 'matches_values.status': { value: 404 } } })] } });
  assert.deepEqual(os('raw.foo EXISTS', { alert: true }), nested({ exists: { field: 'matches_values.raw_foo' } }));
  assert.deepEqual(os('host_name : "a*"', { alert: true }), nested({ wildcard: { 'matches_values.host_name': { value: 'a*' } } }));
});

test('without alert mode, alert.x keeps its name', () => {
  assert.deepEqual(os('alert.alert_subject = "a"'), { term: { 'alert.alert_subject': { value: 'a' } } });
});

test('an invalid tree is refused, not converted', () => {
  assert.throws(() => os('status = "404"'), (e) => e instanceof CqlError && e.code === 'value_type');
  assert.throws(() => os('no_such = "x"'), (e) => e instanceof CqlError && e.code === 'unknown_field');
});

test('the output does not share arrays with the tree', () => {
  const tree = parse('status = (1, 2)');
  const q = toOpenSearch(tree, FIELDS);
  q.terms.status.push(3);
  assert.deepEqual(tree.values, [1, 2]);
});

test('fields are named as the field list spells them', () => {
  const fields = new Map([['userAgent', 'string'], ['alert.Subject', 'string']]);
  assert.deepEqual(toOpenSearch(parse('USERAGENT = "x"'), fields), { term: { userAgent: { value: 'x' } } });
  assert.deepEqual(toOpenSearch(parse('useragent EXISTS'), fields, { alert: true }),
    { nested: { path: 'matches_values', query: { bool: { filter: [{ exists: { field: 'matches_values.userAgent' } }] } } } });
  assert.deepEqual(toOpenSearch(parse('alert.subject = "x"'), fields, { alert: true }), { term: { Subject: { value: 'x' } } });
});

test('alert mode recognises the alert. prefix however the field list cases it', () => {
  const fields = { 'Alert.Subject': 'string', Host: 'string' };
  assert.deepEqual(toOpenSearch(parse('alert.subject = "x"'), fields, { alert: true }), { term: { Subject: { value: 'x' } } });
  assert.deepEqual(toOpenSearch(parse('host = "x"'), fields, { alert: true }),
    { nested: { path: 'matches_values', query: { bool: { filter: [{ term: { 'matches_values.Host': { value: 'x' } } }] } } } });
  assert.deepEqual(toOpenSearch(parse('alert.subject = "x"'), fields, null), { term: { 'Alert.Subject': { value: 'x' } } });
});
