# Runbook：Google Calendar 同步失敗

**狀態：** 程式可操作合成／CAL-PILOT 路徑。  
`PRODUCTION_CALENDAR_INBOUND = GO_LIVE_DEFERRED`。  
**code ready ≠ production activated。** 本 runbook 不授權 register
watch、啟用 production webhook，或變更真實病患 Calendar。

完整事故欄位見 [stage-e-operational.md](stage-e-operational.md)
（Calendar sync failure、410 recovery、watch channel renewal）。

## 第一期（C1 合成環境）怎麼運作

適用 C1 合成環境（專用測試日曆、合成資料）；第一期交接範圍見
[交接總規劃](../plans/2026-12-02-phase1-handover-master-plan.md)。

- **輪詢**：Cloud Scheduler 工作 `internal-test-calendar-sync` 每 5 分鐘（`*/5 * * * *`，
  UTC）呼叫一次入向同步，`retry_count = 0`，預設 **PAUSED**，只有核准窗口的設定才打開
  （`infra/terraform/c1-internal-test-run/main.tf:731-742`、`variables.tf:258-262`）。
  每輪取得 4 分鐘的 worker lease（`apps/worker/src/calendar-sync/calendar-pilot-runtime.ts:76`）。
- **日曆端的修改不直接改預約**：同步輪偵測到日曆上被移動、刪除等變更，只產生「待審候選」
  （`calendar_pilot_candidates`，狀態 `pending`），預約仍以 Firestore 為準。
- **候選審核**：由 `manager` 或 `front_desk` 角色審核
  （`packages/domain/src/calendar-inbound-review.ts:18`）。API 為
  `GET /calendar/candidates` 及 `POST /calendar/candidates/:id/accept|reject|resolve|correct`
  （`apps/api/src/calendar/calendar-pilot.controller.ts:116-170`）。候選狀態有 `pending`、
  `accepted`、`rejected`、`conflict`、`superseded`、`unmatched`
  （`packages/domain/src/calendar-inbound-review.ts:21-28`）。操作畫面步驟待窗口確認，
  先看[主管操作手冊](manager-operations-manual.md)。
- **已完成的預約不產生取消候選**：登記簿 `PHASE1-AUDIT-GOVERNANCE-2026-12-07` 建議案
  F-W12-03（負責人 12/8「全照建議」）；已於 #713 合併，已完成（`completed`）的預約不再產生取消候選
  （`packages/domain/src/calendar-inbound-review.ts`，該情況回 `skip_echo`）。
- **告警無投遞管道**：C1 期間靠窗口讀回看 `/health`，不靠告警送達
  （見 [incident-response](incident-response.md) 第 8 節）。

## 觸發條件

- `outbox_job` 超過重試門檻。
- Calendar API 回傳認證、權限、配額、5xx、衝突或逾時錯誤。
- 預約與 Calendar Event 的同步狀態超過 10 分鐘仍非成功。

## 操作步驟

1. 確認預約在 Firestore 的狀態、時段鎖定與 idempotency key；不得直接重建預約。
   （後台待處理清單即 `OutboxProcessor.deadLetters()`，每筆帶 `appointmentId`
   與 `idempotencyKey`。）
2. 檢查專用 Calendar、Cloud Run 服務帳號權限、Secret/服務身分與錯誤碼。
3. 排除根因後，以相同 idempotency key 重送工作：`OutboxProcessor.requeue(jobId,
   operatorId)`。它只作用於死信、沿用同一把鑰匙，因此若 Calendar Event 已存在
   （回應遺失的情境），重送只會更新既有事件而不會建立第二筆。
4. 若無法自動恢復，主管依預約編號在後台執行受稽核的人工補救；不要直接在
   Calendar 建立未連結事件。（`requeue` 會寫入 `requeuedBy`／`requeuedAt`。）
5. 通知技術負責人、記錄根因與修正，並確認死信工作已清除或已保留處理結果。

## CAL-PILOT worker lease 與 `/health` 告警

- 唯讀 Calendar GET 失敗（逾時、連線中斷、5xx）不會留下 worker lease：該輪寫
  `health: degraded` 後釋放，下一輪照常取得。
- 寫入（insert／patch／delete）已送出、但結果不明（傳輸中斷或 retryable 回應）
  時，同步輪與 reconciliation 輪都保留 owner、寫 `health: degraded`，該 job 或
  link 標 `needs_reconcile`。寫入在送出前就被擋下（期限、lease、token）時不保留
  owner。
- 其他提早結束的輪次（含 reconciliation 讀取失敗）釋放 owner 並寫
  `health: degraded`。
- **自動解鎖（決策登記簿 D2）**：保留下來的 owner（或程序中斷留下的 owner），在
  下一次取鎖時以 Firestore 伺服器時間（交易讀取時間）判斷；取鎖時間
  `workerLeaseAcquiredAt`＋4 分鐘 lease＋15 分鐘 GRACE，且
  `workerLeaseExpiresAt`＋15 分鐘都已過，才在同一筆交易裡：
  - 清除 owner；
  - 寫 `health: degraded`、`lastErrorCode: worker_lease_auto_unlocked`；
  - 寫標記 `calendar_pilot_lease_recovery/active` 的 `lastAutoUnlockAt`；
  - 以 create 寫入一筆 `calendar_pilot_audit_events`（action
    `calendar_worker_lease_auto_unlocked`；`previousErrorCode` 保留解鎖前的
    `lastErrorCode`）。

  依 5 分鐘排程，解鎖約在原取鎖後 19～24 分鐘。解鎖的那一次不接手，由下一個
  取鎖者（同一輪排程的 reconciliation，或下一次排程）接手。worker 本機時鐘不參與
  判斷。
- **熔斷是 24 小時的暫停，期間交人工**：從 `lastAutoUnlockAt` 起算 24 小時內再遇到
  卡住的 owner 時不解鎖，只寫 `health: degraded`、
  `lastErrorCode: worker_lease_auto_unlock_limited` 告警，`worker_lease_stuck` 也會
  持續告警，交人工處理。滿 24 小時仍無人處理，下一次取鎖會再自動解鎖一次，並重新
  起算 24 小時。標記讀不懂時一直不解鎖，直到人工修正。
- **不解鎖、只能交人工的情況**：
  - owner、`workerLeaseAcquiredAt`、`workerLeaseExpiresAt` 任一為 null、缺漏或格式
    錯誤（包括 D2 上線前取得、沒有 `workerLeaseAcquiredAt` 的 lease）；
  - 設定停用（`inboundEnabled`／`outboundEnabled` 不是 true）或已過期：`acquire`
    在判斷 lease 之前就擋下，D2 不會運作。C1 續期腳本
    （`scripts/c1-calendar-sync-bootstrap.mjs --renew-expired`）也會拒絕有人持有的
    lease（`workerLeaseOwner` 或 `workerLeaseExpiresAt` 任一不是 null），所以續期前
    owner 與 `workerLeaseExpiresAt` 都必須已清除。

  這些情況依決策登記簿與
  [合成故障作業單](calendar-pilot-synthetic-fault-observations.md) 處理，不自行
  清除 owner 或標記。
- **人工清除 owner**（須另獲核准）：同一筆更新把 `workerLeaseOwner`、
  `workerLeaseExpiresAt`、`workerLeaseAcquiredAt` 一起設成 null。只清 owner 會留下
  lease 欄位，系統仍視為有人持有，D2 也不會解鎖。不要改
  `calendar_pilot_lease_recovery/active` 標記。
- **殘餘風險**：原 owner 已送出的寫入若在解鎖後才生效，可能留下孤兒事件；晚到的
  upsert 或 PATCH 也可能用舊內容覆蓋新 owner 剛寫好的事件。兩者都由 reconciler
  全掃描處理，不因此放寬「只刪可證明由我方建立且非正本的事件」的 ownership 判定。
  看到 `worker_lease_auto_unlocked` 後，確認之後有一輪 reconciliation 完整掃描結束，
  並查看 `calendar_reconciliation_conflict` 稽核。
- `/health` 告警：`worker_lease_stuck`＝owner 過了 `workerLeaseExpiresAt` 仍在；
  `sync_stale`＝最後一次成功同步超過 10 分鐘（同上方觸發條件）。
  `lastSuccessfulSyncAt` 為空（例如切換來源後）時，改用 `nextScheduledSyncAt`
  減 5 分鐘，再不行用設定的 `createdAt`；三者都讀不到時直接告警。
- **排程暫停（Scheduler PAUSED）或維護期間，若 `inboundEnabled`／`outboundEnabled` 仍為
  true，出現 `sync_stale` 屬預期**，不代表新故障：判斷只看這兩個開關為 true 且最後一次成功
  同步已超過 10 分鐘（`calendar-pilot-health.ts:29`、`:143-149`），不看排程是否開著。
  要確認是不是真故障，先確認排程狀態；排程恢復後下一輪成功同步，告警自然消失。
  兩個開關為 false 時不判 `sync_stale`。

### 部署 D2 的窗口檢查

1. 切流量到含 D2 的 revision 前，讀 `calendar_pilot_configuration/active`：
   `workerLeaseOwner` 必須是 null。不是 null 就不切，先依上方「不解鎖、只能交人工的
   情況」處理。
2. 舊 revision 停止接流量後再讀一次：若有持有中的 lease，確認它帶有
   `workerLeaseAcquiredAt`。沒有的話，那是舊版取得的 lease，D2 不會解鎖，依本
   runbook 交人工處理。

## 410 gone

Calendar 回 410 時停止使用舊 sync token，改走全量補償（僅合成／CAL-PILOT）。
不要為了 410 在 production 註冊 `events.watch`。Watch renewal 有重複保護；
production inbound 仍 deferred。細節見
[stage-e-operational.md](stage-e-operational.md)。

## 演練

以上流程已在本機以假日曆走過一次失敗→死信→補回，並固定為可回歸的 Emulator
測試（`tests/firestore/calendar-sync-runbook.test.ts`）。證據與逐步對應見
[Runbook 演練紀錄](../reviews/calendar-sync-runbook-rehearsal-2026-07-23.md)。

## 病患溝通

病患頁面只顯示「預約已成立、日曆同步處理中」或「已完成」。Calendar 未同步不應被表示為完整成功；必要時由櫃台以既有聯繫流程處理。

