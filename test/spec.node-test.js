'use strict';

// spec/cases.json holds the language's test cases as data, so that another
// implementation of CQL (in any programming language) can run the same ones.
// This file runs them against this package. The format is described in
// cql.md ("測試案例").

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parse, check, CqlError } = require('..');

const ROOT = path.join(__dirname, '..');
const cases = JSON.parse(fs.readFileSync(path.join(ROOT, 'spec', 'cases.json'), 'utf8'));
const FIELDS = cases.validation.fields;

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

/** The part of an error that every implementation must agree on. */
const at = (e) => ({ code: e.code, start: e.start, end: e.end });
const options = (c) => ({ allowRaw: c.allowRaw, rawFields: c.rawFields });

test(`syntax: ${cases.syntax.valid.length} queries parse to their tree`, async (t) => {
  assert.ok(cases.syntax.valid.length > 0);
  for (const c of cases.syntax.valid) {
    await t.test(c.cql, () => assert.deepEqual(strip(parse(c.cql)), c.tree));
  }
});

test(`syntax: ${cases.syntax.invalid.length} queries are refused with their error`, async (t) => {
  assert.ok(cases.syntax.invalid.length > 0);
  for (const c of cases.syntax.invalid) {
    await t.test(c.cql, () => {
      assert.throws(() => parse(c.cql), (e) => {
        assert.ok(e instanceof CqlError);
        assert.deepEqual(at(e), c.error);
        return true;
      });
    });
  }
});

test(`validation: ${cases.validation.valid.length} queries pass`, async (t) => {
  assert.ok(cases.validation.valid.length > 0);
  for (const c of cases.validation.valid) {
    await t.test(c.cql, () => assert.deepEqual(check(c.cql, FIELDS, options(c)).errors, []));
  }
});

test(`validation: ${cases.validation.invalid.length} queries parse but have their errors`, async (t) => {
  assert.ok(cases.validation.invalid.length > 0);
  for (const c of cases.validation.invalid) {
    await t.test(c.cql, () => {
      const r = check(c.cql, FIELDS, options(c));
      assert.ok(r.tree, 'should parse');
      assert.ok(c.errors.length > 0);
      assert.deepEqual(r.errors.map(at), c.errors);
    });
  }
});

test('every error code of the parser and the validator has a case', () => {
  const src = (file) => fs.readFileSync(path.join(ROOT, 'src', file), 'utf8');
  const codes = (text, call) => new Set([...text.matchAll(new RegExp(`\\b(?:${call})\\('([a-z_]+)'`, 'g'))].map((m) => m[1]));
  const syntax = codes(src('lexer.ts') + src('parser.ts'), 'fail|CqlError');
  const validation = codes(src('validator.ts'), 'report');
  assert.ok(syntax.size > 20 && validation.size > 5, 'the error codes were not found in src/');
  assert.deepEqual([...syntax].sort(), [...new Set(cases.syntax.invalid.map((c) => c.error.code))].sort());
  // Validator also re-checks parser rules (e.g. missing_value, multi_value_compare) on hand-built trees;
  // those codes are already covered in cases.syntax.invalid.
  const validationOnly = [...validation].filter((c) => !syntax.has(c)).sort();
  assert.deepEqual(validationOnly, [...new Set(cases.validation.invalid.flatMap((c) => c.errors.map((e) => e.code)))].sort());
});

test('the package exports the cases and the rules, for other projects to read', () => {
  // The package can name itself, so this resolves through "exports" as it does for a project that installed it.
  assert.deepEqual(require('@zuin-technology/cql/spec/cases.json'), cases);
  assert.equal(require.resolve('@zuin-technology/cql/cql.md'), path.join(ROOT, 'cql.md'));
  const pkg = require('@zuin-technology/cql/package.json');
  for (const shipped of ['cql.md', 'spec']) assert.ok(pkg.files.includes(shipped), shipped);
});

// cql.md says where an error is. The cases must show both kinds of position,
// or an implementation could follow the document and still differ.
test('positions: inside the query, or one past its end when something is missing there', () => {
  const length = (text) => Array.from(text).length;
  let pastEnd = 0;
  for (const c of cases.syntax.invalid) {
    const { start, end } = c.error;
    const n = length(c.cql);
    assert.ok(start >= 1 && start <= end && end <= n + 1, c.cql);
    if (end === n + 1) {
      assert.equal(start, n + 1, c.cql);
      pastEnd++;
    }
  }
  assert.ok(pastEnd > 0, 'no case has an error at the end of the query');
  // The exception: a string that is never closed is not "one past the end".
  // It runs from its opening quote to the last character of the query.
  const open = cases.syntax.invalid.filter((c) => c.error.code === 'unterminated_string');
  for (const c of open) {
    const chars = Array.from(c.cql);
    assert.equal(chars[c.error.start - 1], '"', c.cql);
    assert.equal(c.error.end, chars.length, c.cql);
  }
  assert.ok(open.some((c) => c.error.start === c.error.end), 'no case where the opening quote is the last character');
  assert.ok(open.some((c) => /\s$/.test(c.cql)), 'no case where spaces follow the open string');
  assert.ok(open.some((c) => c.cql.includes('(')), 'no case with an open string inside a list');
  assert.deepEqual(cases.syntax.invalid.find((c) => c.cql === '').error, { code: 'empty_query', start: 1, end: 1 });
  for (const c of cases.validation.invalid) {
    for (const e of c.errors) assert.ok(e.start >= 1 && e.start <= e.end && e.end <= length(c.cql), c.cql);
  }
});

// The order of validation errors is the order they are found in, which is not
// always the order of their positions: cidr_requires_colon is at the operator
// but is found at the first CIDR value. Without such a case, an implementation
// that sorts its errors by position passes every case and still differs.
test('validation: the cases fix the order of errors where it is not the order of positions', () => {
  const several = cases.validation.invalid.filter((c) => c.errors.length > 1);
  assert.ok(several.length >= 5, `only ${several.length} cases have more than one error`);
  const byPosition = (errors) => [...errors].sort((a, b) => a.start - b.start || a.end - b.end);
  const unsorted = several.filter((c) => JSON.stringify(byPosition(c.errors)) !== JSON.stringify(c.errors));
  assert.ok(unsorted.length > 0, 'every case has its errors in the order of positions');
  for (const c of unsorted) assert.ok(c.errors.some((e) => e.code === 'cidr_requires_colon'), c.cql);
});

test('錯誤格式範例：unquoted_string 13–16 和建議寫法', () => {
  const r = check('host_name = john', FIELDS);
  assert.deepEqual(r.errors, [{
    code: 'unquoted_string', start: 13, end: 16, message: '字串要加雙引號', suggestion: 'host_name = "john"',
  }]);
});

test('樹的範例輸出', () => {
  const tree = parse('(status = (401, 403, 404)) AND (NOT src : "192.168.0.0/16")');
  const cmp = (field, op, ...values) => ({ type: 'compare', field, op, values });
  assert.deepEqual(strip(tree), {
    type: 'and',
    items: [cmp('status', '=', 401, 403, 404), { type: 'not', item: cmp('src', ':', '192.168.0.0/16') }],
  });
});
