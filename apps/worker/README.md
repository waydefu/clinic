# Worker

責任：處理 outbox 工作、Google Calendar 同步、通知、webhook 後續處理與死信重送。

每個 handler 必須可重試、冪等，且不直接修改已鎖定的月結資料。


## Outbox 處理器（2026-07-21 實作）

worker 消費 `outbox_jobs`，把預約投影到外部日曆。三件事刻意分開：

1. **領取**：在交易內加上租約（`LEASE_SECONDS`），兩個 worker 不會同時處理同一筆。
2. **外部呼叫**：**在交易之外**。Firestore 會重試交易，若把呼叫放進去，重試就會
   重複建立日曆事件（ADR-0002）。
3. **結算**：依 `packages/domain/src/outbox.ts` 的 `planOutboxAttempt` 純決策更新。

退避策略：30 秒起指數成長、上限 1 小時、連續失敗 12 次進死信（移除事件的工作不放棄）。不可重試的錯誤
（例如請求本身無效）直接進死信，不浪費退避週期。

外部日曆以 `CalendarPort` 介面隔離；本機預設使用 `InMemoryCalendar`。Google
client 已有可測試 adapter，但沒有憑證時不會對外呼叫；部署 runner、trigger 與
真實 Calendar 仍須依已核准的 D-010 target 完成 Stage 2 change review，並受
D-009 Calendar 核准 gate 約束。

本 worker 目前只有 system-to-Calendar projection。2026-07-28 提出的 Calendar
反向同步位於
[Expansion S](../../docs/product/2026-07-28-surgery-follow-up-expansion-plan.md)；
D-016 核准前不得新增 watch receiver、sync token store 或
Calendar-to-appointment write path。業主已確認 inbound 狀態要同步顯示於工作臺，
但尚未明確核准 auto-apply 或 review queue；安全提案是先產生工作臺待審核 change
candidate，不讓 Calendar 成為容量鎖，提案不得被當成已核准或已實作。

每筆 job 都帶 opaque `correlationId` 與 `causationId`。processor 在任何外部呼叫
前驗證兩者，再傳給 port 作 trace context；Google event payload 明確排除這兩個
欄位。`WorkerMetricsPort` 提供低 cardinality 的 Calendar attempt、batch 與 queue
snapshot 指標；metric 不含 appointment、patient 或 trace IDs，metrics adapter
失敗也不會改變 job delivery 結果。

**投影欄位限制（2026-07-21 歷史範圍）**：當時只送識別碼、狀態、開始時間與掛號別，
並禁止姓名、電話、身分證、手術種類與備註離開本系統。

**現行範圍**依 [ADR-0002 的 2026-09-29 修訂](../../docs/adr/0002-calendar-is-a-projection-not-the-lock.md)：
僅診所專用預約日曆的事件標題允許姓名、電話、生日月日、初診／回診與服務、病患自填的
預約備註；共用或個人日曆不適用。身分證、護照、含年份的完整生日、手術種類、病歷、
診斷與存取憑證仍禁止。這項既有核准不改變 Calendar 只作投影的原則，也不取代
production D-009、隱私政策專業審閱或真實資料授權；本輪只使用合成資料。

驗證：`corepack pnpm verify` 與 `corepack pnpm test:rules`。
