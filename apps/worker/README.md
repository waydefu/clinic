# Worker

責任：把預約投影到 Google 日曆、讀回日曆上的手動修改（只產生待審卡）、夜間比對日曆，
以及告警通知。每個 handler 必須可重試、冪等，且不直接修改已鎖定的月結資料。

**程式寫好不等於正式環境已啟用。** 目前只有 C1 合成環境（專用測試日曆、合成資料）的設定，
排程預設暫停。正式環境的雙向同步仍是 `GO_LIVE_DEFERRED`；能不能啟用看
[決策登記簿](../../docs/product/phase-1-decision-register.md)的 D-009、D-010、D-016，
不看這份 README。

## 兩個服務

| 服務 | 啟動 | 進入點 | 路由 |
| --- | --- | --- | --- |
| Outbox（診所 → 日曆） | `start:internal-test-outbox` | `src/internal-test-outbox-main.ts` | `POST /tasks/outbox-drain`、`POST /calendar/invariants`、`GET /live`、`/health`、`/ready` |
| 日曆同步（日曆 → 待審卡） | `start:calendar-pilot` | `src/calendar-sync/calendar-pilot-main.ts` | `POST /tasks/calendar-sync`、`GET /live`、`/health` |

兩者都先讀 `platform_controls/maintenance`；不是明確開放就不處理工作。

## Outbox 處理器

消費 `outbox_jobs`，三件事刻意分開：

1. **領取**：在交易內加上租約（`OUTBOX_LEASE_SECONDS`），兩個 worker 不會同時處理同一筆。
2. **外部呼叫**：**在交易之外**。Firestore 會重試交易，若把呼叫放進去，重試就會重複建立
   日曆事件（[ADR-0002](../../docs/adr/0002-calendar-is-a-projection-not-the-lock.md)）。
3. **結算**：依 `packages/domain/src/outbox.ts` 的 `planOutboxAttempt` 純決策更新，退避與
   死信的次數也在那裡；要移除事件的工作遇到可重試的失敗會一直重試，不進死信。

日曆以 `CalendarPort` 介面隔離。模擬器用 `InMemoryCalendar`；C1 雲端用
`GoogleCalendarClient`，另外接上標題來源、夜間比對的讀取，以及接手手動事件（接線在
`internalTestOutboxRuntimeOptions`）。

## 日曆同步

`src/calendar-sync/` 讀 Google 的變更，只寫入待審卡（`calendar_pilot_candidates`），由員工在
工作臺審核；預約仍以 Firestore 為準。同一個服務也處理 `calendar_pilot_outbox` 的工作與對帳。
工作狀態、重試與死信的表、worker 工作鎖與告警，都看
[日曆同步失敗 runbook](../../docs/runbooks/calendar-sync-failure.md#cal-pilot-工作重試死信與重新排入h1-2h1-3)，
這裡不另抄一份。

## 記錄

- Outbox 每次讀完佇列寫一行數字（待處理、死信、最久等待秒數），整批失敗時也寫。
- Outbox 的請求失敗時寫一行 `request_failed`，只有事件、路由與代碼，不含錯誤文字：
  - `INTERNAL_ERROR`（ERROR）：非預期的失敗；維護控制讀不到或已過期也算。
  - `calendar_unavailable`、`calendar_read_unavailable`（ERROR）：日曆連不上，或沒有接上讀取。
  - `maintenance_unavailable`、`processing_disabled`（WARNING）：有人刻意停下。
- `WorkerMetricsPort` 的指標不含預約、病患或追蹤代號；記錄指標失敗不影響工作結果。

## 寫到日曆的資料

依 [ADR-0002 的 2026-09-29 修訂](../../docs/adr/0002-calendar-is-a-projection-not-the-lock.md)，
只有診所專用的預約日曆，標題可以有姓名、電話、生日月日、初診／回診與服務、病患自填的備註。
身分證、護照、含年份的完整生日、手術種類、病歷、診斷與存取憑證仍禁止。事件的私有欄位帶系統
代號，包含追蹤用的 `correlationId`；`causationId` 不寫入。本機與 C1 只用合成資料。

## 驗證

`corepack pnpm verify` 與 `corepack pnpm test:rules`。
