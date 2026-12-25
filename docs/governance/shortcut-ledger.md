# shortcut 台帳

程式碼裡的 `// shortcut: <限制>, <何時升級>` 註解是刻意留下的已知限制。本台帳讓每一個都有複查期限，不會無限期擱著。

規則：

- 新增 `shortcut:` 註解時，同一個 PR 在本表加一列。
- 複查期限到時，升級（刪列）或延期並寫理由；不得靜默逾期。
- `scripts/governance-locations.test.mjs` 鎖住本表：每個含 `shortcut:` 的檔案都要在表中出現。

列出方式：`git grep -n "shortcut:" -- . ':!*.md'`。下列期限由負責人 2026-12-08 確認（登記簿 `PHASE1-AUDIT-GOVERNANCE-2026-12-07`「12/8 追加」）。

| 檔案 | 限制（摘要） | 複查期限 |
| --- | --- | --- |
| `.claude/hooks/guard-commands.mjs` | 指令比對是字串正規化，不是 shell parser；變數、alias、`xargs` 等不展開（#704 加入） | 2026-12-30 |
| `apps/api/src/firestore/calendar-delivery.repository.ts` | 沒送到 Google 日曆的清單一次只掃最近 200 筆送不出去的工作，超過時回 `truncated`；真的積到那麼多，再改成依預約查 | 2026-12-30 |
| `apps/api/src/firestore/calendar-takeover-notice.repository.ts` | 接手不了的日曆事件清單一次只掃 200 筆（含已按「知道了」的），超過時回 `truncated`；真的積到那麼多，再把已讀的移成 `released` | 2026-12-30 |
| `apps/api/src/firestore/contact.repository.ts` | 要聯絡的客人：「還需要回診」的狀態只增不減，查詢無法先排除已約或已聯絡的；接近每來源 1000 筆時要在寫入時多存一個可查的欄位 | 2026-12-30 |
| `apps/web/public/consultant-ui.css` | 諮詢師欄只在線上模式有，清單改成卡片的寬度門檻先寫在這裡，沒有併進 `workbench.css` | 2026-12-30 |
| `apps/web/public/modules/api-client.js` | 斷線沒有穩定的錯誤型別，以整句比對已知訊息認出網路失敗（不用子字串） | 2026-12-30 |
| `apps/web/public/modules/trusted-html.js` | 只做屬性斷詞，不是完整 HTML parser | 2026-12-30 |
| `apps/web/public/patient-app.js` | API 已帶 reason；只在本機 staging transport 沒有 reason 時，退回以訊息比對認出時段被搶 | 2026-12-30 |
| `apps/web/public/modules/patient-managed-actions.js` | 改期時同一件事：只在本機 staging transport 沒有 reason 時，退回以訊息比對認出時段被搶（2026-12-25 從 `patient-app.js` 搬出） | 2026-12-30 |
| `apps/worker/src/calendar-invariants.ts` | 夜間日曆比對一次在時間上限內讀完整段範圍，讀不完就記為未完成、隔天重來；兩次之間不留續跑的游標 | 2026-12-30 |
| `apps/worker/src/calendar-sync/calendar-pilot-lease-coordinator.synthetic.ts` | 只有合成 acknowledgement，接上執行期前需證明外部授權 | 2026-12-30 |
| `apps/worker/src/calendar-sync/calendar-pilot-reconcile-adapter.ts` | 每頁 100 筆 job | 2026-12-30 |
| `apps/worker/src/pilot/pilot-sanitizer.ts` | 標籤空間 2,400 個，標籤會碰撞，pilotId 才是 key | 2026-12-30 |
| `scripts/check-structure.mjs` | 逐行字串比對 Dockerfile，不是完整解析 | 2026-12-30 |
| `scripts/data-field-inventory.test.mjs` | 只認平面 ASCII 字串字面量（圍欄程式碼內的表格列已於 2026-12-13 排除） | 2026-12-30 |
| `scripts/firestore-index-plan.mjs` | 只掃描傳入的來源；跨敘述或 helper 組成的查詢看不到（欄位兩個以上時 fail closed）（作用域綁定已於 2026-12-13 補上） | 2026-12-30 |
| `scripts/lab-vitals.mjs` | CLS 用簡單加總、TBT 用 FCP 後長任務近似 | 2026-12-30 |
| `scripts/owner-personal-contact.test.mjs` | 10 碼手機號碼的雜湊空間小 | 2026-12-30 |
| `scripts/wp-b4-alert-definitions.test.mjs` | 只支援 fixture 內的篩選語法 | 2026-12-30 |
| `scripts/transaction-boundary.test.mjs` | 經 path alias 或套件 import 的函式與動態分派不追（2026-12-13 起以 TypeScript AST 找 callback 並追掃描來源內的 helper） | 2026-12-30 |
| `tests/ui-screenshots/current-ui.spec.ts` | 只檢查 PNG chunk 與 metadata，不解碼像素 | 2026-12-30 |
