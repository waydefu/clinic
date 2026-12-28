# Stage E 營運 runbook

**狀態：** 本文件是隔離 C1 的操作手冊，不是部署授權。WP-B4 告警已於 2026-09-26 套用到
隔離 C1（[2026-09-26 套用與實測紀錄](../reviews/2026-09-26-p1-09-monitoring-and-rollback.md)），目前狀態沒有重新讀回；
正式環境沒有套用。下面第一行是來源檔的固定字串，多支檢查依賴它，不代表 C1 沒有告警。
2026-12-27 改過的條件（預約寫入失敗、Firestore 交易失敗、備份失敗、同步程式整個停掉、權限變更）還沒套用：
要照「[告警開窗順序](#告警開窗順序)」做完，C1 才會照本文件發告警。

```text
HUMAN_NOTIFICATION_PATH = IMPLEMENTED_NOT_DEPLOYED
PRODUCTION_CALENDAR_INBOUND = GO_LIVE_DEFERRED
code ready ≠ production activated
```

禁止：Cloud Run／Firebase／GCP mutation、production Calendar、
`events.watch`、真實病患資料、production DNS、行銷官網接管。任何 cloud
apply 都要 fresh exact-SHA packet。

操作動詞必須分開，不得把 inspect 當 apply：

| 動詞 | 意思 |
| --- | --- |
| **inspect** | 讀現況（gcloud describe／Hosting channel／backup list）。零 mutation |
| **plan** | Terraform plan 或 Firebase 預覽。零 apply |
| **apply** | 具名 exact SHA 的雲端變更。本輪禁止 |
| **restore** | 還原到**新** database。覆蓋現況禁止 |
| **rollback** | 回到先前 Hosting 版本／Cloud Run revision／關閉 gate |

每份事故處置都含：症狀、偵測、立即止血、診斷、復原、rollback、驗證、升級、
禁止事項、要留下的證據。

### 停寫證據前置（不是可直接執行的維護開關）

```text
MAINTENANCE_WRITE_QUIESCENCE = RUNTIME_PROOF_REQUIRED
```

`ControlledMaintenanceGate` 取代 AppModule 的 `StaticMaintenanceGate(false)`，
預設 reader 未接線時關閉；shared reader 的未知／到期必須拒絕新工作。
API request hooks、worker／排程同一 run 入口與在途 callback 計數是來源邊界，
不是全域零寫入證據；HTTP abort／timeout 不代表工作已取消。前端維護畫面、
IP-001 gate 或單一 `SERVICE_UNAVAILABLE` 都不能代替所有 instance／writer／worker
的 runtime 停寫、provider 在途排空及安全恢復證據。

shared-flag 控制、實際 routed 路徑及 worker 停寫／排空必須在另行核准的
exact-SHA isolated 包內驗證。缺少接線、控制或證據時為 **BLOCKED**，
不得宣稱全域停寫，亦不得跳過還原、切換或復原程序原有的前置條件。
本文件與本機測試都不是 cloud apply、真實資料或 IAM／secret 操作權限。

## 共通禁止事項

- 真實病患／日曆／薪資資料
- 把 secrets、收件人 email、session、token 寫進 git、聊天或票證
- 宣稱 `HUMAN_NOTIFICATION_PROVEN` 或 `INTERNAL_PREPRODUCTION_COMPLETE = PASS`
- 對 `beauessence-clinic-staging` 做 isolated C1 操作
- 為了止血而關掉 CSRF、rate limit、audit 或 exact-SHA guard
- 把 widget 沒有 `X-Frame-Options: DENY` 讀成「目前可 iframe」。現況是
  `CURRENT_WIDGET_EMBED = DISABLED`：CSP `frame-ancestors 'none'` 已阻止
  任何 parent framing。未來 embed 必須等確認 origin、security review、
  CSP 回歸、iframe/widget E2E 與明確部署授權後，才改成明確 allowlist，
  禁止 `frame-ancestors *` 與臆測 vendor host

---

## API outage

**Symptom.** `/v1/health/live` 失敗、Cloud Run 無流量、或 5 分鐘內 HTTP 5xx ≥ 3
（不含 fail-closed `SERVICE_UNAVAILABLE`）。

**Detection.** WP-B4 `api_outage_or_5xx_burst`；`GET /v1/health/live`；
`GET /v1/health/ready`；`GET /v1/health/operational`。operational 量 process、Firestore
（2 秒內讀不讀得到維護控制）、必要設定與預約 gate，其餘是 `unknown`，看不出備份、outbox
或日曆同步是否正常。預約開放期限過了或讀不懂，ready 是 503，`booking_gate` 是 `disabled`、
`required_config` 是 `unhealthy`；`firestore` 是 `ok` 而 `required_config` 是 `unhealthy`、預約期限
也沒過時，看維護控制文件是不是不見了或開放時段已到期。`checks`
要帶員工登入的 session（用已登入工作臺的瀏覽器開）才有，否則是空陣列。
`required_config` 只認得 C1 專案的必要設定清單；其他雲端專案顯示 `unknown`，
代表沒有檢查，不代表齊全。

**Immediate containment.** 不要重啟只因 degraded。確認 liveness 與 readiness
分開：非致命 backlog 不得讓 probe 殺掉程序。若需要停寫，先滿足上述
停寫證據前置；只有已授權且可驗證的控制才算止血。欠缺證據時保留
**BLOCKED**，不要把本機 static gate 當成維護開關。

**Diagnosis.** 看 structured log 的 `correlationId`、`errorCode`、`operation`。
404 表示 API 未掛載，不是健康的 fail-closed。Gate 關閉應為 503。

`operation=appointment_list_read` 或 `slot_list_read`、`errorCode=INTERNAL_ERROR`：清單裡有存著的
資料讀不懂，被略過了，其他照常。`rowCount` 是這一次讀到幾筆讀不懂的，`correlationId` 是其中第一筆的
文件編號（不是客人資料）。**可能不只一筆**：處理完一筆，照同一個條件再找一次，直到沒有新的一行；
每一位受影響的客人都要通知到。

- `appointment_list_read`：`appointments` 裡那一筆。狀態、時段、病人編號或開始時間讀不懂的，
  工作臺與客人自己的清單都看不到這筆預約，客人當天仍會來；只有回診日期讀不懂的，預約還在
  清單上，只是沒有日期。先查出是哪一位客人並通知櫃台。
- `slot_list_read`：`slots` 裡那一格，當成已被占用，沒有人約得到。
- **例外：查詢讀不到的，這裡不會有紀錄。** 預約是 `startsAt` 不見或不是字串；時段除了這兩種，還有
  `startsAt` 是排在查詢範圍外的亂字（例如 `bad`）。這樣的預約不在任何清單上；時段
  看起來仍可約，按下去得到「輸入內容不正確」，不會有兩個人約到同一格。有人回報某一格一直約不成、或客人
  到了卻查不到預約，直接看 `slots`、`appointments` 裡那一筆的 `startsAt`。
- 當成資料毀損事件處理，不要直接改預約列。修好之前，每次讀清單都會再記一行。
- **不一定會寄信。** 工作臺約 2 分鐘才重讀一次；只開一台、又沒有客人在看時段時，次數不到 5xx 告警的
  條件（5 分鐘內超過 2 次，而且要持續）。工作臺頂端「有 N 筆預約讀不懂」那一句**還沒做**，做好前照上面的
  條件查紀錄；做好之後，那一句和伺服器算筆數的 API 要同一次部署：先 API、再網頁，中間不要隔天。沒有收到
  信不代表沒有壞資料，開窗後與每次資料修復後照上面的條件查一次。

**Recovery.** 修根因後先恢復 health，再打開寫入。不要重放未確認的 booking。

**Rollback.** 回到前一個 exact-SHA Cloud Run revision。不要 `latest`。

**Verification.** live 200、ready 200、operational 為預期的 `degraded`（有未量測
項目時不會是 `healthy`）且沒有 `unhealthy` 項目、合成 GET `/v1/health`。

**Escalation.** SEV1：診所完全無法運作。見
[incident-response.md](incident-response.md)。

**Forbidden actions.** 把 404 當 PASS；對 staging 專案操作；打開 production
booking。

**Evidence to capture.** exact SHA、時間、environment、redacted
`gcloud run services describe`、`/v1/health/operational` body（帶員工 session）。

---

## Booking write failure

**Symptom.** 5 分鐘內 durable booking write 5xx ≥ 3；病患看到建立失敗。

**Detection.** WP-B4 `durable_booking_write_failure`：建立、改期、取消的 log
`errorCode=INTERNAL_ERROR`。時段被別人先約走（`CONFLICT`）、輸入不合格、gate 關閉或維護暫停
（`SERVICE_UNAVAILABLE`）都不算。客人看到 503、但原因是讀不到 Firestore 的，記錄寫
`INTERNAL_ERROR`，算。

**Immediate containment.** 保持 IP-001 gate 現況。不要用 localStorage 當
SoT。不要重試未帶同一 `idempotencyKey` 的建立。

**Diagnosis.** 區分驗證失敗、slot 衝突（`SLOT_UNAVAILABLE` → API
`CONFLICT`）、交易失敗、gate 503。

**Recovery.** 交易衝突請病患重選時段。伺服器錯誤修根因後用同一冪等鍵。

`errorCode=PHONE_GUARD_UNVERIFIABLE`（同一支手機限一筆的占用狀態讀不懂，員工只會看到
「請重新整理」，重新整理不會好）：

- 那支手機的占用紀錄壞了：維護者在維護窗口內刪掉 `phone_booking_guards` 裡那一筆。每次建立預約都會從
  現有預約重新計算，刪掉不會讓人多約。文件代碼是手機號碼的雜湊（`packages/domain` 的
  `opaquePhoneBookingGuardKey`），目前沒有現成工具可以查，號碼不要寫進工單或紀錄。台灣手機以 `09`
  開頭的寫法計算；2026-12-28 以前建立的，可能在帶國碼寫法的那一筆（同檔 `phoneNumberForms` 列出全部寫法）。
- 這支手機名下有一筆預約的狀態或開始時間讀不懂：刪掉占用紀錄沒有用，建立預約仍會被擋。
  把那一筆當成資料毀損事件處理，不要手動改預約列。
- 患者紀錄沒有電話：用初診資料替這位患者建立一次預約，姓名、電話、生日要和原紀錄相同，
  電話會補上。這筆會占用手機；原本要約的是回診時，先取消這筆，再建立回診。

**Rollback.** 回上一版 API；不要手動改 Firestore 預約列。

**Verification.** 合成 accountless create → server read-back → reload 仍在。

**Escalation.** 持續失敗影響當日門診 → SEV2。

**Forbidden actions.** 新增 CAPTCHA；要求一般預約登入／OTP。

**Evidence to capture.** opaque appointment id、idempotency key、error
code、SHA。禁止 phone／DOB／姓名。

---

## Firestore incident

**Symptom.** HTTP 5xx、交易失敗尖峰。`/v1/health/ready` 是 503，operational 的 `firestore` 是
`unhealthy`（讀不到，或 2 秒沒有回答）。只有寫入壞掉時 ready 仍是 200。

**Detection.** HTTP 5xx（WP-B4 `api_outage_or_5xx_burst`）；Cloud Run 記錄裡 API
structured log 的 `errorCode`（`SERVICE_UNAVAILABLE`、`INTERNAL_ERROR`）與
`operation`。每一支路由都先讀維護控制與次數限制；這兩處，以及員工驗證碼那一段，讀不到 Firestore 時回
503，記錄寫 `INTERNAL_ERROR`，計入 5xx 告警。其他 `SERVICE_UNAVAILABLE`（刻意關閉、暫停、
同一個計數被太多請求搶著寫、登入驗證服務連不上）不計入，要直接看記錄。預約寫入是被 Firestore 自己中斷時
（SDK 重試過仍失敗），API 多寫一行 `operation=booking_transaction`，`errorCode` 是 `FIRESTORE_` 加
狀態名稱（例如 `FIRESTORE_UNAVAILABLE`），由 WP-B4 `persistent_firestore_transaction_failure` 告警。

**Immediate containment.** 維護模式；暫停 worker。保留事故現場，不要
overwrite restore。

**Diagnosis.** 配額、Rules、emulator 誤連、IAM。C1 isolated 專案 id 必須是
`beauessence-clinic-stg-c1a01`。

**Recovery.** 依 [backup-and-restore.md](backup-and-restore.md) §4.3 的順序：停寫 → restore 到新 database →
V0–V3 → 切連線 → V4 → 短暫開放 → 重新套用還原時間點之後的刪除、補回改期與新預約（§4.5.1）→ V5、V6 → 正式開放。

**Rollback.** 照 backup-and-restore.md §4.3.1「切回來」；已經開放過寫入的，不能只換連線。原庫保留 ≥ 7 天，
什麼時候可以刪見 §4.6。

**Verification.** 合成預約可讀寫；pending outbox 以同一冪等鍵安全續跑。

**Escalation.** SEV1。

**Forbidden actions.** 在 Console 手動改預約當修復；restore 覆蓋現況。

**Evidence to capture.** PITR 時間點、backup id、SHA、RPO／RTO 實測。

---

## Calendar sync failure

**Symptom.** 投影落後、worker degraded、candidate 堆積。

**Detection.** worker 的 `/health`（見下段）；WP-B4 與 weekday summary 的
candidate backlog。API 的 operational 不量日曆同步（`calendar_sync` 是 `unknown`）。

**第一期 C1 補充（詳見 [calendar-sync-failure](calendar-sync-failure.md)）。**
入向同步由排程每 5 分鐘一輪（預設 PAUSED，窗口核准才開）；日曆端的變更只成為待審候選，
由 `manager`／`front_desk`／`system_admin` 審核。`/health` 告警 `worker_lease_stuck` 是 owner 超過
`workerLeaseExpiresAt` 仍在；`sync_stale` 是兩個同步開關為 true 但最後一次成功同步超過
10 分鐘，**排程暫停時出現屬預期**。卡住的 lease 依決策登記簿 D2 在約 19～24 分鐘後
自動解鎖，24 小時內最多一次，之後交人工。這兩個告警在 C1 沒有投遞管道，靠窗口讀回判讀。

**Immediate containment.** Calendar 是投影。不要把 Calendar 當鎖。不要註冊
production `events.watch`。

**Diagnosis.** 認證、配額、410 gone、outbox 死信。見下節 410 與 watch
renewal。

**Recovery.** 排除根因後，由負責人在核准的窗口內用 `scripts/calendar-outbox-requeue.mjs` 重送那一筆
（先試跑，加 `--apply` 才寫入）；沒有窗口時可以先讓那筆預約再變更一次。指令與不適用的工作見
[calendar-sync-failure](calendar-sync-failure.md)「操作步驟」與「重送一筆死信」。

**Rollback.** 停 outbound worker；Firestore SoT 不變。

**Verification.** create／arrived／completed 打**同一** Calendar event。

**Escalation.** 全面不同步 → SEV2。

**Forbidden actions.** 在真實 Calendar 建未連結事件；宣稱 production inbound
已啟用。

**Evidence to capture.** opaque appointment id、event id、error code。

`PRODUCTION_CALENDAR_INBOUND = GO_LIVE_DEFERRED`。程式就緒 ≠ 已啟用。

---

## Calendar 410 recovery

**Symptom.** Calendar API 410；sync token 失效。

**Detection.** 平常不會有告警：worker 收到 410 會自動改走全量同步，同時清空來源狀態的
`lastFullSyncAt`；清單上沒列到的預約事件也單獨讀完，才寫新的時間。新的 sync token 在單獨讀之前就存好。一直補不回來時看 worker 的 `/health`（`sync_stale`）與日誌的 `sync_token_expired`。
目前沒有程式送出 `calendar_410_recovery` 這個 metric，API 的 operational 也不量它。

**Immediate containment.** 停止用舊 sync token。不要重放 inbound 當 outbound。

**Diagnosis.** watch 過期、token 過期、資源刪除。

**Recovery.** 合成／CAL-PILOT 範圍內全量補償同步。Production inbound 仍
deferred，不得為了 410 去 register watch。

**Rollback.** 維持 candidate review，不要自動寫回 Firestore。

**Verification.** 後續增量同步不再 410。

**Escalation.** 反覆 410 → SEV2。

**Forbidden actions.** production `events.watch`；把 inbound 當 SoT。

**Evidence to capture.** 時間、SHA、是否走全量補償（無 PII）。

---

## Watch channel renewal

**Symptom.** watch 到期或重複 renewal。

**Detection.** worker 日誌；`WATCH_RENEWAL_DUPLICATE_PROTECTION`。

**Immediate containment.** Production watch **不要** renewal，因為 inbound
仍 `GO_LIVE_DEFERRED`。CAL-PILOT 合成範圍才可依既有 packet。

**Diagnosis.** 重複 channel、過期 channel、錯誤 calendar id。

**Recovery.** 合成環境依 CAL-PILOT runbook。Production：停止。

**Rollback.** 刪除誤建的 watch channel（僅限已授權的合成專案）。

**Verification.** 沒有重複 channel；沒有 production webhook。

**Escalation.** 成本暴衝 → SEV2。

**Forbidden actions.** 對真實病患 Calendar register watch。

**Evidence to capture.** channel id、expiry、SHA。

---

## Outbox dead-letter

**Symptom.** dead-letter > 0（告警也算進卡住的移除工作，見下表）；outbox 最老年齡 ≥ 60s。

**Detection.** WP-B4 `outbox_dead_letter`、`excessive_outbox_age`；worker
`/health` 可為 `degraded` 且仍 HTTP 200。`/live` 必須繼續 200。

**Immediate containment.** 不要刪死信，也不要自己改資料庫的重試次數。系統自己的規則是：

| 工作 | 可重試的失敗 | 不可重試的失敗 |
| --- | --- | --- |
| 一般 outbox 工作 | 退避重試，第 12 次失敗進死信（`OUTBOX_MAX_ATTEMPTS`），全程最長約 5 小時 | 直接進死信 |
| 要移除日曆事件的 outbox 工作 | 日曆的可重試錯誤或暫時性的資料庫錯誤：一直重試，**不進死信**，兩次之間最長 1 小時；第 12 次失敗起標成需要人工（`needsOperator`）。其他錯誤照一般工作，第 12 次進死信 | 直接進死信 |
| CAL-PILOT 工作 | 第 6 次失敗進死信（`MAX_ATTEMPTS`），見 [calendar-sync-failure](calendar-sync-failure.md)「錯誤分類」 | 直接進死信 |

**Diagnosis.** Calendar 5xx、衝突、payload 損壞。一般 outbox 工作遇到 401（換過一次 token
仍失敗）、一般 403，或新增、列出事件回 404，代表整本日曆的登入、共用權限或日曆編號有問題：該筆會
重試，這一批不再領新工作，下一批再試；先修權限或設定，不要逐筆處理。403 的原因是
`forbiddenForNonOrganizer` 時只關係到那一個事件，不會停下整批。哪些錯誤可重試見
[calendar-go-live](calendar-go-live.md)「HTTP timeout 與重試邊界」；404 見
[calendar-sync-failure](calendar-sync-failure.md)「整本日曆讀不到（404）」。

移除工作卡住時 `status` 仍是 `pending`。第 12 次失敗起，主管的「還沒送到 Google 日曆的預約」
清單與 `dead_letter_present` 告警都會算進去；在那之前，要看夜間日曆比對的 `delivery_in_time`
（建立超過 10 分鐘還沒完成就算差異）。根因排除後它會自己重試成功；有人在 Google 日曆手動刪掉那個
事件，下一次重試也會完成。

**Recovery.** 一般 outbox 的死信（含回診提醒）：排除根因後，由負責人在核准的窗口內執行
`scripts/calendar-outbox-requeue.mjs`，一次一筆，先試跑、確認後才加 `--apply`。CAL-PILOT 工作與
還在重試的移除工作不適用。沒有窗口時可以先讓那筆預約再變更一次；已取消、已完成、爽約、已永久
刪除的與回診提醒沒有這條路。見 [calendar-sync-failure](calendar-sync-failure.md)「重送一筆死信」。

**Rollback.** 維持死信，不要手改 job payload 塞 PII。

**Verification.** `deadLettered` 歸零（之後已成功的不算在內）；最老年齡回到門檻下。

**Escalation.** 死信持續增加 → SEV2。

**Forbidden actions.** 根因還沒排除就重送；直接改資料庫的 attempt 計數（重試次數只由上面的重送指令歸零）。

**Evidence to capture.** job id、appointment id、idempotency key、operator
id。

---

## Outbox worker silent

同步程式整個停掉：預約照常成立，但不會送到 Google 日曆，也不會有任何錯誤紀錄。

**Symptom.** 收到 `WP-B4 outbox worker silent`；或新預約一直沒有出現在日曆。

**Detection.** Cloud Scheduler 每分鐘叫 worker 一次，worker 每答一次就寫一行
`event=outbox_drain_answered`（`outcome` 是 `completed`、`failed`、`paused` 或 `disabled`）。
15 分鐘內一行都沒有、再持續 5 分鐘就告警。Google 說記錄最多可能晚 10 分鐘才進來，所以停掉之後
大約 20 到 30 分鐘會收到信（推算，未演練）。同一次停掉只有開啟與關閉各一封，不會每分鐘一封。
維護暫停時 worker 仍會回答，所以不會告警。

事件最多開約 8 天，之後會自動關閉，**不代表已經恢復**：一直沒有資料時，過了自動關閉時間（7 天）再加
24 小時就會關（[官方說明](https://docs.cloud.google.com/monitoring/alerts/concepts-indepth)，2026-12-27 查）。

**Immediate containment.** 不用停預約。工作都留在 outbox，恢復後會補送。

**Diagnosis.** 依序看：

1. Scheduler job `internal-test-outbox-drain` 是不是 `PAUSED`，或上次執行失敗。
2. worker 服務有沒有可用的 revision、是不是開不起來。
3. 呼叫有沒有被擋（401／403，Scheduler 的呼叫權限）。
4. 每次都逾時：drain 沒有做完，可能不會寫那一行。也要看請求紀錄裡的 504。

**Recovery.** 排除原因後，下一分鐘就會有 `outbox_drain_answered`，告警自己關閉。

**Rollback.** 停掉是因為剛部署新版時，回到前一個 exact-SHA revision。退回到不寫 `outbox_drain_answered`
的版本之前，先退告警模組或先建 snooze，不然心跳消失會一直告警。

**Verification.** 連續幾分鐘都有 `outcome=completed`；outbox 最老年齡回到門檻下。

**Escalation.** 超過半天沒恢復，或當日門診的預約沒進日曆 → SEV2。

**Forbidden actions.** 為了讓告警停下來而刪掉或停用這條政策。

**Evidence to capture.** 最後一行 `outbox_drain_answered` 的時間、Scheduler 狀態、revision、SHA。

### 刻意停掉排程之前

窗口之間會刻意把 Scheduler job 設成 `PAUSED`，這跟壞掉分不出來，一定會告警。停之前先在
Monitoring 的 Alerting 頁為 `WP-B4 outbox worker silent` 建立 snooze，結束時間設成預計恢復的時間
（[官方說明](https://docs.cloud.google.com/monitoring/alerts/manage-snooze)，2026-12-27 查）。
恢復排程後把 snooze 提早結束，不然真的停掉也不會通知。

---

## 告警開窗順序

**未演練。** 2026-12-27 改過的告警條件照這個順序開，由負責人在核准的窗口自己執行。前一步沒過就停在那一步。

1. **備份清單的唯讀權限。** 宣告在 `infra/terraform/c1-internal-test-run/`，只給 outbox worker 帳號
   `roles/datastore.backupsViewer`。開窗檢查加
   `--allow-backup-viewer-iam-create 'google_project_iam_member.worker_backups_viewer[0]'`。
2. **新的 API 與 worker 映像。** 和上一步在同一個模組，可以放在同一份計畫。API 換版後要重新部署 Hosting。
   `internal-test-outbox-drain` 要照核准恢復執行（開窗檢查加
   `--allow-unpaused 'google_cloud_scheduler_job.outbox_drain[0]'`），暫停時不會有心跳。
   - 檢查：連續 10 分鐘，每分鐘都有一行 `outbox_drain_answered`，而且沒有 `BACKUP_CHECK_FAILED`。
     權限剛給的頭幾分鐘可能還讀不到清單，等它停了再開始算 10 分鐘。
   - 有 `BACKUP_FAILED` 代表清單讀得到、但真的沒有備份：先照「[Backup restore](#backup-restore)」處理。
3. **權限變更的紀錄條件與預算通知管道** `infra/terraform/c1-foundation/`。下一步的權限告警讀的就是這裡的紀錄條件，
   沒套用的話，服務帳號、Cloud Run、Pub/Sub、儲存空間的權限變更照舊不會通知。
   - 檢查：計畫只動預算主題的發送權限、`c1-iam-setiampolicy` 紀錄條件與 `C1 IAM SetIamPolicy` 告警，多一樣就停。
4. **告警模組** `infra/terraform/wp-b4-alerting/`。
   - 檢查：政策都是啟用的，而且沒有開著的事件。
5. **用合成錯誤實測**，照下一節。

**退回：** 順序反過來。先退告警模組，或先為 `WP-B4 outbox worker silent` 建 snooze，再退映像；唯讀權限可以留著。

和員工驗證碼的切換排在同一次開窗時，計畫會合成一份，檢查指令要帶的參數見
[員工敏感操作驗證碼](staff-step-up.md#開窗步驟)第 1 步。

---

## 開窗實測：短時間連續失敗會不會發告警

**未演練。** 現在的條件是「5 分鐘內達到門檻，而且持續 5 分鐘」，所以幾次失敗擠在一分鐘內就停，可能
不會發告警。負責人決定先實測再決定要不要改條件（`OWNER-ANSWERS-2026-12-27`）。

只用合成錯誤：直接寫幾行假紀錄，不真的弄壞預約，不用任何預約、患者或員工資料。由負責人在核准的窗口
自己執行，只在隔離 C1。會真的寄信給告警收件人，先告訴他們。

1. 照「[告警開窗順序](#告警開窗順序)」做完前四步。確認 `WP-B4 durable booking write failure` 是啟用的，而且現在沒有開著的事件。
2. **短時間連續失敗：** 一分鐘內寫 5 行，然後停手。

   ```bash
   for i in 1 2 3 4 5; do
     gcloud logging write alert-burst-test \
       '{"service":"api","operation":"POST_v1_bookings","result":"error","errorCode":"INTERNAL_ERROR"}' \
       --project=<isolated C1 project id> --payload-type=json --severity=ERROR \
       --monitored-resource-type=cloud_run_revision \
       --monitored-resource-labels=project_id=<isolated C1 project id>,service_name=alert-burst-test,configuration_name=alert-burst-test,revision_name=alert-burst-test,location=asia-east1
     sleep 5
   done
   ```

3. 在 Metrics Explorer 看 `wp-b4-booking-write-failure`，確認有算到 5。沒有算到就先查原因，下面的
   結果不算數。
4. 等 30 分鐘（記錄可能晚 10 分鐘進來），記下有沒有開事件、有沒有收到信、各在幾點。
5. **對照組：** 同一個指令改成每 30 秒一行、連續 15 分鐘。這次應該會告警；沒有的話，問題在通知路徑，
   不是短時間的問題。
6. 對照組的事件關閉後結束。`WP-B4 API 5xx burst` 也認得同一個代碼，會一起響，屬於正常。
7. 把兩組的時間與結果寫成有日期的紀錄，交給負責人決定要不要改條件。結果出來前，把短時間連續失敗當成
   **不會通知**。

---

## Backup restore

見 [backup-and-restore.md](backup-and-restore.md)。Stage E **不 apply**。

**Symptom.** 備份失敗告警，或需要還原。

**Detection.** WP-B4 `backup_failure`。備份是 Google 的排程做的，漏做一次不會留下任何失敗紀錄，所以由
worker 每次 drain 時去看備份清單，用 `errorCode` 說明：

| `errorCode` | 意思 | 先做什麼 |
| --- | --- | --- |
| `BACKUP_FAILED` | 清單讀得到，但 48 小時內沒有 `READY` 備份 | 看備份排程還在不在，再看清單 |
| `BACKUP_CHECK_FAILED` | 讀不到清單，不知道備份好不好 | 看 worker 帳號有沒有 `roles/datastore.backupsViewer` |

worker 停掉時不會檢查備份，要先處理上面的「Outbox worker silent」。剛建立或剛還原出來的資料庫，在第一份
備份完成前（最多約一天）也會告警。人工檢查照舊用 `pnpm inspect:internal-test-backup`（inspect，不是
apply）；快照要含 `gcloud firestore backups list` 的輸出，48 小時內沒有 `READY` 備份就不通過。

**Immediate containment.** 停寫入。

**Diagnosis.** 先 inspect 備份是否存在、PITR 是否開。

**Recovery.** 順序和上面「Firestore incident」相同，照 [backup-and-restore.md](backup-and-restore.md) §4.3 做：
V0–V3 通過才切連線，重新套用刪除、補回預約之後才做 V5、V6 與正式開放。還沒對過的 pending outbox 不要先執行。

**Rollback.** 切換前：不切換連線。切換後：照 §4.3.1「切回來」。

**Verification.** V0–V6 與 §4.5.1「怎樣算過」。Stage F 才做 cloud 證據。

**Escalation.** SEV1。

**Forbidden actions.** 把 inspect 輸出當作「備份已演練」；對 staging 專案
restore。

**Evidence to capture.** backup id、restore target id、SHA、命令與工具版本。

---

## Auth incident

**Symptom.** 5 分鐘內 `AUTHENTICATION_REQUIRED` ≥ 10。

**Detection.** WP-B4 `auth_failure_spike`；denied-access audit。

**Immediate containment.** 不要放寬 cookie／CSRF。可暫時收緊 rate limit。

**Diagnosis.** 憑證過期、錯誤 authDomain、攻擊、gate 誤判。Staff 與 public
booking 必須分流：一般預約仍 accountless。

**Recovery.** 修 IdP／session。撤銷被盜 session。disabled account 維持拒絕。

**Rollback.** 回上一版 session 程式；不要關 HttpOnly／Secure／SameSite=Strict。

**Verification.** Staff 無 cookie → 401／403；public create 仍可不登入。

**Escalation.** 憑證外洩疑慮 → SEV1。

**Forbidden actions.** 日誌寫入 token、cookie、Authorization、TOTP。

**Evidence to capture.** 計數、route family、SHA。禁止 IP 原樣當高基數
label 以外的 PII。

---

## Rate-limit abuse

**Symptom.** return lookup 429、lock、或一般寫入被限流。

**Detection.** metric `return_lookup_rate_limited`；weekday summary。

**Immediate containment.** 維持 generic miss 與[回診限流契約](../architecture/api-v1-contract.md#internal-test-return-lookup-rate-limits)的三道門檻。來源每分鐘 60 次，同一身分與來源 15 分鐘內 5 次失敗並鎖 15 分鐘，同一支電話（不分生日、來源與裝置）30 分鐘內 3 次失敗（含「查無」）即鎖該電話，30 分鐘後解除。
交易重試耗盡的 503 按 durable store 異常處理。

**Diagnosis.** 單一 IP／actor 掃描 phone+DOB。

**Recovery.** 維持既有 WP-B2 limiter。必要時加長 lock（需新決策才改
Canon）。

**Rollback.** 不要關 limiter。

**Verification.** 合成錯誤 lookup 仍 generic miss；成功 lookup 不回 OTP。

**Escalation.** 成本／配額 → SEV2。

**Forbidden actions.** 新增未授權 CAPTCHA；日誌寫 phone／DOB。

**Evidence to capture.** 計數與 lock 狀態，opaque actor/ip bucket。

---

## Authorization denial spike

**Symptom.** 5 分鐘內 `AUTHORIZATION_DENIED` ≥ 10。

**Detection.** WP-B4 `authz_denial_spike`；append-only denied audit。

**Immediate containment.** 不要為了「能過」而擴大角色。角色字串只來自
`packages/domain/src/roles.ts`。

**Diagnosis.** 錯誤角色、CSRF 失敗被算成 auth、跨病患存取。

**Recovery.** 修授權；保留 audit。

**Rollback.** 回上一版 RBAC。

**Verification.** Staff complete 仍需授權；replay 不改寫 audit。

**Escalation.** 大規模越權嘗試 → SEV1。

**Forbidden actions.** 把 patient 角色寫進 staff allowlist。

**Evidence to capture.** opaque actor id、action、reasonCategory。

---

## IAM mutation alert

**Symptom.** `SetIamPolicy`（含服務帳號、Cloud Run、Pub/Sub、儲存空間等各服務自己的寫法）。

**Detection.** 既有 C1 `c1-iam-setiampolicy`（budget Pub/Sub）以及 WP-B4
application channel（2026-09-26 已套用到隔離 C1，目前狀態沒有重新讀回；當時 30 天內沒有抓到任何
`SetIamPolicy` 紀錄）。2026-12-27 起程式改成一次變更就通知，還沒套用、沒有實測；
窗口後照舊人工核對 IAM。告警開著的期間，同一個資源再改一次不會再通知，收到通知就要把那個資源
的權限整份看過。通常幾分鐘後自己關掉；Google 沒有補上資料時，最少約 45 分鐘。

**Immediate containment.** 不要在當下再改 IAM「修回來」除非指揮同意。先
inspect。

**Diagnosis.** 誰、哪個 resource、是否在 exact-SHA packet 內。

**Recovery.** 依核准 packet 撤回未授權 binding。

**Rollback.** 回到 packet 記載的 IAM。

**Verification.** `pnpm inspect:internal-test-monitoring`。

**Escalation.** 未授權 Owner／Editor／datastore.user → SEV1。

**Forbidden actions.** 把 email 收件人寫進 repo；忽略告警因為「只是
Pub/Sub」。

**Evidence to capture.** policy name、時間、SHA。無 member email 進 git。

---

## Rollback

**Symptom.** 新 SHA 行為錯誤。

**Detection.** health、E2E、告警。

**Immediate containment.** 停 apply。不要疊下一個 SHA。

**Diagnosis.** 對照 exact SHA 與先前 PASS revision。

**切流量之前：告警。** 退回到不寫 `outbox_drain_answered` 的 worker 版本之前，先退告警模組或先建 snooze，
不然心跳消失會一直告警（見「[Outbox worker silent](#outbox-worker-silent)」）。

**切流量之前：不開放的時段。** 較舊的 API 版本不認得「某天某段不開放」
（`SCHEDULE-CLOSURE-2026-12-17`；要退回的版本沒有 `packages/contracts/src/schedule.ts` 的
`closures` 就是），退回去不會報錯，但那些時間會重新開放，客人約得到。

1. 主管打開「設定」→「營業時間」，把每一段不開放時段的日期、起訖時間與原因抄下來。
2. 每一段改用舊版認得的方式代替，再按「發布」：那天可以整天不開就設「休診」；每天同一時間都能
   不開就設「營業時間內也不開放的時段」。休診當天已有預約時會被擋下，先改期或取消那些預約。
3. 確認發布成功，才切流量。
4. 升回新版後，把代替用的設定拿掉，照抄下來的清單補回不開放時段，再發布一次。

**API 已經不正常、來不及先改時：** 先暫停預約頁（`platform_controls/maintenance` 的
`underMaintenance: true`，由維護者處理），再切流量。同一份文件的 `expiresAtUtc` 一定要是格式正確的
UTC 時間，少了它連員工讀取都會被擋；恢復時設 `underMaintenance: false`，`expiresAtUtc` 必須是
未來的時間，否則寫入仍被擋。暫停期間員工只能看，不能發布營業時間，所以
切完後要先恢復才能發布代替設定。一恢復就立刻發布，再到工作臺查恢復到發布之間有沒有客人約進不開放的
時段，有就聯絡改期。

**Recovery.** 做完上面的步驟後，Hosting 回上一版；Cloud Run `--revision`；gate 關回 fail-closed
503。

還原後切換過資料庫的，不可以退到切換前的任何 Hosting 版本或 Cloud Run 版本：那些版本開的是
舊資料庫。做法見 [backup-and-restore.md](backup-and-restore.md) §4.3.1。

退到 2026-12-17 以前的 API 版本（不認得 `phone_booking_guards`）時，舊版刪除預約不會
釋放手機占用，升回新版後那支手機會約不了。退版期間不要刪除預約，也不要永久刪除患者（會一併刪掉他的預約）；已經刪了，就在升回新版
前清空 `phone_booking_guards`（內容可從現有預約重算）。

退到 2026-12-28 以前的 API 版本（還不把 `+886` 和 `09` 當成同一支手機）時，新版替 `+886` 客人記的手機占用，
舊版認不得：同一位改打 `09` 來約會被請來電，直到那筆預約結束。只會擋住，不會開兩筆，不用清資料；櫃台接到電話
就找出他原本那一筆，照他要的改期或取消。

升上這一版時也要留意：新的 API 已經上線、網頁還是舊的那段時間，打 `+886` 又查不到預約的客人會被算兩次查詢，
比較快用完次數。API 部署完，網頁要緊接著部署。

**Rollback.** 本節即主程序。

**Verification.** smoke：gate 關閉 503，不是 404；staff 未登入 401／403。

**Escalation.** 無法回到上一 SHA → SEV1。

**Forbidden actions.** `terraform apply` 用 `not_granted` 試圖「清掉」已存在
資源；刪 C5 backup。

**Evidence to capture.** from-SHA、to-SHA、命令、結果。

---

## Isolated preview deployment

**Symptom.** Stage F 需要 isolated Hosting + API。

**Detection.** 本節是計畫，不是授權。

**Immediate containment.** 沒有 exact-SHA packet 就 STOP。

**Diagnosis.** 確認 channel `internal-preproduction`、project
`beauessence-clinic-stg-c1a01`。靜態 rollback 仍是
`firebase.isolated-preview.json`（沒有 Cloud Run rewrite）。Stage F
source 是 `firebase.isolated-api-preview.json`（`/v1/**` →
`internal-test-api` / `asia-east1`）。在 post-merge exact-SHA packet
之前不得 deploy。缺少 Cloud Run = `API_TARGET_MISSING`；rewrite 之後
HTTP 404 = `API_NOT_MOUNTED` = FAIL；gate 關閉應為 503。

**Recovery.** 依 Safety Floor 8 新 packet：靜態 + 具名 SHA 的 Run 服務。
到期必須設定。禁止 live channel。

**Rollback.** `firebase hosting:channel:delete internal-preproduction`
（preview only）。不要 destroy C1／C5 stack。

**Verification.** `/v1/health` 200；gate 關閉時 POST `/v1/bookings` 503；
gate 開啟時 accountless create 2xx 且 reload 仍在。

**Escalation.** 誤部到 staging／live → SEV1。

**Forbidden actions.** 重用過期 preview packet；官方 DNS；行銷官網接管。

**Evidence to capture.** channel URL、expireTime、SHA、CI run URL。

---

## Weekday summary

低噪音摘要由 `pnpm render:weekday-summary` 產生 structured payload。Stage E
**不寄信**。欄位：rate limits、auth／authz denial、retries、recoveries、
outbox／candidate backlog、API p95、成本訊號。禁止 PII。
