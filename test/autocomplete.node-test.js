'use strict';

// Autocomplete (src/autocomplete.ts): simulate typing and picking, then check the result with the library.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const cql = require('..');
const AC = { getContext: (t, c, f) => cql.suggest(t, c, f), suggest: cql.suggest, apply: cql.applySuggestion,
  finishValue: cql.finishValue, typeChar: cql.typeChar };

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const FIELDS = vm.runInNewContext('(' + html.match(/var DEFAULT_FIELDS = (\{[\s\S]*?\});/)[1] + ')');

/** A tiny editor: text with the caret marked by "|". */
function editor(start) {
  const at = start.indexOf('|');
  const s = {
    text: at < 0 ? start : start.slice(0, at) + start.slice(at + 1),
    caret: at < 0 ? start.length : at,
  };
  const set = (r) => { s.text = r.text; s.caret = r.caret; };
  return {
    get state() { return s.text.slice(0, s.caret) + '|' + s.text.slice(s.caret); },
    get text() { return s.text; },
    context: () => AC.getContext(s.text, s.caret, FIELDS),
    suggest: () => AC.suggest(s.text, s.caret, FIELDS),
    type(chars) {
      for (const ch of chars) {
        const r = AC.typeChar(s.text, s.caret, FIELDS, ch);
        if (r) { set(r); continue; }
        s.text = s.text.slice(0, s.caret) + ch + s.text.slice(s.caret);
        s.caret++;
      }
      return this;
    },
    pick(label, detail) {
      const options = AC.suggest(s.text, s.caret, FIELDS).options;
      const o = options.find((x) => x.value === label && (detail === undefined || x.detail === detail));
      assert.ok(o, `no option ${label} at ${this.state}; have ${options.map((x) => x.value + '/' + x.detail).join(', ')}`);
      set(AC.apply(s.text, s.caret, FIELDS, o));
      return this;
    },
    enter() {
      const r = AC.finishValue(s.text, s.caret, FIELDS);
      assert.ok(r, `finishValue did nothing at ${this.state}`);
      set(r);
      return this;
    }
  };
}

const valid = (q) => assert.deepEqual(cql.check(q.trim(), FIELDS).errors, [], q);

test('steps: field, operator, value, next', () => {
  const step = (t) => editor(t).context().step;
  assert.equal(step('|'), 'field');
  assert.equal(step('host|'), 'field');
  assert.equal(step('host_name |'), 'operator');
  assert.equal(step('host_name =|'), 'value');
  assert.equal(step('status=40|'), 'value');
  assert.equal(step('host_name = "a b|'), 'value');
  assert.equal(step('host_name = "a" |'), 'next');
  assert.equal(step('host_name = "a (b" |'), 'next');
  assert.equal(step('status = (401, 403) |'), 'next');
  assert.equal(step('status = (401, 40|'), 'value');
  assert.equal(step('(status = 401) |'), 'next');
  assert.equal(step('(status = 401) AN|'), 'next');
  assert.equal(step('(status = 401) AND |'), 'field');
  assert.equal(step('(status = 401) AND (|'), 'field');
  assert.equal(step('(NOT |'), 'field');
  assert.equal(step('(NOT src |'), 'operator');
  assert.equal(step('x EXISTS |'), 'next');
  assert.equal(step('host_name = "a) AND (b|'), 'value');
});

test('field options: listed fields, time fields left out, raw.', () => {
  const labels = (t) => editor(t).suggest().options.map((o) => o.value);
  assert.ok(!labels('|').includes('timestamp'));
  assert.ok(labels('|').includes('raw.'));
  assert.deepEqual(labels('dest|').slice(0, 2), ['dest', 'dest_port']);
  assert.ok(labels('PORT|').includes('dest_port'));
  assert.deepEqual(labels('raw.Port|'), ['raw.Port']);
  assert.deepEqual(editor('raw.|').suggest().hints.length, 1);
});

test('operator options follow the field type', () => {
  const ops = (t) => editor(t).suggest().options.map((o) => o.value);
  assert.deepEqual(ops('host_name |'), ['NOT', '=', ':', '=~', 'EXISTS']);
  assert.deepEqual(ops('status |'), ['NOT', '=', '>', '>=', '<', '<=', 'EXISTS']);
  assert.deepEqual(ops('src |'), ['NOT', '=', ':', '>', '>=', '<', '<=', 'EXISTS']);
  assert.deepEqual(ops('is_blocked |'), ['NOT', '=', 'EXISTS']);
  assert.deepEqual(ops('raw.x |'), ['NOT', '=', ':', '=~', '>', '>=', '<', '<=', 'EXISTS']);
  assert.deepEqual(ops('(NOT status |'), ['=', '>', '>=', '<', '<=', 'EXISTS']);
  assert.deepEqual(ops('HOST_NAME e|'), ['EXISTS']);
  assert.deepEqual(ops('timestamp |'), []);
  assert.deepEqual(ops('nope |'), []);
  assert.equal(editor('nope |').suggest().hints.length, 1);
});

test('build a query by picking and typing', () => {
  const e = editor('|').type('hos').pick('host_name').pick(':');
  assert.equal(e.state, 'host_name : "|"');
  e.type('john*').enter().pick('AND');
  assert.equal(e.state, '( host_name : "john*" ) AND ( | )');
  e.type('sta').pick('status').pick('>=').type('500').enter();
  assert.equal(e.state, '( host_name : "john*" ) AND ( status >= 500 ) |');
  valid(e.text);
});

test('AND after AND stays flat; OR then offers wrapping all or the last condition', () => {
  const base = () => editor('|').pick('status').pick('=').type('1').enter()
    .pick('AND').pick('status').pick('=').type('2').enter();
  const flat = base().pick('AND').pick('status').pick('=').type('3').enter();
  assert.equal(flat.text, '( status = 1 ) AND ( status = 2 ) AND ( status = 3 ) ');
  valid(flat.text);

  const all = base().pick('OR', '包住前面全部條件').pick('status').pick('=').type('3').enter();
  assert.equal(all.text, '(( status = 1 ) AND ( status = 2 )) OR ( status = 3 ) ');
  valid(all.text);

  // The caret stays inside the new OR group, so another OR joins it.
  const last = base().pick('OR', '只接最後一個條件').pick('status').pick('=').type('3').enter();
  assert.equal(last.state, '( status = 1 ) AND (( status = 2 ) OR ( status = 3 ) |)');
  valid(last.text);
  last.pick('OR', '符合其中一個就好').pick('status').pick('=').type('4').enter();
  assert.equal(last.text, '( status = 1 ) AND (( status = 2 ) OR ( status = 3 ) OR ( status = 4 ) )');
  valid(last.text);
});

test('AND/OR typed inside a one-condition group goes after the group', () => {
  const e = editor('( host_name = "a" | )').pick('OR');
  assert.equal(e.state, '( host_name = "a" ) OR ( | )');
});

test('NOT wraps the condition, or joins a group it already starts', () => {
  const top = editor('|').pick('src').pick('NOT');
  assert.equal(top.state, '( NOT src |)');
  top.pick(':').type('10.0.0.0/8').enter();
  assert.equal(top.state, '( NOT src : "10.0.0.0/8" ) |');
  valid(top.text);

  const inGroup = editor('( status = 1 ) AND ( | )').pick('src').pick('NOT');
  assert.equal(inGroup.state, '( status = 1 ) AND ( NOT src |)');
  inGroup.pick('=').type('1.1.1.1').enter();
  valid(inGroup.text);
});

test('comma outside quotes starts or extends a value list; inside quotes it is typed', () => {
  const nums = editor('|').pick('status').pick('=').type('401,403,404').enter();
  assert.equal(nums.text, 'status = (401, 403, 404) ');
  valid(nums.text);

  const strings = editor('host_name : "john*"|').type(',jane*');
  assert.equal(strings.state, 'host_name : ("john*", "jane*|")');
  strings.enter();
  assert.equal(strings.state, 'host_name : ("john*", "jane*") |');
  valid(strings.text);

  const inQuote = editor('uri_query = "id=1|"').type(',2');
  assert.equal(inQuote.state, 'uri_query = "id=1,2|"');

  assert.equal(AC.typeChar('status > 1', 10, FIELDS, ','), null);
  assert.equal(editor('status = (1, 2)|').type(',3').state, 'status = (1, 2, 3|)');
});

test('Enter closes an open quote and value list', () => {
  assert.equal(editor('host_name = "abc|').enter().state, 'host_name = "abc" |');
  assert.equal(editor('status = (1, 2|').enter().state, 'status = (1, 2) |');
  assert.equal(editor('host_name = ("a", "b|').enter().state, 'host_name = ("a", "b") |');
  assert.equal(AC.finishValue('host_name = ', 12, FIELDS), null);
});

test('booleans, EXISTS and raw fields', () => {
  const b = editor('|').pick('is_blocked').pick('=').pick('true');
  assert.equal(b.text, 'is_blocked = true ');
  valid(b.text);

  const ex = editor('x_forwarded_for |').pick('EXISTS');
  assert.equal(ex.state, 'x_forwarded_for EXISTS |');
  valid(ex.text);

  const raw = editor('|').pick('raw.').type('path').pick('raw.path').pick(':');
  assert.equal(raw.state, 'raw.path : "|"');
  raw.type('/api/*').enter();
  valid(raw.text);
  assert.equal(editor('raw.port |').pick('>').state, 'raw.port > |');
});

test('escaped quotes and parentheses inside strings do not confuse the context', () => {
  assert.equal(editor('http_user_agent = "say \\"hi\\" (x" |').context().step, 'next');
  assert.equal(editor('http_user_agent = "say \\"hi|').context().step, 'value');
});

test('CqlCompiler methods use its field list; Map field lists work', () => {
  const compiler = new cql.CqlCompiler(new Map(Object.entries(FIELDS)));
  const r = compiler.suggest('Host_Name ', 10);
  assert.deepEqual(r.field, { name: 'host_name', type: 'string' });
  const op = r.options.find((o) => o.value === ':');
  assert.deepEqual(compiler.applySuggestion('Host_Name ', 10, op), { text: 'Host_Name : ""', caret: 13 });
  assert.deepEqual(compiler.finishValue('status = 4', 10), { text: 'status = 4 ', caret: 11 });
  assert.deepEqual(compiler.typeChar('status = 4', 10, ','), { text: 'status = (4, )', caret: 13 });
});

test('the result: step, where the replaced word starts, codes for translation', () => {
  const r = cql.suggest('(status = 1) AN', 15, FIELDS);
  assert.equal(r.step, 'next');
  assert.equal(r.replaceStart, 13);
  assert.equal(r.keyword, 'AN');
  assert.deepEqual(r.options, [{ kind: 'logic', value: 'AND', code: 'and', detail: '兩個條件都要符合', mode: 'plain' }]);
  const v = cql.suggest('src : ', 6, FIELDS);
  assert.deepEqual(v.hints.map((h) => h.code), ['value_cidr', 'multi_value']);
  for (const h of v.hints) assert.equal(typeof h.message, 'string');
  const ops = cql.suggest('raw.x ', 6, FIELDS).options;
  for (const o of ops) assert.ok(o.code && o.detail, o.value);
});

test('bad arguments are TypeErrors', () => {
  assert.throws(() => cql.suggest(null, 0, FIELDS), TypeError);
  assert.throws(() => cql.suggest('a', 2, FIELDS), TypeError);
  assert.throws(() => cql.suggest('a', -1, FIELDS), TypeError);
  assert.throws(() => cql.suggest('a', 0.5, FIELDS), TypeError);
  assert.throws(() => cql.suggest('a', 1, { a: 'keyword' }), /Unknown field type/);
  assert.deepEqual(cql.suggest('', 0, {}).options.map((o) => o.value), ['raw.']);
});

test('typing the quotes and parentheses yourself gives the same query as relying on the inserted ones', () => {
  const typed = (start, chars) => editor(start).type(chars).text;
  // After picking ':' the text is host_name : "|"
  assert.equal(typed('host_name : "|"', '"john*"'), 'host_name : "john*"');
  assert.equal(typed('host_name : "|"', '("john*", "jane*")'), 'host_name : ("john*", "jane*")');
  assert.equal(typed('uri_query = "|"', '("id=1,2,3", "id=4")'), 'uri_query = ("id=1,2,3", "id=4")');
  assert.equal(typed('src : "|"', '("10.0.0.0/8", "192.168.0.0/16")'), 'src : ("10.0.0.0/8", "192.168.0.0/16")');
  assert.equal(typed('host_name = "a"|', ',"b")'), 'host_name = ("a", "b")');
  assert.equal(typed('status = |', '(401, 403)'), 'status = (401, 403)');
  assert.equal(typed('status = |', '401, 403'), 'status = (401, 403)');
  // After picking AND the text is ( ... ) AND ( | )
  assert.equal(typed('( status = 1 ) AND ( | )', 'status = 2)'), '( status = 1 ) AND ( status = 2 )');
  for (const q of ['host_name : ("john*", "jane*")', 'uri_query = ("id=1,2,3", "id=4")', 'status = (401, 403)']) valid(q);
});

test('typeChar leaves a character alone where it is ordinary text', () => {
  assert.equal(AC.typeChar('host_name = "a\\', 15, FIELDS, '"'), null); // escaped quote
  assert.equal(AC.typeChar('host_name = "a', 14, FIELDS, '"'), null); // no quote to move past
  assert.equal(AC.typeChar('( a = (1) ', 10, FIELDS, ')'), null); // unbalanced: the ) is needed
  assert.equal(AC.typeChar('host_name = "x"', 14, FIELDS, '('), null); // not an empty value
  assert.equal(AC.typeChar('status > ""', 10, FIELDS, '('), null); // > takes one value
  assert.equal(AC.typeChar('status = 1 ', 11, FIELDS, ' '), null);
  assert.equal(AC.typeChar('a', 1, FIELDS, 'x'), null);
  assert.equal(AC.typeChar('host_name = ("a", "b")', 18, FIELDS, ','), null); // before an existing value
});

test('no options when the caret is right before more text', () => {
  const opts = (t) => editor(t).suggest().options.map((o) => o.value);
  assert.deepEqual(opts('|status = 404'), []);
  assert.deepEqual(opts('ho|st = "a"'), []);
  assert.deepEqual(opts('status |= 1'), []);
  assert.deepEqual(opts('status = 1 AN|D'), []);
  assert.deepEqual(opts('(status = 1) |AND (status = 2)'), []);
  assert.ok(opts('(|)').length > 0);
  assert.ok(opts('status |').length > 0);
});

test('with conditions after the caret, OR offers only wrapping the last condition', () => {
  const r = editor('(status = 1) | AND (status = 2)').suggest().options;
  assert.deepEqual(r.map((o) => o.value + '/' + o.mode), ['AND/plain', 'OR/last']);
  const e = editor('(status = 1) | AND (status = 2)').pick('OR').pick('status').pick('=').type('3').enter();
  valid(e.text);
});

test('Enter in the middle of a value or after a backslash does nothing', () => {
  assert.equal(AC.finishValue('host_name = "abc"', 15, FIELDS), null);
  assert.equal(AC.finishValue('status = (1, 2)', 11, FIELDS), null);
  assert.equal(AC.finishValue('host_name = "a\\', 15, FIELDS), null);
  assert.equal(AC.typeChar('host_name = "a"', 14, FIELDS, '"').caret, 15);
});

test('a Regex that starts with a group, typed with or without the quote', () => {
  const a = editor('|').pick('uri_path').pick('=~').type('(api|admin)/.*').enter();
  assert.equal(a.text, 'uri_path =~ "(api|admin)/.*" ');
  valid(a.text);
  const b = editor('|').pick('uri_path').pick('=~').type('"(a|b)"');
  assert.equal(b.text, 'uri_path =~ "(a|b)"');
  valid(b.text);
  const c = editor('|').pick('http_user_agent').pick('=').type('"(compatible)"');
  assert.equal(c.text, 'http_user_agent = "(compatible)"');
});

test('an empty string can be typed and left', () => {
  const e = editor('|').pick('x_forwarded_for').pick('=').type('"" AND');
  assert.equal(e.state, 'x_forwarded_for = "" AND|');
  assert.equal(editor('x = "|"').enter().state, 'x = "" |');
  valid('x_forwarded_for = ""');
});

test('AND/OR inside field names is not logic', () => {
  const opts = (t) => editor(t).suggest().options.map((o) => o.value + '/' + o.mode);
  assert.deepEqual(opts('raw.or = 1 |'), ['AND/plain', 'OR/plain']);
  assert.deepEqual(opts('(raw.and = 1) OR (status = 2) |'), ['AND/all', 'AND/last', 'OR/plain']);
  const e = editor('raw.or = 1 |').pick('AND');
  assert.equal(e.state, '( raw.or = 1 ) AND ( | )');
});

test('Enter and comma in an unfinished value list', () => {
  assert.equal(editor('status = (401, 403, |)').enter().state, 'status = (401, 403) |');
  assert.equal(editor('status = (401, |)').enter().state, 'status = 401 |');
  assert.equal(editor('host_name = ("a", "|")').enter().state, 'host_name = "a" |');
  assert.equal(editor('host_name = ("a|').enter().state, 'host_name = "a" |');
  assert.equal(AC.finishValue('status = (', 10, FIELDS), null);
  assert.equal(editor('status = (|').type(',').state, 'status = (|');
  assert.equal(editor('status = (401, |)').type(',').state, 'status = (401, |)');
  valid(editor('|').pick('status').pick('=').type('401 , 403').enter().text);
  assert.equal(editor('status = (1, 2) |').type(',3').state, 'status = (1, 2, 3|) ');
});

test('time and date fields get their own hint', () => {
  const codes = (t) => editor(t).suggest().hints.map((h) => h.code);
  assert.deepEqual(codes('timestamp |'), ['unsupported_field']);
  assert.deepEqual(codes('timestamp = |'), ['unsupported_field']);
  assert.deepEqual(codes('nope = |'), ['unknown_field']);
});

test('long queries stay fast', () => {
  const q = Array.from({ length: 1000 }, (_, i) => `(status = ${i})`).join(' AND ') + ' ';
  const t = process.hrtime.bigint();
  for (let i = 0; i < 10; i++) cql.suggest(q, q.length, FIELDS);
  assert.ok(Number(process.hrtime.bigint() - t) / 1e6 / 10 < 30, 'suggest on 1000 conditions');
});

test('allowRaw: false hides raw. and flags a raw. field', () => {
  const strict = new cql.CqlCompiler(FIELDS, { allowRaw: false });
  const values = (r) => r.options.map((o) => o.value);
  assert.ok(!values(strict.suggest('', 0)).includes('raw.'));
  assert.deepEqual(values(strict.suggest('ra', 2)), []);
  assert.deepEqual(strict.suggest('raw.', 4).hints.map((h) => h.code), ['raw_not_allowed']);
  assert.deepEqual(strict.suggest('raw.x ', 6).hints.map((h) => h.code), ['raw_not_allowed']);
  assert.deepEqual(values(strict.suggest('raw.x ', 6)), []);
  assert.equal(strict.suggest('nope ', 5).hints[0].message, '欄位清單沒有這個欄位');
  assert.deepEqual(cql.suggest('raw.x ', 6, FIELDS, { allowRaw: false }).hints.map((h) => h.code), ['raw_not_allowed']);
  assert.ok(values(cql.suggest('', 0, FIELDS)).includes('raw.'));
  assert.throws(() => cql.suggest('', 0, FIELDS, { allowRaw: 'no' }), TypeError);
  assert.throws(() => cql.typeChar('', 0, FIELDS, 'a', { allowRaw: 'no' }), TypeError);
});

test('Enter inside a value list that goes on after the caret does nothing', () => {
  assert.equal(AC.finishValue('host_name = ("john", "jane")', 18, FIELDS), null);
  assert.equal(AC.finishValue('status = (1, 2)', 12, FIELDS), null);
  assert.equal(AC.finishValue('(status = (401, 403, 404)) AND (x = "a")', 20, FIELDS), null);
  assert.equal(editor('status = ( 1 , 2| )').enter().state, 'status = ( 1 , 2) |');
  assert.equal(editor('status = (1, 2|)').enter().state, 'status = (1, 2) |');
});

test('no AND/OR after an existing AND/OR that joins the next condition', () => {
  const opts = (t) => editor(t).suggest().options.map((o) => o.value);
  assert.deepEqual(opts('(a = 1) AND| (b = 2)'), []);
  assert.deepEqual(opts('((status = 1) OR| (status = 2)) AND (x = "a")'), []);
  assert.deepEqual(opts('(status = 1) | AND (status = 2)'), ['AND', 'OR']);
});

test('an exact field name comes first', () => {
  // Lists of its own: the default list of index.html once had a field x only for this.
  assert.equal(cql.suggest('x', 1, { x_forwarded_for: 'string', x: 'string' }).options[0].value, 'x');
  assert.equal(cql.suggest('dest', 4, { dest_port: 'number', dest: 'ip' }).options[0].value, 'dest');
});

test('no field, operator or value choices before an existing value or operator', () => {
  const opts = (t) => editor(t).suggest().options.map((o) => o.value);
  assert.deepEqual(opts('is_blocked =| true'), []);
  assert.deepEqual(opts('status | = 1'), []);
  assert.deepEqual(opts('(| status = 1)'), []);
  assert.ok(opts('is_blocked = |)').length > 0);
});

test('boolean values: none inside a quote, and a list ends with Enter', () => {
  assert.deepEqual(cql.suggest('is_blocked = "t', 15, FIELDS).options, []);
  const b = editor('is_blocked = (t|').pick('true');
  assert.equal(b.state, 'is_blocked = (true |');
  assert.deepEqual(b.suggest().options, []);
  assert.equal(b.enter().state, 'is_blocked = true |');
  const two = editor('is_blocked = (true |').type(',').pick('false');
  assert.equal(two.state, 'is_blocked = (true, false |');
  assert.equal(two.enter().state, 'is_blocked = (true, false) |');
});

test('Enter closes a list right after its last item', () => {
  assert.equal(editor('status = (1, 2 |').enter().state, 'status = (1, 2) |');
  assert.equal(editor('status = ( 1 | )').enter().state, 'status = 1 |');
  assert.equal(editor('status = (1, |').enter().state, 'status = 1 |');
  assert.equal(editor('status = (1 |').type(',').state, 'status = (1, |');
});

test('raw names are offered only as the parser reads them; a time field gets its own hint', () => {
  assert.deepEqual(cql.suggest('raw.a-x', 7, FIELDS).options.map((o) => o.value), []);
  assert.equal(cql.suggest('raw.a_1.b', 9, FIELDS).options[0].value, 'raw.a_1.b');
  assert.deepEqual(cql.suggest('ts', 2, { ts: 'time' }).hints.map((h) => h.code), ['unsupported_field']);
});

test('a space after a typed AND / OR / NOT gives the next condition its parentheses', () => {
  assert.equal(editor('( status = 1 ) AND|').type(' ').state, '( status = 1 ) AND ( | )');
  assert.equal(editor('status = 1 and|').type(' ').state, '( status = 1 ) AND ( | )');
  assert.equal(editor('( a = 1 ) AND ( b = 2 ) OR|').type(' ').state, '(( a = 1 ) AND ( b = 2 )) OR ( | )');
  assert.equal(editor('NOT|').type(' ').state, '( NOT |)');
  assert.equal(editor('( NOT|').type(' ').state, '( NOT |');
  // Not a typed keyword there: the space goes in as usual.
  assert.equal(editor('( a = 1 ) AND| ( b = 2 )').type(' ').state, '( a = 1 ) AND | ( b = 2 )');
  assert.equal(editor('host_name = "AND|"').type(' ').state, 'host_name = "AND |"');
  // Typed by hand all the way, the result is valid.
  const e = editor('|').type('status = 1 AND host_name = "a"');
  assert.equal(e.text, '( status = 1 ) AND ( host_name = "a" )');
  assert.ok(cql.check(e.text, FIELDS).ok);
});

test('picking a field after an unparenthesized NOT or AND / OR adds the parentheses', () => {
  assert.equal(editor('NOT st|').pick('status').state, '( NOT status |)');
  assert.equal(editor('( status = 1 ) AND host|').pick('host_name').state, '( status = 1 ) AND ( host_name |)');
  assert.equal(editor('( NOT st|').pick('status').state, '( NOT status |');
  assert.equal(editor('( status = 1 ) AND ( host| )').pick('host_name').state, '( status = 1 ) AND ( host_name |)');
});

test('finishValue: an empty last item with only its opening quote, and a group ) after spaces', () => {
  assert.equal(editor('host_name = ("a", "|').enter().state, 'host_name = "a" |');
  assert.equal(editor('is_blocked = (true, false |)').enter().state, 'is_blocked = (true, false) |');
  assert.equal(editor('(host_name = "a|" )').enter().state, '( host_name = "a" ) |');
});

test('at most 50 field options, raw. included', () => {
  const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`r${i}`, 'string']));
  assert.equal(cql.suggest('r', 1, many).options.length, 50);
});

test('parentheses typed by hand after a typed AND / OR / NOT keep the meaning', () => {
  // Read back as the parser does: the same tree whatever parentheses the editor added.
  const meaning = (text) => cql.stringify(cql.parse(text));
  const typed = (keys) => editor('|').type(keys).text;
  const cases = [
    // [typed by hand, what it means]
    ['(status = 1) AND ((status = 2) OR (status = 3))', '(status = 1) AND ((status = 2) OR (status = 3))'],
    ['((status = 1) AND (status = 2)) OR (status = 3)', '((status = 1) AND (status = 2)) OR (status = 3)'],
    ['not (status = 1 or status = 2)', '(NOT ((status = 1) OR (status = 2)))'],
    ['not (status = 1 or status = 2) and status = 3', '(NOT ((status = 1) OR (status = 2))) AND (status = 3)'],
    ['status = 1 and not (status = 2 or status = 3)', '(status = 1) AND (NOT ((status = 2) OR (status = 3)))'],
    ['not ((status = 6 and status = 1) and status = 2)', '(NOT (((status = 6) AND (status = 1)) AND (status = 2)))'],
    ['not (status = 5 or (status = 2 and status = 3))', '(NOT ((status = 5) OR ((status = 2) AND (status = 3))))'],
    ['(status = 1 or status = 2) and status = 3', '((status = 1) OR (status = 2)) AND (status = 3)'],
    ['status = 1 or status = 2)', '(status = 1) OR (status = 2)'], // one ) too many: it steps over the last
  ];
  for (const [keys, want] of cases) {
    const text = typed(keys);
    assert.ok(cql.check(text, FIELDS).ok, `${keys} => ${text}`);
    assert.equal(meaning(text), meaning(want), `${keys} => ${text}`);
  }
  // Typed with inner spaces around condition parentheses, the result keeps the spaced form.
  assert.equal(typed('(status = 1) AND ((status = 2) OR (status = 3))'), '( status = 1 ) AND (( status = 2 ) OR ( status = 3 ))');
  // Step by step: ( in the group AND put in, at the end, takes that group's place; after NOT and in the middle it is paired.
  assert.equal(editor('( a = 1 ) AND ( | )').type('(').state, '( a = 1 ) AND (|');
  assert.equal(editor('( NOT |)').type('(').state, '( NOT (|) )');
  assert.equal(editor('( NOT (( a = 1 ) OR ( | )) )').type('(').state, '( NOT (( a = 1 ) OR ((|))) )');
  assert.equal(editor('host_name = (|)').type('(').state, 'host_name = ((|)'); // a value list: left alone
  // ) at the end of a group AND / OR put in closes the user's group around it.
  assert.equal(editor('(( a = 1 ) OR ( b = 2| )').type(')').state, '(( a = 1 ) OR ( b = 2 ))|');
  assert.equal(editor('( NOT (( a = 1 ) OR ( b = 2| )) )').type(')').state, '( NOT (( a = 1 ) OR ( b = 2 ))| )');
  assert.equal(editor('( a = 1 ) OR ( b = 2| )').type(')').state, '( a = 1 ) OR ( b = 2 )|');
});

test('Enter ends a typed string that was never closed, before the ) it ran over', () => {
  assert.equal(editor('(NOT (status = 1)) AND (src = "10.0.0.1|)').enter().state, '( NOT ( status = 1 ) ) AND ( src = "10.0.0.1" ) |');
  assert.equal(editor('(a = 1) AND (host_name = ("a", "b|))').enter().state, '( a = 1 ) AND ( host_name = ("a", "b") ) |');
  // More of the string after the caret, or an escaped quote: nothing to do.
  assert.equal(AC.finishValue('host_name = "a)x', 14, FIELDS), null);
  assert.equal(AC.finishValue('host_name = "ab)', 14, FIELDS), null);
  assert.equal(AC.finishValue('host_name = "a\\)', 15, FIELDS), null);
});

test('non-English and mixed text in the field position behaves like English', () => {
  const fields = { alert_subject: 'string', status: 'number', src: 'ip', http_method: 'string' };
  const a = cql.suggest('威脅名稱', 4, fields);
  assert.deepEqual([a.step, a.keyword, a.replaceStart, a.hints], ['field', '威脅名稱', 0, []]);
  const b = cql.suggest('(status = 1) AND (威脅', 20, fields);
  assert.deepEqual([b.step, b.keyword, b.replaceStart], ['field', '威脅', 18]);
  const c = cql.suggest('NOT 威脅', 6, fields);
  assert.deepEqual([c.step, c.keyword, c.replaceStart], ['field', '威脅', 4]);
  const mixed1 = cql.suggest('來源IP', 4, fields);
  assert.deepEqual([mixed1.step, mixed1.keyword, mixed1.replaceStart, mixed1.hints], ['field', '來源IP', 0, []]);
  const mixed2 = cql.suggest('HTTP方法', 6, fields);
  assert.deepEqual([mixed2.step, mixed2.keyword, mixed2.replaceStart, mixed2.hints], ['field', 'HTTP方法', 0, []]);
  const mixed3 = cql.suggest('alert威脅', 7, fields);
  assert.deepEqual([mixed3.step, mixed3.keyword, mixed3.replaceStart, mixed3.hints], ['field', 'alert威脅', 0, []]);
  const v = cql.suggest('alert_subject = 威脅', 18, fields);
  assert.deepEqual([v.step, v.keyword], ['value', '威脅']);
  const field = { kind: 'field', value: 'alert_subject' };
  assert.deepEqual(cql.applySuggestion('威脅名稱', 4, fields, field), { text: 'alert_subject ', caret: 14 });
  assert.deepEqual(cql.applySuggestion('(status = 1) AND (威脅', 20, fields, field),
    { text: '( status = 1 ) AND ( alert_subject ', caret: 35 });
  assert.deepEqual(cql.applySuggestion('( status = 1 ) AND ( 來源IP', 25, fields, { kind: 'field', value: 'src' }),
    { text: '( status = 1 ) AND ( src ', caret: 25 });
  // Operator / paren spacing and operator step after non-English field text match English.
  assert.equal(cql.suggest('主機 ', 3, fields).step, 'operator');
  assert.equal(cql.suggest('主機 =', 4, fields).step, 'value');
  assert.equal(editor('(|').type('主機').state, '( 主機|');
  assert.equal(editor('|').type('主機=1').state, '主機 = 1|');
  assert.equal(editor('|').type('(來源IP="1.1.1.1")').state, '( 來源IP = "1.1.1.1" )|');
});

test('autocomplete inserts spaces between field, operator, and values', () => {
  // Typing operators without spaces automatically adds spaces around the operator (including >=, <=, =~).
  assert.equal(editor('|').type('status=404').state, 'status = 404|');
  assert.equal(editor('|').type('host_name:"john*"').state, 'host_name : "john*"|');
  assert.equal(editor('|').type('status>400').state, 'status > 400|');
  assert.equal(editor('|').type('status>=500').state, 'status >= 500|');
  assert.equal(editor('|').type('status<500').state, 'status < 500|');
  assert.equal(editor('|').type('status<=500').state, 'status <= 500|');
  assert.equal(editor('|').type('host_name=~"web.*"').state, 'host_name =~ "web.*"|');
  assert.equal(editor('|').type('raw.2fa_enabled=true').state, 'raw.2fa_enabled = true|');
  assert.equal(editor('|').type('status=(401,403)').state, 'status = (401, 403)|');

  // Typing spaces manually around operators does not produce duplicate spaces.
  assert.equal(editor('|').type('status = 404').state, 'status = 404|');
  assert.equal(editor('|').type('status >= 500').state, 'status >= 500|');
  assert.equal(editor('|').type('host_name =~ "web.*"').state, 'host_name =~ "web.*"|');
  assert.equal(editor('|').type('host_name : "john*"').state, 'host_name : "john*"|');

  // Picking a field and then typing the operator and value directly.
  assert.equal(editor('|').pick('status').type('=404').state, 'status = 404|');
  assert.equal(editor('|').pick('status').type('>=500').state, 'status >= 500|');
  assert.equal(editor('|').pick('host_name').type('=~"web.*"').state, 'host_name =~ "web.*"|');

  // Combining with NOT / AND / OR.
  const combined = editor('|').type('status=401 AND host_name:"john*"');
  assert.equal(combined.state, '( status = 401 ) AND ( host_name : "john*"| )');
  valid(combined.text);
  const negated = editor('|').type('not src:"10.0.0.0/8"');
  assert.equal(negated.state, '( NOT src : "10.0.0.0/8"| )');
  valid(negated.text);
  assert.equal(editor('status=401 AND|').type(' ').state, '( status = 401 ) AND ( | )');
  assert.equal(editor('status=401 |').pick('AND').state, '( status = 401 ) AND ( | )');

  // Picking value suggestions when spaces around operator or comma are missing.
  assert.equal(editor('is_blocked=|').pick('true').state, 'is_blocked = true |');
  assert.equal(editor('is_blocked =|').pick('true').state, 'is_blocked = true |');
  assert.equal(editor('is_blocked= |').pick('true').state, 'is_blocked = true |');
  assert.equal(editor('is_blocked=t|').pick('true').state, 'is_blocked = true |');
  assert.equal(editor('is_blocked=(t|').pick('true').state, 'is_blocked = (true |');
  assert.equal(editor('is_blocked=(true,f|').pick('false').state, 'is_blocked = (true, false |');

  // Value entry, comma (addValue), and Enter (finishValue) normalize missing operator spaces.
  assert.equal(editor('status=|').type('404').state, 'status = 404|');
  assert.equal(editor('status =|').type('404').state, 'status = 404|');
  assert.equal(editor('status= |').type('404').state, 'status = 404|');
  assert.equal(editor('host_name=|').type('"john"').state, 'host_name = "john"|');
  assert.equal(editor('status=|').type('(401, 403)').state, 'status = (401, 403)|');
  assert.equal(editor('status>|').type('=500').state, 'status >= 500|');
  assert.equal(editor('host_name=|').type('~"web.*"').state, 'host_name =~ "web.*"|');
  assert.equal(editor('status=401|').type(',403').enter().state, 'status = (401, 403) |');
  assert.equal(editor('status=401|').enter().state, 'status = 401 |');
  assert.equal(editor('host_name="john"|').enter().state, 'host_name = "john" |');
  assert.equal(editor('host_name:"john*|').enter().state, 'host_name : "john*" |');
  assert.equal(editor('(status=404|)').enter().state, '( status = 404 ) |');
  assert.deepEqual(cql.typeChar('status=', 7, FIELDS, ' '), { text: 'status = ', caret: 9 });
  assert.deepEqual(cql.typeChar('status = ', 9, FIELDS, ' '), { text: 'status = ', caret: 9 });

  // Characters inside quotes or non-field contexts are left untouched.
  assert.equal(editor('src = "|"').type('2001:db8::1').state, 'src = "2001:db8::1|"');
  assert.equal(editor('uri_query = "|"').type('a=1&b>=2').state, 'uri_query = "a=1&b>=2|"');
  assert.equal(AC.typeChar('', 0, FIELDS, '='), null);
  assert.equal(AC.typeChar('raw.', 4, FIELDS, '='), null);
  assert.equal(AC.typeChar('123', 3, FIELDS, '='), null);
  assert.equal(AC.typeChar('NOT', 3, FIELDS, '='), null);
  assert.equal(AC.typeChar('ho' + 'st', 2, FIELDS, '='), null);
});

test('autocomplete normalizes missing operator, paren, and comma spaces across the entire query', () => {
  // Picking field / operator / value / logic normalizes earlier and later conditions too.
  assert.equal(
    editor('(status=401) AND (hos|)').pick('host_name').state,
    '( status = 401 ) AND ( host_name |)',
  );
  assert.equal(
    editor('(status=401) AND (host_name |)').pick(':').state,
    '( status = 401 ) AND ( host_name : "|" )',
  );
  assert.equal(
    editor('(status=401) AND (is_blocked=|)').pick('true').state,
    '( status = 401 ) AND ( is_blocked = true |)',
  );
  assert.equal(
    editor('(status=401) AND (host_name="john") |').pick('AND').state,
    '( status = 401 ) AND ( host_name = "john" ) AND ( | )',
  );
  assert.equal(
    editor('((a=1) OR (b:"x*")) |').pick('AND').state,
    '(( a = 1 ) OR ( b : "x*" )) AND ( | )',
  );

  // finishValue (Enter) normalizes the entire query, before and after the caret.
  assert.equal(
    editor('(status=401) AND (host_name="john"|)').enter().state,
    '( status = 401 ) AND ( host_name = "john" ) |',
  );
  assert.equal(
    editor('(status=401|) AND (host_name="john") AND (bytes_in>=100)').enter().state,
    '( status = 401 ) |AND ( host_name = "john" ) AND ( bytes_in >= 100 )',
  );
  assert.equal(
    editor('(status=(401,403)) AND (host_name=("a","b"|))').enter().state,
    '( status = (401, 403) ) AND ( host_name = ("a", "b") ) |',
  );

  // typeChar normalizes the entire query (operators, condition parens, commas, space, values), skipping quoted strings and value-list parens.
  assert.equal(
    editor('(status=401) AND (host_name|)').type(':').state,
    '( status = 401 ) AND ( host_name : |)',
  );
  assert.equal(
    editor('(status=401) AND (bytes_in>|)').type('=100').state,
    '( status = 401 ) AND ( bytes_in >= 100| )',
  );
  assert.equal(
    editor('(status=401) AND (status=403|)').type(',404').state,
    '( status = 401 ) AND ( status = (403, 404|) )',
  );
  assert.equal(
    editor('(status=401) AND (host_name="a=1,b:2")|').type(' ').state,
    '( status = 401 ) AND ( host_name = "a=1,b:2" ) |',
  );
  assert.equal(
    editor('(status=401) AND (status=40|)').type('4').state,
    '( status = 401 ) AND ( status = 404| )',
  );
  assert.equal(
    editor('(status=401) AND (host_name="a=1") AND (status=| )').type(' ').state,
    '( status = 401 ) AND ( host_name = "a=1" ) AND ( status = |)',
  );
  assert.equal(
    editor('|').type('(host_name="john") AND (status=(401,403))').state,
    '( host_name = "john" ) AND ( status = (401, 403) )|',
  );
});
