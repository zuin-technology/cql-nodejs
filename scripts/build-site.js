'use strict';

/**
 * Copy the demo site into a directory: the demo page, the browser bundle it
 * loads, the language rules it links to and the test cases the rules refer to.
 * GitHub Pages publishes that directory (.github/workflows/pages.yml), so
 * nothing else of the repository is on the site.
 *
 *   node scripts/build-site.js <directory>   a new or empty directory
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FILES = ['index.html', 'dist/cql.js', 'cql-v3.md', 'spec/cases.json'];

const out = process.argv[2];
if (!out) {
  console.error('usage: node scripts/build-site.js <directory>');
  process.exit(1);
}
if (fs.existsSync(out) && fs.readdirSync(out).length > 0) {
  console.error(`${out} is not empty`);
  process.exit(1);
}
for (const file of FILES) {
  const to = path.join(out, file);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(path.join(ROOT, file), to);
}
