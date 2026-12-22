# Phase 1 runbook 一覽（C1 合成環境、12/10 交接）

完整目錄在 [docs/README.md](../README.md)，這裡只列第一期交接適用的。
所有 runbook 都不授權部署或雲端變更；每次窗口仍須負責人逐窗核准。

| Runbook | 第一期適用範圍 |
| --- | --- |
| [calendar-sync-failure](calendar-sync-failure.md) | 5 分鐘輪詢、候選審核、`worker_lease_stuck`／`sync_stale`、D2 自動解鎖 |
| [stage-e-operational](stage-e-operational.md) | API、預約寫入、Firestore、Calendar、死信、回滾等事故動詞與處置 |
| [staff-step-up](staff-step-up.md) | 員工敏感操作驗證碼：三個環境變數、切換前必做、綁定許可與重設腳本 |
| [incident-response](incident-response.md) | 分級、角色、隱私事故路徑；告警收件人只寫角色；哪些狀況沒有告警、要人工看 |
| [c1-calendar-config-renewal](c1-calendar-config-renewal.md) | C1 日曆設定續期（上限 2027-03-31） |
| [manager-operations-manual](manager-operations-manual.md) | 管理者操作（更新中） |
| [front-desk-guide](front-desk-guide.md) | 櫃台每天的操作：登入、今天頁、代客預約、回診、日曆審核 |
| [backup-and-restore](backup-and-restore.md) | 備份與還原；真實還原演練 NOT_RUN（GATE-03） |
| [calendar-pilot-synthetic-fault-observations](calendar-pilot-synthetic-fault-observations.md) | 日曆收斂 Gate 2 觀察作業單（至少 50 次） |
| [manual-accessibility-test](manual-accessibility-test.md)、[synthetic-online-preview](synthetic-online-preview.md)、[public-mirror-sync](public-mirror-sync.md)、[c1-local-execution-packet](c1-local-execution-packet.md)、[c2-c6-local-execution-packet](c2-c6-local-execution-packet.md) | 輔助：人工無障礙、預覽、公開鏡像、C1／C2～C6 本機封包 |

**歷史，不適用第一期：** [cal-pilot-30-day-bidirectional-sync](cal-pilot-30-day-bidirectional-sync.md)
（CAL-PILOT 30 天 staging 已於 2026-11-28 到期、不續期）、
[cal-pilot-import](cal-pilot-import.md)（已停用）、
[calendar-go-live](calendar-go-live.md)（僅合成接線邊界）、
[2026-11-16-rc-window-runsheet](2026-11-16-rc-window-runsheet.md)（已執行）。
`month-close`、`luna-development-environment` 不屬第一期三項核心。
