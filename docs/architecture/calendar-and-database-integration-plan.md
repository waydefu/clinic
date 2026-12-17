# Google Calendar 與資料庫整合測試計畫

**狀態：** 舊稱階段 A 的本機基線與 Calendar 技術前置均已完成；目前為整體交付
Stage 1 owner decisions。舊稱階段 B／C 分別對應目前 Stage 2／Stage 3。
撰寫於 2026-07-21，更新於 2026-07-28。
**前提：** 本計畫不自行核准任何 D-series 決策，也不改變目前
「僅瀏覽器狀態、無雲端後端」的 2026-07 前提（今日範圍見下文第 1 節的快照說明）。

## 1. 目前位置與目標位置

**2026-07 撰寫時的現況（歷史快照，非今日現況）**是一個沒有後端的瀏覽器原型；
今日的實作範圍以 [AGENTS.md](../../AGENTS.md) 為準（`apps/api`、`apps/worker` 已存在，僅限隔離合成環境的內部測試）：

```text
瀏覽器 ──► store.js ──► localStorage
             （modules/ 內為純領域規則）
```

目標架構（[ADR-0001](../adr/0001-domain-api-is-the-only-write-path.md)、
[ADR-0002](../adr/0002-calendar-is-a-projection-not-the-lock.md)、
[ADR-0003](../adr/0003-firestore-direct-client-access-is-deny-by-default.md)）：

```text
瀏覽器／App ──► apps/api (/v1) ──► Firestore 交易（時段鎖定 + outbox）
                                        │
                                        └──► apps/worker ──► Google Calendar
```

三條不可妥協的界線：客戶端永不直接寫 Firestore；外部呼叫永不放進交易；
Calendar 是投影，不是可用性的來源。

## 2. 有利條件與最大風險

**有利**：領域規則已經是純函式且與 I/O 分離，權威來源在
`packages/domain`，瀏覽器使用經雜湊校驗的 vendored 副本。時段鎖定、狀態機、
防重複與回診規則都有測試；後續接線沿用這些規則，不從瀏覽器另抄一套。

**最大風險**：目前預約流程收集姓名、電話、生日（月日必填、年份選填）、
身分證／居留證或護照、健保卡攜帶意向、患者備註，以及本次門診與來源標籤。
在瀏覽器裡這些只留在使用者自己的裝置；一旦寫進 Firestore，就成為
**診所持有的個人資料**，適用個資法。因此：

> **D-001、D-002、D-003 核准前，不得將任何真實患者資料寫入雲端資料庫。**
> 階段 A 與 B 一律使用合成資料。

## 3. 分階段計畫

### 階段 A：本機 Emulator 的真實寫入路徑（不需任何雲端）— **已完成 2026-07-21**

涵蓋建立預約與其後的全部狀態轉換（取消、提出取消、到診、未到、改期），
以及 outbox worker 的重試、退避與死信。

目的：證明 Firestore 交易、冪等與 outbox 在真實資料庫語意下成立。

**已實作**

| 檔案 | 職責 |
| --- | --- |
| `packages/domain/src/booking-transaction.ts` | I/O-free 的 `planBooking`：讀到什麼就決定寫什麼。不做 I/O、不讀時鐘、不產生 ID、不呼叫外部服務 |
| `packages/domain/src/appointment-transition.ts` | `planTransition` 與 `planReschedule`：取消、到診、未到與改期的純決策 |
| `packages/domain/src/outbox.ts` | `planOutboxAttempt`：退避、重試上限與死信的純決策 |
| `apps/worker/` | 領取（帶租約）→ 交易外呼叫外部服務 → 結算 |
| `apps/api/src/firestore/booking/`（由 `booking.repository.ts` 轉呼叫） | 在一個 `runTransaction` 內套用計畫：先讀後寫，不含任何規則 |
| `tests/firestore/booking-transaction.test.ts` | Emulator 上的併發、冪等與不變式測試 |

計畫器與 repository 分開的原因：Firestore 可能重試交易，因此「要寫什麼」必須是
「讀到什麼」的純函式。規則放在計畫器，重試時重新計算即可；repository 只負責
套用，本身不含判斷。

**實測結果**（2026-07-21 歷史快照數據，非現行測試總數；`corepack pnpm test:rules`，9 項通過）

| 驗收項目 | 結果 |
| --- | --- |
| 併發預約同一時段 | 8 個同時請求，**恰好 1 個成功、7 個失敗**；資料庫僅 1 筆預約、1 筆 outbox、1 筆稽核，無部分寫入殘留 |
| 冪等重送 | 相同 `idempotencyKey` 第二次回傳 `replayed: true` 與同一預約編號，不產生第二筆 |
| 同一人重複預約 | 第二筆遭拒（`DUPLICATE_ACTIVE_BOOKING`）；到診完成後可再預約 |
| 掛號別不符 | 以回診時段建立初診遭拒，且未寫入任何資料 |
| 時段不存在 | 遭拒且未寫入任何資料 |
| 客戶端直接存取 | Rules 仍為預設拒絕（既有測試持續通過） |
| 交易內外部呼叫 | 無。Calendar 只以 `outbox_jobs` 記錄意圖 |

**尚未做、且刻意不做的事**

- **沒有對外開放任何預約寫入端點。** Phase 1 gate 明定在隱私、預約政策與
  身分/角色決策核准前不得啟用寫入路徑，因此本階段只有 repository 與測試。
- 未接雲端 Firestore、未接 Authentication。

**2026-07-22 更新**：瀏覽器與伺服器的規則已收斂——四組預約規則抽入
`packages/domain`，瀏覽器經 vendor 同步（雜湊防漂移）呼叫同一份，見
[ADR-0004](../adr/0004-browser-and-server-share-one-compiled-domain.md)。
原「兩套實作漂移」的風險已消除。

### 3.1 接日曆實測的技術前置 — **已完成**

依 roadmap 的順序，接上真實 Google Calendar 之前必須先完成。**四項技術前置
全部完成**（2026-07-23 歷史快照數據，非現行通過數；單元 106 項、Emulator 44 項通過）：

1. **outbox 冪等鍵改為 base32hex** — ✅ 已完成 2026-07-22。鍵改由
   [`packages/domain/src/calendar-event-id.ts`](../../packages/domain/src/calendar-event-id.ts)
   產生（UTF-8 → base32hex、小寫、無填充、長度 5–1024），並提供
   `fromCalendarEventId` 還原邏輯鍵供人工追查。`booking-transaction.ts`、
   `appointment-transition.ts` 與瀏覽器預覽都改呼叫同一個產生器；假日曆
   會拒絕不合格式的 ID 並標記為不可重試。
   **鍵綁預約而非狀態**：一筆預約 = 日曆上一個事件，改期是搬動、到診是更新、
   取消是刪除同一個事件（2026-12-17 起取消改為更新同一個事件，見 ADR-0002 修訂）。原「每狀態一鍵」會讓改期留殘影、取消刪不掉，已於
   同日修正並補上「建立→改期→到診→取消後日曆為空」的生命週期斷言。
2. **worker 的 Calendar adapter 先以假服務定型** — ✅ 已完成 2026-07-22。
   `calendar-port.ts` 具備：event ID 格式把關（不合格式＝不可重試）、
   `upsert`／`cancel` 兩種動作、409（事件已存在）與 410／404（早已刪除）
   都視為冪等成功、依**執行當下**的預約狀態決定動作，以及合成 fixture 的事件為
   30 分鐘區塊（`CLINIC_EVENT_MINUTES`，與 `SLOT_DURATION_MINUTES` 同源；2026-07-22 起原為一小時，2026-12-17 改為 30 分鐘，見登記簿 OWNER-ANSWERS-2026-12-17）加品牌綠 `colorId`。這個值不是
   正式服務或實際療程時長；production projection 必須使用系統核准的 reservation
   interval。細節見
   [日曆 event ID 與 outbox 冪等鍵](calendar-event-id.md)。
3. **事件欄位最小化定型** — ✅ 已完成。事件內容只放預約編號、掛號別、時間與
   診所地址；Emulator 測試以斷言鎖住「不得出現姓名、電話、身分證、手術種類、
   備註」，患者端的 Google 日曆連結另有同款斷言。
4. **runbook 演練** — ✅ 已完成 2026-07-23。依
   [calendar-sync-failure runbook](../runbooks/calendar-sync-failure.md)在本機
   以假日曆走過失敗→死信→補回，並固定為 Emulator 測試
   （`tests/firestore/calendar-sync-runbook.test.ts`，3 案例）。過程補上
   `OutboxProcessor.requeue`（runbook 步驟 3 缺的操作能力：只作用於死信、沿用
   同一把鑰匙）。證據見
   [Runbook 演練紀錄](../reviews/calendar-sync-runbook-rehearsal-2026-07-23.md)。

`GoogleCalendarClient` 與設定解析也已存在並有單元測試，但目前沒有憑證、部署的
worker runner 或實際 Calendar 連線。D-009 核准日曆擁有者、授權模型、scope 與
專用測試日曆後，仍需在 Stage 3 依已核准的 D-010 環境建立 Secret Manager 注入、
執行身分、監控、停用與回復流程；不能再把剩餘工作描述成只換一個 client。

### 舊稱階段 B／目前 Stage 2：分 slice 的合成 cloud staging

**目前阻擋**：C0 review，以及 C1～C6 每個 slice 各自的精確 request、
change-plan review、deployment authority 與 apply approval。C1 isolated
foundation 明確不含 IdP、Firestore、backup/PITR 或 runtime；Firestore 只能在
後續 C5/C6 獨立獲准 slice 建立。D-006
（全員 MFA、自管帳號 TOTP、30m idle／8h absolute session（2026-10-03 曾改為絕對 12 小時，2026-11-09 進一步改為自 `auth_time` 起絕對 7 天、無閒置登出，敏感操作維持 10 分鐘新鮮 Google＋TOTP 再驗證與 CSRF 檢查，見 [決策登記簿](../product/phase-1-decision-register.md)；此為歷史原文）、立即停權、授權碼
雜湊／撤銷／錯誤限制、永久 audit）及 D-010 的環境、主要區域及 RPO／RTO target
已於 2026-07-28 核准，但均尚未實作；實際 IAM、備份、監控與跨區復原也尚未建立
或驗證。

- Stage 2 change plan 與 deployment action 通過審查後，在**與靜態 preview 隔離**的
  staging project 啟用 Firestore；主要區域使用已核准的 `asia-east1`，實際
  project ID、IAM、復原與監控設定仍須由變更紀錄明確列出，不得只靠文件直接
  建立資源。
- 依 D-006 核准的 Google federated＋診所自管帳號模式啟用合成員工登入，並依
  [Stage 2 change plan](stage-2-identity-and-cloud-change-plan-2026-07-28.md)
  驗證 MFA、TOTP、session、revocation 與授權碼，讓目前的角色模擬器退場。
  `permissions.js` 只反映合成介面的候選能力，不能取代正式伺服器端角色矩陣。
- Rules 維持預設拒絕；所有存取經 API 的服務帳號。
- 保留一鍵清除合成資料的能力。

**驗收**：未登入者無法呼叫任何寫入端點；櫃台角色無法執行管理者動作（伺服器端
拒絕，不只是隱藏畫面）；稽核事件包含真實的操作者身分。

### 舊稱階段 C／目前 Stage 3：Google Calendar 投影（合成日曆）

**阻擋決策**：D-009（日曆擁有者、授權模型、scope、事件欄位）。

- 建立**專用的測試日曆**，與任何醫師私人日曆分離。
- 以已核准的執行身分部署 `apps/worker` runner，消費 `outbox_jobs`：建立、改期、
  取消對應的事件。`GoogleCalendarClient` 已有程式碼與單元測試，但尚未部署或連線。
- 每筆預約使用固定的 Calendar Event ID 作為冪等鍵，重試不得產生重複事件。
- 事件內容只放預約編號與掛號別（2026-07 歷史原文；專用預約日曆標題欄位已由 [ADR-0002](../adr/0002-calendar-is-a-projection-not-the-lock.md) 2026-09-29 修訂，其他日曆與正式上線 D-009 限制不變）。**不得放入**姓名、電話、身分證、健保卡、
  手術種類、備註標籤或回診項目——這些都足以揭露就醫關聯。
- 失敗處理：指數退避重試、死信佇列、後台可見的待處理清單。

**驗收**：Calendar 暫時不可用時，患者端不得看到「已同步」的假象；服務恢復後
可安全補回；重試 100 次仍只有一個事件；以
[calendar-sync-failure runbook](../runbooks/calendar-sync-failure.md) 演練一次。

### 階段 D：正式資料前

D-001～D-003 核准、隱私政策發布、保存與刪除流程可執行、備份與復原演練完成、
資安審查通過。詳見專案規劃書第 7 與第 8 節。

## 4. 資料模型對應

目前瀏覽器狀態 → 目標 Firestore collection：

| 現在（`state-schema.js`） | 目標 collection | 移轉備註 |
| --- | --- | --- |
| `patients[]` | `patients` | 身分證字號需決定是否雜湊後另存；不得以姓名自動合併 |
| `slots[]` | `slots` | 文件 ID 用 `{resourceId}_{startAt}`，天然唯一鍵 |
| `appointments[]` | `appointments` | 瀏覽器目前含 `bookingKind`、複數 `itemIds`、`noteTags`；2026-07-28 已確認正式預約亦可多項，且止鼾／醫美實際療程時長到診後形成、不寫死；正式 contract/domain 的單一 `serviceId`/`itemId` 須在 D-004 operational slot block、多服務占位、緩衝與容量規則完成後一起對齊 |
| 無正式對應 | `encounters` | 分開保存 `actualStartedAt`／`actualEndedAt`；不得拿實際分鐘覆寫原 reservation interval |
| `followUps[]` | `follow_ups` | 已含 `tags` 與 `certificateCopies` |
| `caseAssignments[]` | `case_assignments` | 需補 `effectiveFrom/To` 以支援改派歷程 |
| `auditEvents[]` | `audit_events` | 不可覆寫；需補 before/after 摘要 |
| `outboxJobs[]` | `outbox_jobs` | 需補重試次數與最後錯誤 |
| `schedule` / `scheduleDraft` | `availability_rules` | 含 `blockedTimes` 的初診／回診分流 |
| `workspace.accounts[]` | 由 Firebase Auth + 自訂 claims 取代 | 不再自行保存帳號 |

規劃書第 6.1 節另列出 `payroll_*` 與 `privacy_*` 系列，於階段 D 前補齊。

## 5. 目前建議順序

舊稱階段 A 的交易、冪等、outbox 與 Calendar client 技術基線都已完成。D-006／
D-010 target 已於 2026-07-28 核准；C0 review 完成後仍須逐一取得各 Stage 2
slice 的 authority／apply approval，才能依獲准範圍進合成 cloud staging；D-009
核准且 Stage 3 runtime slice 另獲 authority 後，才進專用測試日曆。D-001～
D-005、D-011 未完成且 D-006 control 未有實作證據前，不得開放真實資料的公開
預約路徑。

2026-07-28 業主提出 Google Calendar 直接新增／修改／刪除後回到系統的需求。該
能力位於獨立 [Expansion S plan](../product/2026-07-28-surgery-follow-up-expansion-plan.md)
的 S5，不改變 Stage 3 先完成 outbound-only projection 的順序。D-016 核准前不建立
watch receiver 或 Calendar-to-system write path。業主已確認 inbound 狀態要與
工作臺同步；2026-08-16 input 已選擇 manual review＋system authoritative 方向，
因此候選設計是在工作臺產生待審核 change candidate，絕不自動套用 Calendar
變更。這仍不是 D-009／D-016 核准：reviewer identity、matching、Google deletion
語意、衝突優先序與 SLO 尚待 owner 決定。Calendar 仍不是容量鎖。

## 6. 明確不做的事

- 不把 Calendar 當可用性來源或雙約防護。
- 不在 Firestore 交易內呼叫 Calendar、Email、LINE、Meta 或 NAS。
- 不讓瀏覽器、行動 App 或 NAS 直接讀寫 Firestore。
- 不在未核准 D-001～D-003 前，將真實患者資料寫入任何雲端服務。
- 不把 Service Account JSON 私鑰放進程式庫或前端。
