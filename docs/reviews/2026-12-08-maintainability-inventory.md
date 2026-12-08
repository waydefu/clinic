# 全倉庫維護性清冊（2026-12-08）

- 量測基準：`origin/main` HEAD `40f519b1`（`git ls-files` + `wc -l`，物理行數）。
- 對應：issue #624（已關閉）、總待辦 #696 的 F1。性質：**只產文件、不改程式碼**；所有拆分提案一律標「交付後」，12/10 交付前不實作。
- 排除：test（`*.test.*`、`*.spec.*`、`tests/`、`e2e/`）、`vendor/`、generated、`dist/`、`node_modules`、`.d.ts`、fixtures。
- 大檔與重複行不等於 bug；本清冊只列可重現的量測與證據，不宣稱零技術債。

## 1. 最大的 20 個來源檔

| # | 路徑 | 行數 | 所屬 | 一句話職責 |
| ---: | --- | ---: | --- | --- |
| 1 | `apps/web/public/clinic-site.css` | 3662 | web | 官網（診所頁）樣式 |
| 2 | `apps/web/public/workbench.css` | 3162 | web | 員工工作臺樣式 |
| 3 | `apps/web/public/styles.css` | 3012 | web | 預約頁與共用樣式 |
| 4 | `apps/web/public/admin-bootstrap.js` | 2931 | web | 員工工作臺主程式（render、事件、寫入呼叫） |
| 5 | `apps/web/public/patient-app.js` | 2050 | web | 患者預約頁主程式 |
| 6 | `apps/web/src/calendar-pilot-entry.js` | 1754 | web | Calendar pilot 前端入口（Firebase Auth／TOTP 流程） |
| 7 | `apps/web/public/clinic-site.js` | 1655 | web | 官網頁面渲染與內容組裝 |
| 8 | `apps/web/public/modules/business-view.js` | 1652 | web | 營運（business）視圖：保存、匯出、終止流程 UI |
| 9 | `apps/api/src/firestore/booking.repository.ts` | 1604 | api | 預約的 Firestore 交易（reserve／transition／reschedule／follow-up 等） |
| 10 | `scripts/check-public-pages.mjs` | 1580 | scripts | 對外頁面清單一致性守衛 |
| 11 | `apps/api/src/firestore/calendar-pilot.repository.ts` | 1550 | api | Calendar pilot 設定、鏡像與 outbox 的 Firestore 存取 |
| 12 | `apps/worker/src/calendar-sync/calendar-pilot-runtime.ts` | 1513 | worker | Calendar pilot 租約、對帳與 outbound 執行 |
| 13 | `apps/api/src/firestore/business-delivery-retention.repository.ts` | 1325 | api | 交付資料保存／清除的 Firestore 存取 |
| 14 | `apps/web/public/index.html` | 1297 | web | 預約頁靜態標記 |
| 15 | `scripts/check-web-ui.mjs` | 1288 | scripts | Web UI 靜態守衛 |
| 16 | `apps/web/public/modules/internal-test-booking-transport.js` | 1249 | web | 內部測試預約的傳輸層與 pilot session 接線 |
| 17 | `scripts/build-visit-map.mjs` | 1232 | scripts | 官網門診地圖 SVG 產生器 |
| 18 | `apps/web/public/modules/admin-view.js` | 1212 | web | 員工視圖資料轉換與標籤 |
| 19 | `apps/api/src/patients/patient-directory.ts` | 1131 | api | 患者名錄與 follow-up 指標 |
| 20 | `apps/api/src/appointments/appointment.application-service.ts` | 1044 | api | 預約的 application service（用例編排） |

觀察：前 3 名是 CSS（3 檔共 9836 行，無法用現有複雜度量測）；前 20 名中 web 佔 10 檔、api 5 檔、scripts 4 檔、worker 1 檔。未列入但接近的有 `scripts/check-structure.mjs`（977）、`scripts/check-design-tokens.mjs`（941）、`apps/worker/src/outbox-processor.ts`（913）。

## 2. 責任混雜、可拆分候選（全部「交付後」）

規模：S ＝ 1 個 PR 內、M ＝ 2～4 個 PR、L ＝ 需先有計畫與分階段。行號為 `40f519b1` 的頂層函式位置，僅供定位。

### 2.1 `apps/web/public/admin-bootstrap.js`（2931 行）— L

混雜的關注點：

- 角色／進入閘門與登出：`:71–305`（`loadConfirmModule`、`enforceRoleDomBoundary`、`renderGate`、`runCalendarPilotLogout`）。
- 業務視圖啟用與釋放：`:96–205`（`activateBusinessView`、`disposeBusinessView`）。
- 通用 UI 基礎：`:433–557`（`setText`、`message`、`runUiAction`）。
- 寫入呼叫與契約結果套用：`:558–765`（`post`、`applyContractWrite`、`releaseOverlaySlot`）。
- 純 render：`:766–1180`（session、filters、預約清單、批次列、summary、表單）。
- 通知鈴與每日提示：`:1188–1325`。
- 快捷鍵／選單：`:1326–1412`。
- 預約流程狀態與建議：`:1439–1670`（`updateDraft`、`openBookingWorkflow`、`setBookingSuggestion`）。
- 事件綁定與批次動作：`:1675–2050`（`shiftWeek`、row 事件、`runBatch`、follow-up 表單）。

提案：已有 `modules/` 慣例（41 個模組）。依序抽出 (a) `ui-feedback`（`setText`/`message`/`runUiAction`，同時消除 §4.1 重複）、(b) `notifications`（鈴）、(c) `booking-workflow`、(d) `appointment-list-render`；`admin-bootstrap.js` 只留啟動與接線。

風險：檔內函式共用模組層 `elements` 與 draft 狀態，抽出時需明確傳入；現有 `check-web-ui` 與前端測試以此檔為對象，路徑變動要同步。每步需 CI 的 web UI gate 與截圖比對。

### 2.2 `apps/web/public/patient-app.js`（2050 行）— L

- 狀態與記憶：`:97–166`（`myPatientId`、`rememberManagedAppointment`、`refreshPublishedGrid`）。
- 訊息與步驟 UI：`:167–450`（`message`、`runUiAction`、`lockBookingControls`、`showStep`）。
- 預約渲染：`:450–900`（營業時間、服務、日期與時段、確認、欄位驗證）。
- 狀態讀取與 maintenance 恢復：`:554`、`:967–1092`（`requestPatientState`）。
- 管理既有預約（lookup、return session、取消／改期）：`:1205–1672`。
- 事件綁定：`:1672–2050`。

提案：先抽 `ui-feedback`（與 2.1 共用）；再把「管理既有預約」（`:1205–1672`）切為獨立模組，因其與新增預約流程只共享 `message`。

風險：return session 與 generation 檢查（`capturePatientContext`／`samePatientGeneration`）跨兩個流程，切分時須保持同一份狀態來源；屬 booking 契約行為，切分前先補現況特性測試。

### 2.3 `apps/worker/src/calendar-sync/calendar-pilot-runtime.ts`（1513 行）— M

- 時間與租約判定：`:88–145`（`serverReadTime`、`leaseExpired`、`backoffElapsed`）。
- job 領取：`:145–260`（`duePendingJobs`、`claimCalendarPilotJobs`）。
- 設定與來源登錄解析：`:261–366`（`parseSourceRegistry`、`resolveCalendarPilotRuntimeConfiguration`）。
- 事件映射：`:367–470`（`calendarWriteEventForMirror`、`...ForConfirmedAppointment`、`assertExpectedMirrorEtag`）。
- `CalendarPilotRuntime` 類別 `:470–1513`：租約（`withLease`、`acquire`、`recoverStuckLease`、`release`）、對帳（`beginReconciliationSlice`、`runReconciliationRound`，約 150 行）、outbound（`outbound`，約 150 行）、preflight、audit。

提案：先把 `:88–470` 的純函式切成 `calendar-pilot-config.ts`、`calendar-pilot-event-mapping.ts`（無狀態、易測）；類別內再把租約與對帳各抽成協作者。

風險：租約失效與「結果未知」語義（`CalendarPilotOutcomeUnknownError`）是正確性核心，類別切分要保留錯誤傳遞；純函式抽出風險低。

### 2.4 `apps/api/src/firestore/booking.repository.ts`（1604 行）— L

單一類別 `FirestoreBookingRepository`（`:99–1604`），每個用例一個超長方法：`reserve` 約 215 行（`:157–373`）、`transition` 約 140 行、`correctNoShow` 約 225 行（`:800`）、`deleteAppointment` 約 110 行、`reschedule` 約 140 行、`recordFollowUp` 約 210 行（`:1361`）。共用輔助為 slot（`:450–506`）、follow-up 指標（`:507–627`）、patient guard（`:438、:628`）。

提案：保留類別對外 port（`AppointmentRepositoryPort`）不變，把 slot 與 follow-up／patient guard 輔助移為同目錄 helper 模組；之後才考慮依用例拆 `*.reserve.ts` 等。

風險：交易內讀寫順序與冪等重播（`replayOf`、`reservationFromReplay`）屬 Safety Floor 範圍，拆分須先讀 AGENTS.md 並由 Firestore rules／emulator 測試護欄；不建議與其他變更同 PR。

### 2.5 其他值得列入的候選（簡述，皆交付後）

- `apps/api/src/firestore/calendar-pilot.repository.ts`（1550，已在 RC-08 基線內）— M：設定、鏡像、outbox 存取混在一個檔；可依資料集合拆。
- `apps/web/src/calendar-pilot-entry.js`（1754）與 `modules/internal-test-booking-transport.js`（1249）— M：Auth／TOTP 流程與傳輸層分離。
- `apps/web/public/modules/business-view.js`（1652）— M：保存、匯出、終止三個流程各自成模組。
- 三個大 CSS（共 9836 行）— M：依頁面／元件分檔需 CSS 載入順序與 `check-design-tokens` 的配合；不在 RC-08 複雜度量測內。

## 3. 既有 `shortcut:` 債

已刻意留下的限制見 [shortcut 台帳](../governance/shortcut-ledger.md)（含複查期限）。本清冊不複製其內容；列表指令為 `git grep -n "shortcut:" -- . ':!*.md'`。

## 4. 重複邏輯熱點（有證據）

### 4.1 前端訊息／動作骨架重複（high 價值）

- `apps/web/public/admin-bootstrap.js:433`（`setText`）與 `apps/web/public/patient-app.js:178`（`setText`）。
- `admin-bootstrap.js:462`（`message`）與 `patient-app.js:187`（`message`）：簽名相同 `message(text, tone = 'info', anchorId, retry)`；兩者 `diff` 約 17 行差異（patient 版多了 dialog 判斷）。
- `admin-bootstrap.js:489`（`runUiAction`）與 `patient-app.js:236`（`runUiAction`）：同名同形，`diff` 約 143 行輸出，屬「同結構、各自演化」，抽共用前須逐項比對語義。

建議：抽至 `apps/web/public/modules/ui-feedback.js`（交付後，見 2.1）。

### 4.2 `sha256` 輔助函式散落（低風險、易收斂）

同一個 `createHash('sha256')...digest('hex')` 在 7 處各自定義：

- `apps/api/src/firestore/business-delivery-export.repository.ts:119`
- `apps/api/src/firestore/business-delivery-termination.repository.ts:119`
- `apps/api/src/firestore/business-delivery-retention.repository.ts:147`
- `apps/api/src/firestore/clinic-calendar-review.repository.ts:77`
- `apps/api/src/firestore/calendar-pilot.repository.ts:123`（名為 `hash`）
- `apps/api/src/idempotency/appointment-idempotency.ts:12` 與 `schedule-idempotency.ts:7`（兩者相同：對 `JSON.stringify(parts)` 雜湊）

注意：前五者對字串直接雜湊，後兩者先 `JSON.stringify`；收斂時不可改變輸出（冪等鍵與稽核雜湊要保持相容）。

### 4.3 日期輔助函式多份

- `addDays`：`apps/web/public/modules/week-view.js:121` 與 `apps/web/public/vendor/domain/schedule.js:90`（後者為 vendor 複本，來源是 domain 套件）。
- `apps/api/src/firestore/calendar-pilot.repository.ts:142`（`addThirtyMinutes`）：時間運算在 repository 內自帶，與 domain 的排程規則是否一致未驗證。

標記：domain 規則是否被前端／repository 重複實作，屬 `NEEDS-RUNTIME-REPRODUCTION`（需逐項比對），本表不下結論。

### 4.4 RC-08 之外的觀察

`scripts/check-*.mjs` 多支（`check-public-pages`、`check-web-ui`、`check-structure`、`check-design-tokens`）各自帶檔案掃描與錯誤收集樣板；尚未量測重複率，列為待量測。

## 5. `scripts/maintainability-baseline.mjs` 量測什麼與缺口

量測內容（`scripts/maintainability-baseline.mjs`）：

- 對象為固定的 `TARGETS` 6 個檔：`calendar-pilot.repository.ts`、`admin-bootstrap.js`、`patient-app.js`，以及 `clinic-site.css`、`styles.css`、`workbench.css`。
- 物理行數 `lineCount`。
- 重複行比例：`duplicateLineCounts`，以去除前後空白的 5 行連續非空窗口做精確比對，跨檔且含檔內重複；分母含空白行。
- 複雜度：`complexity`，用 TypeScript parser 對每個函式計 cyclomatic 決策數（`if`/迴圈/`case`/`catch`/三元/`&&`/`||`/`??`），輸出函式數／平均／最大；巢狀函式分開計；CSS 不量測。
- 由 `.github/workflows/rc-08-maintainability.yml` 執行並寫入 `GITHUB_STEP_SUMMARY`；明文為 informational，不是 merge 門檻。

缺口：

1. 範圍：只有 6 個檔，不含 `booking.repository.ts`、`calendar-pilot-runtime.ts`、`calendar-pilot-entry.js` 等 §1 中的大檔；#624 要求的全倉庫清冊尚未自動化。
2. 重複偵測只做精確文字窗口：抓不到改名後的同構重複（例如 §4.1 的 `runUiAction` 差異就不會被視為重複）。
3. 複雜度只有 cyclomatic；無函式長度（例如 `reserve` 約 215 行）、巢狀深度、認知複雜度；也沒有以 `TARGETS` 以外檔案的趨勢。
4. 沒有依賴方向／循環耦合檢查（#624 工作清單項目）；沒有死碼偵測。
5. 沒有歷史比較：每次只輸出當次快照，無趨勢或與前次差異。
6. CSS 只有行數與重複率，無選擇器數、重複宣告或未使用規則。
7. 目標清單為手寫常數，新增大檔不會自動納入。

建議（交付後）：先把 `TARGETS` 改為由 `git ls-files` 加排除規則產生並加上函式長度，再提出是否設 gate 的政策；本文件不提議降低任何現有 gate。

## 6. 尚未涵蓋與限制

- 未做依賴方向與循環耦合分析、死碼分析（需工具與時間，屬後續）。
- 行數為物理行數；未量測各檔測試覆蓋。
- 分類：§2 為 `LIKELY`（結構觀察，未做行為影響驗證）；§4.1、§4.2 為 `CONFIRMED`（行號可重現）；§4.3 為 `NEEDS-RUNTIME-REPRODUCTION`。
- 證據層級：`CODE-ONLY`（僅讀取與 `wc`/`diff`）。
