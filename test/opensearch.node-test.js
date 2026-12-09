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
  'doc.subject': 'string',
};

const os = (cql, options) => toOpenSearch(parse(cql), FIELDS, options);

// The README's example: doc.x is the root field x, every other field is inside the nested field entries.
const nestedFields = (f) => (f.field.startsWith('doc.') ? { name: f.name.slice(4) } : { name: 'entries.' + f.name, nested: 'entries' });
const nested = (clause) => ({ nested: { path: 'entries', query: { bool: { filter: [clause] } } } });

test('= on each field type is an exact term', () => {
  assert.deepEqual(os('host_name = "John"'), { term: { host_name: { value: 'John' } } });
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
  assert.deepEqual(os('host_name = "john*"'), { term: { host_name: { value: 'john*' } } });
});

test('several values with = become terms', () => {
  assert.deepEqual(os('status = (401, 403, 404)'), { terms: { status: [401, 403, 404] } });
  assert.deepEqual(os('host_name = ("a", "b")'), { terms: { host_name: ['a', 'b'] } });
});

test(': on a string field with * is a case-sensitive wildcard', () => {
  assert.deepEqual(os('host_name : "john*"'), { wildcard: { host_name: { value: 'john*' } } });
  // \* is a literal star, ? is literal in CQL and must be escaped for Lucene
  assert.deepEqual(os('host_name : "john\\**"'), { wildcard: { host_name: { value: 'john\\**' } } });
  assert.deepEqual(os('uri_path : "*?id=*"'), { wildcard: { uri_path: { value: '*\\?id=*' } } });
  assert.deepEqual(os('uri_path : "C:\\\\*"'), { wildcard: { uri_path: { value: 'C:\\\\*' } } });
});

test(': on a string field without * is an exact term of the decoded text', () => {
  assert.deepEqual(os('host_name : "john\\*"'), { term: { host_name: { value: 'john*' } } });
  assert.deepEqual(os('uri_path : "C:\\\\x?"'), { term: { uri_path: { value: 'C:\\x?' } } });
  assert.deepEqual(os('host_name : ("a", "b\\*")'), { terms: { host_name: ['a', 'b*'] } });
});

test(': with several values and a wildcard is a bool.should', () => {
  assert.deepEqual(os('host_name : ("john*", "jane")'), {
    bool: {
      should: [{ wildcard: { host_name: { value: 'john*' } } }, { term: { host_name: { value: 'jane' } } }],
      minimum_should_match: 1,
    },
  });
});

test('raw.x: the clause follows the operator and value', () => {
  assert.deepEqual(os('raw.x = "a*"'), { term: { 'raw.x': { value: 'a*' } } });
  assert.deepEqual(os('raw.x = 5'), { term: { 'raw.x': { value: 5 } } });
  assert.deepEqual(os('raw.x = ("a", 5)'), { terms: { 'raw.x': ['a', 5] } });
  assert.deepEqual(os('raw.x : "a*"'), { wildcard: { 'raw.x': { value: 'a*' } } });
  assert.deepEqual(os('raw.x >= "10.0.0.1"'), { range: { 'raw.x': { gte: '10.0.0.1' } } });
  assert.deepEqual(os('raw.x : "10.0.0.0/8"'), { term: { 'raw.x': { value: '10.0.0.0/8' } } });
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

test('by default a raw. field is queried by its CQL name, which keeps its case', () => {
  assert.deepEqual(os('raw.Remote_Addr = "1.2.3.4"'), { term: { 'raw.Remote_Addr': { value: '1.2.3.4' } } });
  assert.deepEqual(os('RAW.remote_addr EXISTS'), { exists: { field: 'raw.remote_addr' } });
});

test('fieldMap: a field with a nested path is queried inside a nested query', () => {
  assert.deepEqual(os('doc.subject = "brute force"', { fieldMap: nestedFields }), { term: { subject: { value: 'brute force' } } });
  assert.deepEqual(os('src : "10.0.0.0/8"', { fieldMap: nestedFields }), nested({ term: { 'entries.src': { value: '10.0.0.0/8' } } }));
  assert.deepEqual(os('(NOT status = 404)', { fieldMap: nestedFields }),
    { bool: { must_not: [nested({ term: { 'entries.status': { value: 404 } } })] } });
  assert.deepEqual(os('raw.foo EXISTS', { fieldMap: nestedFields }), nested({ exists: { field: 'entries.raw.foo' } }));
  assert.deepEqual(os('host_name : "a*"', { fieldMap: nestedFields }), nested({ wildcard: { 'entries.host_name': { value: 'a*' } } }));
  assert.deepEqual(os('host_name : ("a*", "b")', { fieldMap: nestedFields }), nested({
    bool: { should: [{ wildcard: { 'entries.host_name': { value: 'a*' } } }, { term: { 'entries.host_name': { value: 'b' } } }], minimum_should_match: 1 },
  }));
  // Each condition gets its own nested query, so two conditions may match different entries.
  assert.deepEqual(os('(src = "1.1.1.1") AND (status = 1) AND (doc.subject = "x")', { fieldMap: nestedFields }), {
    bool: {
      filter: [
        nested({ term: { 'entries.src': { value: '1.1.1.1' } } }),
        nested({ term: { 'entries.status': { value: 1 } } }),
        { term: { subject: { value: 'x' } } },
      ],
    },
  });
});

test('without a fieldMap, doc.x keeps its name', () => {
  assert.deepEqual(os('doc.subject = "a"'), { term: { 'doc.subject': { value: 'a' } } });
});

test('fieldMap renames fields; a null or missing nested is no nested query', () => {
  assert.deepEqual(os('(status > 1) AND (src EXISTS)', { fieldMap: (f) => ({ name: 'log_' + f.name }) }),
    { bool: { filter: [{ range: { log_status: { gt: 1 } } }, { exists: { field: 'log_src' } }] } });
  assert.deepEqual(os('status = 1', { fieldMap: (f) => ({ name: f.name, nested: null }) }), { term: { status: { value: 1 } } });
  assert.deepEqual(os('status = 1', { fieldMap: (f) => ({ name: f.name, nested: undefined }) }), { term: { status: { value: 1 } } });
  assert.deepEqual(os('status = 1', { fieldMap: null }), { term: { status: { value: 1 } } });
});

test('fieldMap is given the field\'s CQL name, list spelling, raw flag and type, once per condition', () => {
  const seen = [];
  const fieldMap = (f) => { seen.push(f); return { name: f.name }; };
  const fields = { userAgent: 'string', Status: 'number', SRC: 'ip', ok: 'boolean' };
  toOpenSearch(parse('(USERAGENT = "x") AND (status = 1) AND (src EXISTS) AND (ok = true) AND (raw.Port > 1) AND (raw.x = 1) AND (status = 2)'),
    fields, { fieldMap, rawFields: { 'raw.Port': 'number' } });
  assert.deepEqual(seen, [
    { field: 'useragent', name: 'userAgent', raw: false, type: 'string' },
    { field: 'status', name: 'Status', raw: false, type: 'number' },
    { field: 'src', name: 'SRC', raw: false, type: 'ip' },
    { field: 'ok', name: 'ok', raw: false, type: 'boolean' },
    { field: 'raw.Port', name: 'raw.Port', raw: true, type: 'number' },
    { field: 'raw.x', name: 'raw.x', raw: true, type: null },
    { field: 'status', name: 'Status', raw: false, type: 'number' },
  ]);
});

test('a bad fieldMap or a bad value from it is a TypeError', () => {
  for (const fieldMap of ['x', 5, true, {}, []]) {
    assert.throws(() => os('status = 1', { fieldMap }), /fieldMap must be a function/, String(fieldMap));
  }
  const bad = [undefined, null, 'status', 5, {}, [], { name: '' }, { name: 5 }, { field: 'status' }, { column: 'status' },
    { name: 'a', nested: '' }, { name: 'a', nested: 5 }, { name: 'a', nested: true }, { name: 'a', nested: {} },
    { name: 'status', nested: 'entries' }, { name: 'entries', nested: 'entries' }, { name: 'entriesx.status', nested: 'entries' }];
  for (const value of bad) {
    assert.throws(() => os('status = 1', { fieldMap: () => value }), TypeError, JSON.stringify(value));
    assert.throws(() => os('status EXISTS', { fieldMap: () => value }), TypeError, JSON.stringify(value));
  }
  // An error thrown by fieldMap itself comes out as it is.
  const oops = new RangeError('oops');
  assert.throws(() => os('status = 1', { fieldMap: () => { throw oops; } }), (e) => e === oops);
});

test('an unknown option is a TypeError, even for an invalid tree', () => {
  assert.throws(() => os('status = 1', { alert: true }), /Unknown option "alert" for toOpenSearch/);
  assert.throws(() => os('status = 1', { paramPrefix: 'q' }), /Unknown option "paramPrefix"/);
  assert.throws(() => os('status = 1', { fieldmap: nestedFields }), /Unknown option "fieldmap"/);
  assert.throws(() => os('status = "x"', { alert: true }), TypeError);
  assert.throws(() => os('status = "x"', { fieldMap: 5 }), TypeError);
  assert.throws(() => os('status = 1', 5), /options must be an object/);
  // An option set to undefined counts as left out.
  assert.deepEqual(os('status = 1', { alert: undefined }), { term: { status: { value: 1 } } });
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
  const fields = new Map([['userAgent', 'string'], ['doc.Subject', 'string']]);
  assert.deepEqual(toOpenSearch(parse('USERAGENT = "x"'), fields), { term: { userAgent: { value: 'x' } } });
  assert.deepEqual(toOpenSearch(parse('useragent EXISTS'), fields, { fieldMap: nestedFields }), nested({ exists: { field: 'entries.userAgent' } }));
  assert.deepEqual(toOpenSearch(parse('doc.subject = "x"'), fields, { fieldMap: nestedFields }), { term: { Subject: { value: 'x' } } });
});

test('fieldMap can test the CQL name however the field list cases it', () => {
  const fields = { 'Doc.Subject': 'string', Host: 'string' };
  assert.deepEqual(toOpenSearch(parse('doc.subject = "x"'), fields, { fieldMap: nestedFields }), { term: { Subject: { value: 'x' } } });
  assert.deepEqual(toOpenSearch(parse('host = "x"'), fields, { fieldMap: nestedFields }), nested({ term: { 'entries.Host': { value: 'x' } } }));
  assert.deepEqual(toOpenSearch(parse('doc.subject = "x"'), fields, null), { term: { 'Doc.Subject': { value: 'x' } } });
});
