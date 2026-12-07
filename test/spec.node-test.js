'use strict';

// The test cases ("測試案例") of the first CQL v3 spec, updated for the later decisions:
// several values use commas, NOT goes inside the parentheses, no a~b ranges,
// no full-text search.

const test = require('node:test');
const assert = require('node:assert/strict');
const { parse, check, CqlError } = require('..');

const FIELDS = { host_name: 'string', status: 'number', src: 'ip', is_blocked: 'boolean' };

/** Drop position info so trees compare on meaning only. */
function strip(node) {
  if (Array.isArray(node)) return node.map(strip);
  if (node && typeof node === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (['start', 'end', 'fieldLoc', 'opLoc', 'valueLocs'].includes(k)) continue;
      out[k] = strip(v);
    }
    return out;
  }
  return node;
}

const cmp = (field, op, ...values) => ({ type: 'compare', field, op, values });

test('解析會過 (14)', async (t) => {
  const cases = [
    ['HOST_NAME = "brian"', cmp('host_name', '=', 'brian')],
    ['status=404', cmp('status', '=', 404)],
    ['bytes_in = -5', cmp('bytes_in', '=', -5)],
    ['is_blocked = true', cmp('is_blocked', '=', true)],
    ['host_name : "brian\\**"', cmp('host_name', ':', 'brian\\**')],
    ['uri_path =~ ".*\\.php.*"', cmp('uri_path', '=~', '.*\\.php.*')],
    ['status = (401, 403, 404)', cmp('status', '=', 401, 403, 404)],
    ['x_forwarded_for EXISTS', { type: 'exists', field: 'x_forwarded_for' }],
    ['x = ""', cmp('x', '=', '')],
    ['raw.Custom_Field = "abc"', cmp('raw.Custom_Field', '=', 'abc')],
    ['process_path = "C:\\\\Windows\\\\System32\\\\cmd.exe"', cmp('process_path', '=', 'C:\\Windows\\System32\\cmd.exe')],
    ['http_user_agent = "say \\"hi\\""', cmp('http_user_agent', '=', 'say "hi"')],
    ['(status >= 400) AND (NOT src : "192.168.0.0/16")', {
      type: 'and',
      items: [cmp('status', '>=', 400), { type: 'not', item: cmp('src', ':', '192.168.0.0/16') }],
    }],
    ['((host_name = "brian") OR (host_name = "wayne")) AND (status = 401)', {
      type: 'and',
      items: [
        { type: 'or', items: [cmp('host_name', '=', 'brian'), cmp('host_name', '=', 'wayne')] },
        cmp('status', '=', 401),
      ],
    }],
  ];
  for (const [input, expected] of cases) {
    await t.test(input, () => assert.deepEqual(strip(parse(input)), expected));
  }
});

test('解析要報錯 (20)', async (t) => {
  const cases = [
    ['host_name = brian', 'unquoted_string', 13],
    ['is_blocked = TRUE', 'unquoted_string', 14],
    ["src = '1.1.1.1'", 'single_quote', 7],
    ['uri_path = "C:\\Windows"', 'unknown_escape', 15],
    ['uri_path = "C:\\Windows\\"', 'unterminated_string', 12],
    ['host_name = "brian" AND status = 404', 'unparenthesized', 1],
    ['(a = "1") OR (b = "2") AND (c = "3")', 'mixed_and_or', 24],
    ['NOT host_name = "brian"', 'not_outside_paren', 1],
    ['(status >= 400) AND NOT (src : "192.168.0.0/16")', 'not_outside_paren', 21],
    ['bytes_in = 100~500', 'range_not_supported', 15],
    ['"mimikatz"', 'missing_field', 1],
    ['status = 401,403', 'unexpected_token', 13],
    ['host_name = /web/', 'unexpected_char', 13],
    ['status > (400, 500)', 'multi_value_compare', 10],
    ['status = (401)', 'values_too_few', 10],
    ['status = (401 AND 403)', 'values_separator', 15],
    ['()', 'empty_parens', 2],
    ['(host_name = "brian"', 'missing_rparen', 21],
    ['host_name', 'missing_operator', 10],
    ['host_name = "a" "b"', 'unexpected_token', 17],
  ];
  for (const [input, code, start] of cases) {
    await t.test(input, () => {
      assert.throws(() => parse(input), (e) => {
        assert.ok(e instanceof CqlError);
        assert.equal(e.code, code, e.message);
        assert.equal(e.start, start);
        return true;
      });
    });
  }
});

test('驗證要報錯 (10)', async (t) => {
  const cases = [
    ['status =~ "40."', 'operator_not_allowed'],
    ['host_name > "a"', 'operator_not_allowed'],
    ['is_blocked : "t*"', 'operator_not_allowed'],
    ['status = "404"', 'value_type'],
    ['host_name = 404', 'value_type'],
    ['src = "999.1.1.1"', 'invalid_ip'],
    ['src = "10.0.0.0/8"', 'cidr_requires_colon'],
    ['src : "10.0.0.0/33"', 'invalid_cidr'],
    ['no_such_field = "x"', 'unknown_field'],
    ['host_name =~ "^web\\d+$"', 'unsupported_regex'],
  ];
  for (const [input, code] of cases) {
    await t.test(input, () => {
      const r = check(input, FIELDS);
      assert.ok(r.tree, 'should parse');
      assert.equal(r.ok, false);
      assert.equal(r.errors.length, 1, JSON.stringify(r.errors));
      assert.equal(r.errors[0].code, code);
    });
  }
});

test('錯誤格式範例：unquoted_string 13–17 和建議寫法', () => {
  const r = check('host_name = brian', FIELDS);
  assert.deepEqual(r.errors, [{
    code: 'unquoted_string', start: 13, end: 17, message: '字串要加雙引號', suggestion: 'host_name = "brian"',
  }]);
});

test('樹的範例輸出', () => {
  const tree = parse('(status = (401, 403, 404)) AND (NOT src : "192.168.0.0/16")');
  assert.deepEqual(strip(tree), {
    type: 'and',
    items: [cmp('status', '=', 401, 403, 404), { type: 'not', item: cmp('src', ':', '192.168.0.0/16') }],
  });
});
