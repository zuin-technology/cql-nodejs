'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parse, validate, check, stringify, checkRegex, isIP, isCidr, quote } = require('..');

const FIELDS = {
  host_name: 'string',
  uri_path: 'string',
  status: 'number',
  bytes_in: 'number',
  src: 'ip',
  is_blocked: 'boolean',
  '@timestamp': 'time',
  'doc.subject': 'string',
};

function parseError(input) {
  try {
    parse(input);
  } catch (e) {
    return e;
  }
  assert.fail(`expected a parse error for ${input}`);
}

test('AND, OR, NOT and field names are case-insensitive', () => {
  const t = parse('(Host_Name = "a") and (not X_Forwarded_For EXISTS)');
  assert.equal(t.type, 'and');
  assert.equal(t.items[0].field, 'host_name');
  assert.equal(t.items[1].type, 'not');
  assert.equal(t.items[1].item.field, 'x_forwarded_for');
  assert.equal(parse('DOC.Subject = "x"').field, 'doc.subject');
  assert.equal(parse('RAW.Remote_Addr = "x"').field, 'raw.Remote_Addr');
});

test('values are case-sensitive and kept as written', () => {
  assert.deepEqual(parse('http_method = ("GET", "get")').values, ['GET', 'get']);
});

test('reserved words cannot be field names', () => {
  for (const q of ['true = "x"', 'TRUE = "x"', 'False EXISTS']) {
    assert.equal(parseError(q).code, 'reserved_word', q);
  }
  assert.equal(parseError('exists = "x"').code, 'unexpected_token');
  assert.equal(parseError('Exists = "x"').code, 'unexpected_token');
  assert.equal(parseError('AND (a EXISTS)').code, 'unexpected_token');
});

test('first error in reading order wins (lazy lexing)', () => {
  const e = parseError('host_name = john, x');
  assert.equal(e.code, 'unquoted_string');
  assert.equal(e.start, 13);
  assert.equal(e.end, 16);
});

test('unquoted IPs, paths and wildcards get a quoted suggestion', () => {
  const cases = [
    ['src = 192.168.1.65', 'src = "192.168.1.65"'],
    ['src = 10.0.0.0/8', 'src = "10.0.0.0/8"'],
    ['src = 2001:db8::1', 'src = "2001:db8::1"'],
    ['host_name = john*', 'host_name : "john*"'],
    ['host_name = 中文', 'host_name = "中文"'],
    ['(host_name = john)', '(host_name = "john")'],
  ];
  for (const [input, suggestion] of cases) {
    const e = parseError(input);
    assert.equal(e.code, 'unquoted_string', input);
    assert.equal(e.suggestion, suggestion, input);
  }
});

test('a lone word is a field missing its operator', () => {
  const e = parseError('mimikatz');
  assert.equal(e.code, 'missing_operator');
  assert.equal(e.start, 9);
});

test('TRUE suggests lowercase', () => {
  assert.equal(parseError('is_blocked = TRUE').suggestion, 'is_blocked = true');
});

test('positions count characters, not UTF-16 units', () => {
  const e = parseError('host_name = "😀" "x"');
  assert.equal(e.code, 'unexpected_token');
  assert.equal(e.start, 17);
  const t = parse('host_name = "😀"');
  assert.deepEqual(t.valueLocs, [{ start: 13, end: 15 }]);
});

test('node positions', () => {
  const t = parse('(status >= 400) AND (NOT src : "10.0.0.0/8")');
  assert.equal(t.start, 1);
  assert.equal(t.end, 44);
  const [a, n] = t.items;
  assert.deepEqual([a.start, a.end], [2, 14]);
  assert.deepEqual(a.fieldLoc, { start: 2, end: 7 });
  assert.deepEqual(a.opLoc, { start: 9, end: 10 });
  assert.deepEqual(a.valueLocs, [{ start: 12, end: 14 }]);
  assert.deepEqual([n.start, n.end], [22, 43]);
  assert.deepEqual([n.item.start, n.item.end], [26, 43]);
});

test('escapes depend on the operator', () => {
  // : keeps patterns escaped: \\ a literal backslash, \* a literal star, * a wildcard
  assert.equal(parse('x : "a\\\\b"').values[0], 'a\\\\b');
  assert.equal(parse('x : "a\\*b*"').values[0], 'a\\*b*');
  assert.equal(parse('x : "a\\"b*"').values[0], 'a"b*');
  // = and comparisons decode to the plain text; * and \* are both a plain star there
  assert.equal(parse('x = "a\\\\b"').values[0], 'a\\b');
  assert.equal(parse('x = "a\\*b*"').values[0], 'a*b*');
  assert.equal(parse('x > "a\\\\b"').values[0], 'a\\b');
  assert.equal(parse('x >= "a\\*b\\\\"').values[0], 'a*b\\');
  // =~ is kept as written, so the regex's own escapes work
  assert.equal(parse('x =~ "a\\"b\\.c"').values[0], 'a\\"b\\.c');
  // any other escape is an error with every other operator
  for (const op of ['=', ':', '>', '>=', '<', '<=']) {
    for (const esc of ['\\n', '\\.', '\\,', '\\?', '\\ ']) {
      assert.equal(parseError(`x ${op} "a${esc}"`).code, 'unknown_escape', `${op} ${esc}`);
    }
  }
  assert.equal(parseError('x = ("a", "b\\n")').code, 'unknown_escape');
});

test('unknown escape suggestions treat backslashes as literal', () => {
  assert.equal(parseError('uri_path = "\\\\server\\share"').suggestion, 'uri_path = "\\\\\\\\server\\\\share"');
  assert.equal(parseError('x : "C:\\dir\\*"').suggestion, 'x : "C:\\\\dir\\*"');
});

test('unterminated string mentions the escaped closing quote', () => {
  const e = parseError('uri_path = "C:\\Windows\\"');
  assert.match(e.message, /\\"/);
  assert.equal(parseError('x = "abc').code, 'unterminated_string');
});

test('grammar errors', () => {
  const cases = [
    ['', 'empty_query', 1],
    ['   ', 'empty_query', 4],
    ['(a EXISTS) AND', 'unexpected_end', 15],
    ['(a EXISTS) AND b EXISTS', 'unparenthesized', 16],
    ['NOT NOT (a EXISTS)', 'not_outside_paren', 1],
    ['NOT', 'not_outside_paren', 1],
    ['(a = "1"', 'missing_rparen', 9],
    ['(a EXISTS))', 'unexpected_token', 11],
    ['status = (401, 403', 'missing_rparen', 19],
    ['status = (401 403)', 'unexpected_token', 15],
    ['status = (401,)', 'missing_value', 15],
    ['status = ((401, 402))', 'missing_value', 11],
    ['status =', 'missing_value', 9],
    ['status = = 1', 'missing_value', 10],
    ['a != "1"', 'unexpected_char', 3],
    ['a = -', 'unexpected_char', 5],
    ['a = "x" OR (b EXISTS)', 'unparenthesized', 1],
    ['(a EXISTS) OR (b EXISTS) OR (c EXISTS) AND (d EXISTS)', 'mixed_and_or', 40],
    ['(a EXISTS) (b EXISTS)', 'unexpected_token', 12],
    ['a EXISTS = 1', 'unexpected_token', 10],
    ['host_name john', 'missing_operator', 11],
    ['1 = 1', 'missing_field', 1],
    ['"x" = 1', 'missing_field', 1],
    ['(a EXISTS) AND ("x")', 'missing_field', 17],
  ];
  for (const [input, code, start] of cases) {
    const e = parseError(input);
    assert.equal(e.code, code, `${input}: ${e.message}`);
    assert.equal(e.start, start, input);
  }
});

test('nesting', () => {
  const t = parse('(NOT (NOT ((a EXISTS))))');
  assert.equal(t.type, 'not');
  assert.equal(t.item.type, 'not');
  assert.equal(t.item.item.type, 'exists');
  const u = parse('(a EXISTS) AND (b EXISTS) AND (c EXISTS)');
  assert.equal(u.items.length, 3);
  const v = parse('((a EXISTS) OR (b EXISTS)) AND ((c EXISTS) OR (NOT d EXISTS))');
  assert.equal(v.items[1].items[1].type, 'not');
});

test('whitespace is optional and may include tabs/newlines', () => {
  assert.deepEqual(parse('(status>=400)AND(src:"10.0.0.0/8")').items.map((i) => i.op), ['>=', ':']);
  assert.equal(parse('status\n=\t404').values[0], 404);
});

test('numbers', () => {
  assert.equal(parse('x = 1.5').values[0], 1.5);
  assert.equal(parse('x = -0.25').values[0], -0.25);
  assert.equal(parseError('x = 1.').code, 'unquoted_string');
  assert.equal(parseError('x = 404abc').code, 'unquoted_string');
});

test('stringify round-trips', () => {
  const inputs = [
    'HOST_NAME = "john"',
    'host_name = "john\\**"',
    'host_name : "john\\**"',
    'x = "a*\\\\"',
    'raw.x = ("a*", 5, true)',
    'uri_path =~ ".*\\.php.*"',
    'ua = "say \\"hi\\" C:\\\\x"',
    'p : "a\\"b\\\\c"',
    'r =~ "a\\"b"',
    'status = (401, 403, 404)',
    '(status >= 400) AND (NOT src : "192.168.0.0/16")',
    '((host_name = "john") OR (host_name = "jane")) AND (status = 401)',
    '(NOT ((a EXISTS) AND (b = "x")))',
    '(NOT (NOT a EXISTS))',
    '((NOT a EXISTS) OR (NOT (b = 1)))',
    'raw.Custom_Field = "abc"',
    'x = -5',
    'b = false',
  ];
  const strip = (n) => JSON.parse(JSON.stringify(n, (k, v) =>
    (['start', 'end', 'fieldLoc', 'opLoc', 'valueLocs'].includes(k) ? undefined : v)));
  for (const q of inputs) {
    const tree = parse(q);
    const out = stringify(tree);
    assert.deepEqual(strip(parse(out)), strip(tree), `${q} -> ${out}`);
  }
  assert.equal(stringify(parse('(A = "x") and (not b EXISTS)')), '(a = "x") AND (NOT b EXISTS)');
  assert.equal(stringify(parse('(NOT (b = 1))')), '(NOT b = 1)');
  assert.equal(stringify(parse('(NOT ((a EXISTS) OR (b EXISTS)))')), '(NOT ((a EXISTS) OR (b EXISTS)))');
});

test('quote() escapes backslash before quote', () => {
  assert.equal(quote('C:\\Windows "x"'), '"C:\\\\Windows \\"x\\""');
  // quote() also escapes *, so the text matches exactly with : as well as =
  assert.equal(quote('a*b'), '"a\\*b"');
  const text = 'C:\\a*"?';
  assert.deepEqual(parse(`host_name = ${quote(text)}`).values, [text]);
  // : keeps the pattern form: the star and the backslash stay escaped, so neither is a wildcard or an escape
  assert.deepEqual(parse(`host_name : ${quote(text)}`).values, ['C:\\\\a\\*"?']);
});

test('stringify() safely escapes stray backslashes in hand-built : patterns', () => {
  const pat = (v) => stringify({ type: 'compare', field: 'host_name', op: ':', values: [v] });
  // Valid pattern escapes (\\ and \*) are preserved for exact round-tripping
  assert.equal(pat('foo\\\\"'), 'host_name : "foo\\\\\\""');
  assert.equal(pat('foo\\**'), 'host_name : "foo\\**"');
  // Stray backslashes cannot escape the closing quote or break out of the string literal
  assert.equal(pat('a\\"'), 'host_name : "a\\\\\\""');
  assert.equal(pat('abc\\'), 'host_name : "abc\\\\"');
  assert.equal(pat('C:\\temp'), 'host_name : "C:\\\\temp"');
  assert.equal(pat('\\\\\\"'), 'host_name : "\\\\\\\\\\""');
  assert.deepEqual(parse(pat('\\\\\\"')).values, ['\\\\\\\\"']);
  const injected = pat('a\\") OR (b = "c');
  const parsed = parse(injected);
  assert.equal(parsed.type, 'compare');
  assert.equal(parsed.field, 'host_name');
  assert.equal(parsed.op, ':');
  assert.deepEqual(parsed.values, ['a\\\\") OR (b = "c']);
});

test('validation: valid queries', () => {
  const ok = [
    'src = "192.168.1.65"',
    'src : "1.1.1.1"',
    'src : "10.0.0.0/8"',
    'src = "2001:db8::1"',
    'src : "2001:db8::/32"',
    '(src >= "10.0.0.5") AND (src <= "10.0.0.20")',
    'src : ("10.0.0.0/8", "192.168.0.0/16")',
    'is_blocked = false',
    '(bytes_in >= 100) AND (bytes_in <= 500)',
    'host_name =~ "web[0-9]+"',
    'uri_path =~ "/api/.*"',
    'host_name : ("john*", "jane*")',
    'host_name : "john\\**"',
    'host_name : "john"',
    'host_name = "john*"',
    'raw.anything = "x"',
    'raw.anything = "a*"',
    'raw.anything = 1',
    'raw.anything = true',
    'raw.anything > 5',
    'raw.anything <= "10.0.0.1"',
    'raw.anything : "10.0.0.0/8"',
    'raw.anything : "a*"',
    'raw.anything : "abc"',
    'raw.anything =~ "a.*"',
    'raw.anything EXISTS',
    '(doc.subject = "brute force") AND (src = "192.168.1.65")',
    '(NOT host_name EXISTS)',
    'host_name = ""',
  ];
  for (const q of ok) {
    const r = check(q, FIELDS);
    assert.deepEqual(r.errors, [], q);
    assert.equal(r.ok, true);
  }
});

test('validation: errors', () => {
  const cases = [
    ['status : "4*"', 'operator_not_allowed'],
    ['is_blocked > true', 'operator_not_allowed'],
    ['src =~ "1.*"', 'operator_not_allowed'],
    ['is_blocked = "true"', 'value_type'],
    ['is_blocked = 1', 'value_type'],
    ['status = true', 'value_type'],
    ['src = 1', 'value_type'],
    ['src > "10.0.0.0/8"', 'invalid_ip'],
    ['src = "010.0.0.1"', 'invalid_ip'],
    ['src : "10.0.0.0/08"', 'invalid_cidr'],
    ['is_blocked : true', 'operator_not_allowed'],
    ['host_name : 5', 'value_type'],
    ['src : "10.0.0.*"', 'invalid_cidr'],
    ['raw.anything > "abc"', 'invalid_ip'],
    ['raw.anything > true', 'value_type'],
    ['raw.anything : 5', 'value_type'],
    ['raw.anything =~ 5', 'value_type'],
    ['raw.anything =~ "^a"', 'unsupported_regex'],
    ['@timestamp EXISTS', 'unsupported_field_type'],
    ['nope EXISTS', 'unknown_field'],
    ['doc.nope = "x"', 'unknown_field'],
  ];
  for (const [q, code] of cases) {
    const r = check(q, FIELDS);
    assert.deepEqual(r.errors.map((e) => e.code), [code], q);
  }
});

test('validation collects every error with positions and suggestions', () => {
  const q = '(status = "404") AND (host_name = (1, "a")) AND (src = "10.0.0.0/8")';
  const r = check(q, FIELDS);
  assert.deepEqual(r.errors.map((e) => [e.code, e.start, e.end]), [
    ['value_type', 11, 15],
    ['value_type', 36, 36],
    ['cidr_requires_colon', 54, 54],
  ]);
  assert.equal(r.errors[0].suggestion, '(status = 404) AND (host_name = (1, "a")) AND (src = "10.0.0.0/8")');
  assert.equal(r.errors[2].suggestion, '(status = "404") AND (host_name = (1, "a")) AND (src : "10.0.0.0/8")');
});

test('regex error points at the offending character', () => {
  const r = check('host_name =~ "web\\d+"', FIELDS);
  assert.equal(r.errors[0].code, 'unsupported_regex');
  assert.equal(r.errors[0].start, 18);
  assert.equal(r.errors[0].end, 19);
});

test('validate rejects an unknown field type in the schema', () => {
  assert.throws(() => check('a EXISTS', { a: 'keyword' }), TypeError);
});

test('check() returns parse errors without throwing', () => {
  const r = check('host_name = john', FIELDS);
  assert.equal(r.ok, false);
  assert.equal(r.tree, null);
  assert.equal(r.errors[0].code, 'unquoted_string');
});

test('checkRegex: the case-insensitive hint uses the example name of the rules, john', () => {
  const classes = Array.from('john', (ch) => `[${ch.toUpperCase()}${ch}]`).join('');
  assert.equal(classes, '[Jj][Oo][Hh][Nn]');
  const rules = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'cql.md'), 'utf8');
  assert.ok(rules.includes(`\`(?i)\` 不分大小寫：請改用 \`${classes}\``), 'cql.md');
  assert.ok(checkRegex('(?i)john').message.endsWith('不分大小寫請寫成 [Jj][Oo]…'), checkRegex('(?i)john').message);
});

test('checkRegex', () => {
  const ok = [
    'web.', '\\/api\\/.*', 'https?://.*', '/[0-9]{3}', '[GP][EU]T', '[a-z].*', '[^0-9].*',
    'GET|POST', '/(api|admin)/.*', '.*\\.php.*', 'a{2,}', 'a{2,4}', '[.*+?]', '[-a]',
    '\\#\\@\\&\\<\\>\\~', '', '()', '中文.*', '[\\]]', 'a\\"b',
  ];
  for (const r of ok) assert.equal(checkRegex(r), null, r);

  const bad = [
    ['^web', 0], ['web$', 3], ['\\d+', 0], ['\\1', 0], ['(?i)john', 0], ['a*?', 2], ['a+?', 2],
    ['a**', 2], ['*a', 0], ['(?=x)', 0], ['a~b', 1], ['a#', 1], ['a@', 1], ['a&b', 1], ['<1-100>', 0],
    ['a{3,1}', 1], ['a{x}', 1], ['a}', 1], ['a]', 1], ['[]', 1], ['[abc', 0], ['(abc', 0], ['abc)', 3],
    ['[z-a]', 1], ['[a[b]', 2], ['\\', 0], ['|*', 0], ['a|', 1], ['[a-]', 2], ['a{2}{3}', 4], ['[\\d]', 1],
  ];
  for (const [r, index] of bad) {
    const err = checkRegex(r);
    assert.ok(err, `expected error for ${r}`);
    assert.equal(err.index, index, `${r}: ${err.message}`);
  }
});

test('isIP / isCidr', () => {
  for (const s of ['0.0.0.0', '255.255.255.255', '192.168.1.65', '::', '::1', '1::', '2001:db8::1',
    'fe80::1:2:3:4', '1:2:3:4:5:6:7:8', '1:2:3:4:5:6:7::', '::ffff:1.2.3.4', '1:2:3:4:5:6:1.2.3.4']) {
    assert.ok(isIP(s), s);
  }
  for (const s of ['256.0.0.1', '1.2.3', '01.2.3.4', '1.2.3.4.5', '', ':1', '1:::2', '1::2::3',
    '1:2:3:4:5:6:7:8:9', '1:2:3:4:5:6:7', '12345::', '1.2.3.4::', '::1.2.3.4:1', 'fe80::1%en0', 'g::1']) {
    assert.equal(isIP(s), 0, s);
  }
  for (const s of ['10.0.0.0/8', '0.0.0.0/0', '1.1.1.1/32', '2001:db8::/32', '::/128']) assert.ok(isCidr(s), s);
  for (const s of ['10.0.0.0/33', '10.0.0.0/', '10.0.0.0/08', '::/129', '10.0.0.0/8/8', '10.0.0.0']) {
    assert.ok(!isCidr(s), s);
  }
});

test('review fixes', () => {
  // raw.* has no type, even if the field list gives it one
  assert.deepEqual(check('raw.ts = "x"', { 'raw.ts': 'time' }).errors, []);
  assert.deepEqual(check('raw.n = "5"', { 'raw.n': 'number' }).errors, []);
  assert.deepEqual(check('raw.ts > 5', { 'raw.ts': 'time' }).errors, []);

  // numbers round-trip without exponent notation
  for (const q of ['status = 0.0000001', 'status = 9007199254740991', 'x = -0', 'x = 0.1']) {
    const t = parse(q);
    assert.deepEqual(parse(stringify(t)).values, t.values, q);
  }
  assert.equal(stringify(parse('x = -0')), 'x = 0');
  assert.equal(parseError('status = 12345678901234567890').code, 'invalid_number');

  // one cidr_requires_colon per condition, and the tree is not modified
  const tree = parse('src = ("10.0.0.0/8", "1.0.0.0/8")');
  const before = JSON.stringify(tree);
  const errs = check('src = ("10.0.0.0/8", "1.0.0.0/8")', FIELDS).errors;
  assert.deepEqual(errs.map((e) => e.code), ['cidr_requires_colon']);
  const { validate } = require('..');
  validate(tree, FIELDS);
  assert.equal(JSON.stringify(tree), before);

  // OpenSearch operators at the end of a class range
  assert.ok(checkRegex('[!-~]'));
  assert.ok(checkRegex('[ -@]'));
  assert.equal(checkRegex('[!-}]'), null);

  // escape suggestion pairs backslashes like the lexer: CQL  x : "\\*\q"  →  x : "\\\\*\\q"
  assert.equal(parseError('x : "\\\\*\\q"').suggestion, 'x : "\\\\\\\\*\\\\q"');
});

test('review round 2 fixes', () => {
  // deep nesting is a CqlError, not a stack overflow
  const deep = '('.repeat(3000) + 'x EXISTS' + ')'.repeat(3000);
  const r = check(deep, FIELDS);
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, 'too_deep');
  assert.equal(parse('('.repeat(100) + 'x EXISTS' + ')'.repeat(100)).type, 'exists');
  assert.equal(check('(NOT '.repeat(3000) + 'x EXISTS' + ')'.repeat(3000), FIELDS).errors[0].code, 'too_deep');

  // numbers that cannot round-trip are rejected
  for (const q of ['status = 9007199254740993.5', 'status = ' + '9'.repeat(400) + '.0',
    'status = 0.' + '0'.repeat(323) + '5', 'status = -9007199254740992']) {
    assert.equal(parseError(q).code, 'invalid_number', q.slice(0, 40));
  }
  for (const q of ['status = 9007199254740991', 'status = 0.00000000000000000001', 'status = 12.345']) {
    const t = parse(q);
    assert.deepEqual(parse(stringify(t)).values, t.values, q);
  }

  // quoting suggestions keep the number as written
  const zip = check('host_name = 007', FIELDS).errors[0];
  assert.equal(zip.suggestion, 'host_name = "007"');
  assert.equal(check('host_name = (1.50, "a")', FIELDS).errors[0].suggestion, 'host_name = ("1.50", "a")');
  assert.equal(check('status = "99999999999999999999"', FIELDS).errors[0].suggestion, undefined);

  // no misleading suggestion for the escapes or the value lists of the earlier syntax
  for (const q of ['host_name = john\\*', 'uri_path = C:\\\\Windows', 'uri_query = id=1\\,2', 'host_name = john*,jane*']) {
    const e = parseError(q);
    assert.equal(e.code, 'unquoted_string', q);
    assert.equal(e.suggestion, undefined, q);
  }
  // a non-ASCII word used with an operator is invalid_field; without an operator it is missing_operator (like English)
  for (const q of ['主機 = "x"', '欄位 EXISTS', '欄位=1']) {
    const e = parseError(q);
    assert.deepEqual([e.code, e.suggestion], ['invalid_field', undefined], q);
  }
  const lone = parseError('威脅');
  assert.deepEqual([lone.code, lone.start, lone.end, lone.suggestion], ['missing_operator', 3, 3, undefined]);
  assert.match(lone.message, /不支援全文搜尋/);
  const withAnd = parseError('威脅 AND msg : "x"');
  assert.deepEqual([withAnd.code, withAnd.start, withAnd.end, withAnd.suggestion], ['missing_operator', 4, 6, undefined]);
  assert.equal(parseError('(威脅)').code, 'missing_operator');
});

test('field types named like Object.prototype members are rejected', () => {
  for (const type of ['toString', 'constructor', 'valueOf', '__proto__', 'hasOwnProperty']) {
    assert.throws(() => check('x = "a"', { x: type }), TypeError, type);
  }
});

test('regex: empty alternatives and a trailing - in a class are refused (Lucene cannot read them)', () => {
  for (const r of ['(a|)b', 'a|', '|x', 'a||b', '(|a)', '[a-]', '[a-z0-]']) {
    assert.notEqual(checkRegex(r), null, r);
  }
  for (const r of ['a|b', '(a|b)c', '(GET|POST)', '[-a]', '[a-b-]', '[^-]', '[a\\-]', '\\|x', '()', 'x(a|b)*|y']) {
    assert.equal(checkRegex(r), null, r);
  }
});

test('regex: re2 limits — no escape before non-ASCII, repeat counts at most 1000 (nested counts multiply)', () => {
  for (const r of ['\\中', '[\\é]', 'a{1001}', 'a{2,1001}', 'a{1001,}', 'a{99999999999}', '(a{100}){11}', '(a{2}b{600}){2}', '(b{600}a){2}', '(b{600}|c){2}', '((a{10}){10}){11}']) {
    assert.notEqual(checkRegex(r), null, r);
  }
  // A count that starts with 0: re2 reads {03} as text, Lucene as {3}.
  for (const r of ['a{01}', 'a{1,02}', 'a{00}', 'web[0-9]{03}', 'a{00,}']) {
    assert.match(checkRegex(r)?.message ?? '', /不能以 0 開頭/, r);
  }
  for (const r of ['a{0}', 'a{0,1}', 'a{10}', 'a{0,10}', 'a{10,20}']) assert.equal(checkRegex(r), null, r);
  for (const r of ['中.*', '\\_', 'a{1000}', '(a{100}){10}', '(a{2}b{600}){1}', 'a{600}b{600}', '(ab){500}c{3}', '((a{10}){10}){10}']) {
    assert.equal(checkRegex(r), null, r);
  }
});

test('regex: checking a long regex with many { is linear', () => {
  const t = Date.now();
  checkRegex('a{1}'.repeat(50000));
  assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`);
});

test('values: a comma separates the values in ( )', () => {
  assert.deepEqual(parse('status = (401,403 ,  404)').values, [401, 403, 404]);
  assert.deepEqual(parse('host_name = ("a,b", "c")').values, ['a,b', 'c']);
  assert.deepEqual(parse('host_name : ("a*", "b")').values, ['a*', 'b']);
  assert.equal(stringify(parse('status = (401,403)')), 'status = (401, 403)');
  const bad = [
    ['status = (401, )', 'missing_value', 16],
    ['status = (401,,403)', 'missing_value', 15],
    ['status = (, 401)', 'missing_value', 11],
    ['status = (401 403)', 'unexpected_token', 15],
    ['status = 401, 403', 'unexpected_token', 13],
    ['(status = 1), (status = 2)', 'unexpected_token', 13],
    ['status = (401 NOT 403)', 'values_separator', 15],
    ['status > (1, 2)', 'multi_value_compare', 10],
  ];
  for (const [q, code, start] of bad) {
    const e = check(q, FIELDS).errors[0];
    assert.deepEqual([e.code, e.start], [code, start], q);
  }
});

test('values: OR between values is refused, with every OR fixed in the suggestion', () => {
  const err = (q) => check(q, FIELDS).errors[0];
  let e = err('status = (401 OR 403 or 404)');
  assert.deepEqual([e.code, e.start, e.end], ['values_separator', 15, 16]);
  assert.equal(e.suggestion, 'status = (401, 403, 404)');
  e = err('status = (401  OR  403, 404)');
  assert.equal(e.suggestion, 'status = (401, 403, 404)');
  e = err('(host_name = ("中" OR "文")) AND (status = (1 OR 2))');
  assert.deepEqual([e.code, e.start], ['values_separator', 19]);
  assert.equal(e.suggestion, '(host_name = ("中", "文")) AND (status = (1 OR 2))');
  // the suggestion parses
  assert.equal(check(e.suggestion, FIELDS).errors[0].suggestion, '(host_name = ("中", "文")) AND (status = (1, 2))');
  // a later error in the same list: the OR is still reported first, without a rewrite
  for (const q of ['status = (401 OR 403 AND 404)', 'status = (401 OR 403', 'status = (401 OR)', 'status = (401 OR 403 404)']) {
    e = err(q);
    assert.deepEqual([e.code, e.start, e.suggestion], ['values_separator', 15, undefined], q);
  }
});

test('values: an unquoted word in a list gets a quoting suggestion', () => {
  assert.equal(check('host_name = (john, "x")', FIELDS).errors[0].suggestion, 'host_name = ("john", "x")');
  // outside ( ) the comma makes it unclear, so no rewrite
  assert.equal(check('host_name = john,jane', FIELDS).errors[0].suggestion, undefined);
});

test('values: small fixes the page can apply', () => {
  const sug = (q) => check(q, FIELDS).errors[0].suggestion;
  assert.equal(sug('status = (401 403)'), 'status = (401, 403)');
  assert.equal(sug('host_name = ("a""b")'), 'host_name = ("a", "b")');
  assert.equal(check('status = (401,)', FIELDS).errors[0].message, '逗號後面少了值');
  assert.equal(check('status = (, 401)', FIELDS).errors[0].message, '逗號前面少了值');
  // full-width comma: a hint and a fix, and it never glues two bare words together
  let e = check('status = (401，403)', FIELDS).errors[0];
  assert.deepEqual([e.code, e.start, e.suggestion], ['unexpected_char', 14, 'status = (401,403)']);
  e = check('host_name = (中文，英文, "x")', FIELDS).errors[0];
  assert.deepEqual([e.code, e.start, e.end, e.suggestion], ['unquoted_string', 14, 15, 'host_name = ("中文"，英文, "x")']);
});

test('wildcards use :; with = a * is a plain star', () => {
  assert.deepEqual(check('host_name : ("a*", "b")', FIELDS).errors, []);
  assert.deepEqual(parse('host_name = "a*"').values, ['a*']);
  assert.deepEqual(parse('host_name = "a\\*"').values, ['a*']);
  // an unquoted wildcard word after = is quoted and the operator becomes :
  assert.equal(check('host_name = john*', FIELDS).errors[0].suggestion, 'host_name : "john*"');
  assert.equal(check('host_name : john*', FIELDS).errors[0].suggestion, 'host_name : "john*"');
  assert.equal(check('host_name = john', FIELDS).errors[0].suggestion, 'host_name = "john"');
  assert.equal(check('(a = "😀") AND (host_name = john*)', { ...FIELDS, a: 'string' }).errors[0].suggestion,
    '(a = "😀") AND (host_name : "john*")');
  // in a list: quoting alone would make the * literal, : would change the other values: no rewrite
  for (const q of ['host_name = ("a*b", john*)', 'host_name = (john*, jane*)', 'host_name = ("a", john*)']) {
    const e = check(q, FIELDS).errors[0];
    assert.deepEqual([e.code, e.suggestion], ['unquoted_string', undefined], q);
    assert.match(e.message, /萬用字元要用 :/, q);
  }
  assert.equal(check('host_name = john*', FIELDS).errors[0].message, '字串要加雙引號；萬用字元要用 :，例如 host_name : ("john*", "jane*")');
  // a word that starts like a number or IP: : has no wildcard there
  assert.equal(check('bytes_in = 1*', FIELDS).errors[0].suggestion, 'bytes_in = "1*"');
  assert.equal(check('src = 10.0.0.*', FIELDS).errors[0].suggestion, 'src = "10.0.0.*"');
  // =~ is not a range end
  const r = check('host_name =~ john', FIELDS).errors[0];
  assert.deepEqual([r.code, r.suggestion], ['unquoted_string', 'host_name =~ "john"']);
  assert.equal(check("host_name = 'a*'", FIELDS).errors[0].suggestion, 'host_name = "a*"');
});

test('a~b ranges are refused, with a >= / <= rewrite when both ends are numbers', () => {
  const err = (q) => check(q, FIELDS).errors[0];
  const fixes = [
    ['bytes_in = 100 ~ 500', 16, '(bytes_in >= 100) AND (bytes_in <= 500)'],
    ['Bytes_In = -5~5.5', 14, '(Bytes_In >= -5) AND (Bytes_In <= 5.5)'],
    ['(bytes_in = 1~5) AND (status = 1)', 14, '((bytes_in >= 1) AND (bytes_in <= 5)) AND (status = 1)'],
    ['(NOT bytes_in = 1~5)', 18, '(NOT ((bytes_in >= 1) AND (bytes_in <= 5)))'],
  ];
  for (const [q, start, suggestion] of fixes) {
    const e = err(q);
    assert.deepEqual([e.code, e.start, e.end, e.suggestion], ['range_not_supported', start, start, suggestion], q);
    assert.deepEqual(check(e.suggestion, FIELDS).errors, [], e.suggestion);
  }
  const noFix = [
    ['bytes_in > 1~5', 13],
    ['bytes_in = "1"~5', 15],
    ['bytes_in = 1~"5"', 13],
    ['bytes_in = 1~', 13],
    ['bytes_in = 1~5abc', 13],
    ['bytes_in = 1~/', 13],
    ['bytes_in = (0, 100~500)', 19],
    ['raw.x = 10.0.0.1~10.0.0.5', 9],
    ['host_name = 10.0.0.1~10.0.0.5', 13],
    ['raw.x = 1.~2', 9],
  ];
  for (const [q, start] of noFix) {
    const e = err(q);
    assert.deepEqual([e.code, e.start, e.suggestion], ['range_not_supported', start, undefined], q);
  }
  assert.equal(err('bytes_in = ~5').code, 'missing_value');
  // a reversed range would match nothing: no rewrite
  assert.deepEqual([err('bytes_in = 500~100').code, err('bytes_in = 500~100').suggestion], ['range_not_supported', undefined]);
  assert.equal(err('bytes_in = 1~2~3').suggestion, undefined);
  assert.equal(err('bytes_in = 1~2 ~3').suggestion, undefined);
});

test('NOT goes inside the parentheses', () => {
  const t = parse('(NOT src = "1.1.1.1")');
  assert.deepEqual([t.type, t.start, t.end, t.item.type, t.item.start], ['not', 2, 20, 'compare', 6]);
  assert.equal(parse('(not (a EXISTS))').item.type, 'exists');
  assert.equal(parse('(NOT ((a EXISTS) AND (b EXISTS)))').item.type, 'and');
  const err = (q) => parseError(q);
  // NOT outside parentheses: moved inside in the suggestion, which parses
  const fixes = [
    ['NOT src = "1"', '(NOT src = "1")'],
    ['NOT (src = "1")', '(NOT src = "1")'],
    ['not ( src = "1" )', '(NOT src = "1")'],
    ['(a = 1) AND NOT (b = 2)', '(a = 1) AND (NOT b = 2)'],
    ['(a = 1) OR NOT ((b = 2) AND (c = 3))', '(a = 1) OR (NOT ((b = 2) AND (c = 3)))'],
    ['NOT ((NOT a EXISTS))', '(NOT ((NOT a EXISTS)))'],
    ['NOT (NOT host_name = "a")', '(NOT (NOT host_name = "a"))'],
    ['(a = 1) OR NOT (NOT b = 2)', '(a = 1) OR (NOT (NOT b = 2))'],
    ['NOT a EXISTS AND (b EXISTS)', '(NOT a EXISTS) AND (b EXISTS)'],
  ];
  for (const [q, suggestion] of fixes) {
    const e = err(q);
    assert.deepEqual([e.code, e.suggestion], ['not_outside_paren', suggestion], q);
    parse(suggestion);
  }
  // what follows NOT does not parse: no suggestion, still the NOT error first
  for (const q of ['NOT (a = john)', 'NOT', 'NOT NOT (a EXISTS)', 'NOT (x = 1~5)', 'NOT ((a EXISTS) AND NOT (b EXISTS))']) {
    const e = err(q);
    assert.deepEqual([e.code, e.start, e.suggestion], ['not_outside_paren', 1, undefined], q);
  }
  const bad = [
    ['(NOT a EXISTS AND (b EXISTS))', 'not_scope', 15],
    ['(NOT (a EXISTS) OR (b EXISTS))', 'not_scope', 17],
    ['(NOT)', 'unexpected_token', 5],
    ['(NOT', 'unexpected_end', 5],
    ['(NOT NOT a EXISTS)', 'unexpected_token', 6],
    ['(a EXISTS NOT b EXISTS)', 'unexpected_token', 11],
    ['(NOT "x")', 'missing_field', 6],
    ['(NOT a = 1 b = 2)', 'unexpected_token', 12],
  ];
  for (const [q, code, start] of bad) {
    const e = err(q);
    assert.deepEqual([e.code, e.start], [code, start], `${q}: ${e.message}`);
  }
});

test('CqlError has no suggestion property when there is none', () => {
  const e = parseError('host_name = ');
  assert.equal('suggestion' in e, false);
  assert.deepEqual(Object.keys(e).sort(), ['code', 'end', 'name', 'start']);
  assert.equal(parseError('host_name = john').suggestion, 'host_name = "john"');
  // a field name starting with a digit
  assert.deepEqual([parseError('1abc = "x"').code, parseError('1abc = "x"').end], ['invalid_field', 4]);
  // the wildcard hint is kept when no rewrite is given
  assert.match(parseError('x = a*b,c').message, /萬用字元要用 :/);
});

test('full-text search is not supported', () => {
  for (const q of ['"mimikatz"', '("mimikatz") AND (status = 404)', '404']) {
    assert.equal(check(q, FIELDS).errors[0].code, 'missing_field', q);
  }
  // an IP-like word is covered whole
  const e = check('1.2.3.4', FIELDS).errors[0];
  assert.deepEqual([e.code, e.start, e.end], ['missing_field', 1, 7]);
  // a lone word: missing operator, and full text is not supported
  assert.match(check('mimikatz', FIELDS).errors[0].message, /不支援全文搜尋/);
  assert.doesNotMatch(check('a b', FIELDS).errors[0].message, /全文/);
});

test('review round 2: messages and suggestions', () => {
  const err = (q) => check(q, FIELDS).errors;
  // messages show the text, not the escaped pattern form
  assert.match(err('src = "1.1.1.1\\*"')[0].message, /^1\.1\.1\.1\* /);
  assert.match(err('src : "a\\\\b"')[0].message, /^a\\b /);
  // quoted numbers on raw comparisons can be fixed; a non-number string on a number field is not "remove the quotes"
  assert.equal(err('raw.x > "443"')[0].suggestion, 'raw.x > 443');
  assert.deepEqual([err('status = "x"')[0].message, err('status = "x"')[0].suggestion], ['數字欄位的值要是數字，不加引號', undefined]);
  // a number with : on a raw field: quote it as written
  assert.equal(err('raw.x : 007')[0].suggestion, 'raw.x : "007"');
});

test('raw =~ reports every value error', () => {
  assert.deepEqual(check('raw.x =~ ("a[", 5)', FIELDS).errors.map((e) => e.code), ['unsupported_regex', 'value_type']);
});

test('single-quote suggestion: after : the valid escapes keep their meaning, after =~ the regex is kept, elsewhere backslashes are literal', () => {
  const sug = (q) => { try { parse(q); } catch (e) { return [e.code, e.suggestion]; } return null; };
  assert.deepEqual(sug("uri_path =~ '.*\\.php'"), ['single_quote', 'uri_path =~ ".*\\.php"']);
  assert.deepEqual(sug("uri_path : 'a\\*b*'"), ['single_quote', 'uri_path : "a\\*b*"']);
  assert.deepEqual(sug("uri_path : ('x', 'a\"b')"), ['single_quote', "uri_path : (\"x\", 'a\"b')"]);
  assert.deepEqual(sug("uri_path = 'C:\\x'"), ['single_quote', 'uri_path = "C:\\\\x"']);
  // the operator of an earlier filter does not carry over
  assert.deepEqual(sug("(a : \"x\") AND (b = 'C:\\x')"), ['single_quote', '(a : "x") AND (b = "C:\\\\x")']);
  // valid escapes keep their meaning; other backslashes and bare quotes are made literal
  assert.deepEqual(sug("p : 'abc\\'"), ['single_quote', 'p : "abc\\\\"']);
  assert.deepEqual(sug("p : 'a\\\"b'"), ['single_quote', 'p : "a\\\"b"']);
  assert.deepEqual(sug("p : 'C:\\temp'"), ['single_quote', 'p : "C:\\\\temp"']);
  assert.deepEqual(sug("p : 'say \"hi\" *'"), ['single_quote', 'p : "say \\"hi\\" *"']);
  assert.deepEqual(sug("p =~ 'a\\\"b'"), ['single_quote', 'p =~ "a\\\"b"']);
  assert.deepEqual(sug("p =~ 'a\"b'"), ['single_quote', 'p =~ "a\\\"b"']);
  // a regex ending in a lone backslash is invalid anyway: no suggestion
  assert.deepEqual(sug("p =~ 'abc\\'"), ['single_quote', undefined]);
  // after ) the earlier operator no longer applies
  assert.equal(sug("(p : \"a\") AND (q = 'C:\\x')")[1], '(p : "a") AND (q = "C:\\\\x")');
  assert.equal(sug("(p : \"a\") 'a\\*'")[1], '(p : "a") "a\\\\*"');
  // the suggested regex is the one the user wrote
  assert.equal(check(sug("uri_path =~ '.*\\.php'")[1], { uri_path: 'string' }).tree.values[0], '.*\\.php');
});

test('EXISTS must be uppercase; other casings are exists_case with the uppercase rewrite', () => {
  assert.equal(parse('x_forwarded_for EXISTS').type, 'exists');
  for (const [q, start, suggestion] of [
    ['x_forwarded_for exists', 17, 'x_forwarded_for EXISTS'],
    ['x_forwarded_for Exists', 17, 'x_forwarded_for EXISTS'],
    ['x_forwarded_for eXiStS', 17, 'x_forwarded_for EXISTS'],
    ['(NOT a exists)', 8, '(NOT a EXISTS)'],
    ['(a = "x") AND (b exists)', 18, '(a = "x") AND (b EXISTS)'],
    ['raw.Foo exists', 9, 'raw.Foo EXISTS'],
  ]) {
    const e = parseError(q);
    assert.deepEqual([e.code, e.start, e.end, e.suggestion], ['exists_case', start, start + 5, suggestion], q);
    assert.match(e.message, /EXISTS/);
  }
  // one suggestion fixes every lowercase exists, but not the word inside a string or a field name
  assert.equal(parseError('(a exists) AND (b Exists) AND (c = "exists") AND (exists_x EXISTS)').suggestion,
    '(a EXISTS) AND (b EXISTS) AND (c = "exists") AND (exists_x EXISTS)');
  assert.equal(parseError('(a exists) AND (b exists) AND (c = \'x\') AND (d exists)').suggestion,
    '(a EXISTS) AND (b EXISTS) AND (c = \'x\') AND (d exists)');
  // the first error in reading order still wins
  assert.equal(parseError('(a = john) AND (b exists)').code, 'unquoted_string');
});

test('every single-quote suggestion parses', () => {
  const alphabet = ['a', '\\', '"', '*', '.', 't'];
  let n = 0;
  const walk = (prefix, depth) => {
    if (depth === 0) return;
    for (const c of alphabet) {
      const text = prefix + c;
      for (const op of [':', '=~', '=']) {
        const q = `p ${op} '${text}'`;
        let e;
        try { parse(q); } catch (err) { e = err; }
        assert.equal(e && e.code, 'single_quote', q);
        if (e.suggestion === undefined) {
          assert.equal(op, '=~', q);
          continue;
        }
        n++;
        const t = parse(e.suggestion); // throws if the suggestion does not parse
        if (op === '=') assert.equal(t.values[0], text, q); // = keeps the text literally
      }
      walk(text, depth - 1);
    }
  };
  walk('', 5);
  assert.ok(n > 20000, String(n));
});

test('numbers that String() writes with an exponent are written out in full, on every Node version', () => {
  const one = (v) => stringify({ type: 'compare', field: 'x', op: '=', values: [v] });
  assert.equal(one(1e-7), 'x = 0.0000001');
  assert.equal(one(-1.5e-7), 'x = -0.00000015');
  assert.equal(one(1.2345e21), 'x = 1234500000000000000000');
  assert.equal(one(1e-100), `x = 0.${'0'.repeat(99)}1`); // 100 decimals: the most
  assert.throws(() => one(5e-324), RangeError); // more than 100 decimals
});

test('validate rejects hand-built compare nodes with empty values or multiple values for comparison ops (#7)', () => {
  // Empty values on any operator (typed field and raw. field)
  for (const [field, op] of [
    ['status', '='], ['status', '>'], ['status', '>='], ['status', '<'], ['status', '<='],
    ['host_name', '='], ['host_name', ':'], ['host_name', '=~'],
    ['src', ':'], ['is_blocked', '='], ['raw.port', '>'], ['raw.x', '='],
  ]) {
    const errs = validate({ type: 'compare', field, op, values: [] }, FIELDS);
    assert.equal(errs.length, 1, `${field} ${op} []`);
    assert.equal(errs[0].code, 'missing_value', `${field} ${op} []`);
  }

  // Multiple values for comparison operators (> >= < <=) on number, ip, and untyped raw. fields
  for (const [field, op, values] of [
    ['status', '>', [400, 500]],
    ['status', '>=', [400, 500]],
    ['status', '<', [400, 500]],
    ['status', '<=', [400, 500]],
    ['src', '>', ['10.0.0.1', '10.0.0.2']],
    ['src', '<=', ['10.0.0.1', '10.0.0.2']],
    ['raw.port', '>', [80, 443]],
    ['raw.port', '>=', ['10.0.0.1', '10.0.0.2']],
  ]) {
    const errs = validate({ type: 'compare', field, op, values }, FIELDS);
    assert.equal(errs.length, 1, `${field} ${op} multi`);
    assert.equal(errs[0].code, 'multi_value_compare', `${field} ${op} multi`);
  }

  // With explicit locations on a hand-built node, error positions come from opLoc / valueLocs[1].
  const withLocs = validate({
    type: 'compare', field: 'status', op: '>', values: [400, 500],
    start: 1, end: 18, fieldLoc: { start: 1, end: 6 }, opLoc: { start: 8, end: 8 },
    valueLocs: [{ start: 11, end: 13 }, { start: 16, end: 18 }],
  }, FIELDS);
  assert.deepEqual(withLocs.map((e) => ({ code: e.code, start: e.start, end: e.end })), [
    { code: 'multi_value_compare', start: 16, end: 18 },
  ]);

  // Valid hand-built compare nodes still pass: single value for >, multiple values for = / : / =~.
  assert.deepEqual(validate({ type: 'compare', field: 'status', op: '>', values: [400] }, FIELDS), []);
  assert.deepEqual(validate({ type: 'compare', field: 'status', op: '=', values: [401, 403] }, FIELDS), []);
  assert.deepEqual(validate({ type: 'compare', field: 'host_name', op: ':', values: ['a*', 'b*'] }, FIELDS), []);
  assert.deepEqual(validate({ type: 'compare', field: 'host_name', op: '=~', values: ['a.*', 'b.*'] }, FIELDS), []);
});
