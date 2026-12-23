'use strict';

// format (src/stringify.ts): stringify over several lines.

const test = require('node:test');
const assert = require('node:assert/strict');
const cql = require('..');

const strip = (node) => JSON.parse(JSON.stringify(node, (k, v) => (['start', 'end', 'fieldLoc', 'opLoc', 'valueLocs'].includes(k) ? undefined : v)));

test('each AND / OR condition on its own line, AND / OR at the end of the line before, nested groups indented', () => {
  const f = (q, o) => cql.format(cql.parse(q), o);
  assert.equal(f('host_name = "a"'), 'host_name = "a"');
  assert.equal(f('(NOT x EXISTS)'), '( NOT x EXISTS )');
  assert.equal(f('(a = 1) and (b : "x*")'), '( a = 1 ) AND\n( b : "x*" )');
  assert.equal(
    f('((a = 1) OR (b = 2)) AND (status = (401, 403))'),
    '(\n\t( a = 1 ) OR\n\t( b = 2 )\n) AND\n( status = (401, 403) )',
  );
  assert.equal(f('(NOT ((a = 1) AND (b = 2)))'), '( NOT (\n\t( a = 1 ) AND\n\t( b = 2 )\n) )');
  assert.equal(f('(NOT (NOT a = 1))'), '( NOT ( NOT a = 1 ) )');
  assert.equal(
    f('(((a = 1) OR (b = 2)) AND (c = 3)) OR (NOT (d = 4))'),
    '(\n\t(\n\t\t( a = 1 ) OR\n\t\t( b = 2 )\n\t) AND\n\t( c = 3 )\n) OR\n( NOT d = 4 )',
  );
  assert.equal(f('(a = 1) AND ((b = 2) OR (c = 3))', { indent: '  ' }), '( a = 1 ) AND\n(\n  ( b = 2 ) OR\n  ( c = 3 )\n)');
});

test('parse(format(tree)) is the same tree as parse(stringify(tree))', () => {
  const leaves = ['host_name = "a b"', 'status = (1, 2)', 'x : "a*"', 'u =~ "(a|b)\\\\d"', 'raw.or EXISTS', 'b = true', 'src : "10.0.0.0/8"'];
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  const gen = (depth) => {
    if (depth === 0 || Math.random() < 0.3) return Math.random() < 0.2 ? `(NOT ${pick(leaves)})` : pick(leaves);
    const r = Math.random();
    if (r < 0.15) return `(NOT (${gen(depth - 1)}))`;
    const op = r < 0.6 ? ' AND ' : ' OR ';
    const n = 2 + Math.floor(Math.random() * 3);
    return Array.from({ length: n }, () => {
      const s = gen(depth - 1);
      return s.startsWith('(NOT ') && cql.parse(s).type === 'not' ? s : `(${s})`;
    }).join(op);
  };
  for (let i = 0; i < 2000; i++) {
    const tree = cql.parse(gen(4));
    const text = cql.format(tree);
    assert.deepEqual(strip(cql.parse(text)), strip(tree), text);
    assert.equal(cql.stringify(cql.parse(text)), cql.stringify(tree));
    assert.equal(cql.format(cql.parse(text)), text); // formatting twice changes nothing
    assert.doesNotMatch(text, /^\s*(AND|OR)\b/m, text); // AND / OR end a line, never start one
  }
});

test('format ensures single spaces between field, operator, and values', () => {
  const f = (q, o) => cql.format(cql.parse(q), o);
  assert.equal(f('host_name="john"'), 'host_name = "john"');
  assert.equal(f('host_name:"john*"'), 'host_name : "john*"');
  assert.equal(f('host_name=~"web[0-9]+"'), 'host_name =~ "web[0-9]+"');
  assert.equal(f('status=404'), 'status = 404');
  assert.equal(f('status>400'), 'status > 400');
  assert.equal(f('bytes_in>=100'), 'bytes_in >= 100');
  assert.equal(f('bytes_in<500'), 'bytes_in < 500');
  assert.equal(f('bytes_in<=500'), 'bytes_in <= 500');
  assert.equal(f('status=(401,403,404)'), 'status = (401, 403, 404)');
  assert.equal(f('host_name=("john","jane")'), 'host_name = ("john", "jane")');
  assert.equal(f('raw.Custom_Field="abc"'), 'raw.Custom_Field = "abc"');
  assert.equal(f('(NOT host_name="john")'), '( NOT host_name = "john" )');
  assert.equal(
    f('(bytes_in>=100)AND(host_name=~"web[0-9]+")'),
    '( bytes_in >= 100 ) AND\n( host_name =~ "web[0-9]+" )',
  );
  assert.equal(
    f('((a=1)OR(b:"x*"))AND(NOT c<=2)'),
    '(\n\t( a = 1 ) OR\n\t( b : "x*" )\n) AND\n( NOT c <= 2 )',
  );
  assert.equal(f('host_name   =   "john"'), 'host_name = "john"');
  assert.equal(f('x_forwarded_for   EXISTS'), 'x_forwarded_for EXISTS');
  const c = new cql.CqlCompiler({ host_name: 'string', status: 'number' });
  assert.equal(c.format('(host_name="john")AND(status=(401,403))'), '( host_name = "john" ) AND\n( status = (401, 403) )');
});

test('bad arguments and the compiler method', () => {
  const tree = cql.parse('a = 1');
  assert.throws(() => cql.format(tree, { indent: 'x' }), TypeError);
  assert.throws(() => cql.format(tree, { indent: 2 }), TypeError);
  assert.throws(() => cql.format(tree, '  '), TypeError);
  const c = new cql.CqlCompiler({ a: 'number' }, { allowRaw: false });
  assert.equal(c.format('(a = 1) and (raw.x = 2)'), '( a = 1 ) AND\n( raw.x = 2 )'); // only the syntax matters
  assert.equal(c.format('a = '), null);
  assert.throws(() => c.format(null), TypeError);
  assert.throws(() => c.format('a = ', { indent: 'x' }), TypeError); // bad options throw before the syntax error
});
