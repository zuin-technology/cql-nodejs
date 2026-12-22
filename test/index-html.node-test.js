'use strict';

// index.html is not run by the other tests; check what it hands to the library.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const cql = require('..');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const literal = (name) => vm.runInNewContext('(' + html.match(new RegExp(`var ${name} = (\\[[\\s\\S]*?\\]|\\{[\\s\\S]*?\\});`))[1] + ')');
const FIELDS = literal('DEFAULT_FIELDS');

test('the field-list check in index.html accepts the default fields and refuses a bad type', () => {
  const probe = html.match(/CQL\.validate\(([^;]*), f\);/)[1];
  const run = (f) => vm.runInNewContext(`CQL.validate(${probe}, f)`, { CQL: cql, f });
  assert.deepEqual(JSON.parse(JSON.stringify(run(FIELDS))), []);
  assert.throws(() => run({ a: 'keyword' }), /Unknown field type/);
});

test('index.html examples are all valid', () => {
  const examples = literal('EXAMPLES');
  assert.ok(examples.length > 0);
  for (const q of examples) assert.deepEqual(cql.check(q, FIELDS).errors, [], q);
});

test('index.html only calls what the package has', () => {
  const compiler = new cql.CqlCompiler({});
  const called = [...html.matchAll(/\b(CQL|compiler)\.([A-Za-z]+)\(/g)].map((m) => [m[1], m[2]]);
  assert.ok(called.length > 0);
  for (const [owner, name] of called) {
    assert.equal(typeof (owner === 'CQL' ? cql : compiler)[name], 'function', `${owner}.${name}`);
  }
});

test('the custom raw field form in index.html offers types setRawFields takes and checks names as it does', () => {
  const name = vm.runInNewContext(html.match(/var RAW_NAME = (\/.*\/);/)[1]);
  const types = literal('RAW_TYPES');
  const compiler = new cql.CqlCompiler({});
  for (const type of types) assert.doesNotThrow(() => compiler.setRawFields({ 'raw.x': type }), type);
  const names = ['x', 'original_src', '_a', '@ts', 'a.b', 'A1.b_2', 'a.@b', '1a', 'a.1b', 'a-b', 'a.', '.a', 'a..b', 'a b', '', 'é'];
  for (const n of names) {
    let accepted = true;
    try { compiler.setRawFields({ ['raw.' + n]: 'string' }); } catch { accepted = false; }
    assert.equal(name.test(n), accepted, n);
  }
});

// What the page starts with comes from savedState, which has no DOM in it: the
// part of the script before the first DOM call is run here with a `load` of our own.
const prelude = (() => {
  const from = html.indexOf("(function () {\n  'use strict';\n");
  const to = html.indexOf('\n  var $ = function (id)');
  assert.ok(from !== -1 && to > from, 'the part of the script before the DOM calls was not found');
  return html.slice(from + "(function () {\n".length, to);
})();
function start(saved) {
  const read = [];
  const load = (key) => { read.push(key); return key in saved ? saved[key] : null; };
  const state = vm.runInNewContext(`(function () {\n${prelude}\n  return savedState(load);\n})()`, { load });
  return { state: JSON.parse(JSON.stringify(state)), read };
}
const DEFAULT_TEXT = JSON.stringify(FIELDS, null, 2);
// The default list of the page published before a12dfda, which "還原預設" saved there.
const EARLIER_FIELDS = {
  host_name: 'string', status: 'number', src: 'ip', dest: 'ip', is_blocked: 'boolean',
  dest_port: 'number', bytes_in: 'number', http_method: 'string', uri_path: 'string',
  uri_query: 'string', http_user_agent: 'string', http_referrer: 'string',
  x_forwarded_for: 'string', process_path: 'string', x: 'string',
  'alert.alert_subject': 'string', 'alert.severity': 'string', timestamp: 'time',
};
const EARLIER_TEXT = JSON.stringify(EARLIER_FIELDS, null, 2);
// The same list with the names of today.
const RENAMED_TEXT = JSON.stringify(Object.fromEntries(Object.entries(EARLIER_FIELDS).map(([name, type]) =>
  [{ 'alert.alert_subject': 'doc.subject', 'alert.severity': 'doc.severity' }[name] ?? name, type])), null, 2);

test('index.html starts with the default list and the first example when nothing is saved', () => {
  const { state, read } = start({});
  assert.deepEqual(state, {
    fields: DEFAULT_TEXT, query: literal('EXAMPLES')[0], rawFields: {}, autocomplete: true, allowRaw: true,
  });
  assert.deepEqual([...new Set(read)].sort(), ['cql.allowRaw', 'cql.autocomplete', 'cql.fields', 'cql.query', 'cql.rawFields']);
});

test('index.html keeps a saved field list, with the two earlier names of the default list renamed', () => {
  // "還原預設" on the earlier page saved its default list: every field of it is kept.
  assert.equal(start({ 'cql.fields': EARLIER_TEXT }).state.fields, RENAMED_TEXT);
  assert.deepEqual(Object.keys(JSON.parse(RENAMED_TEXT)).filter((name) => /^(alert|doc)\./.test(name)), ['doc.subject', 'doc.severity']);
  // A list the visitor edited keeps its other fields, their order and the types the visitor gave.
  const edited = JSON.stringify({ host_name: 'string', 'alert.severity': 'number', mine: 'ip', 'Alert.Alert_Subject': 'string' });
  assert.equal(start({ 'cql.fields': edited }).state.fields,
    JSON.stringify({ host_name: 'string', 'doc.severity': 'number', mine: 'ip', 'doc.subject': 'string' }, null, 2));
  // Every example passes with either list.
  for (const text of [EARLIER_TEXT, DEFAULT_TEXT]) {
    const fields = JSON.parse(start({ 'cql.fields': text }).state.fields);
    for (const q of literal('EXAMPLES')) assert.deepEqual(cql.check(q, fields).errors, [], q);
  }
});

test('index.html leaves a saved field list as it is when there is nothing to rename', () => {
  for (const text of [
    '{"a":"string"}', // not reformatted
    '{ "host_name": "string",', // left in the middle of an edit: not JSON
    '["alert.severity"]', 'null', '"alert.severity"',
    '{"alert.severity":"string","doc.severity":"number"}', // the new name is taken: nothing is overwritten
    '{"alert.other":"string"}',
  ]) assert.equal(start({ 'cql.fields': text }).state.fields, text, text);
  assert.equal(start({ 'cql.fields': '' }).state.fields, DEFAULT_TEXT);
});

test('index.html keeps the saved query unless it uses an earlier name of the default list', () => {
  const first = literal('EXAMPLES')[0];
  for (const q of ['status = 404', '', 'alert.other = "x"', '(host_name = "a") AND (']) {
    assert.equal(start({ 'cql.query': q }).state.query, q, q);
  }
  for (const q of ['(alert.alert_subject : "*brute*") AND (src = "192.168.1.65")', 'ALERT.Severity = "high"']) {
    assert.equal(start({ 'cql.query': q }).state.query, first, q);
  }
});

test('index.html reads the other saved settings as before', () => {
  const on = start({ 'cql.autocomplete': '1', 'cql.allowRaw': '1' }).state;
  assert.deepEqual([on.autocomplete, on.allowRaw], [true, true]);
  const off = start({ 'cql.autocomplete': '0', 'cql.allowRaw': '0' }).state;
  assert.deepEqual([off.autocomplete, off.allowRaw], [false, false]);
  const raw = { 'raw.port': 'number', 'raw.a.b': 'ip' };
  assert.deepEqual(start({ 'cql.rawFields': JSON.stringify(raw) }).state.rawFields, raw);
  for (const bad of ['{"port":"number"}', '{"raw.port":"keyword"}', '{"raw.a-b":"string"}', '[]', 'null', '{']) {
    assert.deepEqual(start({ 'cql.rawFields': bad }).state.rawFields, {}, bad);
  }
});

// savedState is the only reader: a second read of localStorage, or of a key
// outside savedState, would not go through the checks above.
test('index.html reads what it saved only through savedState', () => {
  const rest = html.replace(prelude, '');
  assert.equal(html.match(/\blocalStorage\b/g).length, 2, 'localStorage is used outside store() and load()');
  assert.deepEqual(rest.match(/\bload\([^)]*\)/g), ['load(key)']); // its definition
  assert.equal(rest.match(/\bsavedState\(load\)/g).length, 1);
  for (const use of ['fieldsEl.value = saved.fields;', 'queryEl.value = saved.query;', 'rawFields = saved.rawFields;',
    'acOn.checked = saved.autocomplete;', "$('allowRaw').checked = saved.allowRaw;"]) {
    assert.ok(rest.includes(use), use);
  }
  // What the page writes: the same five keys.
  assert.deepEqual([...new Set([...rest.matchAll(/\bstore\('([^']+)'/g)].map((m) => m[1]))].sort(),
    ['cql.allowRaw', 'cql.autocomplete', 'cql.fields', 'cql.query', 'cql.rawFields']);
});

// The page is the demo site as well as a file in a clone, so what it says when
// dist/cql.js did not load is read by visitors: nothing they cannot act on.
test('index.html tells a visitor, not a developer, that the validator did not load', () => {
  const block = html.match(/if \(typeof CQL === 'undefined'\) \{([\s\S]*?)\n  \}/)[1];
  const message = block.match(/textContent = '([^']+)'/)[1];
  assert.doesNotMatch(message, /npm|dist|\.js|build/i);
  assert.match(message, /重新整理/);
});

// The version beside the title is the one of the bundle the page loaded. It is
// not written in the page, where it would be forgotten at the next release.
test('index.html shows the version of the package from the bundle, beside the title', () => {
  assert.match(html, /<h1>CQL 驗證器 <span class="version" id="version"><\/span><\/h1>/);
  assert.ok(html.includes("$('version').textContent = typeof CQL_VERSION === 'string' ? 'v' + CQL_VERSION : '';"));
  const { version } = require('../package.json');
  assert.doesNotMatch(html, new RegExp(`(?<![\\d.])${version.replaceAll('.', '\\.')}(?![\\d.])`));
});
