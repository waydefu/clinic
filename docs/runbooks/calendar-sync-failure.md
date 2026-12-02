# Runbook：Google Calendar 同步失敗

**狀態：** 程式可操作合成／CAL-PILOT 路徑。  
`PRODUCTION_CALENDAR_INBOUND = GO_LIVE_DEFERRED`。  
**code ready ≠ production activated。** 本 runbook 不授權 register
watch、啟用 production webhook，或變更真實病患 Calendar。

完整事故欄位見 [stage-e-operational.md](stage-e-operational.md)
（Calendar sync failure、410 recovery、watch channel renewal）。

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
    `calendar_worker_lease_auto_unlocked`）。

  依 5 分鐘排程，解鎖約在原取鎖後 19～24 分鐘。解鎖的那一次不接手，由下一個
  取鎖者（同一輪排程的 reconciliation，或下一次排程）接手。worker 本機時鐘不參與
  判斷。
- **熔斷，交人工**：24 小時內已自動解鎖過（或標記讀不懂）時不再解鎖，改寫
  `health: degraded`、`lastErrorCode: worker_lease_auto_unlock_limited`；
  `worker_lease_stuck` 會持續告警。owner、`workerLeaseAcquiredAt`、
  `workerLeaseExpiresAt` 任一為 null、缺漏或格式錯誤時也不解鎖（包括 D2 上線前
  取得的 lease）。這些情況依決策登記簿與
  [合成故障作業單](calendar-pilot-synthetic-fault-observations.md) 處理，不自行
  清除 owner 或標記。
- **殘餘風險**：原 owner 已送出的寫入若在解鎖後才生效，可能留下孤兒事件。這類事件
  由 reconciler 全掃描清除，不因此放寬「只刪可證明由我方建立且非正本的事件」的
  ownership 判定。看到 `worker_lease_auto_unlocked` 後，確認之後有一輪
  reconciliation 完整掃描結束，並查看 `calendar_reconciliation_conflict` 稽核。
- `/health` 告警：`worker_lease_stuck`＝owner 過了 `workerLeaseExpiresAt` 仍在；
  `sync_stale`＝最後一次成功同步超過 10 分鐘（同上方觸發條件）。
  `lastSuccessfulSyncAt` 為空（例如切換來源後）時，改用 `nextScheduledSyncAt`
  減 5 分鐘，再不行用設定的 `createdAt`；三者都讀不到時直接告警。
- 排程暫停或維護期間，若 `inboundEnabled`／`outboundEnabled` 仍為 true，出現
  `sync_stale` 屬預期，不代表新故障。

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

