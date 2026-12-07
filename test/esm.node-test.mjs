// The package as an ES module consumer sees it (e.g. an Express app with
// "type": "module", or a bundler such as Angular's esbuild).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as esm from '@reflective-technology/cql';
import { CqlCompiler, CqlError, parse } from '@reflective-technology/cql';

const require = createRequire(import.meta.url);
const cjs = require('@reflective-technology/cql');

test('import resolves to lib/esm, require to lib/cjs', () => {
  assert.match(fileURLToPath(import.meta.resolve('@reflective-technology/cql')), /[\\/]lib[\\/]esm[\\/]index\.js$/);
  assert.match(require.resolve('@reflective-technology/cql'), /[\\/]lib[\\/]cjs[\\/]index\.js$/);
});

test('ESM and CommonJS export the same names', () => {
  assert.deepEqual(Object.keys(esm).sort(), Object.keys(cjs).sort());
});

test('CqlCompiler works through the ESM entry', () => {
  const compiler = new CqlCompiler({ host_name: 'string', src: 'ip' });
  const r = compiler.convert('(host_name : "web*") AND (NOT src : "10.0.0.0/8")', 'opensearch');
  assert.equal(r.ok, true);
  assert.deepEqual(r.query, {
    bool: {
      filter: [
        { wildcard: { host_name: { value: 'web*' } } },
        { bool: { must_not: [{ term: { src: { value: '10.0.0.0/8' } } }] } },
      ],
    },
  });
  assert.deepEqual(compiler.parse('"web"').errors.map((e) => e.code), ['missing_field']);
});

test('errors thrown by the ESM build are the ESM CqlError', () => {
  assert.throws(() => parse('host_name = '), (e) => e instanceof CqlError && e.code !== undefined);
});
