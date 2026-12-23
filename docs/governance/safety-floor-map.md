# Safety Floor 對照表

[AGENTS.md](../../AGENTS.md) 的 Safety Floor 八條各由哪些機器護欄執行。本表**不是**第二份底線；條文以 AGENTS.md 為準，這裡只回答「哪個檔案在擋」。

`scripts/governance-locations.test.mjs` 鎖住本表：八條各有一列，且「護欄」欄反引號內的每個路徑都必須存在於 repo。新增或搬動護欄時一併更新這裡，否則該測試失敗。

「覆蓋」欄寫實話：機器只擋得住一部分時，寫明剩下的靠什麼。

| # | 底線 | 護欄（hook／CI／腳本／測試） | 覆蓋 |
| --- | --- | --- | --- |
| 1 | 不用真實資料、不存祕密 | `.claude/settings.json`（deny）；`scripts/check-tracked-secrets.mjs`（`check:secrets`）；`scripts/run-gitleaks-fixtures.mjs`（CI `gitleaks` job） | 祕密：機器擋。真實資料：只能靠合成資料慣例與審查，無法用機器辨識 |
| 2 | 瀏覽器等不直接存取 Firestore | `firestore.rules`；`tests/firestore/security-rules.test.ts`；`apps/web/csp-policy.mjs`；`security/semgrep/firestore-rules.yml`；`scripts/architecture-rules.mjs` | 機器擋 |
| 3 | 交易內不呼叫外部服務 | `scripts/transaction-boundary.test.mjs`；`packages/domain/src/calendar-pilot-job-retry.ts`（`decideCalendarPilotJobRetry`）；`apps/worker/src/calendar-sync/calendar-pilot-runtime.ts`（`settleFailedJob`、`requeue`） | 靜態掃 `runTransaction` callback；擋已知的外部呼叫形式，不證明沒有其他形式。CAL-PILOT 工作的重試、死信與重新排入：決策是純函式、只有未送出 Calendar 寫入的失敗才重試（避免重複寫入），說明見[Calendar 同步失敗 runbook](../runbooks/calendar-sync-failure.md) |
| 4 | Calendar 只是投影、只放核准欄位 | `packages/domain/src/calendar-projection.ts`（`assertClinicCalendarPayloadAllowlist`）；`apps/worker/src/google-calendar.ts`（送出前呼叫）；`scripts/calendar-projection-boundary.test.mjs` | 機器擋欄位名稱；標題字串內容只靠單元測試 |
| 5 | 時間戳以 UTC 儲存 | `packages/contracts/src/common.ts`（`isUtcIsoTimestamp`）；`packages/domain/src/timestamp.ts` | 機器擋輸入格式 |
| 6 | 只有授權角色能完成預約；薪資期間鎖定 | `apps/api/src/platform/authorization/rbac.ts`（哪些角色能完成看診）；`packages/domain/src/roles.ts`（角色字串）；`packages/domain/src/appointment-rules.ts`（只能從已到診完成）；`packages/domain/src/payroll.ts`；`scripts/check-populations.mjs`（`check:populations`：新的角色字串、沒經 contracts 的端點輸入輸出會擋下） | 部分。角色與期間的判斷：機器擋。角色字串：既有用法登記檔案與次數，超過就擋；測試檔、不加引號的物件鍵（例如前端權限表）與拼接字串掃不到。端點：只看 API controller 的語法，防疏忽、不防刻意繞過；例外列在 `scripts/population-checks/endpoint-exceptions.json`（輸入改在 service 檢查，CSV 下載沒有回應契約）；request 或 reply 整個交給別的函式之後、標頭的值、worker 的 HTTP 路由不在範圍。調高登記次數、新增例外機器擋不住，靠審查 |
| 7 | 政策未決不得猜測 | `docs/product/phase-1-decision-register.md`；`scripts/check-architecture.mjs`（能力接線需登記簿條目） | 部分：機器只擋「能力被接線」；Agent 不得自行實作未決政策，靠指示與審查 |
| 8 | 部署需逐次明確授權 | `.claude/hooks/guard-commands.mjs`；`.claude/hooks/guard-commands.test.mjs` | 部分：hook 擋已列舉的指令形式；覆蓋範圍以其測試為準，繞法與修補見[失敗紀錄](failure-log.md) |

## 不專屬某一條底線的護欄

- **Firestore collection 的讀入檢查。** `scripts/check-populations.mjs`（`check:populations`）掃 `apps/api/src`、`apps/worker/src`、`packages/*/src` 的每個 `.collection()`／`.collectionGroup()` 與寫死路徑的 `db.doc()`，名稱必須登記在 `scripts/population-checks/collection-registry.json`：列出讀進來時用的 schema 或判斷函式，或寫明例外理由。沒登記、登記了卻沒人用、schema 不在登記的位置、看不出名稱、任一個 app 掃到 0 個、出現 `.ts` 以外的程式檔，都會擋下。覆蓋：部分。它只證明「有登記」和「schema 還在」，不證明每個讀取點都真的用了它；例外的理由、`note` 與只寫不讀的說法靠審查。各 collection 的結論與壞資料去處見[資料讀入驗證結案](../reviews/2026-12-17-data-r03-closeout.md)。
