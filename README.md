# @zuin-technology/cql

CQL v3 parser, validator, and converter to OpenSearch DSL and ClickHouse SQL, with autocomplete and syntax highlighting for query inputs.

**[Try it in the browser](https://zuin-technology.github.io/cql-nodejs)**

## Features

- **Validation**: Syntax, field names and value types, with suggested fixes.
- **Conversion**: OpenSearch DSL and parameterized ClickHouse SQL.
- **Editor Support**: Autocomplete, syntax highlighting and multi-line formatting.
- **No Dependencies**: Node.js and browsers, ESM and CommonJS, TypeScript types.

## Installation

```bash
npm install @zuin-technology/cql
# or
yarn add @zuin-technology/cql
# or
pnpm add @zuin-technology/cql
```

## Usage

### Basic

```ts
import { CqlCompiler } from '@zuin-technology/cql'

const cql = new CqlCompiler({ host_name: 'string', status: 'number', src: 'ip' })

cql.parse('host_name = john')
// { ok: false, ast: null, errors: [{ code: 'unquoted_string', start: 13, end: 16, message, suggestion: 'host_name = "john"' }] }

cql.convert('(status >= 400) AND (src : "10.0.0.0/8")', 'opensearch').query
// { bool: { filter: [{ range: { status: { gte: 400 } } }, { term: { src: { value: '10.0.0.0/8' } } }] } }

cql.convert('(status >= 400) AND (src : "10.0.0.0/8")', 'clickhouse').query
// { sql: '((`status` >= {p0:Int64}) AND (`src` BETWEEN toIPv6({p1:String}) AND toIPv6({p2:String})))',
//   params: { p0: 400, p1: '10.0.0.0', p2: '10.255.255.255' } }
```

### Express

```js
import express from 'express'
import { createClient } from '@clickhouse/client'
import { CqlCompiler } from '@zuin-technology/cql'

const app = express()
const clickhouse = createClient()
const cql = new CqlCompiler({ host_name: 'string', status: 'number', src: 'ip' }, { allowRaw: false })

app.use(express.json())

app.post('/search', async (req, res) => {
  const { ok, query, errors } = cql.convert(String(req.body?.cql ?? ''), 'clickhouse')
  if (!ok) return res.status(400).json({ errors })
  const rows = await clickhouse.query({
    query: `SELECT * FROM logs WHERE ${query.sql} LIMIT 100`,
    query_params: query.params,
    format: 'JSONEachRow',
  })
  res.json(await rows.json())
})

app.listen(3000)
```

### Angular

```ts
import { Component, computed, signal } from '@angular/core'
import { CqlCompiler, highlight, type TextEdit } from '@zuin-technology/cql'

@Component({
  selector: 'app-cql-input',
  template: `
    <div class="box">
      <pre aria-hidden="true">@for (t of tokens(); track $index) {<span [class]="t.kind">{{ t.text }}</span>}</pre>
      <textarea #box (input)="sync(box); active.set(0)" (click)="sync(box)" (keyup)="sync(box)"
        (keydown)="keydown($event, box)"></textarea>
    </div>
    <ul>
      @for (option of options(); track $index; let i = $index) {
        <li [class.active]="i === active()" (mousedown)="$event.preventDefault(); select(box, i)">{{ option.value }}</li>
      }
    </ul>
  `,
  styles: `
    .box { position: relative; font: 14px monospace; tab-size: 2; }
    pre, textarea { margin: 0; padding: 8px; font: inherit; white-space: pre-wrap; word-break: break-all; }
    pre { position: absolute; inset: 0; pointer-events: none; }
    textarea { position: relative; width: 100%; background: transparent; -webkit-text-fill-color: transparent; }
    textarea::selection { background: rgb(0 120 215 / 0.3); }
    .keyword { color: #c678dd; } .string, .number, .boolean { color: #98c379; } .invalid { color: #e06c75; }
  `,
})
export class CqlInputComponent {
  private readonly cql = new CqlCompiler({ host_name: 'string', status: 'number', src: 'ip' })
  readonly text = signal('')
  readonly caret = signal(0)
  readonly active = signal(0)
  readonly tokens = computed(() => highlight(this.text()))
  readonly options = computed(() => this.cql.suggest(this.text(), this.caret()).options)

  sync(box: HTMLTextAreaElement) {
    this.text.set(box.value)
    this.caret.set(box.selectionStart)
  }

  keydown(event: KeyboardEvent, box: HTMLTextAreaElement) {
    if (event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey) return
    if (box.selectionStart !== box.selectionEnd) return
    this.sync(box)
    const count = this.options().length
    let edit: TextEdit | null = null
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && count) {
      event.preventDefault()
      this.active.set((this.active() + (event.key === 'ArrowDown' ? 1 : count - 1)) % count)
      return
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && count) return this.select(box, this.active(), event)
    if (event.key === 'Enter') edit = this.cql.finishValue(box.value, box.selectionStart)
    else if (event.key.length === 1) edit = this.cql.typeChar(box.value, box.selectionStart, event.key)
    if (edit) this.apply(box, edit, event)
  }

  select(box: HTMLTextAreaElement, index: number, event?: Event) {
    const option = this.options()[Math.min(index, this.options().length - 1)]
    if (option) this.apply(box, this.cql.applySuggestion(box.value, this.caret(), option), event)
  }

  private apply(box: HTMLTextAreaElement, edit: TextEdit, event?: Event) {
    event?.preventDefault()
    box.value = edit.text
    box.setSelectionRange(edit.caret, edit.caret)
    this.sync(box)
    this.active.set(0)
  }
}
```

## API

### CqlCompiler

#### `new CqlCompiler(fields, options)`

- `fields`: Field types, as an object or `Map`: `string`, `number`, `ip`, `boolean`, `time` or `date` (`time` and `date` are rejected in queries).
- `options.allowRaw` (optional): Allow unlisted `raw.*` fields (default: `true`). When `false`, only the listed fields and the raw fields given a type by `setRawFields` may be used.

#### `setRawFields(rawFields)`

Gives types to `raw.*` fields, e.g. `{ 'raw.original_src': 'ip' }`. A listed raw field is then checked and suggested as a field of that type (and converted as one for ClickHouse), and may be used even with `allowRaw: false`; other `raw.*` fields stay untyped. Each call replaces the whole list set before (nothing is kept), and `null` or `{}` clears it. Only the `raw.` prefix is case-insensitive. A bad list throws a `TypeError` and keeps the list set before. `compiler.rawFields` returns a copy of the list, with the `raw.` prefix in lowercase.

```ts
const compiler = new CqlCompiler({ host_name: 'string' })
compiler.setRawFields({ 'raw.original_src': 'ip' })
compiler.parse('raw.original_src : "abc*"').ok   // false: invalid_cidr
compiler.setRawFields({ 'raw.port': 'number' })  // raw.original_src is untyped again
compiler.parse('raw.original_src : "abc*"').ok   // true
```

For ClickHouse, raw fields are `String` columns by default, typed or not: a typed `ip` raw field is read through `toIPv6OrNull`, a `number` one through `toFloat64OrNull`, and a `boolean` one is compared as the text `true` or `false`. If the column has the type itself, return its `columnType` from [`fieldMap`](#where-fields-are-stored-fieldmap). OpenSearch clauses do not change with the type.

#### Methods

- `parse(cql)`: Returns `{ ok, ast, errors }`.
- `convert(cql, 'opensearch' | 'clickhouse', options)`: Returns `{ ok, query, errors }`. Options: [`fieldMap`](#where-fields-are-stored-fieldmap), `paramPrefix` (ClickHouse, default `p`). An unknown option throws a `TypeError`.
- `format(cql, { indent })`: Returns the query on multiple lines (default indent: tab), or `null` on a syntax error.
- `suggest(cql, caret)`: Returns `{ step, replaceStart, keyword, options, hints }` for the caret.
- `applySuggestion(cql, caret, option)`: Returns `{ text, caret }` with the option inserted.
- `finishValue(cql, caret)`: For Enter. Closes the value; returns `{ text, caret }` or `null`.
- `typeChar(cql, caret, char)`: Auto-pairs quotes and parentheses; returns `{ text, caret }` to use instead of the key, or `null`.

Carets are 0-based UTF-16 offsets (`selectionStart`).

### Functions

- `check(cql, fields, { allowRaw, rawFields })`: Returns `{ ok, tree, errors }`.
- `parse(cql)`: Returns the tree; throws `CqlError` on a syntax error.
- `validate(tree, fields, { source, allowRaw, rawFields })`: Returns field and value errors.
- `stringify(tree)`, `format(tree, { indent })`: Return CQL text.
- `toOpenSearch(tree, fields, options)`, `toClickHouse(tree, fields, options)`: Return the query. Both take `fieldMap`, `allowRaw` and `rawFields`; `toClickHouse` also takes `paramPrefix`. An unknown option throws a `TypeError`.
- `highlight(cql)`: Returns `{ kind, text }` tokens for coloring.
- `suggest`, `applySuggestion`, `finishValue`, `typeChar`: As the methods, with `fields` after `caret` and `{ allowRaw, rawFields }` last.
- `quote(text)`, `checkRegex(regex)`, `isIP(text)`, `isCidr(text)`.

### Where fields are stored (`fieldMap`)

By default each field is queried by its own name, as the field list spells it (`raw.x` stays `raw.x`), and must be stored as:

| CQL type | OpenSearch mapping | ClickHouse column |
|---|---|---|
| `string` | `keyword` | `String` |
| `number` | numeric | numeric (`Int*`, `UInt*`, `Float*`) |
| `ip` | `ip` | `IPv6` |
| `boolean` | `boolean` | `Bool` |
| `raw.*`, typed or not | any: the clause follows the operator and value | `String` |

ClickHouse columns may be `Nullable`; `EXISTS` is `IS NOT NULL`, so it only tells rows apart on a `Nullable` column. When the storage differs, pass `fieldMap`. It is called for each condition with the field, `{ field, name, raw, type }`, and returns where the field is:

- `field` is the CQL name (lowercase, except after `raw.`), `name` the field list's spelling (for `raw.*`, the CQL name), `raw` whether it is a `raw.*` field, and `type` its CQL type (`null` for an untyped `raw.*` field).
- OpenSearch: `{ name, nested? }`. With `nested`, `name` is the full path inside it (`entries.src`), and each condition on the field gets its own `nested` query with that path, so two conditions may match different entries.
- ClickHouse: `{ column, columnType? }`. `columnType` is `String`, `numeric`, `Bool` or `IPv6`; it defaults to the table above. A `String` column may also hold a `number` field (read through `toFloat64OrNull`), an `ip` field (through `toIPv6OrNull`) or a `boolean` field (compared as the text `true` or `false`). Any other pair throws a `TypeError` for a listed field. For a `raw.*` field, whose type may be chosen in the query, it is a `raw_column_type` error instead: `convert` returns it in `errors` and `toClickHouse` throws it as a `CqlError`. It is found only when converting, so `parse`, `check` and autocomplete do not report it, and only the first one is returned. `EXISTS` works on any column.
- A ClickHouse `column` is written as one quoted identifier, so it cannot be a table alias, a `Map` element (e.g. `raw['x']`) or a JSON subcolumn.

```ts
import { CqlCompiler } from '@zuin-technology/cql'
import type { ClickHouseColumn, FieldRef, OpenSearchField } from '@zuin-technology/cql'

const logs = new CqlCompiler({ 'doc.subject': 'string', src: 'ip', status: 'number' })

// doc.x is the root field x; every other field is inside the nested field entries.
const nestedFields = (f: FieldRef): OpenSearchField =>
  f.field.startsWith('doc.') ? { name: f.name.slice(4) } : { name: 'entries.' + f.name, nested: 'entries' }
logs.convert('(doc.subject = "x") AND (src = "1.1.1.1")', 'opensearch', { fieldMap: nestedFields }).query
// { bool: { filter: [{ term: { subject: { value: 'x' } } },
//   { nested: { path: 'entries', query: { bool: { filter: [{ term: { 'entries.src': { value: '1.1.1.1' } } }] } } } }] } }

// A table that keeps status as text.
const textStatus = (f: FieldRef): ClickHouseColumn =>
  f.field === 'status' ? { column: f.name, columnType: 'String' } : { column: f.name }
logs.convert('status >= 400', 'clickhouse', { fieldMap: textStatus }).query
// { sql: '(toFloat64OrNull(`status`) >= {p0:Float64})', params: { p0: 400 } }
```

### Errors

`{ code, start, end, message, suggestion? }`. Positions are 1-based code points, `end` inclusive. `message` is Traditional Chinese; translate by `code`.

## Syntax

See [cql-v3.md](cql-v3.md) (Traditional Chinese).

## License

This project is licensed under the [MIT License](LICENSE).

## Contributing

Contributions are welcome! Please open an issue or submit a pull request on [GitHub](https://github.com/zuin-technology/cql-nodejs). Run `npm test`; `index.html` is the [demo page](https://zuin-technology.github.io/cql-nodejs).

## Links

- [Demo](https://zuin-technology.github.io/cql-nodejs)
- [Homepage](https://github.com/zuin-technology/cql-nodejs)
- [Issues](https://github.com/zuin-technology/cql-nodejs/issues)
