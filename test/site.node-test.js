'use strict';

// The demo site (GitHub Pages) is built by scripts/build-site.js: the demo page, the
// browser bundle it loads, the language rules it links to and the test cases the
// rules refer to. The rest of the repository is not on the site.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'build-site.js');

function buildSite(dir) {
  return spawnSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8' });
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cql-site-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Every file under dir, as sorted paths with `/`. */
function files(dir, prefix = '') {
  return fs.readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name), `${prefix}${e.name}/`) : [prefix + e.name]))
    .sort();
}

test('the site is the demo page, its bundle, the language rules and their cases, and nothing else', (t) => {
  const dir = path.join(tempDir(t), 'site');
  const r = buildSite(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(files(dir), ['cql-v3.md', 'dist/cql.js', 'index.html', 'spec/cases.json']);
  for (const file of files(dir)) {
    assert.deepEqual(fs.readFileSync(path.join(dir, file)), fs.readFileSync(path.join(ROOT, file)), file);
  }
});

test('every file the demo page loads or links to is in the site', (t) => {
  const dir = path.join(tempDir(t), 'site');
  assert.equal(buildSite(dir).status, 0);
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const local = [...html.matchAll(/\b(?:src|href)="([^"]+)"/g)].map((m) => m[1])
    .filter((ref) => !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref));
  assert.ok(local.includes('dist/cql.js'), 'index.html should load dist/cql.js');
  assert.ok(local.includes('cql-v3.md'), 'index.html should link to the rules it refers to');
  // A file the page names in its text but does not link to is one a visitor cannot open.
  const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]+>/g, ' ');
  const named = [...new Set(text.match(/[\w./-]+\.(?:md|json|js|ts|html)\b/g) ?? [])];
  assert.deepEqual(named.filter((file) => !local.includes(file)), []);
  // The rules are read on the site as they are, so the files they name must be there too.
  const rules = fs.readFileSync(path.join(dir, 'cql-v3.md'), 'utf8');
  const inRules = [...new Set(rules.match(/[\w./-]+\.(?:md|json|js|ts|html)\b/g) ?? [])];
  assert.ok(inRules.includes('spec/cases.json'), 'cql-v3.md should name spec/cases.json');
  assert.deepEqual(inRules.filter((file) => !fs.existsSync(path.join(dir, file))), []);
  assert.deepEqual(local.filter((ref) => !fs.existsSync(path.join(dir, ref.split(/[?#]/)[0]))), []);
});

test('it refuses a directory that has files, and leaves them alone', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'keep.txt'), 'x');
  const r = buildSite(dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not empty/);
  assert.deepEqual(files(dir), ['keep.txt']);
  assert.equal(buildSite('').status, 1);
});

test('the Pages workflow publishes the directory the script builds, not the repository', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'pages.yml'), 'utf8');
  assert.match(workflow, /^\s+run: node scripts\/build-site\.js _site$/m);
  assert.match(workflow, /^\s+path: _site$/m);
});
