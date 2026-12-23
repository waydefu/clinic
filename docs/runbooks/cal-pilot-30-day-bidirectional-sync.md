# CAL-PILOT synthetic-only 雙向同步操作手冊

**適用範圍：** `beauessence-clinic-staging` 的 synthetic-only 測試。
**不適用：** 正式專案、正式日曆、真實姓名、電話、病歷、臨床內容或金流。

> **歷史文件。** 本手冊是已到期的 CAL-PILOT staging 手冊；C1 日曆設定的續期改看
> [C1 日曆設定續期手冊](c1-calendar-config-renewal.md)。
>
> **腳本已移除（2026-12-23）。** 建置映像、發布、更新、回滾、延期與 Hosting 續期腳本
> （`scripts/cal-pilot-*.ps1`、`containers/cal-pilot.cloudbuild.yaml`）已退役並從程式庫刪除。
> 以下提到它們的步驟只供查核，不要照這一頁重做腳本或執行。

**授權狀態（2026-11-29 文件對帳）：** CAL-PILOT staging 的合成子範圍已於
`2026-11-28T04:51:37Z` 到期。負責人 2026-11-24 決定不續期，且 `cal-pilot`
預覽已於 10/01 到期，決定不重建。以下部署、續期及操作步驟供歷史查核，重新啟用須另獲核准。

- 兩個期限不同，不可混用。**staging 專案**（`beauessence-clinic-staging`）11/28 到期、不續期，
  依登記簿 2026-11-25 釐清，「11/28 不延期」只指這個專案。**C1 日曆**另依
  [決策登記簿](../product/phase-1-decision-register.md)的 `CALENDAR-EXPIRY-2026-12-23`
  可續到 2027-03-31（核准上限）。`scripts/c1-calendar-sync-bootstrap.mjs` 的
  `C1_CALENDAR_SYNC_MAX_EXPIRES_AT`（`2027-03-31T04:51:37Z`）是這個 C1 上限，
  與 staging 的 11/28 無關。
  見 [RC 交付計畫](../plans/2026-11-08-phase1-rc-delivery-plan.md)。
  [11/26 C1 凍結窗口讀回](../reviews/2026-11-26-c1-freeze-window-readback.md)仍記錄到期日為 12/16；
  後續實際期限及排程狀態以更新的讀回紀錄為準。正式 D-009／D-016 仍待核准。
- [受控修正部署紀錄](../reviews/2026-08-31-cal-pilot-controlled-correction-deployment.md)
  記錄 2026-09-01 部署及讀回，[Stage F 交接](../reviews/2026-09-17-stage-f-cal-pilot-handoff.md)
  記錄當時 Scheduler 為 `PAUSED`。

> **歷史（2026-08-31 原狀態，保留作紀錄）：** 既有 30 天候選已啟用；業主已核准延長至
> `2026-11-28T04:51:37Z`，並在 stacked-PR 狀態釐清後指示將受控修正透過
> integration PR 真正合入 `main`，完成測試後部署到同一 synthetic-only
> staging。線上在 exact main SHA、CI、映像 digest、Terraform diff 與回復清單
> 全數固定前仍不變。精確 revision、映像、期限、
> 初次同步與驗證結果見
> [30 天 synthetic-only 部署紀錄](../reviews/2026-08-30-cal-pilot-30-day-deployment.md)。
> 延期候選與凍結邊界見
> [2026-08-31 延期 change plan](../reviews/2026-08-31-cal-pilot-extension-change-plan.md)。

## 1. 使用者會看到什麼

- 員工工作臺與患者測試頁讀取同一個 API 可用時段鏡像。
- 初診使用整點／半點，回診使用 15／45 分；週三至週五
  12:00–20:00、週六 10:00–18:00。
- 預約只擋同一線別；`[忙碌]` 事件會擋所有重疊線別。
- Google 新增、修改或刪除不直接改預約；先進入待審佇列，核准時重新檢查
  時段、合成患者重複預約與版本衝突。
- 只有 `manager` 可切換或回滾來源；`manager` 與 `front_desk` 可審核。

### 受控修正的部署狀態

2026-09-01 的[部署紀錄](../reviews/2026-08-31-cal-pilot-controlled-correction-deployment.md)
§5 記錄 `POST /v1/calendar/candidates/{candidateId}/correct` 已在當時的 staging 候選部署並讀回。
該端點只接受封閉選項，核准時重新跑版本、source generation、時段重疊與患者重複檢查，並
由 Worker 更新同一個 Google 事件；candidate 建立時會在 server-side 封存 Google
`etag`，交易再次核對 mirror 後，Worker 的 `PATCH` 仍以 `If-Match` 防止審核後到寫回前
的競態。PATCH body 不帶 insert-only `event.id`，`etag` 也不回傳瀏覽器；不存在
「強制覆蓋」參數。

既有舊候選缺少上述版本快照，因此功能會 fail closed。2026-09-01 的遷移在 Scheduler
暫停、inbound／outbound 關閉時執行，受控 supersede 精確 29 筆 legacy candidate、
刪除它們對應的未連結無效 mirror，清除 active source cursor 後完整重新同步。
重建後要驗證每筆新 candidate 的 server-side `expectedEtag` 與新 mirror 相等；
不得把目前 mirror `etag` 直接補到舊候選。
若同一 Google 版本使重建後的 deterministic candidate ID 與舊 ID 相同，repository
只可以完整同步剛讀到的資料取代「本次 migration 標記且仍缺 `expectedEtag`」
的 tombstone；其他已存在或 superseded candidate 一律不覆寫。

## 2. 唯一允許的 Google 標題

| 類型 | 格式                            | 例子                     |
| ---- | ------------------------------- | ------------------------ |
| 預約 | `[預約] 患者代碼｜掛號別｜項目` | `[預約] A17｜初診｜止鼾` |
| 忙碌 | `[忙碌] 原因`                   | `[忙碌] 會議`            |

患者代碼只能是已啟用的 A01～A30；掛號別只能是「初診／回診」；項目只能是
「止鼾／醫美」；忙碌原因只能是「會議／休假／教育訓練／其他」。說明、地點、
與會者與其他自由文字不會匯入。格式錯誤只會產生「需修正」候選。

既有日曆另觀察到「小編姓名 `(LINE)[來源]`／姓名、電話／服務／全麻或局麻」
這類斜線分隔舊標題。它**不是**本次允許格式，也不得自動轉入：姓名與電話是本次
明文禁止的真實個資，麻醉方式是臨床欄位。正式接線前若要遷移，必須另行核准資料
範圍，將小編／來源改為封閉代碼、患者改為系統識別碼、電話完全移出 Calendar，
並由臨床資料系統承接麻醉資訊；在此之前一律維持「需修正」、不擋位。

## 3. 架構與秘密邊界

```text
Hosting /v1/** → Cloud Run API → Firestore（瀏覽器規則全面拒絕）
                                   ↑ outbox / candidate
Cloud Scheduler → private Worker → Google Calendar API
```

Calendar ID、原始 Google event ID、etag、sync token、服務帳號金鑰與 HMAC
金鑰只存在私人 Worker／Secret Manager 邊界，不得回傳瀏覽器、寫入日誌、提交 Git
或進入 Hosting 建置產物。讀取與寫入使用不同服務帳號與不同最小 scope。

Hosting CSP 除同源外，只允許 Firebase Auth 的 Identity Toolkit／Secure Token
連線、Google API 的固定 iframe loader，以及本 staging 專案的 Firebase Auth
iframe；全部使用精確 host，不使用 wildcard，且瀏覽器仍不得直接連 Calendar API。

## 4. 部署前必要證據

1. 工作樹乾淨，候選 commit 已固定。
2. `pnpm verify`、Firestore Rules、供應鏈／秘密掃描及 Cloud Build
   容器建置通過。
3. API、Worker 映像以 registry `@sha256:` digest 固定。
4. Terraform plan 只含已核准的 staging／`asia-east1` 資源；Firestore `(default)`
   與 Identity Platform 既有資源先 import，禁止 replace。
5. 已記錄舊 API revision、舊 Worker revision 與舊 Hosting version。
6. Firebase CLI 先撤銷舊工作階段再重新登入；不可執行會印出 token 的登入清單。
7. 兩本 CAL-PILOT 日曆已分別授予 reader 唯讀與 writer 編輯權。

部署腳本預設拒絕執行；只有傳入兩個 immutable digest、精確 UTC 到期時間與
`-ConfirmApply` 才會繼續。輸入檔會先驗證：兩把服務帳號必須不同、source map
恰好兩個核准 ID、初始 manager allowlist 恰好一個 Google 帳號。

### Secret 版本參照（E1-06，僅 source 提案）

三個入口不再將 Cloud Run 綁到可變動的 alias。兩個 update 入口沿用既有的
`ExpectedSecretVersionManifest`，拒絕缺項、未知容器、非正整數、停用／多個 enabled
版本及漂移，並用通過 preflight 的同一份數值快照建立 API／Worker 綁定。

首次 release 的五個檔案輸入沿用既有核准邊界；每次上傳只取該次建立版本的 resource
metadata，不猜下一個版本、不重新選最新版本。resource 的容器、專案 ID／由該 exact
專案查得的 project number、正整數版本都必須吻合。缺少或不符的 metadata 會中止，
不會繼續部署 Cloud Run；已發生的外部步驟不會因此自動回復。

若 pseudonym 容器已有版本，操作者須額外提供 `ExpectedPseudonymVersion`，且必須
恰有一個 enabled 版本與該核准值一致；在第一個資源變更前拒絕缺值、漂移或歧義。
沒有既有版本且未宣告核准舊版本時，保留原本建立新 key 的路徑，只綁該次建立的
明確版本。這些參數與合成測試不授予執行權；仍須 fresh exact-scope 授權，代理不執行
任何 release／update 入口、不讀輸入檔、不查實際版本或憑證。

## 5. 部署順序

1. 套用 reviewed Terraform foundation；Scheduler 必須維持 paused。（**現在的原始碼做不到這一條：**
   `infra/terraform/cal-pilot/main.tf` 的 `cal-pilot-five-minute-sync` 是 `paused = false`，套用就會
   打開排程。試辦已結束，清理時不要直接套用。）
2. 以專用 builder 在 Cloud Build 建立兩個映像，取得 Artifact Registry digest。
   已存在的服務建立 0% tagged revision；Cloud Run 不接受全新服務以 0% 建立，
   因此首次部署要先建立**不公開**的 100% revision，通過具身分 smoke 後才公開 API。
   Worker 全程保持私人。
3. 以短期 `run.invoker` 與隔離的 CLI 設定執行 API／私人 Worker synthetic smoke；
   完成後撤銷測試登入與 IAM binding。
4. 將流量切到精確 revision，更新 Scheduler 私人 URL，但仍保持 paused。
   `scripts/cal-pilot-release.ps1` 不會暫停排程，只在最後恢復它；開始前要先自己暫停。
5. seed A01～A30、兩個 opaque source summary 與 30 天到期 kill switch。
6. 先部署 Firebase Auth Google provider、Firestore deny-all rules 與 indexes，再發布
   `cal-pilot` 30 天 Hosting preview。
7. 初始化 Identity Platform，把 preview domain 加入 allowlist，並強制啟用 TOTP。
   若專案已啟用，只接受官方回傳的精確「already enabled」結果為冪等成功；
   `authorizedDomains` 與 MFA 使用 Identity Toolkit `projects.config` GET／PATCH，
   保留既有 MFA provider，不用 Admin SDK 不支援的更新欄位。
8. 驗證 Google provider、TOTP 與 Firestore 規則後，才開啟 inbound／outbound；最後
   resume 五分鐘 Scheduler。

## 6. 每日操作與來源切換

- 狀態列須顯示健康度、待審數、衝突數與到期日。
- 來源切換先按「驗證」；完整視窗讀取、格式掃描與 write probe 全通過後才可切換。
- 切換或回滾前先處理完所有待審項目：版本一變，舊來源的待審項目就不能再採用或拒絕（409），
  尚未還原的預約變更也會留在日曆上。
- 切換成功後 Worker 先在新來源 upsert 並讀回驗證所有未來的系統事件，才刪除舊
  來源由系統管理的副本；外部事件不動。
- 切換失敗不更動 active source；上一來源保留為一鍵回滾。
- 舊來源採用過的忙碌不會跟著移除：切換後到「營業時間」頁，把標「Google 日曆」
  而新日曆沒有的不開放時段刪掉再發布，否則那幾段客人約不到。
- `410 Gone` 會清掉失效 sync token 並重建鏡像；重建只產生候選，不直接改預約。
- Terraform foundation 固定 Scheduler 的私人 Worker 目標；部署流程負責 active window
  的 resume／pause。原始碼目前是 `paused = false`：套用 plan 會讓五分鐘同步開始跑，要停就得
  另外 pause。

## 7. 緊急停止與回滾

順序固定：

1. pause `cal-pilot-five-minute-sync`。
2. 把 `inboundEnabled`、`outboundEnabled` 設為 `false`，寫入匿名 audit。
3. API／Worker 流量切回記錄的前一 revision。
4. Hosting `cal-pilot` channel 切回前一 version。

首次發布沒有前一個 Cloud Run revision 或 Hosting version，不得聲稱已回切。首版安全
停止是：依序 pause Scheduler、關閉 inbound／outbound、移除 API 公開呼叫權限，並讓
`cal-pilot` preview 到期或刪除；保留 Cloud Run revision、合成資料、候選與匿名 audit
供查核。後續發布才可依已記錄的前一 revision／version 執行第 3、4 步。

不要刪除合成預約、mirror、候選或匿名 audit。若疑似金鑰外洩，另停用對應
Secret version、撤銷 Google Calendar ACL 並輪替服務帳號金鑰。

### Worker 過期租約回收

`calendar_pilot_outbox` 的 `processing` 工作若在 complete／retry 前當機，租約過期後
必須先於 pending 工作被重新 claim。每筆 claim 都在 transaction 中重讀；仍有效的
租約不可被搜夺，兩個 Worker 競爭時只能一個成功。部署新 Worker 前先發布
`status + leaseExpiresAt` composite index 並實際查詢證明 index ready；否則保持
Scheduler paused 與雙開關關閉。

### 失敗重試與死信

`calendar_pilot_outbox` 工作失敗時依 `decideCalendarPilotJobRetry`（H1-2，#747）處理：
可證明沒有送到 Google 的 `transient` 失敗回 `pending`，依序以 30、60、120、240、480 秒退避
重試，第 6 次失敗轉 `dead_letter`；`permanent`（不可重試）錯誤第一次失敗就轉 `dead_letter`，
重新排入後亦同；寫入結果不明者標 `failed`＋`needs_reconcile`，永不重試、交給
reconciler。`/health` 以 `dead_letter_jobs_present` 告警。重新排入（`requeue(jobId,
requestedBy)`）尚無 API 路由與指令，於窗口內由負責人執行維運腳本（待補）；來源 generation
已更換的死信會標 `superseded` 而不重送；對應預約已取消的照樣重送，寫成空閒事件，所以重排前先
確認預約目前的狀態。狀態表、錯誤分類與 requeue 語意見
[calendar-sync-failure.md](calendar-sync-failure.md)。

## 8. 到期、續期與費用

應用程式在核准的精確 UTC 時間 fail closed；Scheduler 與 Hosting channel 也須
停止／到期。CAL-PILOT staging 的 kill switch 期限為 `2026-11-28T04:51:37Z`（不續期）；
C1 日曆的核准上限是 `2027-03-31`（`C1_CALENDAR_SYNC_MAX_EXPIRES_AT`），兩者分開。
NT$30 的 50%／80%／100% 通知（約 NT$15／24／30）使用
2026-08-30～2026-11-28 的單一 custom period，不按月重設；Cloud Billing API
使用不含尾日的 `endDate`，所以 Terraform 寫入 `2026-11-29`。它是告警，不是硬上限。低流量可能接近
免費，但 Cloud Run、Scheduler、Firestore、Secret Manager、Artifact Registry、
日誌或流量都可能產生費用；正式環境不得假設免費。

延長測試、增加帳號、改 Calendar 白名單或接正式資料，全部視為新核准。

### 歷史延期套用程序

1. 不可重跑 `seed-cal-pilot.mjs`，避免重設來源、游標或合成資料。
2. 以 `cal-pilot-extend.ps1` 核對精確 commit、API／Worker revision 與 digest、
   Hosting version、Scheduler、六個 Secret 的單一 enabled version、舊期限與精確
   兩本 enabled source ID 與 source generation；Secret version manifest 只能放版本號，不能放值。只有
   `-ConfirmApply` 才執行 Firestore transaction。
3. 該 transaction 只更新 `expiresAt` 並同時新增匿名
   `calendar_pilot_expiry_extended` audit；source generation 不變。
4. Terraform plan 必須只有既有 budget 的名稱與 custom period 更新，且為
   `0 added, 1 changed, 0 destroyed`；任何其他差異都停止。
5. Hosting 文案 release 只允許移除「30 天」字樣。發布前後都重新比對 81 個既有
   檔案，除 hashed client／對應 HTML manifest 外不得有功能差異。

### 歷史 Hosting metadata-only 續期程序

- Preview channel 一次最多延長 30 天。只在剩餘七天內執行
  `cal-pilot-renew-hosting.ps1`；下一期限固定為
  `min(now + 30 days, 2026-11-28T04:51:37Z)`（staging 歷史上限；腳本現值為舊的 2026-12-31）。
- 續期前後必須是同一 Hosting version；腳本只 PATCH `expireTime`，不得建立
  release、重建網站或改 Identity authorized domain。
- 若續期失敗或過期，不改 live channel；讓 preview fail closed，依緊急停止流程
  關閉 Scheduler 與 inbound／outbound，再由具名核准決定是否恢復。

### 後續受控版本更新

1. 先用 `cal-pilot-extend.ps1` 與 reviewed Terraform plan 完成期限／budget；不重跑 seed。
2. `cal-pilot-update.ps1` 預設只做 read-only preflight；只有 exact clean main SHA、新與舊
   immutable image digest、舊 revision／Hosting version、六個 Secret version manifest、
   source generation、legacy 筆數與隔離 sandbox writer key 所屬身分全數相符，並顯式加入
   `-ConfirmApply` 才會修改線上。
3. 腳本固定 pause Scheduler → disable 雙開關 → Firestore index ready → 0% revision
   authenticated smoke → traffic switch → legacy transaction／full resync／verify → Hosting
   → Secret／revision 復驗 → resume Scheduler。
   0% smoke 與一次性 full resync 使用目前已登入、具部署權限的操作員 identity token，
   不臨時新增 Calendar writer 的 Cloud Run IAM；正常 Worker 服務仍只保留既有
   Scheduler invoker。前後 baseline 的 image 必須從實際承接 100% 流量的 revision
   讀回，不得把尚未切流量的 service template 誤判為 active image。
4. 中途任一錯誤都保持 Scheduler paused 與雙開關 disabled，不自動刪除資料；
   使用部署前記錄的三個精確版本執行回滾。
5. 若失敗發生在 safe-stop 之後且尚未需要回切，修正後只能以
   `-ResumeSafeStoppedAttempt` 繼續。該 gate 要求 Scheduler 必須已是 `PAUSED`、
   inbound／outbound 必須同時為 `false`，而且舊 revision／Hosting／Secret／
   generation／legacy 筆數仍完全相同；不可用這個參數繞過一般首次部署的
   enabled-state 檢查。
6. 若 Run 流量切換、legacy transaction、完整同步驗證與 Hosting release 都已完成，
   但最後的輸出解析或復驗失敗，禁止重跑 legacy migration。改用
   `cal-pilot-finalize-update.ps1`：它只接受精確的新 revision／digest／Hosting
   version／expireTime、六個 Secret 版本、零 legacy、29 筆已驗證重生候選、空 outbox、
   Scheduler `PAUSED`、雙開關 disabled 與 Scheduler-only Worker IAM。預設仍只讀，只有
   `-ConfirmApply` 才會重新啟用雙開關與五分鐘 Scheduler；任一錯誤再次安全停止。
