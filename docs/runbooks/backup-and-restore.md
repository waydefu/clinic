# 備份與還原 runbook（含 RTO/RPO）

**建立日期：** 2026-07-24

**狀態：** cloud backup／PITR **尚未演練**。2026-07-26 已完成
[Emulator 邏輯還原與事故技術演練](../reviews/2026-07-26-local-operations-rehearsal.md)，
V1～V5 與 Calendar companion V6 通過；它不驗證真實備份、IAM、RTO／RPO 或流量
切換。D-010 target 已核准；工程 C0 與 C1～C6 synthetic slices 已在
`beauessence-clinic-stg-c1a01` 完成，machine Canon 記錄 C1～C6
`deploymentAuthorities=granted`。這些證據不等於 production backup／PITR、
IAM、RTO／RPO 或流量切換證據。只有 production 取得相應的 exact-SHA
authority、apply approval 並實際建立資源後，才可照本 runbook
做真實還原——
**沒有演練過的備份不能算備份**。

操作動詞必須分開，避免把 inspect 當 apply：

| 動詞 | 本 runbook 允許的意思 | Stage E |
| --- | --- | --- |
| **inspect** | `pnpm inspect:internal-test-backup`；讀快照檔判定排程、PITR 與最近一份 `READY` 備份。零 mutation | 允許 |
| **plan** | SHA-gated Terraform plan。零 apply | 允許讀 source |
| **apply** | 建立／變更 backup schedule | **禁止**（Stage F exact SHA） |
| **restore** | 還原到**新** database | **禁止**直到 Stage F 演練 packet |
| **rollback** | 不切換應用連線；保留事故庫 | 文件已寫 |

Stage F 要能驗：backup exists、restore procedure works、restored bookings
readable、pending outbox resumes safely。本輪不 apply。

## 1. 保護對象

| 對象 | 機制 | 遺失的後果 |
| --- | --- | --- |
| Firestore（預約、患者、排班、個案、薪資） | 每日排程備份 ＋ PITR | 診所無法營運 |
| 稽核事件 | 隨 Firestore 備份，append-only | 失去「誰做了什麼」的證據 |
| Secret Manager | 版本保留 | 服務無法連外部系統 |
| Terraform state | GCS bucket 版本控管 | 基礎設施無法安全變更 |
| Hosting 產物 | Hosting 版本保留 | 可由 repository 重建，影響最小 |
| Google 日曆 | **不備份** | 日曆是投影，可由 Firestore 重建（見 §6） |

最後一列是刻意的設計：日曆不是真相來源，備份它沒有意義，重建它才有意義。

## 2. RTO / RPO 目標

**D-010 target 已於 2026-07-28 核准：RPO 1 小時／RTO 4 小時，適用 database、
whole-project 與 regional failure。** 目前仍沒有 cloud 演練證明可達成；本節中
標示「未證明／未達」的列是 Stage 2 必須關閉的 architecture gap，不能因 target
已核准就宣稱備援存在。

| 情境 | RPO（可接受的資料遺失） | RTO（可接受的中斷） | 依據 |
| --- | --- | --- | --- |
| 誤刪單筆／少量資料 | **≤ 1 小時 target；不得寫 0** | **≤ 4 小時 target** | PITR 以分鐘粒度選 recovery point，但「有分鐘粒度」不等於零資料遺失；須記錄事故前最後可驗證資料時間與實際 RPO/RTO |
| 整個 database 損壞 | 1 小時 | 4 小時 | PITR 視窗內還原 |
| 整個 project 不可用 | **1 小時 target，目前設計未證明** | **4 小時 target，目前設計未證明** | 每日備份不足以單獨達標；須補跨 project 復原設計與演練 |
| 區域性故障 | **1 小時 target，目前單區設計未達** | **4 小時 target，目前未定義路徑** | 目前是單區設計，見 §7 |

**營運上的替代方案必須同時存在。** 系統中斷 4 小時，診所不能停擺——櫃台要能用
紙本記錄當天預約，事後補登。這條「降級運作」程序屬營運端，應與本 runbook 一起
演練；技術上再快的還原，也快不過「先讓診所能看診」。

## 3. 備份設定

| 項目 | 值 |
| --- | --- |
| 每日備份排程 | 每日一次；Firestore 會在每天不同時間執行，**不能指定固定 04:00**。須監控每日 backup 是否完成，而不是檢查一個不存在的固定執行時間 |
| 備份保留 | 30 天 |
| 每週備份排程 | 每週日一次，保留 14 週；原始碼有宣告（`infra/terraform/c5-firestore/main.tf`），是否已在雲端生效請用表下的檢查指令確認 |
| PITR | 開啟，保留 7 天 |
| 備份位置 | 與 database 同區（跨境屬 D-001～D-003） |
| 刪除保護 | database 開啟 |

檢查指令（只列出排程與已經存在的備份，不做任何變更）：

```bash
gcloud firestore backups schedules list --database='(default)' --project=<isolated C1 project id> --format=json
gcloud firestore backups list --location=asia-east1 --project=<isolated C1 project id> --format=json
```

`pnpm inspect:internal-test-backup` 除了資料庫設定與每日排程，也要求真的有備份。快照檔的 `backups`
放第二個指令的輸出；沒放就不通過。裡面要有這個專案 `(default)` 資料庫、狀態 `READY`、備份時間
（`snapshotTime`）在 48 小時內的備份。48 小時的由來：備份每日一次、每天時間不同，相鄰兩份最多可能
差將近兩天，再久就是漏了一天。每週排程要在上面的輸出裡自己確認。

指令與欄位依官方文件（2026-12-23 查）：
[gcloud firestore backups list](https://docs.cloud.google.com/sdk/gcloud/reference/firestore/backups/list)、
[Backup 資源](https://firebase.google.com/docs/firestore/reference/rest/v1/projects.locations.backups)。

官方限制與 Terraform schedule shape 見
[Firestore backups](https://cloud.google.com/firestore/docs/backups#create_and_manage_backup_schedules)。

保留期限的最終值受**資料保存政策**（D-001～D-003）約束：備份保留超過政策規定的
保存期限，等於用備份繞過了保存期限。這一點在 §5 另外處理。

## 4. 還原程序

### 4.1 判斷（先做這一步，不要跳過）

1. **確認這真的是資料事故**，而不是查詢錯誤或權限問題。還原是重動作，做錯的
   代價比多花十分鐘確認更高。
2. 決定還原範圍：單筆／集合／整個 database。
3. 指定一位**決策者**（見[事故應變 runbook](incident-response.md)）。還原期間
   的每一個「要不要繼續」由這個人回答。

### 4.2 止血

**先停止寫入，再還原。** 邊還原邊寫入，得到的是一份誰也說不清的資料。

```text
MAINTENANCE_WRITE_QUIESCENCE = RUNTIME_PROOF_REQUIRED
```

`ControlledMaintenanceGate` 已取代 AppModule 的 `StaticMaintenanceGate(false)`；
沒有接 reader 的預設是 unknown／503。共用到期控制與 API／worker 的來源准入、
callback 計數只證明可測邊界，不是已部署的全域維護旗標。合成 HTTP 測試中的
`SERVICE_UNAVAILABLE`、前端維護畫面或 IP-001 gate 關閉，都不能當作所有寫入已停止的證據。
預約頁暫停（`platform_controls/maintenance`）也不是停寫：已登入的員工仍可讀名單（會更新登入的
`lastSeenAt`）與登出（寫 `revokedAt` 並撤銷該帳號的登入）。

只在另行核准的 exact-SHA isolated 操作包內，確認已部署的共用控制、所有
相關 API instance／寫入路徑與 worker 的停寫／排空證據，再繼續 §4.3。
必須暫停 worker 排程，並確認已執行的工作不再寫入或投影舊狀態；單純停止
新觸發不等於排空。若旗標未接線、控制不可操作或證據不足，狀態是
**BLOCKED**：不得跳過停寫前置，也不得開始 restore、切換連線或宣稱已止血。
本 source／單元測試不提供這份 runtime 證據，亦不授予任何 cloud 操作權限。

既有 `MaintenanceControlPort`／`setMaintenanceControl` 保留布林來源相容，不是新到期
快照的 operational write API，也不能重新開啟預設 gate。
[共用停寫來源候選](../plans/2026-11-02-sol-maintenance-source-control.md) 的 reader 尚未接實際 store；
單一 process 的 callback 計數、API hooks 與合成排空測試不是分散式鎖、取消證明或全域零寫入。
store 權限、並行寫入控制、所有 writer／instance 的接線與外部效果排空仍須另核；
控制讀回成功或 callback 數歸零都不得解鎖 §4.3。

### 4.3 還原

**一律還原到新的 database，不要覆蓋現有的。** 覆蓋會把「事故現場」也一起銷毀，
而事故現場是事後檢討與（若涉及個資）通報判斷的依據。

1. 由備份或 PITR 時間點建立**新的 database**（例如 `restore-<日期時間>`）。
2. 在新 database 上驗證（見 4.4）。
3. 驗證通過後才切換應用連線；不通過就換一個還原時間點重來。
4. 原 database 保留至少 7 天，供調查使用。

切換連線的做法在下一節。

#### 4.3.1 切換連線（改設定，不改程式）

> **未演練。** 下面的步驟只有程式測試與設定檔測試，沒有對真的還原出來的 database
> 做過。要花多久、能不能在 4 小時 RTO 內完成，都還沒有證據。第一次演練要把每一步的
> 開始與結束時間記進 §7 的紀錄。

API、outbox worker 與日曆同步 worker 都從 `FIRESTORE_DATABASE_ID` 決定開哪一個
database：沒設或空字串就是 `(default)`；格式不對就不啟動，不會默默改用
`(default)`。雲端上由 `infra/terraform/c1-internal-test-run` 的 `firestore_database_id`
一次給三個服務，不能只給其中一個。

**切換前，新 database 要先備妥：**

| 項目 | 會不會跟著還原 | 要做的事 |
| --- | --- | --- |
| 三個服務現在的映像 | 不適用 | 要認得 `FIRESTORE_DATABASE_ID`：啟動時有寫 `firestore_database_opened`（步驟 6 的查法）。沒有這一行就是映像太舊，設定會被默默忽略；先更新映像再切 |
| 索引 | 會 | 確認都是可用狀態，並和 `firestore.indexes.json` 相符；少了就先部署到這個 database |
| 安全規則 | 不會；沒部署前瀏覽器端一律拒絕 | 把 `firestore.rules` 部署到這個 database。`firebase.json` 現在沒有指定 database，只會部署到 `(default)`；要指定別的 database，做法見官方文件 |
| 自動刪除（TTL） | 不會 | 照 `infra/terraform/c5-firestore/main.tf` 裡列的全部重建，否則到期資料不會自動清除 |
| 刪除保護、PITR、備份排程 | 官方文件沒寫會跟著來 | 逐項查；沒有就補。`c5-firestore` 只管 `(default)`，不會替新的補 |
| 維護控制 `platform_controls/maintenance` | 會，但內容是**備份當時**的狀態 | 切換前先在新 database 寫成停寫；備份當時若是開放又還沒到期，一切過去就會開始收單 |

**切換步驟（指令由取得授權的人執行）：**

1. **先停寫。** 照 §4.2 停住寫入、暫停三個排程（outbox、日曆同步、每晚日曆檢查），
   並等執行中的工作結束。§4.2 是 BLOCKED 就不能往下。排程不管用什麼方式暫停，都要在
   私有設定檔把 `worker_schedule_paused`、`calendar_sync_schedule_paused`、
   `calendar_invariants_schedule_paused` 設成 `true`：排程的開關由設定檔決定，漏了的話，
   步驟 3 的計畫會多出「把排程打開」的變更，照著套用就提早恢復。
2. 確認上表每一項，且 §4.4 的 V1～V3 已通過。
3. 在私有設定檔把 `firestore_database_id` 設成新 database 的名稱，除了步驟 1 的三個
   排程，其他值不動，產生計畫。計畫只能有三個服務（沒開日曆同步就是兩個）各多一個
   `FIRESTORE_DATABASE_ID`，而且值相同，最多再加上三個排程改成暫停；有別的變更就停手。
   用開窗檢查確認（員工驗證碼已開窗的，再加上
   [staff-step-up.md](staff-step-up.md) 的 `--expect-step-up`）：

   ```bash
   node scripts/c1-window-plan-check.mjs <計畫.json> \
     --expect-database <新 database 的名稱>
   ```

   開窗檢查不會提醒兩件事，要自己看：

   - 映像與其他環境變數有沒有跟著變：看 `terraform show <計畫檔>`。
   - 排程本來就沒有暫停、計畫又沒有要改它：看 `terraform show -json <計畫檔>` 裡三個排程的 `paused`。

4. 套用。三個服務要在同一次套用裡一起換，不要分兩次。
5. **重新部署 Hosting。** `/v1/**` 固定指向 Hosting 部署當下的 API 版本；不重新
   部署，客人與員工的操作仍會進舊版本，也就是寫進舊 database。
6. **確認兩邊是同一個。** API 與 worker 啟動時各寫一行紀錄：

   ```json
   {"severity":"INFO","service":"api","event":"firestore_database_opened","databaseId":"restore-…"}
   ```

   對 `event="firestore_database_opened"` 查三個服務**現在接流量的版本**，每一行的
   `databaseId` 都要是新 database。服務沒有流量時不會啟動，看不到紀錄就先呼叫一次
   再查；看不到不等於已經切過去。還要確認 Hosting 指向的 API 版本就是這一版。
7. **驗證與復原，順序不能換**（新 database 還在停寫，V5 建不了預約）：
   1. 做 §4.4 的 V4，不需要開放寫入。
   2. 做 §4.5 第 1 項：清掉跟著備份回來的舊登入與驗證狀態。沒清完不得開放。
   3. 開放新 database 的寫入，到期時間設短，只夠做完 V5、V6。開放要另外核准；這段時間
      客人的預約也會進來。
   4. 做 V5、V6。outbox 排程還暫停著，V5 的預約不會自己寫進日曆：做 V6 之前先手動執行
      一次 outbox，這一步也要列進核准的操作包。沒過就立刻改回停寫。
   5. 都過了，照 §4.5 其餘各項正式恢復。

**切換以後不可以退到切換前的版本。** 資料庫的設定跟著每一次部署的版本走，切換前部署的
Cloud Run 版本（映像相同也一樣）開的是舊 database，Hosting 的上一版也指向它。
[stage-e-operational.md](stage-e-operational.md) 的一般退版在這裡不適用：要退就照下面的
「切回來」；只是程式有問題，就用舊映像加上現在的設定部署成新的版本，那個映像也要認得
`FIRESTORE_DATABASE_ID`。舊 database 一直維持停寫，誤退時寫入會被擋下，不會兩邊各寫各的。

**之後每一次套用都要帶著 `firestore_database_id`。** 私有設定檔漏了它，下一次套用
就會把三個服務切回 `(default)`。產生計畫後先看有沒有 `FIRESTORE_DATABASE_ID` 的變更；開窗檢查沒帶
`--expect-database` 時，會擋下這種變更。

**在自己電腦上跑的腳本不會跟著切。** 它們讀的是當下終端機的環境變數，所以切換後要
先設定 `FIRESTORE_DATABASE_ID` 再執行。腳本會先印出 `Firestore database: <名稱>`，
不是新 database 就中斷。

**文件裡寫死 `(default)` 的指令也不會跟著切。** 切換後照抄，看到或改到的是舊 database。
執行前把 `databases/(default)` 或 `--database='(default)'` 換成新名稱：

- 本文件 §3 的備份排程檢查；
- [日曆設定續期](c1-calendar-config-renewal.md)的設定讀回與續期稽核；
- [C1 部署批次](../plans/2026-10-01-c1-batch-deployment-packet.md)開關維護控制的兩個
  指令。關錯邊的話，舊的關了、新的還在收單。

**備份檢查：** `pnpm inspect:internal-test-backup` 目前只認 `(default)`，切換後不能用它
證明新 database 有備份，要直接看 §3 兩個指令的輸出（第一個先換成新名稱）。
`scripts/internal-test-migration-inspect.mjs` 也只認 `(default)`。
worker 的「備份失敗」告警會跟著改看新 database。新 database 還沒有第一份 `READY` 備份就切過去，
會一直告警到有為止；這段時間照
[stage-e-operational.md](stage-e-operational.md)「Backup restore」處理，不要因此關掉告警。

**切回來：** 一樣先停寫，把 `firestore_database_id` 改回空字串，再從步驟 3 走一次
（步驟 6 的 `databaseId` 要是 `(default)`）。切換期間寫進新 database 的預約**不會**
自動回到 `(default)`；切回去之前先決定這段資料由誰、怎麼補登。步驟 3 的計畫這時是三個服務各少一個
`FIRESTORE_DATABASE_ID`，開窗檢查改用：

```bash
node scripts/c1-window-plan-check.mjs <計畫.json> \
  --expect-database default
```

官方文件（2026-12-27 查）：
[使用多個 database](https://firebase.google.com/docs/firestore/manage-databases)、
[備份包含什麼](https://docs.cloud.google.com/firestore/docs/backups)、
[規則與索引依 database 部署](https://firebase.google.com/docs/cli)。
Admin SDK 指定 database 的 `getFirestore(app, databaseId)` 在
[官方參考](https://firebase.google.com/docs/reference/admin/node/firebase-admin.firestore)
仍標示為 beta、寫明不建議用在正式環境；上線前要由負責人決定是否接受。

### 4.4 驗證（缺一不可）

| # | 檢查 | 通過條件 |
| --- | --- | --- |
| V1 | 資料筆數 | 預約、患者、排班的筆數與事故前的監控數字相符 |
| V2 | 抽樣比對 | 隨機抽 10 筆預約，欄位與稽核紀錄一致 |
| V3 | 稽核連續性 | 稽核事件在還原時間點前是連續的，沒有缺口 |
| V4 | 冪等鍵 | outbox 與冪等記錄同步還原，不會重放已完成的動作 |
| V5 | 應用可用 | 建立並完成一筆合成預約；另建立並取消一筆，全程成功。要先做 §4.5 第 1 項才能開放寫入 |
| V6 | 日曆一致 | 執行一次對帳，漂移數在預期範圍內 |

#### 4.4.1 隔離 clone 唯讀驗證器（只涵蓋 V1～V3）

`scripts/recovery-clone-verify.mjs`（CP-06-S，PR #212）對一個**新建、具名**的
clone database 做唯讀的 V1～V3：六個 collection 的筆數、manifest 列出的 10 筆
合成預約的指定欄位、manifest 列出的 audit 收據清單。它不呼叫任何寫入方法。

**V4～V6 不在這支腳本內，留給 CP-06-E。** V4（outbox／冪等不重播）、V5（在
named database 建立並完成、另建立並取消一筆合成預約）、V6（專屬 recovery
Calendar 的一次對帳）需要另行核准的 restore、隔離 runner 與專屬 recovery
Calendar（見 [CP-06 執行包](../plans/2026-09-22-current-project-execution-packets.md)）。
驗證器 V1～V3 PASS 不是 restore 成功，也不是 RTO／RPO 證據；它不能取代 CP-06-E。

指令（只在 CP-06-E 的核准時窗內，對核准的 clone 執行；`<…>` 由操作者在受控
terminal 填入）：

```bash
node scripts/recovery-clone-verify.mjs \
  --project <isolated C1 project id> \
  --database <approved new clone database id> \
  --manifest <PRIVATE_MANIFEST_PATH>
```

- `--project` 必須是 `beauessence-clinic-stg-` 加 1～7 碼的隔離 C1 專案；
  `beauessence-clinic-staging` 與 `(default)` database 一律拒絕，且在讀取 manifest、
  連線之前就拒絕。
- 報告以 JSON 輸出到 stdout；`overall` 不是 `PASS` 時結束碼為 1。
- **用唯讀身分執行。** 驗證器只做讀取，所以只授予該 clone 所在專案的
  `roles/datastore.viewer` 即可；需要寫入權限才能跑就代表出錯，應停止而不是補權限。
  不要用 owner／editor 或能寫 `(default)` 的身分。用 Application Default Credentials，
  不要把 service account key 檔放進 repository 或貼進命令。此 viewer 權限足夠與否
  尚未對真實 clone 驗證過（目前只有 fake db 單元測試與 named-database emulator
  整合測試）；CP-06-E 首次執行時一併確認。
- **manifest 的來源驗證器不負責。** 它只檢查 manifest 的形狀，不知道 manifest
  從哪裡來、是否完整：V2 只比對 manifest 列出的欄位，V3 只比對列出的 audit 收據。
  所以操作者必須在**事故 cutoff 之前**，用核准的程序從來源 database 產生這份
  合成 manifest（預期筆數、恰好 10 筆預約及欄位值、audit 收據清單），保存在
  私有證據目錄（不進 repository），並當場記下 `sha256sum <manifest 檔>`。
- 報告含 `generatedAt`（UTC）與 `manifestSha256`（manifest **檔案位元組**的
  SHA-256，可用 `sha256sum` 重現）。把報告和操作者先前記下的雜湊對照：不一致就
  表示驗的不是原本那份 manifest，這次結果作廢。報告不含 project、database 名稱，
  也不含資料庫裡的任何值，只含筆數、符合數與不一致的欄位名稱。

### 4.5 復原後

1. 解除維護**之前**，先清掉跟著備份回來的舊登入與驗證狀態：撤銷全部 session、
   讓全部驗證記號失效、重套還原點之後的驗證器重設紀錄（見
   [員工驗證碼 runbook](staff-step-up.md)）。做法要在核准的操作包內寫明。
2. 只有上一步、停寫、還原驗證與解禁授權均已確認後，才解除實際生效且經驗證的維護
   控制，恢復 worker 排程；不要以修改本機 static gate 或切換 UI 代替驗證。唯一的例外
   是切換 database 時，§4.3.1 步驟 7.3 為了做 V5、V6 的短時間開放：那一次另外核准，沒過
   就改回停寫，也不算正式恢復。
3. 執行一次完整對帳，把日曆拉回與 Firestore 一致（見
   [worker 執行與對帳計畫](../architecture/worker-runtime-and-reconciliation-plan-2026-07-24.md)）。
4. 清點**還原時間點之後遺失的操作**，交給櫃台以紙本紀錄補登。
5. 若涉及個資，走[事故應變 runbook](incident-response.md) 的隱私路徑。
6. 寫事後檢討。

## 5. 備份與「刪除權」的衝突

患者要求刪除資料時，備份裡仍然有他的資料。這不是疏漏，是備份的本質。處理方式：

- 從**線上資料**刪除，並記錄刪除稽核事件；
- 備份中的副本隨保留期限自然過期，期間**不得**用於還原個別資料；
- 若必須從備份還原，還原後要**重新套用**期間所有的刪除請求——因此刪除請求本身
  必須保留一份「已刪除的識別清單」（只留必要的識別欄位與時間）。

這份例外處理必須寫進隱私政策，由法務確認（D-001～D-003）。工程端不能自行決定
「備份可以留多久」。

## 6. 日曆的重建，而不是還原

日曆事件由 Firestore 的預約狀態投影而來，事件 ID 由預約決定（base32hex，
`packages/domain/src/calendar-event-id.ts`）。因此日曆的修復方式是**重跑投影**，
不是還原日曆：

1. Firestore 還原完成並驗證後，
2. 執行完整對帳，讓缺少的事件被重建、殘留的事件被取消，
3. 孤兒事件（診所人員自己建立的行程）**不會**被動到。

## 7. 演練要求

**每季一次**，並在下列時機額外執行：

- 後續 C5/C6 Firestore／runtime slice 各自取得獨立 deployment authority 與
  apply approval，並首次實際建立含 Firestore 的 cloud staging 之後；C1
  isolated-foundation authority 本身不觸發此演練；
- 正式上線前（列入證據包，Stage 6）；
- 任何改動備份設定、資料模型或 PITR 視窗之後。

符合季度／上線 gate 的演練必須是**真的從 cloud backup／PITR 還原**，不是「確認
備份檔存在」，也不是 Emulator logical copy。通過條件是 §4.4 的 V1～V6 全部
通過，且**實際耗時記錄下來並與 §2 的 RTO 比較**。演練耗時超過 RTO，就代表 RTO
是假的，要嘛改設計、要嘛改目標。

紀錄放在 `docs/reviews/`，檔名 `restore-drill-<YYYY-MM-DD>.md`，至少包含：

```markdown
| 項目 | 值 |
| --- | --- |
| 日期 | |
| 環境 | staging / production |
| 情境 | 誤刪單筆 / database 損壞 / project 不可用 |
| 還原來源 | 每日備份（日期）/ PITR（時間點） |
| 開始～可用耗時 | ____ 分鐘（目標 RTO ____） |
| 資料遺失範圍 | ____（目標 RPO ____） |
| V1～V6 | 各項通過／失敗 |
| 發現的問題 | |
```

新增紀錄後同時登進[歷史紀錄索引](../HISTORY.md)的「Review record」。

## 8. 尚未涵蓋

- **跨區災難復原**：目前是單區設計；§2 的 RPO 1 小時／RTO 4 小時是核准 target，
  不是現有能力。工程選案（A 基線 + B 同區 secondary project）見
  [C0 engineering recommendations](../architecture/c0-engineering-recommendations.md)；
  演練前不得宣稱 RPO／RTO 已達成。真實資料進 `asia-east1` 前仍須 D-001～D-003。
- **備份加密金鑰的自管（CMEK）**：預設用平台管理的金鑰。改用自管金鑰會讓金鑰
  遺失等同資料遺失，需要先有金鑰管理程序。
- **匯出到本地／NAS**：企業規劃書提過 NAS adapter，但把患者資料匯出到診所內部
  儲存會新增一個完整的資料落點，必須先過隱私評估（D-001～D-003）。

## 相關文件

- [事故應變 runbook](incident-response.md) — 分級、角色與通報
- [基礎設施與維運計畫](../architecture/infrastructure-and-operations-plan-2026-07-24.md) — 備份設定與環境隔離
- [worker 執行與對帳計畫](../architecture/worker-runtime-and-reconciliation-plan-2026-07-24.md) — 還原後的日曆重建
- [台灣隱私法規基線](../security/taiwan-privacy-legal-baseline.md) — 保存、刪除與通報義務
