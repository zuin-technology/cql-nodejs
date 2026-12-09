'use strict';

// The demo site (GitHub Pages) is built by scripts/build-site.js: the demo page and
// the browser bundle it loads. The rest of the repository is not on the site.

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

test('the site is the demo page and the browser bundle, and nothing else', (t) => {
  const dir = path.join(tempDir(t), 'site');
  const r = buildSite(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(files(dir), ['dist/cql.js', 'index.html']);
  for (const file of files(dir)) {
    assert.deepEqual(fs.readFileSync(path.join(dir, file)), fs.readFileSync(path.join(ROOT, file)), file);
  }
});

test('every file the demo page loads is in the site', (t) => {
  const dir = path.join(tempDir(t), 'site');
  assert.equal(buildSite(dir).status, 0);
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const local = [...html.matchAll(/\b(?:src|href)="([^"]+)"/g)].map((m) => m[1])
    .filter((ref) => !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref));
  assert.ok(local.includes('dist/cql.js'), 'index.html should load dist/cql.js');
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
