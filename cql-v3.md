# **CQL v3 範例**

CQL v3 的語法規格，依之後的決定和目前的解析器實作整理。各項目是否定案，見最後的「決定事項」。

## 基本說明

* 每一個 filter 都是由 `field` `operator` `values` 組合，例如 `host_name = "brian"`
* 三條原則：
  1. **值的型別看寫法**：加雙引號的是字串，沒加的是數字或 `true`、`false`。IP、網段、路徑、網址都算字串，一律加引號
  2. **比對方式看運算子**：完全相等用 `=`、萬用字元和網段用 `:`、Regex 用 `=~`、大小比較用 `>` `>=` `<` `<=`，不看值長什麼樣子
  3. **欄位型別只用來檢查**：先拆完查詢，再用欄位型別判斷運算子能不能用、值合不合法，不合就報錯
* 不同的 filter 可以使用 AND 或 OR 接起來，但是一旦使用 AND 或 OR，就一定要使用括弧，像是這樣：`(host_name = "brian") OR (host_name = "wayne")`
* field 和 `AND`、`OR`、`NOT` 不分大小寫，`EXISTS` 只能寫大寫
  * `HOST_NAME = "brian"`、`Host_Name = "brian"` 都等同 `host_name = "brian"`
  * `(host_name = "brian") and (status = 404)` 等同 `(host_name = "brian") AND (status = 404)`
  * `x_forwarded_for EXISTS` 才對；`x_forwarded_for exists`、`x_forwarded_for Exists` 會報錯，並附上改成大寫的建議寫法
* 運算子前後的空白可有可無，`status=404` 等同 `status = 404`


## Field & Operator 說明

* 運算子總表：

  | 運算子 | 意思 | 可用的欄位型別 | 範例 |
  |---|---|---|---|
  | `=` | 完全相等 | 字串、數字、IP、布林 | `host_name = "brian"`、`status = 404` |
  | `:` | 字串：萬用字元，值裡的 `*` 代表任意字元；IP：網段 | 字串、IP | `host_name : "brian*"`、`src : "192.168.0.0/16"` |
  | `>` `>=` `<` `<=` | 大小比較 | 數字、IP | `status >= 500` |
  | `=~` | Regex，要符合整個值 | 字串 | `host_name =~ "web[0-9]+"` |
  | `EXISTS` | 欄位存在，後面不接值（只能大寫） | 全部 | `x_forwarded_for EXISTS` |

* operator 分成兩種類型：
  1. 受 field 型別限制的 operator：依 field 的資料型別，能使用的 operator 不同
  2. 不受 field 型別限制的 operator：`EXISTS`，任何型別的 field 都能使用
* 第一種：受 field 型別限制的 operator
  * string field 支援 3 種 operator 方式:
    1. 等於 `=`，完全相等，搜尋主機名稱為 brian `host_name = "brian"`
       * `=` 沒有萬用字元，`*` 是一般字元，`host_name = "brian*"` 只會找到值剛好是 brian* 的 log
    2. 萬用字元 `:`，值裡的 `*` 代表任意長度（含 0 個）的任意字元，搜尋主機名稱開頭為 brian `host_name : "brian*"`
       * 只有 `*` 是萬用字元，`?` 是一般字元
       * 要比對字面上的 `*` 請寫 `\*`，搜尋開頭為 brian*（第一個星號是內容） `host_name : "brian\**"`
       * 值裡沒有 `*` 時跟 `=` 一樣是完全相等，`host_name : "brian"` 等同 `host_name = "brian"`
    3. Regex `=~`，搜尋主機名稱為 web 加上數字 `host_name =~ "web[0-9]+"`
       * Regex 必須符合整個值，不是只符合其中一段。例如 `=~ "brian"` 只會找到值剛好是 brian 的 log，要找開頭為 brian 請用 `=~ "brian.*"`，包含 brian 請用 `=~ ".*brian.*"`
       * 可以使用的語法：
         * `.` 任意一個字元，搜尋 web 加上任意一個字元 `host_name =~ "web."`
         * `*` 前一個字元出現 0 次以上，搜尋開頭為 /api/ 的路徑 `uri_path =~ "/api/.*"`
         * `+` 前一個字元出現 1 次以上，搜尋 web 加上數字 `host_name =~ "web[0-9]+"`
         * `?` 前一個字元出現 0 或 1 次，搜尋 http 或 https 開頭的 referrer `http_referrer =~ "https?://.*"`
         * `{n}`、`{n,}`、`{n,m}` 前一個字元出現的次數，搜尋三位數的路徑 `uri_path =~ "/[0-9]{3}"`
         * `[abc]` 其中一個字元，搜尋 GET 或 PUT `http_method =~ "[GP][EU]T"`
         * `[a-z]` 字元範圍，搜尋小寫英文開頭的主機名稱 `host_name =~ "[a-z].*"`
         * `[^abc]` 不是其中一個字元，搜尋不是數字開頭的主機名稱 `host_name =~ "[^0-9].*"`
         * `|` 或，搜尋 GET 或 POST `http_method =~ "GET|POST"`
         * `( )` 群組，搜尋 api 或 admin 開頭的路徑 `uri_path =~ "/(api|admin)/.*"`
         * `\` 跳脫特殊字元，搜尋含有 .php 的路徑 `uri_path =~ ".*\.php.*"`
       * 需要跳脫的特殊字元：`. ? + * | { } [ ] ( ) \`，以及 `# @ & < > ~`
       * 雙引號寫成 `\"`，例如 `http_user_agent =~ "say \"hi\".*"`
       * 改用字串後，路徑裡的 `/` 不用再跳脫
       * 不能使用的語法（OpenSearch 和 ClickHouse 只有其中一邊支援）：
         * `^`、`$` 開頭結尾符號：Regex 本來就必須符合整個值，不需要
         * `\d`、`\w`、`\s` 等簡寫：請改用 `[0-9]`、`[a-zA-Z0-9_]`，空白直接輸入空白
         * `(?i)` 不分大小寫：請改用 `[Bb][Rr][Ii][Aa][Nn]`
         * `*?`、`+?` 非貪婪比對、`(?=...)` 前瞻、`\1` 反向參照
         * OpenSearch 專用的 `~`、`&`、`<1-100>`、`@`、`#` 運算子
         * 空的選項，例如 `a|`、`|a`、`a||b`、`(a|)b`：`|` 兩邊都要有內容
         * 字元類別結尾的 `-`，例如 `[a-]`：請寫成 `[a\-]` 或 `[-a]`
         * 重複次數超過 1000，巢狀的次數會相乘，例如 `(a{100}){20}` 是 2000
         * 重複次數以 0 開頭，例如 `{03}`：ClickHouse 當成文字 `{03}`，OpenSearch 當成 `{3}`；請寫成 `{3}`
         * 中文等非英文字元前面加 `\`：這些字元不用跳脫
  * number field 支援 5 種 operator 方式:
    1. 等於 `=`，搜尋狀態碼為 404 `status = 404`
    2. 大於 `>`，搜尋狀態碼大於 499 `status > 499`
    3. 大於等於 `>=`，搜尋狀態碼大於等於 500 `status >= 500`
    4. 小於 `<`，搜尋目的 port 小於 1024 `dest_port < 1024`
    5. 小於等於 `<=`，搜尋目的 port 小於等於 1023 `dest_port <= 1023`
    * 範圍請用 `>=` 和 `<=` 組合，搜尋 bytes_in 介於 100 到 500（包含兩端） `(bytes_in >= 100) AND (bytes_in <= 500)`
    * 不支援 `a~b` 範圍寫法，`bytes_in = 100~500` 會報錯，並提示改成 `(bytes_in >= 100) AND (bytes_in <= 500)`
    * 數字不加引號，可以有負號和小數，例如 `bytes_in = -5`、`score = 1.5`；不支援 `1e3` 這種寫法
  * ip field 支援 3 種 operator 方式:
    1. 等於 `=`，值是單一 IP，搜尋來源 IP 為 192.168.1.65 `src = "192.168.1.65"`
       * `=` 不能接網段，`src = "10.0.0.0/8"` 會報錯並提示改成 `src : "10.0.0.0/8"`
    2. 網段 `:`，搜尋來源 IP 在 192.168.0.0/16 網段內 `src : "192.168.0.0/16"`
       * 也可以接單一 IP，`src : "192.168.1.65"` 等同 `src : "192.168.1.65/32"`
    3. 大小比較 `>`、`>=`、`<`、`<=`，值是單一 IP，用來查不剛好是一個網段的起訖範圍，搜尋 10.0.0.5 到 10.0.0.20 `(src >= "10.0.0.5") AND (src <= "10.0.0.20")`
    * IP 必須加雙引號，並輸入完整合法的 IP 或網段，IP 欄位的 `:` 沒有萬用字元，也不支援 Regex，例如 `src : "192.168.*"` 不能使用，請改用 `src : "192.168.0.0/16"`
    * 同時支援 IPv4 和 IPv6，例如 `src = "2001:db8::1"`、`src : "2001:db8::/32"`
    * IPv4 每一段不能有開頭的 0，例如 `"010.0.0.1"` 不合法
  * boolean field 支援 1 種 operator 方式:
    1. 等於 `=`，搜尋被阻擋的請求 `is_blocked = true`，搜尋沒有被阻擋的請求 `is_blocked = false`
       * 值只能是小寫的 `true` 或 `false`，不加引號，不支援 `1`、`0`、`yes`、`no`、`TRUE`
* 第二種：不受 field 型別限制的 operator `EXISTS`（只能大寫），只判斷此欄位是否存在，不需要輸入 values
  * 搜尋有 x_forwarded_for 欄位的 log `x_forwarded_for EXISTS`
  * 搜尋有 status 欄位的 log `status EXISTS`

## Values 說明

* 值的寫法要跟欄位型別一致
  * 字串欄位（包含 IP 欄位）的值一律加雙引號：`host_name = "brian"`、`src = "192.168.1.65"`
  * 數字和布林欄位的值不加引號，不允許寫成字串：`status = 404`、`is_blocked = true`
  * `status = "404"`、`is_blocked = "true"`、`host_name = 404`、`host_name = brian` 都會報錯，並提示正確寫法
  * 不支援單引號 `'`
* values 區分大小寫，萬用字元和 Regex 也一樣
  * `host_name = "Brian"` 找不到值為 `brian` 的 log
  * `host_name : "Brian*"` 找不到值為 `brian01` 的 log
  * 要同時找大小寫，可以輸入多個值 `host_name : ("Brian*", "brian*")`，或使用 Regex `host_name =~ "[Bb]rian.*"`
* 空字串 `""` 比對值為空的 log，例如 `x_forwarded_for = ""`；跟「欄位不存在」是兩件事，後者請用 `(NOT x_forwarded_for EXISTS)`
* values 可以用括號包起來、用逗號 `,` 分隔輸入多個值，只要符合其中一個即符合
  * 搜尋狀態碼為 401、403 或 404 `status = (401, 403, 404)`，等同 `(status = 401) OR (status = 403) OR (status = 404)`
  * 搜尋主機名稱開頭為 brian 或 wayne `host_name : ("brian*", "wayne*")`
  * 搜尋來源 IP 在 10.0.0.0/8 或 192.168.0.0/16 網段內 `src : ("10.0.0.0/8", "192.168.0.0/16")`
  * 只有 `=`、`:`、`=~` 可以輸入多個值，`>`、`>=`、`<`、`<=` 只能輸入一個
  * 至少要兩個值，只有一個值時不要加括號，例如 `status = (401)` 會報錯
  * 括號裡只能放值，不能放 `AND`、`OR`、`NOT`、欄位名稱或另一層括號
  * 逗號前後可以有空格，`status = (401,403)`、`status = (401, 403)`、`status = (401 , 403)` 都相同
  * 請用半形逗號 `,`，全形逗號 `，` 會報錯
  * 一定要加括號，`status = 401,403` 會報錯
  * 不同運算子不能併在一起，例如單一 IP 和網段要分開寫 `(src = "192.168.1.65") OR (src : "10.0.0.0/8")`，或都用 `:` 寫成 `src : ("192.168.1.65", "10.0.0.0/8")`
  * 雙引號裡的逗號是值的一部分，例如 `uri_query = ("id=1,2,3", "id=4")` 是兩個值
* 雙引號裡的反斜線 `\` 用來跳脫，只認得 `\\`、`\"`、`\*` 三種，其他一律報錯（`=~` 除外，整段交給 Regex）：

  | 用在哪裡 | `\\` | `\"` | `\*` | 沒跳脫的 `*` | 其他的反斜線 |
  |---|---|---|---|---|---|
  | `=`、`>` `>=` `<` `<=` | 反斜線 | 雙引號 | 星號（寫不寫 `\` 都一樣） | 一般字元 | 報錯 |
  | `:` | 反斜線 | 雙引號 | 星號本身 | 萬用字元 | 報錯 |
  | `=~` | — | — | — | — | 整段原樣交給 Regex，用 Regex 自己的跳脫，由 Regex 檢查 |

  * 搜尋路徑為 C:\Windows\System32\cmd.exe `process_path = "C:\\Windows\\System32\\cmd.exe"`
  * 搜尋路徑為 \\server\share `uri_path = "\\\\server\\share"`
  * 搜尋 user agent 為 say "hi" `http_user_agent = "say \"hi\""`
  * 搜尋開頭為 brian*（第一個星號是內容） `host_name : "brian\**"`
  * `uri_path = "C:\Windows"` 會報錯「認不得的跳脫 \W」，並提示改成 `"C:\\Windows"`
  * `uri_path = "C:\Windows\"` 會報錯「字串沒有結束」，因為結尾的 `\"` 是跳脫的雙引號
  * 不需要 `\,`：值都在雙引號裡，逗號就是逗號；寫了 `\,` 會報錯
  * 程式產生完全相等的字串時（`=` 和 `:` 都能用）：先把 `\` 換成 `\\`，再把 `"` 換成 `\"`、`*` 換成 `\*`，前後加雙引號，順序不能反（`\` 一定要第一個換）

## 邏輯運算子

* 支援 3 種 logical operator，不分大小寫：
  1. `AND`：前後條件都符合，搜尋主機名稱為 brian 且狀態碼為 404 `(host_name = "brian") AND (status = 404)`
  2. `OR`：前後條件符合其中一個，搜尋主機名稱為 brian 或 wayne `(host_name = "brian") OR (host_name = "wayne")`
  3. `NOT`：條件相反，搜尋主機名稱不是 brian `(NOT host_name = "brian")`
     * `NOT` 要放在括弧裡的第一個，只有一個條件時也要加括弧
       * 錯誤：`NOT host_name = "brian"`、`NOT (host_name = "brian")`（會報錯並提示改成 `(NOT host_name = "brian")`）
       * 正確：`(NOT host_name = "brian")`
     * `NOT` 只否定緊接在後面的一個條件，同一層括弧裡不能再接 `AND`、`OR`
       * 錯誤：`(NOT (http_method = "GET") AND (status = 200))`
       * 否定整組：`(NOT ((http_method = "GET") AND (status = 200)))`
       * 只否定其中一個：`((NOT http_method = "GET") AND (status = 200))`
     * 沒有 `!=`，否定一律用 `(NOT … )`
     * `NOT` 不能放在 values 裡面
       * 錯誤：`src = NOT "1.1.1.1"`、`src : ("1.1.1.0/24", NOT "1.1.1.3")`
       * 正確：`(NOT src = "1.1.1.1")`、`(src : "1.1.1.0/24") AND (NOT src = "1.1.1.3")`
* 括弧規則：
  * 只有一個 filter 時可以不加括弧，例如 `host_name = "brian"`；但有 `NOT` 時一定要，例如 `(NOT host_name = "brian")`
  * 使用 `AND` 或 `OR` 時，每個 filter 都要用括弧包起來，例如 `(host_name = "brian") AND (status = 404)`
  * 同一層括弧內不能混用 `AND` 和 `OR`，要用括弧分組
    * 錯誤：`(host_name = "brian") OR (host_name = "wayne") AND (status = 404)`
    * 正確：`((host_name = "brian") OR (host_name = "wayne")) AND (status = 404)`
    * 正確：`(host_name = "brian") OR ((host_name = "wayne") AND (status = 404))`
  * 同一層括弧內使用相同的 logical operator 可以連續接，例如 `(status = 401) OR (status = 403) OR (status = 404)`
  * 括弧最多 100 層
* 搭配範例：
  * 搜尋沒有 x_forwarded_for 欄位的 log `(NOT x_forwarded_for EXISTS)`
  * 搜尋外部來源造成的錯誤請求 `(status >= 400) AND (NOT src : "192.168.0.0/16")`
  * 排除 GET 且狀態碼為 200 的請求 `(NOT ((http_method = "GET") AND (status = 200)))`
  * 搜尋 brian 或 wayne 主機上的登入失敗 `(host_name = ("brian", "wayne")) AND (uri_path : "*/login*") AND (status = 401)`
  * 搜尋路徑剛好是 /admin/login.php `uri_path = "/admin/login.php"`
  * 搜尋傳輸量介於 100 到 500、且不是內網來源 `(bytes_in >= 100) AND (bytes_in <= 500) AND (NOT src : "10.0.0.0/8")`

## 其他

* 不支援全文搜尋：條件一定要有欄位，單獨一個字串 `"mimikatz"` 會報錯
* 不支援時間類型的欄位
* field 只能使用系統提供的欄位，不能使用其他欄位名稱
  * 只有使用 `raw.` 為前綴時，才可以輸入系統沒有提供的欄位，例如 `raw.custom_field = "abc"`
  * `raw.` 前綴也可以查詢原始欄位，也就是系統轉換前的原始值，例如 `raw.remote_addr = "192.168.1.65"`
  * `raw.` 欄位的名稱區分大小寫（`raw.` 本身不分），例如 `raw.Custom_Field` 和 `raw.custom_field` 是不同欄位
  * `raw.` 欄位不受型別限制，所有 operator 都可以使用，但值要符合該 operator 的規範：

    | operator | `raw.` 欄位可以接的值 | 範例 |
    |---|---|---|
    | `=` | 字串、數字、布林 | `raw.path = "/api/v1"`、`raw.port = 443` |
    | `:` | 字串：有 `*` 是萬用字元，也可以是 IP 或網段 | `raw.path : "/api/*"`、`raw.client : "10.0.0.0/8"` |
    | `>` `>=` `<` `<=` | 數字，或單一 IP 字串 | `raw.port > 1024`、`raw.client >= "10.0.0.5"` |
    | `=~` | 合法的 Regex 字串 | `raw.path =~ "/api/.*"` |
    | `EXISTS` | — | `raw.custom_field EXISTS` |

    * 例如 `raw.port > "abc"`、`raw.port : 443`、`raw.path =~ 5` 都會報錯
  * 可以另外指定 `raw.` 欄位的型別，指定後這個欄位就照該型別的規則檢查，跟一般欄位一樣
    * 例如指定 `raw.original_src` 是 IP 後，`raw.original_src : "10.0.0.0/8"` 可以用，`raw.original_src : "abc*"`、`raw.original_src =~ "a.*"` 會報錯
    * 沒有指定型別的 `raw.` 欄位照上表檢查
    * 在查詢框用自動完成指定：
      1. 在要輸入欄位的位置，自動完成清單裡有「＋ 自訂 raw 欄位」，用 ↑↓ 選到後按 Enter，或直接點它
         * 只出現在欄位後面沒有其他文字的位置（後面只有 `)` 或已經是結尾），例如在 `status = 404` 的開頭不會出現
      2. 輸入 `raw.` 後面的欄位名稱，已經打的字會先帶入（例如打了 `raw.orig` 會帶入 `orig`）
         * 名稱規則跟一般欄位一樣，區分大小寫；不合規則的名稱（例如 `1abc`、`a-b`）會在表單裡報錯，不會加入
      3. 選型別：`string`、`number`、`ip`、`boolean`（不支援時間類型），↑↓ 選擇，Enter 或 Tab 加入，Esc 取消
      4. 加入後欄位名稱會帶進查詢，例如 `raw.original_src `，接著輸入運算子；在 `AND`、`OR` 後面會自動加上括號
      * 加入的欄位之後也會出現在自動完成的欄位清單裡，並顯示型別
      * 同一個名稱再加一次會改成新的型別；名稱大小寫不同是不同欄位，例如 `raw.Port` 和 `raw.port`
      * 查詢框旁邊會列出已指定的欄位，可以移除；移除後該欄位回到沒有型別，照上表檢查
    * 程式端用 `compiler.setRawFields({"raw.original_src": "ip"})` 指定；每次呼叫都整份取代前一次的設定，不會累加，所以加入或移除時都要傳完整的清單
* 欄位名稱只能有英文字母、數字、`_`，用 `.` 分段，每一段的開頭可以是英文字母、`_` 或 `@`（不能是數字），例如 `@timestamp`、`alert.alert_subject`
* `and`、`or`、`not`、`exists`、`true`、`false` 是保留字（不分大小寫，例如 `Exists` 也是），不能當欄位名稱
* 查詢 alert 時，field 有兩種寫法：
  * 查詢 alert 本身的欄位，field 要加上 `alert.` 前綴，例如搜尋主旨為 brute force 的 alert `alert.alert_subject = "brute force"`，前綴不分大小寫，`ALERT.alert_subject` 也算有前綴
  * 沒有 `alert.` 前綴的 field，一律自動轉成查詢 `matches_values` 裡的欄位，例如 `src = "192.168.1.65"` 搜尋的是 `matches_values` 裡 `src` 為 192.168.1.65 的 alert，欄位型別和可以使用的 operator 跟原本的欄位相同
  * 兩種可以搭配使用，例如 `(alert.alert_subject = "brute force") AND (src = "192.168.1.65")`
  * 一筆 alert 的 `matches_values` 可能有好幾筆匹配資料，多個沒有 `alert.` 前綴的條件**不需要落在同一筆**上。例如一筆 alert 有兩筆匹配資料 ①`{src: 1.1.1.1, user: admin}` ②`{src: 2.2.2.2, user: root}`，查詢 `(src = "1.1.1.1") AND (user = "root")` 會找到這筆 alert：①符合 src、②符合 user

## 跟 v3 原本的寫法對照

| v3 原本 | 這版 |
|---|---|
| `host_name = brian` | `host_name = "brian"` |
| `host_name = brian*` | `host_name : "brian*"` |
| `host_name = brian\*`（星號是內容） | `host_name = "brian*"` |
| `host_name = /web[0-9]+/` | `host_name =~ "web[0-9]+"` |
| `uri_path = /\/api\/.*/` | `uri_path =~ "/api/.*"` |
| `status = 401,403,404` | `status = (401, 403, 404)` |
| `host_name = brian*,wayne*` | `host_name : ("brian*", "wayne*")` |
| `bytes_in = 100~500` | `(bytes_in >= 100) AND (bytes_in <= 500)` |
| `bytes_in = 0, 100~500` | `(bytes_in = 0) OR ((bytes_in >= 100) AND (bytes_in <= 500))` |
| `src = 192.168.1.65` | `src = "192.168.1.65"` |
| `src = 192.168.0.0/16` | `src : "192.168.0.0/16"` |
| `src = 192.168.1.65,10.0.0.0/8` | `src : ("192.168.1.65", "10.0.0.0/8")` |
| `uri_query = id=1\,2\,3` | `uri_query = "id=1,2,3"` |
| `uri_path = C:\\Windows` | `uri_path = "C:\\Windows"` |
| `NOT (host_name = brian)` | `(NOT host_name = "brian")` |
| `status = "404"`（允許） | `status = 404`（數字加引號會報錯） |
| 不支援 IP 起訖範圍 | `(src >= "10.0.0.5") AND (src <= "10.0.0.20")` |

## 決定事項

各項目的決定：

| # | 事項 | 結論 | 狀態 |
|---|---|---|---|
| 1 | 萬用字元用哪個運算子 | `:`，值裡的 `*` 是萬用字元，字面上的星號寫 `\*`；`=` 是完全相等，`*` 是一般字元 | 已定 |
| 2 | 多個值怎麼寫 | 括號加逗號 `(a, b)`，`=`、`:`、`=~` 都可以用，例如 `status = (401, 403)`、`host_name : ("brian*", "wayne*")`；`>`、`>=`、`<`、`<=` 只能接一個值 | 已定 |
| 3 | 數字範圍 | 不支援 `a~b`，用 `>=`、`<=` 組合 | 已定 |
| 4 | IP 網段用哪個運算子 | 目前用 `:` | 待討論 |
| 5 | IP 起訖範圍 | 目前 `>`、`>=`、`<`、`<=` 可以用在 IP 欄位 | 待討論 |
| 6 | 雙引號裡的反斜線 | 只認得 `\\`、`\"`、`\*`，其他報錯；`=~` 用 Regex 自己的跳脫 | 已定 |
| 7 | 全文搜尋 | 不支援 | 已定 |
| 8 | 兩個沒有 `alert.` 前綴的條件，要不要落在同一筆匹配資料上 | 不需要，條件分散在不同筆也算符合 | 已定 |
| 9 | `raw.` 欄位的名稱和型別 | 名稱區分大小寫；不受型別限制，所有 operator 都能用，值要符合 operator 的規範；指定型別的 `raw.` 欄位照該型別檢查，可在查詢框的自動完成「＋ 自訂 raw 欄位」指定 | 已定 |
| 10 | 空字串 `x = ""` | 合法，比對空值 | 已定 |
| 11 | 數字、布林的值加引號（例如 `status = "404"`） | 不允許，報錯 | 已定 |
| 12 | `NOT` 的位置 | 放在括號裡的第一個，例如 `(NOT src = "1.1.1.1")`，只有一個條件時也要括號 | 已定 |
| 13 | `EXISTS` 的大小寫 | 只能寫大寫 `EXISTS`，其他寫法報 `exists_case`；`AND`、`OR`、`NOT` 和欄位名稱仍不分大小寫 | 已定 |
