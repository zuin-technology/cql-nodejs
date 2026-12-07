# CQL v3 解析器

CQL v3 查詢語法的解析器、驗證器、輸入時的自動完成和語法上色，以及轉成 OpenSearch／ClickHouse 查詢的轉換器。用 TypeScript 寫，執行時沒有外部套件，Node 和瀏覽器都能用。

完整的語法說明和各項決定見 [cql-v3.md](cql-v3.md)。

萬用字元用 `:`（`host_name : "brian*"`），`=` 是完全相等、`*` 是一般字元；沒有數字範圍 `a~b`，請用 `>=` 加 `<=`。舊寫法 `bytes_in = 100~500` 會報 `range_not_supported`，寫法單純時附上 `(bytes_in >= 100) AND (bytes_in <= 500)` 的建議寫法。

**跟 CQL v3 初版不同的地方**（之後的決定，見 `cql-v3.md` 的「決定事項」）：

- **跳脫**：`=`、`:`、大小比較的字串都只認得 `\\`、`\"`、`\*` 三種跳脫（初版的 `=` 不認得 `\*`），其他一律報 `unknown_escape`；`=~` 原樣交給 Regex。
- **多個值用逗號分隔**：`status = (401, 403, 404)`，不再用 `OR`。舊寫法 `status = (401 OR 403)` 會報 `values_separator`，並附上把這個括號裡每個 `OR` 都改成逗號的建議寫法（只改這個括號；括號外面若還有別的錯，套用後會接著報那個錯）。
- **`NOT` 放在括號裡**：`(NOT src = "1.1.1.1")`。舊寫法 `NOT (src = "1.1.1.1")` 會報 `not_outside_paren`；`NOT` 後面的部分沒有其他錯時，附上建議寫法。
- **不支援全文搜尋**：單獨一個字串 `"mimikatz"` 會報 `missing_field`。
- **`EXISTS` 只能大寫**：`x_forwarded_for exists` 會報 `exists_case`，附上把整句裡的小寫 `exists` 都改成 `EXISTS` 的建議寫法。以前存下來的查詢（包括 `stringify` 舊版輸出的 `x exists`、index.html 存在瀏覽器裡的查詢）都會變成這個錯誤，要改寫或讓使用者套用建議寫法；`AND`、`OR`、`NOT` 和欄位名稱仍不分大小寫。
- **`raw.` 不限型別**：所有運算子都能用，值依運算子檢查（見下方）。

## 安裝

套件名稱是 `@reflective-technology/cql`（跟 `@reflective-technology/zap-nodejs` 同一個 scope），原始碼在 [reflective-technology/cql-nodejs](https://github.com/reflective-technology/cql-nodejs)。還沒發布到 npm（`package.json` 設了 `private: true`，避免不小心發布）；發布時拿掉 `private`，`publishConfig.access` 已設成 `public`（有 scope 的套件預設不公開）。

發布前要在其他專案試用，可以先打包：

```
npm pack       # 在這個目錄，產生 reflective-technology-cql-1.0.0.tgz
yarn add ./reflective-technology-cql-1.0.0.tgz   # 或 npm install 同一個檔案
```

套件同時提供 ES module（`lib/esm/`）和 CommonJS（`lib/cjs/`），`import` 拿到 ESM、`require` 拿到 CommonJS，兩邊都附型別定義（需要 TypeScript 5.0 以上）。執行時沒有外部套件、不用 Node 專用的 API，瀏覽器和 Node 都能用；`package.json` 標了 `"sideEffects": false`，打包工具可以把沒用到的部分去掉。

### Angular

Angular 的 `@angular/build:application`（esbuild）會用 ESM 版本，不用加到 `allowedCommonJsDependencies`。

下面是一個完整的輸入元件（Angular 17 以上：signals、`@if`／`@for`），一次做到：

- **驗證**：`compiler.parse` 列出錯誤和建議寫法，可以一鍵套用。
- **自動完成**：`suggest` 列出選項，↑↓ 選擇，Enter 套用。Tab 在打了字之後才套用。沒有選項時，Enter 用 `finishValue` 結束目前的值。打字交給 `typeChar` 處理自動配對。
- **語法上色**：用 `highlight`，做法是透明的 textarea 疊在上色的文字上面。
- **格式化**：用 `compiler.format` 排成多行，縮排是 tab。

```ts
import { Component, computed, signal } from '@angular/core';
import { CqlCompiler, highlight, type SuggestOption, type TextEdit } from '@reflective-technology/cql';

// 欄位清單（通常從後端拿）；allowRaw: false 只接受清單裡的欄位
const compiler = new CqlCompiler(
  { host_name: 'string', status: 'number', src: 'ip', is_blocked: 'boolean' },
  { allowRaw: false },
);

@Component({
  selector: 'app-cql-input',
  template: `
    <div class="cql">
      <div class="cql-hl" aria-hidden="true" [scrollTop]="scrollTop()">@for (t of tokens(); track $index) {<span [class]="'t-' + t.kind">{{ t.text }}</span>}{{ ' ' }}</div>
      <textarea #box spellcheck="false" autocomplete="off"
        (input)="open.set(true); sync(box)" (click)="open.set(true); sync(box)" (keyup)="sync(box)"
        (focus)="open.set(true); sync(box)" (blur)="open.set(false)"
        (keydown)="onKeydown($event, box)" (scroll)="scrollTop.set(box.scrollTop)"></textarea>
    </div>

    @if (suggestion(); as s) {
      <ul class="cql-menu" role="listbox">
        @for (h of s.hints; track h.code) { <li class="hint">{{ h.message }}</li> }
        @for (o of s.options; track $index) {
          <li role="option" [class.active]="$index === active()" (mousedown)="$event.preventDefault(); pick(o, box)">
            <code>{{ o.value }}</code> <small>{{ o.detail }}</small>
          </li>
        }
      </ul>
    }

    <button type="button" (click)="format(box)" [disabled]="result().ast === null">格式化</button>
    @for (e of result().errors; track $index) {
      <p class="error">
        第 {{ e.start }}–{{ e.end }} 個字：{{ e.message }}
        @if (e.suggestion !== undefined) {
          <button type="button" (click)="apply({ text: e.suggestion, caret: e.suggestion.length }, box)">套用建議</button>
        }
      </p>
    }
  `,
  styles: `
    .cql { position: relative; }
    /* 上色層和 textarea 的字型、padding、框線寬度、tab-size 要完全一樣，文字才對得齊 */
    .cql textarea, .cql-hl {
      box-sizing: border-box; width: 100%; margin: 0; padding: 8px 10px; border: 1px solid #ccc;
      font: 14px/1.5 ui-monospace, Menlo, Consolas, monospace; tab-size: 2;
      white-space: pre-wrap; overflow-wrap: break-word;
    }
    /* 字用 text-fill 變透明，color 和游標顏色沿用頁面的文字顏色（深色、淺色主題都適用）；
       field-sizing 讓輸入框跟著內容長高（Chrome 123+，其他瀏覽器維持 min-height 並捲動） */
    .cql textarea { position: relative; display: block; min-height: 6em; max-height: 20em; field-sizing: content;
      resize: vertical; background: transparent; color: inherit; -webkit-text-fill-color: transparent; }
    /* 一定要給背景色：設了 ::selection 後瀏覽器不再畫預設的選取底色 */
    .cql textarea::selection { background: rgb(47 111 219 / 0.3); }
    .cql-hl { position: absolute; inset: 0; overflow: hidden; pointer-events: none; border-color: transparent; color: inherit; }
    .t-keyword { color: #7c3aed; }
    .t-operator { color: #b45309; }
    .t-string { color: #1f8a4c; }
    .t-number, .t-boolean { color: #2f6fdb; }
    .t-paren, .t-comma { color: #8a8a84; }
    .t-invalid { color: #c4352b; text-decoration: underline wavy; }
    .cql-menu { list-style: none; margin: 2px 0; padding: 4px; border: 1px solid #ccc; max-height: 240px; overflow: auto; }
    .cql-menu li { display: flex; gap: 8px; padding: 2px 6px; cursor: pointer; }
    .cql-menu li.active { background: rgb(128 128 128 / 0.25); } /* 半透明：深色、淺色背景都看得到 */
    .cql-menu .hint, .cql-menu small { color: #888; }
  `,
})
export class CqlInputComponent {
  readonly cql = signal('');
  /** 游標位置；有選取範圍時是 -1（不列選項） */
  readonly caret = signal(0);
  readonly open = signal(false);
  readonly active = signal(0);
  readonly scrollTop = signal(0);

  /** 驗證：語法錯誤時 errors 只有第一個（ast 是 null）；欄位、值的錯誤全部列出 */
  readonly result = computed(() => compiler.parse(this.cql()));
  /** 上色用的 token */
  readonly tokens = computed(() => highlight(this.cql()));
  /** 自動完成；沒有選項也沒有提示時是 null */
  readonly suggestion = computed(() => {
    if (!this.open() || this.caret() < 0) return null;
    const s = compiler.suggest(this.cql(), this.caret());
    return s.options.length || s.hints.length ? s : null;
  });

  /** 文字或游標變了 */
  sync(box: HTMLTextAreaElement): void {
    if (box.value !== this.cql()) this.active.set(0);
    this.cql.set(box.value);
    this.caret.set(box.selectionStart === box.selectionEnd ? box.selectionStart : -1);
  }

  onKeydown(ev: KeyboardEvent, box: HTMLTextAreaElement): void {
    // 輸入法組字中、組合鍵、有選取範圍時照常
    if (ev.isComposing || ev.keyCode === 229 || ev.altKey || ev.ctrlKey || ev.metaKey || box.selectionStart !== box.selectionEnd) return;
    this.sync(box); // 游標可能被沒有觸發事件的按鍵移動過，用目前的位置
    const s = this.suggestion();
    const options = s?.options ?? [];
    const picked = options[Math.min(this.active(), options.length - 1)];
    const pos = box.selectionStart;
    let edit: TextEdit | null = null;
    switch (ev.key) {
      case 'ArrowDown':
      case 'ArrowUp':
        if (!options.length) return;
        ev.preventDefault();
        this.active.update((i) => (i + (ev.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length);
        return;
      case 'Escape':
        this.open.set(false);
        return;
      case 'Enter':
        if (ev.shiftKey) return;
        // 有選項時套用；沒有時結束目前的值（補引號、括號），不在值的結尾時照常換行
        edit = picked ? compiler.applySuggestion(box.value, pos, picked) : compiler.finishValue(box.value, pos);
        break;
      case 'Tab':
        // 打了字才用 Tab 套用，否則照常移到下一個欄位
        if (!picked || ev.shiftKey || !s?.keyword) return;
        edit = compiler.applySuggestion(box.value, pos, picked);
        break;
      default:
        // 自動配對的 " ( )、逗號加一個值、AND/OR/NOT 後的空白
        if (ev.key.length === 1) edit = compiler.typeChar(box.value, pos, ev.key);
    }
    if (edit) {
      ev.preventDefault();
      this.apply(edit, box);
    }
  }

  pick(option: SuggestOption, box: HTMLTextAreaElement): void {
    this.apply(compiler.applySuggestion(box.value, box.selectionStart, option), box);
  }

  /** 排成多行、巢狀的條件縮排（語法錯誤時按鈕是停用的） */
  format(box: HTMLTextAreaElement): void {
    const text = compiler.format(box.value);
    if (text === null) return;
    this.apply({ text, caret: text.length }, box);
    this.open.set(false);
  }

  /**
   * 寫回 textarea。直接設 value 會清掉瀏覽器的復原（⌘Z）紀錄；要保留的話，
   * 改成選取要換掉的範圍再 document.execCommand('insertText', false, 新文字)，見 index.html 的 acEdit。
   */
  apply(edit: TextEdit, box: HTMLTextAreaElement): void {
    box.value = edit.text;
    box.focus();
    box.setSelectionRange(edit.caret, edit.caret);
    this.open.set(true);
    this.active.set(0);
    this.sync(box);
  }
}
```

這個範例為了短，省略了三件事，`index.html` 都有做，可以參考：

- **選單位置**：選單固定在輸入框下面。要讓它跟著游標，見 `caretPoint`，做法是用一個隱藏的複製層量出游標位置。
- **捲軸**：textarea 出現捲軸時，上色層的 `padding-right` 要加上捲軸寬度，不然換行位置會不同。見 `syncHighlight`。
- **復原**：直接設 `value` 會清掉瀏覽器的復原紀錄（⌘Z）。見 `acEdit`，做法是改用 `execCommand('insertText')`。

### Express（`"type": "module"`）

同一個 `CqlCompiler` 可以重複使用，建立一次就好。下面兩個 API 對應兩種用法：

- 只驗證：`/cql/check`。
- 驗證並轉換：`/cql/convert`，用 `target` 參數決定轉成 OpenSearch 或 ClickHouse。

```js
import express from 'express';
import { CqlCompiler } from '@reflective-technology/cql';

// 欄位清單；allowRaw: false 只接受清單裡的欄位（raw.* 會報 raw_not_allowed）
const compiler = new CqlCompiler(
  { host_name: 'string', status: 'number', src: 'ip', is_blocked: 'boolean' },
  { allowRaw: false },
);

const app = express();
app.use(express.json());

// 錯誤跟 CQL 的錯誤同一個格式，前端可以用同一段程式顯示
const badRequest = (res, message) =>
  res.status(400).json({ ok: false, errors: [{ code: 'invalid_input', start: 1, end: 1, message }] });

// 情境 1：只驗證。回傳全部錯誤（位置、訊息、建議寫法）
app.post('/cql/check', (req, res) => {
  const { cql } = req.body ?? {};
  // 不是字串時 parse 會丟 TypeError（Express 會回 500），所以先檢查
  if (typeof cql !== 'string') return badRequest(res, 'cql 必須是字串');
  const { ok, errors } = compiler.parse(cql);
  return res.json({ ok, errors });
});

// 情境 2：驗證並轉換，target 決定轉成 OpenSearch DSL 或 ClickHouse SQL
app.post('/cql/convert', (req, res) => {
  const { cql, target = 'opensearch' } = req.body ?? {};
  if (typeof cql !== 'string') return badRequest(res, 'cql 必須是字串');
  if (target !== 'opensearch' && target !== 'clickhouse') {
    return badRequest(res, 'target 只能是 opensearch 或 clickhouse');
  }
  const result = compiler.convert(cql, target);
  if (!result.ok) return res.status(400).json({ ok: false, errors: result.errors });
  // opensearch：query 是 query 子句，例如 client.search({ index, body: { query } })
  // clickhouse：query 是 { sql, params }，sql 接在 WHERE 後面，params 用 query_params 傳
  return res.json({ ok: true, target, query: result.query });
});

app.listen(3000);
```

回應的例子：

```
POST /cql/check    { "cql": "host_name = brian" }
→ 200 { "ok": false, "errors": [{ "code": "unquoted_string", "start": 13, "end": 17,
        "message": "字串要加雙引號", "suggestion": "host_name = \"brian\"" }] }

POST /cql/convert  { "cql": "(status >= 400) AND (src : \"10.0.0.0/8\")" }
→ 200 { "ok": true, "target": "opensearch",
        "query": { "bool": { "filter": [{ "range": { "status": { "gte": 400 } } },
                                         { "term": { "src": { "value": "10.0.0.0/8" } } }] } } }

POST /cql/convert  { "cql": "(status >= 400) AND (src : \"10.0.0.0/8\")", "target": "clickhouse" }
→ 200 { "ok": true, "target": "clickhouse",
        "query": { "sql": "((`status` >= {p0:Int64}) AND (`src` BETWEEN toIPv6({p1:String}) AND toIPv6({p2:String})))",
                   "params": { "p0": 400, "p1": "10.0.0.0", "p2": "10.255.255.255" } } }

POST /cql/convert  { "cql": "raw.x = 1" }
→ 400 { "ok": false, "errors": [{ "code": "raw_not_allowed", "start": 1, "end": 5,
        "message": "不能用 raw. 欄位 raw.x，只能用系統提供的欄位" }] }
```

在同一個服務裡直接查詢的話，`result.query` 的用法：

- **OpenSearch**：`client.search({ index, body: { query: result.query } })`。
- **ClickHouse**：把 `sql` 接在 `WHERE` 後面，`params` 用 `query_params` 傳。見下方「轉成 ClickHouse 條件」。

esbuild 用 `packages: "external"` 打包時，這個套件不會被打包進去，執行時由 Node 從 `node_modules` 載入 ESM 版本；jest 的 `--experimental-vm-modules` 模式也是載入 ESM 版本。CommonJS 專案用 `const { CqlCompiler } = require('@reflective-technology/cql')`。

同一個程式不要同時用 `import` 和 `require` 載入這個套件：兩份 `CqlError` 是不同的 class，`instanceof` 會不成立。

## 用法：`CqlCompiler` class

```ts
import { CqlCompiler } from '@reflective-technology/cql';
// CommonJS：const { CqlCompiler } = require('@reflective-technology/cql');

const compiler = new CqlCompiler({ host_name: 'string', status: 'number', src: 'ip', is_blocked: 'boolean' });

compiler.parse('(status >= 400) AND (NOT src : "10.0.0.0/8")');
// → { ok: true, ast: { type: 'and', items: [...] }, errors: [] }

compiler.parse('host_name = brian');
// → { ok: false, ast: null, errors: [{ code: 'unquoted_string', start: 13, end: 17,
//      message: '字串要加雙引號', suggestion: 'host_name = "brian"' }] }

compiler.convert('host_name : "web*"', 'opensearch');
// → { ok: true, query: { wildcard: { host_name: { value: 'web*' } } }, errors: [] }

compiler.convert('host_name : "web*"', 'clickhouse');
// → { ok: true, query: { sql: '(`host_name` LIKE {p0:String})', params: { p0: 'web%' } }, errors: [] }

// 只允許清單裡的欄位，不接受 raw.*
const strict = new CqlCompiler({ host_name: 'string', src: 'ip' }, { allowRaw: false });
strict.parse('raw.x = 1').errors;
// → [{ code: 'raw_not_allowed', start: 1, end: 5, message: '不能用 raw. 欄位 raw.x，只能用系統提供的欄位' }]
```

| 成員 | 說明 |
|---|---|
| `new CqlCompiler(fields, { allowRaw })` | `fields` 是欄位名稱 → 型別（`string`、`number`、`ip`、`boolean`、`time`、`date`），物件或 `Map`（或有 `entries()`、`get()` 的類似物件）都可以。名稱不分大小寫（查詢裡寫 `USERAGENT` 也行），轉出去的查詢用清單裡的寫法（`userAgent`）；`raw.` 欄位不用列。型別寫錯、或同一個名稱只差大小寫列了兩次，會丟 `TypeError`。建立後再改傳進去的物件不會影響這個實例。`allowRaw`（預設 `true`）設成 `false` 時只能用清單裡的欄位：`raw.` 開頭的欄位報 `raw_not_allowed`，自動完成也不列 `raw.`；這個設定對 `parse`、`convert`、自動完成都有效，`convert` 不能每次另外指定。`allowRaw` 只接受 `true`、`false`，其他值（包括字串 `'false'`）丟 `TypeError`；第二個參數不是物件（例如直接傳 `false`）也丟 `TypeError`，不會當成允許。 |
| `allowRaw` | 建立時的 `allowRaw` 設定，不能改：JS 裡指定新值時，strict mode 丟 `TypeError`，否則沒有作用。 |
| `parse(cql)` | 回傳 `{ ok, ast, errors }`。語法錯誤時 `ast` 是 `null`、`errors` 只有第一個錯誤；語法對但欄位或值有錯時 `ast` 照樣回傳、`ok` 是 `false`、`errors` 列出全部（最多 10 個帶建議寫法：能給建議的錯誤裡，最前面的 10 個）。CQL 寫錯不會丟例外；`cql` 不是字串時丟 `TypeError`（例如直接傳 `req.body.cql`，要先檢查型別）。TypeScript 裡先判斷 `ok`：`ok` 是 `true` 時 `ast` 的型別就不含 `null`。 |
| `convert(cql, 'opensearch', { alert })` | 回傳 `{ ok, query, errors }`，`query` 是 OpenSearch query DSL；有錯時 `query` 是 `null`（一樣先判斷 `ok`）。`alert: true` 見下方「轉成 OpenSearch 查詢」。 |
| `convert(cql, 'clickhouse', { paramPrefix })` | 同上，`query` 是 `{ sql, params }`，見下方「轉成 ClickHouse 條件」。 |
| | `convert` 的選項型別是 `ConvertOptions<OpenSearchOptions>`／`ConvertOptions<ClickHouseOptions>`（沒有 `allowRaw`）。選項不是物件，或帶了 `allowRaw` 的值（`undefined` 以外）時丟 `TypeError`。 |
| `suggest(cql, caret)`、`applySuggestion(cql, caret, option)`、`finishValue(cql, caret)`、`typeChar(cql, caret, ch)` | 自動完成，用這個實例的欄位清單，見下方「自動完成」。 |
| `format(cql, { indent })` | 把查詢排成多行（同下方的 `format`），語法錯誤時回傳 `null`；只看語法，欄位錯了也照樣排。 |
| `fields` | 正規化後的欄位清單（名稱轉成小寫的 `Map`），只供讀取：這是複本，改了不會影響 `parse`、`convert`。 |

## 函式 API

`CqlCompiler` 是用下面這些函式組成的，需要的話也可以直接用：

```js
const { parse, validate, check, stringify, quote } = require('@reflective-technology/cql');

const fields = { host_name: 'string', status: 'number', src: 'ip', is_blocked: 'boolean' };

check('(status = (401, 403)) AND (NOT src : "192.168.0.0/16")', fields);
// → { ok: true, tree: { type: 'and', items: [...] }, errors: [] }

check('host_name = brian', fields).errors;
// → [{ code: 'unquoted_string', start: 13, end: 17,
//      message: '字串要加雙引號', suggestion: 'host_name = "brian"' }]
```

## API

| 函式 | 說明 |
|---|---|
| `parse(text)` | 文字轉成樹，不需要欄位清單。遇到第一個錯誤就丟 `CqlError`。 |
| `validate(tree, fields, { source, allowRaw })` | 用欄位清單檢查樹，回傳所有錯誤（陣列）。給 `source` 時最多 10 個錯誤帶建議寫法（能給建議的錯誤裡，最前面的 10 個）（每個建議都是整句查詢，全部都帶的話，錯誤很多的大查詢會很慢）。`allowRaw: false` 見 `CqlCompiler`。 |
| `check(text, fields, { allowRaw })` | `parse` + `validate`，回傳 `{ ok, tree, errors }`；CQL 寫錯不丟例外，`text` 不是字串時丟 `TypeError`。 |
| `stringify(tree)` | 樹轉回標準寫法；`parse` 產生的樹，`parse(stringify(t))` 會得到同樣的樹（自己組的樹若有 `parse` 不接受的數字，例如 `1e21`，寫回去會無法解析）。 |
| `toOpenSearch(tree, fields, { alert, allowRaw })`、`toClickHouse(tree, fields, { paramPrefix, allowRaw })` | 樹轉成查詢；樹不合法時丟第一個 `CqlError`（`allowRaw: false` 時 `raw.` 欄位也算不合法）。 |
| `quote(text)` | 程式產生完全相等的字串，`=` 和 `:` 都能用：先 `\` → `\\`，再 `"` → `\"`、`*` → `\*`。 |
| `checkRegex`、`isIP`、`isCidr` | 驗證用的小工具。 |
| `suggest`、`applySuggestion`、`finishValue`、`typeChar` | 自動完成，見下方「自動完成」。 |
| `format(tree, { indent })` | 跟 `stringify` 一樣的標準寫法，但排成多行：每個 `AND`／`OR` 條件一行、以 `AND`／`OR` 開頭，巢狀的群組在自己的括號裡縮排（`indent` 預設一個 tab，也可以給空白，例如 `'  '`；只能是空白或 tab，否則丟 `TypeError`）。`parse(format(t))` 跟 `parse(stringify(t))` 是同樣的樹，再排一次結果不變。例子見下方。 |
| `highlight(text)` | 語法上色用的 token，見下方「語法上色」。 |

欄位型別：`string`、`number`、`ip`、`boolean`、`time` 或 `date`（`time`、`date` 一律報錯，不支援時間欄位）。`raw.` 開頭的欄位（`allowRaw` 不是 `false` 時）不用在清單裡、名稱區分大小寫、沒有型別：`=` 接字串、數字或布林；`:` 接字串（萬用字元、IP 或網段）；`>` `>=` `<` `<=` 接數字或單一 IP；`=~` 接合法的 Regex。`alert.` 開頭的欄位要列在清單裡，例如 `'alert.alert_subject': 'string'`。

限制：括號最多 100 層；數字的絕對值最多 2^53−1、小數最多 20 位，超過會報 `invalid_number`，這樣 `stringify` 寫回去的值不會變。

## 自動完成

輸入框邊打邊列出接下來能輸入的東西：欄位、該欄位型別能用的運算子、值的提示（布林欄位列出 `true`、`false`；引號裡、或多個值的括號裡上一個值已經打完、還沒打逗號時不列），條件寫完後列出 `AND`、`OR`。行為移植自 dashboard-v3 的 CQL query bar，依 cql-v3.md 調整。要列哪一類（欄位、運算子……）只看游標前面的文字，游標後面的文字只決定選項放不放得進去（見下方規則），不做完整解析，所以只是提示：查詢對不對仍以 `parse`／`check` 為準。

位置用 **0 起算的 UTF-16 位置**，就是 textarea、input 的 `selectionStart`，可以直接傳；跟錯誤的位置（1 起算、以 code point 計）不同。

```ts
import { CqlCompiler } from '@reflective-technology/cql';

const compiler = new CqlCompiler({ host_name: 'string', status: 'number', src: 'ip' });

const s = compiler.suggest('host_name ', 10);
// s.step → 'operator'；s.replaceStart → 10（選單對齊這裡）
// s.options → [{ kind: 'operator', value: 'NOT', code: 'not', detail: '排除符合這個條件的資料' },
//              { kind: 'operator', value: '=', code: 'op_equal', detail: '等於' }, ...]

compiler.applySuggestion('host_name ', 10, s.options[2]);   // 選了 ':'
// → { text: 'host_name : ""', caret: 13 }（游標在引號中間）

compiler.finishValue('host_name : "web*', 17);              // 在值裡按 Enter
// → { text: 'host_name : "web*" ', caret: 19 }，接下來 suggest 會列出 AND、OR

compiler.typeChar('status = 401', 12, ',');                 // 在引號外打逗號
// → { text: 'status = (401, )', caret: 15 }
compiler.typeChar('host_name : "web*"', 17, '"');           // 在結尾的引號前打 "
// → { text: 'host_name : "web*"', caret: 18 }（跳過已經有的引號，不再多一個）
```

| 函式（也是 `CqlCompiler` 的方法，方法不用傳 `fields` 和最後的 `{ allowRaw }`） | 說明 |
|---|---|
| `suggest(text, caret, fields, { allowRaw })` | 回傳 `{ step, replaceStart, keyword, fieldName, field, operator, options, hints }`。`step` 是 `field`、`operator`、`value`、`next`（`AND`／`OR`）或 `none`；`options` 已經用 `keyword`（打到一半的字，從 `replaceStart` 到游標）篩過；`field` 是清單裡的欄位和型別（`raw.` 欄位的型別是 `raw`），沒列在清單、不支援（`time`、`date`）、只打了 `raw.`、或 `allowRaw` 是 `false` 時的 `raw.` 欄位是 `null`。 |
| `applySuggestion(text, caret, fields, option, { allowRaw })` | 套用 `suggest` 對同一段文字、同一個游標回傳的選項，回傳 `{ text, caret }`。 |
| `finishValue(text, caret, fields, { allowRaw })` | 給 Enter 用：在值的結尾時補上沒關的引號和值的括號、跳出只有一個條件的括號，再加一個空白，回傳 `{ text, caret }`；`)` 緊接在最後一個值後面，原本就有的 `)` 也會移過去（`status = (1, 2 |`、`status = (1, 2 |)` → `status = (1, 2) |`）；條件的 `)` 前面有空白時一樣跳出去。自己打的開頭引號沒有關、把後面的 `)` 也算進字串時（`(src = "10.0.0.1|)`），游標後面只有 `)` 和空白就在游標處關上引號（→ `(src = "10.0.0.1") |`）。多個值最後一個是空的時會去掉（`status = (401, |)` → `status = 401 |`，只剩一個值時也拿掉括號，因為 `(401)` 不合法）。不在值的結尾（例如在值的中間、反斜線後面、多個值的括號裡後面還有值）時回傳 `null`，讓 Enter 照常。 |
| `typeChar(text, caret, fields, ch, { allowRaw })` | 給打字用（`keydown` 的單一字元）：讓自動加上的 `""`、`()`、`, ` 像編輯器的自動配對一樣，自己打引號、括號也不會多出來。回傳 `{ text, caret }` 時用它取代這個字元（`text` 沒變代表這個字元不用輸入），回傳 `null` 時照常輸入。規則見下方。 |

`text` 不是字串、`caret` 不是 0 到文字長度之間的整數，或欄位清單有錯（型別寫錯、名稱重複）時丟 `TypeError`；欄位清單是 `null`／`undefined` 時當成空的清單（跟 `validate` 一樣）。

選項 `{ kind, value, code?, detail?, fieldType?, mode? }`：`value` 是要顯示和插入的文字（欄位用清單裡的寫法）；`detail` 是繁體中文說明，`code` 是穩定的 key，要翻譯時用 `code` 對照（清單裡的欄位，選項的 `detail` 是型別，沒有 `code`；`raw.` 的選項有 `code`）。`hints` 是 `{ code, message }`，例如值的寫法提示，選單沒有選項時也可能有。

| `code` | 用在 |
|---|---|
| `not`、`exists`、`op_equal`、`op_wildcard`、`op_cidr`、`op_wildcard_or_cidr`、`op_regex`、`op_gt`、`op_gte`、`op_lt`、`op_lte` | 運算子選項 |
| `and`、`or`、`wrap_all`、`wrap_last` | `AND`／`OR` 選項 |
| `raw_field`、`raw_prefix` | `raw.` 欄位選項 |
| `raw_name`、`no_field`、`unknown_field`、`unsupported_field`、`raw_not_allowed` | 欄位、運算子的提示（`unsupported_field`：清單裡的 `time`、`date` 欄位；`raw_not_allowed`：`allowRaw: false` 時打了 `raw.`；`unknown_field` 的 `message` 在 `allowRaw: false` 時不提 `raw.`） |
| `value_string`、`value_wildcard`、`value_regex`、`value_number`、`value_ip`、`value_cidr`、`value_boolean`、`value_raw_equal`、`value_raw_wildcard`、`value_raw_compare`、`multi_value` | 值的提示 |

插入的規則：

- `AND`、`OR` 要是獨立的字才算（`raw.or`、`a.and_b` 是欄位名稱）。
- 欄位、運算子、值的選項只在游標後面（跳過空白）是 `)` 或結尾時列出（`)` 後面接什麼都可以，例如 `(sta|) AND (b = 1)` 會列），例如 `|status = 404`、`status | = 1`、`is_blocked =| true` 都不列，避免選了之後跟後面的字擠在一起。`AND`、`OR` 可以插在後面還有條件的地方（`(a = 1) | AND (b = 2)`），但已經打了 `AND`／`OR` 的字、後面又接著條件時（`(a = 1) AND| (b = 2)`）不列。
- 字串和 IP 欄位（`raw.` 欄位的 `:`、`=~`）選了運算子會自動加 `""`，游標在中間；`EXISTS` 一律大寫。
- 選 `AND`、`OR` 時會自動加括號：`host_name = "a"` 選 `AND` 變成 `(host_name = "a") AND (|)`。同一層已經用了另一個時，`options` 會有兩個：`mode: 'all'`（包住前面全部條件）和 `mode: 'last'`（只接最後一個條件），不會在同一層混用；游標後面同一層還有條件時只有 `last`。
- 選 `NOT` 變成 `(NOT 欄位 |)`；條件已經是括號裡的第一個時只加 `NOT`。
- 自己打了 `NOT`、或在沒有括號的 `AND`／`OR` 後面選欄位時，會補上條件的括號：`NOT st|` 選 `status` 變成 `(NOT status |)`，`(a = 1) AND host|` 選 `host_name` 變成 `(a = 1) AND (host_name |)`。
- 欄位清單裡的 `time`、`date` 欄位不列出（不支援）；`raw.` 欄位不用列，打 `raw.名稱` 後所有運算子都能選。
- `typeChar`：
  - `,`：`=`、`:`、`=~` 的值後面、引號外打逗號時改成多個值的寫法，`status = 401|` 變成 `status = (401, |)`，`host_name = "a"|` 變成 `host_name = ("a", "|")`，值後面有空白也一樣（`status = 401 ,`）；引號裡的逗號是值的一部分，照常輸入。目前這個值還是空的（`status = (|`、`(401, |`）時不輸入，免得留下空位。
  - `"`：在結尾的引號前打 `"` 會跳過它（反斜線後面的 `"` 是跳脫，照常輸入）。自己打開頭的引號時，自動加的 `"|"` 會變成 `""|`，接著打的字會放進引號裡（`"a|"`），再打 `"` 跳過結尾；直接打 `""` 就是空字串。
  - `)`：後面就是 `)` 而且括號已經成對時跳過它。在 `AND`／`OR` 自動加的單一條件括號結尾打 `)`，是要關使用者自己的括號，所以會跳過那個括號再關：`((a = 1) OR (b = 2|)` → `((a = 1) OR (b = 2))|`，`(NOT ((a = 1) OR (b = 2|)))` → `(NOT ((a = 1) OR (b = 2))|)`。
  - `(`：在 `AND`／`OR` 自動加的空括號裡打 `(`：括號後面就是結尾時，這組括號變成使用者的，拿掉自動加的 `)`（`(a = 1) AND (|)` → `(a = 1) AND (|`），所以自己打 `(a = 1) AND ((b = 2) OR (c = 3))` 得到的就是打的字；後面還有字時、以及在 `(NOT |)` 或 `((|))` 裡，補成一對（`(NOT |)` → `(NOT (|))`），括號維持成對。所以 `not (a = 1 or b = 2)` 打出來是 `(NOT ((a = 1) OR (b = 2)))`，`OR` 留在 `NOT` 裡面。`=`、`:` 自動加的空引號 `"|"` 裡打 `(` 變成 `("|")`（多個值）；`=~` 裡的 `(` 是 Regex 的群組，照常輸入。字串開頭要放 `(` 時，先自己打開頭的引號（`"(compatible)"`）。
  - 空白：值的括號裡剛插入的 `, ` 或 `, "` 後面打空白不輸入。打完整的 `AND`、`OR`（不分大小寫）後打空白，等於從清單選它（`(a = 1) AND|` → `(a = 1) AND (|)`，`status = 1 and|` → `(status = 1) AND (|)`，同一層混用時用第一個選項，也就是包住前面全部條件）；打完 `NOT` 後打空白變成 `(NOT |)`。所以不靠清單、整段自己打 `status = 1 AND host_name = "a"`，也會得到合法的 `(status = 1) AND (host_name = "a")`。
  - 所以自己完整打 `host_name : ("brian*", "wayne*")`、`uri_path =~ "(a|b)"`、`x = ""` 跟靠自動插入打出來的結果一樣。
  - 限制：`typeChar` 不記得之前打了什麼，`""|` 時分不出使用者剛打的是開頭的引號、還是完整的空字串。所以接著打的空白、`,`、`)` 會放在引號外（讓 `"" AND`、`("", "b")`、`(x = "")` 打得出來），字母等其他字元放進引號裡。值的開頭是空白、`,` 或 `)` 時（例如 `" a"`），請在自動加的 `"|"` 裡直接打，不要再打開頭的引號。
- 一般欄位用 `includes` 比對名稱（不分大小寫），完全相符的排第一、開頭相符的排前面，最多 50 個；要用顯示名稱（例如翻譯過的欄位名稱）篩選的話，要自己做。

Angular 的完整元件見上方「安裝 → Angular」。重點：在 `(input)`、`(click)`、`(keyup)` 時用 `selectionStart` 呼叫 `suggest`，畫出 `options`；`keydown` 時先用目前的 `selectionStart` 重算一次（游標可能被沒有觸發事件的按鍵移動過），Tab／Enter 呼叫 `applySuggestion`，沒有選項時讓 Enter 呼叫 `finishValue`，其他單一字元呼叫 `typeChar`；回傳不是 `null` 就 `preventDefault()`、把 `text` 寫回去、游標設到 `caret`。有選取範圍時不要攔按鍵，輸入法組字中（`event.isComposing`，或 Safari 等送出的 `keyCode === 229`）也不要。`index.html` 是一個可以參考的完整實作。

### 多行排版

```ts
format(parse('((host_name = "brian") or (host_name = "wayne")) and (not ((src : "10.0.0.0/8") and (status = 404)))'));
```

```
(
	(host_name = "brian")
	OR (host_name = "wayne")
)
AND (NOT (
	(src : "10.0.0.0/8")
	AND (status = 404)
))
```

縮排是 tab；顯示的寬度由輸入框的 CSS `tab-size` 決定（`index.html` 設成 2）。上色時疊在後面的那層要用同樣的 `tab-size`，文字才對得齊。

## 語法上色

`highlight(text)` 把查詢切成有種類的 token，給輸入框上色用（做法同 dashboard-v3 的 CQL query bar：透明的 textarea 疊在上色的文字上面）。任何文字都能切，包括打到一半或寫錯的查詢；它不檢查查詢，對不對仍以 `check` 為準。把每個 token 的 `text` 接起來就是原本的文字。

```ts
import { highlight } from '@reflective-technology/cql';

highlight('(status >= 500) AND (host_name = brian)');
// → [{ kind: 'paren', text: '(' }, { kind: 'field', text: 'status' }, { kind: 'space', text: ' ' },
//    { kind: 'operator', text: '>=' }, { kind: 'space', text: ' ' }, { kind: 'number', text: '500' }, ...
//    { kind: 'keyword', text: 'AND' }, ..., { kind: 'invalid', text: 'brian' }, { kind: 'paren', text: ')' }]
```

| `kind` | 內容 |
|---|---|
| `field` | 欄位名稱 |
| `operator` | `=` `:` `=~` `>` `>=` `<` `<=` |
| `keyword` | `AND` `OR` `NOT`（不分大小寫）、`EXISTS`（只有大寫；欄位名稱裡的 `raw.or` 不算） |
| `string` | 雙引號字串，包括還沒打完的（`"abc`） |
| `number`、`boolean` | 值的位置上的數字、`true`／`false` |
| `paren`、`comma` | `(` `)`、`,` |
| `space` | 空白和換行 |
| `invalid` | parser 在那個位置不接受的東西：值的位置上沒加引號的字（`host_name = brian`）、小寫的 `exists`、不合法的欄位名稱（`host-name`、`and`）、值的括號外的逗號（`401,403`）、值的括號裡的 `OR`、條件寫完後多出來的字（`host_name = "a" c`），或 CQL 不用的字元（`!`、`'`）。只看每個 token 前面的內容，不做完整檢查。 |

Angular 的完整元件見上方「安裝 → Angular」：`@for (t of tokens(); track $index) { <span [class]="'t-' + t.kind">{{ t.text }}</span> }` 放在和 textarea 同樣字型、padding、`tab-size` 的元素裡，textarea 的文字用 `-webkit-text-fill-color: transparent` 變透明（`color` 和游標顏色就能沿用頁面的文字顏色），`::selection` 要給背景色，捲動時同步 `scrollTop`。

## 樹

| 節點 | 欄位 |
|---|---|
| `and`、`or` | `items` |
| `not` | `item`（`start` 是 `NOT` 的位置，不含外面的括號） |
| `compare` | `field`、`op`、`values`（一律是陣列）、`fieldLoc`、`opLoc`、`valueLocs` |
| `exists` | `field`、`fieldLoc` |

每個節點都有 `start`、`end`：從 1 開始、包含結尾、以字元（code point）計算。

`values` 裡的字串是解讀後的內容，依運算子不同：

- `=`、大小比較：`"C:\\Windows"` 存成 `C:\Windows`，`"a\*"` 存成 `a*`。
- `:`：保留跳脫的寫法，`\*` 是星號本身，`\\` 是反斜線本身，沒跳脫的 `*` 是萬用字元。所以 `"C:\\Windows"` 存成 `C:\\Windows`，要拿到原本的文字得自己解讀（`toOpenSearch` 會處理）。
- `=~`：原樣保留，交給 Regex。

## 轉成 OpenSearch 查詢

`toOpenSearch(tree, fields, { alert })` 把樹轉成 OpenSearch 的 query 子句。會先跑 `validate`，有錯就丟第一個 `CqlError`，不會把 CQL 寫錯的查詢轉出去。

`ip` 欄位的 `:` 接受 IPv4-mapped 的網段（例如 `"::ffff:10.0.0.0/104"`），但 OpenSearch 的 ip 欄位可能不接受這種 CIDR（沒有實際測過）；ClickHouse 那邊會轉成 `BETWEEN` 範圍。

`raw.` 欄位通過 `validate` 也不保證查得到：它沒有型別，所以 OpenSearch 那邊可能因為欄位的實際型別而拒絕或查不到，例如 ip 型別的 `raw_x` 用 `raw.x : "10.0.*"`（ip 欄位不能用 `wildcard`）、文字型別的欄位用大小比較（會照字串比）。

假設的 mapping（取自 opensearch-init-service 的 template）：字串欄位是 `keyword`、IP 欄位是 `ip`、`raw.x` 存成 `raw_x`。欄位名稱用欄位清單裡的寫法（大小寫照清單），`raw.` 後面的名稱照查詢裡的寫法。

| CQL | OpenSearch |
|---|---|
| `=` | `term`（完全相等，區分大小寫）；多個值用 `terms` |
| `:` 字串 | 有 `*` 時用 `wildcard`（區分大小寫），沒有時用 `term`；CQL 的 `?` 是一般字元，會跳脫成 `\?` |
| `:` IP | `term`，值可以是網段（ip 型別的 term 接受 CIDR） |
| `:` 多個值 | 都沒有 `*` 時用 `terms`，否則每個值一個子句，包在 `bool.should` |
| `=~` | `regexp`，`flags: "NONE"`（關掉 OpenSearch 專用的 `~ & < > @ #`） |
| `>` `>=` `<` `<=` | `range` |
| `raw.x` | 欄位名稱是 `raw_x`，運算子照上面轉換：`:` 有 `*` 用 `wildcard`，沒有用 `term`（所以 IP、網段在 ip 型別的欄位上也能用） |
| `EXISTS` | `exists` |
| `AND` / `OR` / `NOT` | `bool.filter` / `bool.should`（`minimum_should_match: 1`）/ `bool.must_not` |

`alert: true` 時：`alert.x` 查根欄位 `x`（欄位清單把前綴寫成 `Alert.` 也一樣），其他欄位查 `matches_values.x`，包在 `nested` 裡。每個條件各自一個 `nested`，所以兩個條件可以落在不同筆匹配資料上（已定案，見 `cql-v3.md` 決定事項第 8 項）。

## 轉成 ClickHouse 條件

`convert(cql, 'clickhouse')`（或 `toClickHouse(tree, fields)`）產生 WHERE 後面的條件和參數。值一律放在 `params`，SQL 裡只有 `{p0:String}` 這種佔位符（ClickHouse query parameters），所以不會有 SQL injection。

```js
const r = compiler.convert('(status >= 400) AND (src : "10.0.0.0/8")', 'clickhouse');
if (r.ok) {
  const { sql, params } = r.query;
  // sql:    ((`status` >= {p0:Int64}) AND (`src` BETWEEN toIPv6({p1:String}) AND toIPv6({p2:String})))
  // params: { p0: 400, p1: '10.0.0.0', p2: '10.255.255.255' }
  await client.query({ query: `SELECT ... FROM events WHERE tenant = {tenant:String} AND ${sql}`, query_params: { ...params, tenant } });
}
```

- `sql` 最外層一定有括號，可以直接接在自己的條件後面（`AND ${sql}`），不會因為 `OR` 的優先順序撈到範圍外的資料。
- 參數名稱是 `p0`、`p1`…。同一個 SQL 裡已經有這些名稱（例如放了兩個轉出來的條件）時，用 `{ paramPrefix: 'a' }` 改成 `a0`、`a1`…；前綴只能用英文字母、數字和 `_`，不能數字開頭，否則丟 `TypeError`。
- 請用 `@clickhouse/client` 的 `query_params` 傳參數（它會處理跳脫）。自己用 HTTP 介面的 `param_p0=...` 傳時，ClickHouse 會把值當成 TSV 格式解讀，`\`、tab、換行要先跳脫，否則 `LIKE`、Regex 的反斜線會被吃掉或報錯（沒有實際測過，依據是 ClickHouse 的 issue 和 clickhouse-go 的修正）。

**產生的 SQL 還沒在真的 ClickHouse 上跑過，也還沒有真正的 table schema，以下是假設**，之後有測試環境和 schema 時要對過：

- 每個 CQL 欄位就是同名的 column（大小寫照欄位清單）；`raw.x` 是 `raw_x` column。
- 字串欄位是 `String`，數字欄位是數字型別，布林欄位是 `Bool`。
- IP 欄位是 `IPv6`（IPv4 存成 `::ffff:a.b.c.d`），值一律經過 `toIPv6()`。
- `raw_*` column 是 `String`：大小比較和數字的 `=` 用 `toFloat64OrNull()`，IP 用 `toIPv6OrNull()`。
- column 可以是 Nullable，`EXISTS` 轉成 `IS NOT NULL`。
- 不支援 alert 模式（`matches_values` 在 ClickHouse 怎麼存還不知道）。
- column 不是 Nullable 時，`EXISTS` 永遠成立，空字串和沒有值也分不出來。

`raw.` 欄位在 OpenSearch 和 ClickHouse 會比對到不同的值：ClickHouse 把數字轉成 `Float64` 比，所以 `raw.code = 7` 也會比對到 `"007"`、`"7.0"`；`raw.x : "1.2.3.4"` 也會比對到 `"::ffff:1.2.3.4"`；大小比較是數字或 IP 的大小。OpenSearch（`keyword`）只比對完全一樣的字串，大小比較是照字串比。

| CQL | ClickHouse |
|---|---|
| `=` | `=`；多個值用 `IN (...)` |
| `:` 字串 | 有 `*` 時用 `LIKE`（`*` → `%`，值裡的 `%`、`_`、`\` 會跳脫），沒有時用 `=` |
| `:` IP | 單一 IP 用 `=`；網段轉成 `BETWEEN` 第一個和最後一個位址。`raw.` 欄位只有格式正確的 IP 或網段（跟 `ip` 欄位同樣的規則）才這樣轉，其他值（例如 `"10.0.0.0/"`）當成文字比對 |
| `=~` | `match(col, {p0:String})`，參數值是 `(?s)^(?:regex)$`：`match` 只要部分符合，所以加上 `^`、`$` 讓它要符合整個值；`(?s)` 讓 `.` 也比對換行，跟 OpenSearch 一樣 |
| `>` `>=` `<` `<=` | 一樣的比較運算子 |
| `EXISTS` | `IS NOT NULL` |
| `AND` / `OR` | `AND` / `OR`，每個子條件都加括號 |
| `NOT` | `NOT ifNull((...), 0)`：裡面的條件是 NULL（column 沒有值，或 `raw.` 的值不是數字、IP）時當成不符合，所以 `NOT` 之後會留下這筆，跟 OpenSearch 的 `must_not` 一樣。直接寫 `NOT (...)` 的話，ClickHouse 的 `NOT NULL` 還是 NULL，這筆會被濾掉 |

## 網頁驗證器

`index.html` 是一個簡單的驗證頁：在文字框輸入 CQL，邊打邊顯示是否正確、錯誤位置（反白）、建議寫法（可一鍵套用）、標準寫法和解析樹；查詢完全正確時，也會顯示轉好的 OpenSearch 查詢（可切換 alert index）。右邊的欄位清單（JSON）可以改，會存在瀏覽器裡。

文字框用 `CQL.highlight` 上色；「格式化」按鈕（或 Shift+Alt+F）把查詢排成多行、巢狀的條件縮排（`CQL.format`，語法錯誤時不能用，可以用 ⌘Z 復原；文字框在支援 `field-sizing` 的瀏覽器會跟著內容長高）。右邊的「允許 `raw.` 欄位」勾選框對應 `allowRaw`。文字框有自動完成（用 library 的 `CQL.suggest` 等函式，頁面只負責畫選單），可以用「自動完成」勾選框關掉：↑↓ 選擇，Enter 套用，Tab 在打了字或用過 ↑↓ 後套用（否則照常移到下一個欄位），Esc 關閉；修改用 `insertText`，瀏覽器的復原（⌘Z）照常可用。

頁面載入的是 `dist/cql.js`，由 `src/` 編譯打包而成（沒有外部套件）。改了 `src/` 之後要重新打包：

```
npm run build
```

## 開發

- 原始碼在 `src/*.ts`（TypeScript，`strict`）。型別定義在 `src/types.ts`：樹的節點、欄位清單、錯誤格式。
- `npm install` 裝開發用的 `typescript`（執行時不需要）。
- `npm run build`：先清掉 `lib/`，`tsc` 把 `src/` 編譯兩次，CommonJS 到 `lib/cjs/`、ES module 到 `lib/esm/`（都有 `.d.ts`；`lib/esm/package.json` 標成 `"type": "module"` 和 `"sideEffects": false`，打包工具看的是離檔案最近的 `package.json`），再把 `lib/cjs/` 打包成瀏覽器用的 `dist/cql.js`。
- `src/` 裡的相對 import 要寫 `.js` 副檔名（`from './errors.js'`），Node 載入 ESM 版本時需要。
- `lib/` 和 `dist/` 都是產生出來的，不要手改。`npm pack` 和 `npm publish` 前會自動跑 `npm run build`。

直接用瀏覽器開 `index.html` 即可（`file://` 也能用）。

## 測試

```
npm test
```

`npm test` 會先重新編譯 `lib/`（型別有錯就失敗），再檢查 `dist/cql.js` 是否跟 `lib/cjs/` 一致，不一致就失敗（要先 `npm run build`）。

| 測試檔 | 內容 |
|---|---|
| `test/spec.node-test.js` | CQL v3 初版的測試案例（依之後的決定更新） |
| `test/edge.node-test.js` | 其他邊界情況 |
| `test/opensearch.node-test.js` | 轉成 OpenSearch 的結果 |
| `test/clickhouse.node-test.js` | 轉成 ClickHouse 的結果 |
| `test/compiler.node-test.js` | `CqlCompiler` class |
| `test/esm.node-test.mjs` | 用 `import` 載入：拿到 `lib/esm/`、匯出的名稱跟 CommonJS 一樣 |
| `test/browser-bundle.node-test.js` | 瀏覽器打包檔 |
| `test/index-html.node-test.js` | `index.html` 的範例和欄位清單檢查 |
| `test/autocomplete.node-test.js` | 自動完成：模擬輸入和選擇，產生的查詢要通過驗證 |
| `test/highlight.node-test.js` | 語法上色的 token |
| `test/format.node-test.js` | 多行排版：輸出格式、重新解析得到同樣的樹 |

測試是 JavaScript，跑的是編譯後的 `lib/`。檔名用 `*.node-test.js`，是之前放在用 jest 的 repo 裡時為了避開 jest 取的名字。

## License

MIT，見 [LICENSE](LICENSE)。
