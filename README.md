# @zuin-technology/cql

CQL parser and validator, with autocomplete and syntax highlighting for query inputs.

**[Try it in the browser](https://zuin-technology.github.io/cql-nodejs)**

## Features

- **Validation**: Syntax, field names and value types, with suggested fixes.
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

cql.parse('(status >= 400) AND (src : "10.0.0.0/8")')
// { ok: true, errors: [], ast: { type: 'and', items: [
//   { type: 'compare', field: 'status', op: '>=', values: [400], ... },
//   { type: 'compare', field: 'src', op: ':', values: ['10.0.0.0/8'], ... }], ... } }
```

### Express

```js
import express from 'express'
import { CqlCompiler } from '@zuin-technology/cql'

const app = express()
const cql = new CqlCompiler({ host_name: 'string', status: 'number', src: 'ip' }, { allowRaw: false })

app.use(express.json())

app.post('/search', async (req, res) => {
  const { ok, ast, errors } = cql.parse(String(req.body?.cql ?? ''))
  if (!ok) return res.status(400).json({ errors })
  res.json(await search(ast)) // your own query builder: see "Building a backend query"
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

Gives types to `raw.*` fields, e.g. `{ 'raw.original_src': 'ip' }`. A listed raw field is then checked and suggested as a field of that type, and may be used even with `allowRaw: false`; other `raw.*` fields stay untyped. Each call replaces the whole list set before (nothing is kept), and `null` or `{}` clears it. Only the `raw.` prefix is case-insensitive. A bad list throws a `TypeError` and keeps the list set before. `compiler.rawFields` returns a copy of the list, with the `raw.` prefix in lowercase.

```ts
const compiler = new CqlCompiler({ host_name: 'string' })
compiler.setRawFields({ 'raw.original_src': 'ip' })
compiler.parse('raw.original_src : "abc*"').ok   // false: invalid_cidr
compiler.setRawFields({ 'raw.port': 'number' })  // raw.original_src is untyped again
compiler.parse('raw.original_src : "abc*"').ok   // true
```

#### Methods

- `parse(cql)`: Returns `{ ok, ast, errors }`.
- `format(cql, { indent })`: Returns the query on multiple lines (default indent: tab), or `null` on a syntax error.
- `suggest(cql, caret)`: Returns `{ step, replaceStart, keyword, options, hints }` for the caret.
- `applySuggestion(cql, caret, option)`: Returns `{ text, caret }` with the option inserted.
- `finishValue(cql, caret)`: For Enter. Closes the value; returns `{ text, caret }` or `null`.
- `typeChar(cql, caret, char)`: Auto-pairs quotes and parentheses; returns `{ text, caret }` to use instead of the key, or `null`.
- `resolveField(field)`: Returns `{ field, name, raw, type }` for a field of a tree that `parse` returned with `ok`; see [Building a backend query](#building-a-backend-query).

Carets are 0-based UTF-16 offsets (`selectionStart`).

### Functions

- `check(cql, fields, { allowRaw, rawFields })`: Returns `{ ok, tree, errors }`.
- `parse(cql)`: Returns the tree; throws `CqlError` on a syntax error.
- `validate(tree, fields, { source, allowRaw, rawFields })`: Returns field and value errors.
- `stringify(tree)`, `format(tree, { indent })`: Return CQL text.
- `fieldResolver(fields, { allowRaw, rawFields })`: Returns a function that does what `resolveField` does, for the lists given; see [Building a backend query](#building-a-backend-query).
- `highlight(cql)`: Returns `{ kind, text }` tokens for coloring.
- `suggest`, `applySuggestion`, `finishValue`, `typeChar`: As the methods, with `fields` after `caret` and `{ allowRaw, rawFields }` last.
- `quote(text)`, `checkRegex(regex)`, `isIP(text)`, `isCidr(text)`, `isRawFieldName(name)`, `RAW_NAME`.

### Building a backend query

This package does not build an OpenSearch, ClickHouse or any other backend query. Where a field is stored (its name, type and nesting there) belongs to the service that runs the query, so that service builds the query from the validated tree:

| Node `type` | Properties |
|---|---|
| `compare` | `field`, `op` (`=`, `:`, `=~`, `>`, `>=`, `<`, `<=`), `values` (strings, numbers or booleans; more than one only for `=`, `:`, `=~`) |
| `exists` | `field` |
| `not` | `item` |
| `and`, `or` | `items` |

Every node also has its position: `start` and `end`, plus `fieldLoc` on a `compare` and an `exists`, and `opLoc` and `valueLocs` on a `compare`. A string value is the text to match for `=` and the comparisons. For `:` it is a pattern, in which `*` is a wildcard, `\*` a star and `\\` a backslash. For `=~` it is the regex as written; it must match the whole value.

`resolveField` says how the compiler's lists know each field, which is what a query builder needs from them:

```ts
import { CqlCompiler } from '@zuin-technology/cql'

const compiler = new CqlCompiler({ userAgent: 'string', status: 'number' })
compiler.setRawFields({ 'raw.port': 'number' })

const r = compiler.parse('(USERAGENT : "curl*") AND (raw.port > 1024)')
if (r.ok && r.ast.type === 'and') {
  r.ast.items.map((node) => node.type === 'compare' && compiler.resolveField(node.field))
  // [{ field: 'useragent', name: 'userAgent', raw: false, type: 'string' },
  //  { field: 'raw.port', name: 'raw.port', raw: true, type: 'number' }]
}
compiler.resolveField('raw.other') // { field: 'raw.other', name: 'raw.other', raw: true, type: null }
```

- `field` is the name in the tree (lowercase, except after `raw.`), `name` the field list's spelling (for `raw.*`, the name in the tree), `raw` whether it is a `raw.*` field, and `type` its CQL type (`null` for a `raw.*` field with no type set).
- A field that `parse` refuses throws a `TypeError`: one that is not listed and not `raw.*`, a `time` or `date` field, or with `allowRaw: false` a `raw.*` field with no type.
- Without a `CqlCompiler`, `fieldResolver(fields, { allowRaw, rawFields })` returns the same function for the lists and the `allowRaw` given to `check` or `validate`. Pass the field list itself, not `compiler.fields`: that has the names in lowercase, so `name` would be lowercase too.

### Errors

`{ code, start, end, message, suggestion? }`. `message` is Traditional Chinese; translate by `code`.

- Positions are 1-based code points, `end` inclusive. An error for something missing at the end of the query is one past its last character: `start` and `end` are both the length plus 1. A string that is never closed is not one of these: `unterminated_string` runs from the opening quote to the last character of the query.
- Validation errors come in the order they are found, which is not always the order of their positions; [cql.md](cql.md) gives the order.

## Syntax

See [cql.md](cql.md) (Traditional Chinese). It ends with the grammar in EBNF. [spec/cases.json](spec/cases.json) has test cases as data (queries with their tree or their errors), for implementations in other programming languages. Both ship with the package: `require('@zuin-technology/cql/spec/cases.json')`, and `require.resolve('@zuin-technology/cql/cql.md')` for the path of the rules.

## License

This project is licensed under the [MIT License](LICENSE).

## Contributing

Contributions are welcome! Please open an issue or submit a pull request on [GitHub](https://github.com/zuin-technology/cql-nodejs). Run `npm test`. `index.html` is the [demo page](https://zuin-technology.github.io/cql-nodejs); it loads `dist/cql.js`. GitHub Pages publishes the root of `main`, so every file of the repository is on that site.

## Links

- [Demo](https://zuin-technology.github.io/cql-nodejs)
- [Homepage](https://github.com/zuin-technology/cql-nodejs)
- [Issues](https://github.com/zuin-technology/cql-nodejs/issues)
