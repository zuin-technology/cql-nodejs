'use strict';

// cql-v3.md gives the grammar of CQL in EBNF ("文法"), for implementations in other
// programming languages. Nothing runs the EBNF itself, so grammar-recognizer.js has
// the same grammar as code, and this file checks that the parser accepts exactly the
// queries the recognizer accepts: the cases of spec/cases.json, queries made at
// random from a fixed seed, and the limits.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parse, CqlError } = require('..');
const { accepts, RULES, SPACE } = require('./grammar-recognizer');

const ROOT = path.join(__dirname, '..');
const cases = JSON.parse(fs.readFileSync(path.join(ROOT, 'spec', 'cases.json'), 'utf8'));

function parses(text) {
  try {
    parse(text);
    return true;
  } catch (e) {
    if (!(e instanceof CqlError)) throw e;
    return false;
  }
}

/** Queries the parser and the grammar disagree on, as readable lines. */
function disagreements(queries) {
  const out = [];
  for (const q of queries) {
    const p = parses(q);
    if (p !== accepts(q)) out.push(`${p ? 'parser accepts, grammar refuses' : 'grammar accepts, parser refuses'}: ${JSON.stringify(q)}`);
  }
  return out;
}

/** A small seeded generator (mulberry32), so every run checks the same queries. */
function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FIELDS = ['a', 'host_name', 'raw.X', 'a.b', '@t', '_x', 'Status', 'and.x', 'a.exists', 'NOTa', 'trueish', 'true.x'];
const STRINGS = ['"x"', '""', '"a b"', '"a\\*b"', '"a\\\\b"', '"a\\"b"', '"(NOT a)"', '"1,2"', '"約翰"', '"a\nb"', '"😀"'];
const REGEXES = ['"\\d+"', '"a\\.b"', '"\\\\\\w"', '"\\😀"'];
const NUMBERS = ['0', '1', '-1', '404', '1.5', '-0.5', '007', '9007199254740991', '9007199254740992', '0.12345678901234567890', '0.123456789012345678901'];
const OPS = ['=', '=', ':', '=~', '>', '>=', '<', '<='];
const SPACES = ['', ' ', ' ', ' ', ' ', '  ', '\t', '\n', '　'];
const LOGIC = ['AND', 'AND', 'OR', 'OR', 'and', 'Or'];
const EXISTS = ['EXISTS', 'EXISTS', 'EXISTS', 'EXISTS', 'exists', 'Exists'];
/** Pieces to drop into a query: every kind of word and symbol, and characters outside the grammar. */
const PIECES = [
  ...FIELDS, ...STRINGS, ...REGEXES, ...NUMBERS, ...OPS, ...LOGIC, ...EXISTS,
  '(', ')', ',', 'NOT', 'not', 'true', 'false', 'TRUE', 'raw', '.', '-', '"', '\\', "'", '~', '!', '*', '/', '，', '約', ' ', ' ', '​',
];

function makeQueries(seed, count) {
  const rand = random(seed);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const sp = () => pick(SPACES);
  const value = (op) => {
    const r = rand();
    if (r < 0.45) return pick(op === '=~' || rand() < 0.1 ? REGEXES : STRINGS);
    if (r < 0.8) return pick(NUMBERS.slice(0, rand() < 0.9 ? 8 : NUMBERS.length));
    return pick(['true', 'false']);
  };
  const filter = () => {
    const field = pick(FIELDS);
    const r = rand();
    if (r < 0.15) return field + sp() + pick(EXISTS);
    const op = pick(OPS);
    if (r >= 0.4) return field + sp() + op + sp() + value(op);
    const values = [];
    for (let n = 1 + Math.floor(rand() * 4) + (rand() < 0.8 ? 1 : 0); n > 0; n--) values.push(value(op));
    return field + sp() + op + sp() + '(' + sp() + values.join(sp() + ',' + sp()) + sp() + ')';
  };
  const group = (depth) => {
    const r = rand();
    const inner = r < 0.2 ? 'NOT' + sp() + (rand() < 0.6 ? filter() : group(depth + 1)) : query(depth + 1);
    return '(' + sp() + inner + sp() + ')';
  };
  const query = (depth) => {
    if (depth > 4 || rand() < 0.3) return filter();
    const kw = pick(LOGIC);
    const groups = [group(depth)];
    for (let n = Math.floor(rand() * 3); n > 0; n--) groups.push(sp() + (rand() < 0.9 ? kw : pick(LOGIC)) + sp() + group(depth));
    return groups.join('');
  };
  const mutate = (text) => {
    const cs = Array.from(text);
    const at = Math.floor(rand() * (cs.length + 1));
    const r = rand();
    if (r < 0.3) cs.splice(at, 1);
    else if (r < 0.7) cs.splice(at, 0, pick(PIECES));
    else if (r < 0.85) cs.splice(at, 0, cs[at] ?? '(');
    else if (at + 1 < cs.length) [cs[at], cs[at + 1]] = [cs[at + 1], cs[at]];
    return cs.join('');
  };
  const out = [];
  for (let i = 0; i < count; i++) {
    let q = rand() < 0.1 ? Array.from({ length: 1 + Math.floor(rand() * 8) }, () => pick(PIECES)).join(sp()) : query(0);
    for (let n = rand() < 0.5 ? 0 : 1 + Math.floor(rand() * 2); n > 0; n--) q = mutate(q);
    out.push(q);
  }
  return out;
}

test('grammar-recognizer.js has every rule of the EBNF in cql-v3.md', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'cql-v3.md'), 'utf8');
  const blocks = [...doc.matchAll(/^```ebnf\n([\s\S]*?)^```$/gm)];
  assert.equal(blocks.length, 1, 'cql-v3.md should have one ```ebnf block');
  const rules = [...blocks[0][1].matchAll(/^([a-z_]+) +=/gm)].map((m) => m[1]);
  assert.deepEqual(rules, RULES);
});

test('the grammar accepts the cases of spec/cases.json that parse, and no other', () => {
  const parsing = [...cases.syntax.valid, ...cases.validation.valid, ...cases.validation.invalid].map((c) => c.cql);
  const refused = cases.syntax.invalid.map((c) => c.cql);
  assert.deepEqual(parsing.filter((q) => !accepts(q)), []);
  assert.deepEqual(refused.filter((q) => accepts(q)), []);
});

test('the parser and the grammar agree on 30000 queries made from a fixed seed', () => {
  const queries = makeQueries(20261209, 30000);
  const accepted = queries.filter(accepts).length;
  // Both kinds in number: a set that is nearly all valid or all invalid checks little.
  assert.ok(accepted > 6000 && accepted < 24000, `${accepted} of ${queries.length} accepted`);
  assert.deepEqual(disagreements(queries).slice(0, 10), []);
});

test('the parser and the grammar agree on the limits', () => {
  const deep = (n, inner) => '('.repeat(n) + inner + ')'.repeat(n);
  const queries = [
    deep(100, 'a = 1'), deep(101, 'a = 1'),
    deep(100, 'a = (1, 2)'), deep(101, 'a = (1, 2)'),
    '(NOT '.repeat(100) + 'a = 1' + ')'.repeat(100), '(NOT '.repeat(101) + 'a = 1' + ')'.repeat(101),
    deep(50, '(a = 1) AND ' + deep(50, 'b = 1')), deep(50, '(a = 1) AND ' + deep(51, 'b = 1')),
    'a = 9007199254740991', 'a = -9007199254740991', 'a = 9007199254740991.4', 'a = 9007199254740992', 'a = -9007199254740992',
    'a = 0.' + '1'.repeat(20), 'a = 0.' + '1'.repeat(21), 'a = (1, 0.' + '0'.repeat(21) + ')',
  ];
  assert.deepEqual(queries.map(accepts), [
    true, false, true, false, true, false, true, false,
    true, true, true, false, false,
    true, false, false,
  ]);
  assert.deepEqual(disagreements(queries), []);
});

test('whitespace is the listed code points, and no other character of the BMP', () => {
  const wrong = [];
  for (let cp = 0; cp <= 0xffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const c = String.fromCodePoint(cp);
    const q = `(a = 1)${c}AND${c}(b${c}=${c}1)`;
    if (parses(q) !== SPACE.has(cp) || accepts(q) !== SPACE.has(cp)) wrong.push(cp.toString(16));
  }
  assert.deepEqual(wrong, []);
});
