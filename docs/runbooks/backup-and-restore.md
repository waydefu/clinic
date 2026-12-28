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
| Google 日曆 | **不備份** | 日曆是投影，內容都來自 Firestore；還原後要人工對齊（見 §6） |

最後一列是刻意的設計：日曆不是真相來源，備份它沒有意義。但在有重建工具之前，還原後要照 §6 逐筆處理。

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
紙本記錄當天預約，事後補登（要寫哪些欄位、怎麼補登，見[櫃台操作說明](front-desk-guide.md#系統整個不能用時先記在紙上)）。
這條「降級運作」程序屬營運端，應與本 runbook 一起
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

### 確認備份還在（只讀，不做任何變更）

在倉庫根目錄做。輸出放在倉庫外的私有資料夾，不要 commit。（未演練）

1. 印出三個查詢指令：

   ```bash
   corepack pnpm inspect:internal-test-backup -- commands <C1 專案編號>
   ```

   **算過：** 印出三行 `gcloud firestore …`，依序是資料庫、備份排程、備份清單。印
   `internal-test backup inspect requires an isolated …` 就是漏打專案編號，或打的不是隔離的 C1 專案。

2. 一行一行貼上執行，每一行後面加上輸出檔：第一行 `> <私有資料夾>/databases.json`、第二行
   `> <私有資料夾>/schedules.json`、第三行 `> <私有資料夾>/backups.json`。

   **算過：** 三個指令都沒有錯誤訊息。出現 `PERMISSION_DENIED` 就先補讀取權限，不要往下。

3. 把三個檔合成一個：

   ```bash
   FOLDER=<私有資料夾> PROJECT=<C1 專案編號> node -e '
   const { readFileSync, writeFileSync } = require("node:fs");
   const { FOLDER, PROJECT } = process.env;
   const read = (name) => JSON.parse(readFileSync(`${FOLDER}/${name}.json`, "utf8"));
   writeFileSync(`${FOLDER}/snapshot.json`, JSON.stringify({
     projectId: PROJECT,
     databases: read("databases"),
     backupSchedules: read("schedules"),
     backups: read("backups")
   }));'
   ```

   **算過：** 沒有錯誤訊息，資料夾裡多了 `snapshot.json`。

4. 檢查：

   ```bash
   corepack pnpm inspect:internal-test-backup -- inspect <私有資料夾>/snapshot.json
   ```

   **算過：** `result.ok` 是 `true`。是 `false` 就看 `issues`：

   - `found no READY backup` 或 `older than 48 hours`：現在沒有可用的新備份，照
     [stage-e-operational.md](stage-e-operational.md)「Backup restore」處理。
   - `requires PITR`、`delete protection`、`daily schedule`：設定不見了，請負責人補回來。
   - `found no (default) database`：多半是第 2 步的檔放錯或專案打錯，重做一次。

檢查要求這個專案 `(default)` 資料庫有狀態 `READY`、備份時間（`snapshotTime`）在 48 小時內的備份。
48 小時的由來：備份每日一次、每天時間不同，相鄰兩份最多可能差將近兩天，再久就是漏了一天。每週排程
不在檢查內，要自己看 `schedules.json` 裡有沒有 `weeklyRecurrence`。

指令與欄位依官方文件（2026-12-28 查）：
[databases list](https://docs.cloud.google.com/sdk/gcloud/reference/firestore/databases/list)、
[backups schedules list](https://docs.cloud.google.com/sdk/gcloud/reference/firestore/backups/schedules/list)、
[backups list](https://docs.cloud.google.com/sdk/gcloud/reference/firestore/backups/list)、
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

停止寫入靠資料庫裡的一份文件 `platform_controls/maintenance`。API 與兩支背景程式（outbox worker、
日曆同步 worker）啟動時都接上它，每次要做事之前重讀一次；不是明確開放就不做。舊的
`StaticMaintenanceGate` 只留給測試相容，不能拿來操作。

#### 停止寫入的步驟

> **未演練。** 由負責人在核准的窗口執行；本文件不授權執行。`<…>` 自己填，不要寫進倉庫。

**準備**（在核准的 commit、倉庫根目錄，同一個終端機做到底）：

```bash
gcloud auth application-default login
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @beauessence/contracts --filter @beauessence/domain run build
export GOOGLE_CLOUD_PROJECT=<C1 專案編號>
unset FIRESTORE_DATABASE_ID
```

最後一行表示操作 `(default)`。以前已經切換過資料庫的，改成 `export FIRESTORE_DATABASE_ID=<現在用的資料庫>`。

1. **先看現在的狀態**（只讀）：

   ```bash
   node scripts/maintenance-control.mjs status
   ```

   **算過：** 印出一行 JSON，`database` 是現在用的資料庫。`state` 有三種：`open` 開放中、`paused` 已暫停、
   `blocked` 文件不見、過期或格式不對（這時連員工讀名單都會被擋）。

2. **暫停預約頁。** 先試跑，看清楚會寫什麼，再加 `--apply`：

   ```bash
   node scripts/maintenance-control.mjs close
   node scripts/maintenance-control.mjs close --apply
   ```

   **算過：** 第二個指令的 `state` 是 `paused`，而且 `verified` 是 `true`。`verified` 是 `false` 或只有錯誤訊息，
   就跑一次 `status` 看現在是什麼，再重做；一直不行就是 **BLOCKED**。

3. **暫停三支排程。** 先照 [stage-e-operational.md](stage-e-operational.md#刻意停掉排程之前) 建好告警的 snooze：

   ```bash
   gcloud scheduler jobs pause internal-test-outbox-drain --location=asia-east1 --project=<C1 專案編號>
   gcloud scheduler jobs pause internal-test-calendar-sync --location=asia-east1 --project=<C1 專案編號>
   gcloud scheduler jobs pause internal-test-calendar-invariants --location=asia-east1 --project=<C1 專案編號>
   gcloud scheduler jobs list --location=asia-east1 --project=<C1 專案編號> --format='table(name,state)'
   ```

   **算過：** 清單裡這三支都是 `PAUSED`。本來就暫停的，`pause` 會回錯誤，以清單為準。沒有啟用日曆同步的環境，
   清單裡不會有 `internal-test-calendar-sync`，不用管它。

4. **等 5 分鐘。** API 一個請求最久 60 秒，兩支背景程式一次最久 240 秒
   （`infra/terraform/c1-internal-test-run/main.tf` 的 `timeout`）。

5. **看還有沒有進行中的工作：** 再跑一次第 1 步的 `status`，看 `activity`：
   `outboxSending` 是還在送日曆的工作數，`calendarSyncHeld` 是日曆同步有沒有人占著。

**怎樣算停好**（負責人 2026-12-28 同意，登記編號 `OWNER-ANSWERS-2026-12-28`）**：** 預約頁暫停、三支排程暫停，等 5 分鐘，
確認沒有還在送的。也就是下面全部成立，才可以往 §4.3 走。

- `state` 是 `paused`；
- 三支排程都是 `PAUSED`；
- 上面兩件事都做完之後，已經等了 5 分鐘；
- `outboxSending` 是 `0`，而且 `calendarSyncHeld` 是 `false`。

不成立時：

- `outboxSending` 不是 0：再等 5 分鐘重看。
- `calendarSyncHeld` 一直是 `true`：排程暫停時它不會自己解開，照
  [日曆同步失敗](calendar-sync-failure.md)「CAL-PILOT worker lease 與 `/health` 告警」交人工處理。
- 做不到、看不到，或不確定：狀態就是 **BLOCKED**。不可以開始還原、切換，也不能說已經止血。

**這樣還是有少量寫入，屬正常：** 暫停期間，已登入的員工仍可讀名單（會更新登入的 `lastSeenAt`）與登出（寫
`revokedAt` 並撤銷該帳號的登入）。這些不動預約、客人與日曆。前端維護畫面、`SERVICE_UNAVAILABLE` 或 IP-001 gate
關閉，都不能代替上面的條件。

**恢復寫入：** 不是現在做，時機見 §4.3.1 步驟 7 與 §4.5。指令是（時間寫 UTC，最長 90 天，到了會自動關）：

```bash
node scripts/maintenance-control.mjs open --until <例如 2030-01-02T04:00:00Z>
node scripts/maintenance-control.mjs open --until <同一個時間> --apply
gcloud scheduler jobs resume <排程名稱> --location=asia-east1 --project=<C1 專案編號>
```

**算過：** `state` 是 `open`、`verified` 是 `true`；`gcloud scheduler jobs list` 看到那支排程是 `ENABLED`。

**到期之前要續：** 到期就自動停寫，客人約不進來。續的做法是用新的時間再跑一次上面兩個 `open`，不用先關。

- 短暫開放（§4.3.1 步驟 7.4）：到期前 10 分鐘還沒做完，由操作的工程師問過決策者再續。決策者不同意就讓它到期，
  沒做完的等下次開放接著做。
- 正式開放：到期前 14 天和 3 天各提醒一次。自動提醒做好之前，開放當天由決策者指定一位維護者，把這兩天記在行事曆上。
  14 天那一次就由他向負責人取得核准後再續；3 天那一次確認已經續好。

**正式恢復之後，把私有設定檔改回來：** `worker_schedule_paused`、`calendar_sync_schedule_paused`、
`calendar_invariants_schedule_paused` 三個都改回 `false`（出事前本來就暫停的那一支維持 `true`）。沒改的話，下一次套用
Terraform 會把排程又停掉。這三個值預設都是 `true`，整行刪掉也一樣會停。

官方文件（2026-12-28 查）：
[scheduler jobs pause](https://docs.cloud.google.com/sdk/gcloud/reference/scheduler/jobs/pause)、
[resume](https://docs.cloud.google.com/sdk/gcloud/reference/scheduler/jobs/resume)、
[list](https://docs.cloud.google.com/sdk/gcloud/reference/scheduler/jobs/list)。

### 4.3 還原

**一律還原到新的 database，不要覆蓋現有的。** 覆蓋會把「事故現場」也一起銷毀，
而事故現場是事後檢討與（若涉及個資）通報判斷的依據。

**整個順序**（其他手冊都照這個，不另外寫一套）：停寫（§4.2）→ 選時間、還原到新的 database（這一節）→ V0～V3（§4.4）→
切換、V4、列清單（§4.3.1）→ 短暫開放 → 重做刪除、改期與新預約（§4.5.1）→ V5、送日曆、V6 → 正式開放（§4.5）→
對齊日曆（§6）→ 清理（§4.6）。

1. **先定還原時間點**（下面都叫「還原時間點」）。選事故**之前**最後一個整分鐘。
   1. 在現在的資料庫找 3～5 筆已知壞掉的資料，記下編號、哪一欄、正確應該是什麼。V0 要用。
   2. 在紀錄上把時間寫成兩行：台北時間與 UTC。台北減 8 小時是 UTC，例如台北 2030-01-02 12:00 是 `2030-01-02T04:00:00Z`。
   3. 由**第二個人**核對：兩行差 8 小時，而且早於第一筆壞掉的資料。

   **算過：** 兩個人都簽名。不知道資料從什麼時候開始壞的，就先查清楚，不要用猜的。
2. 照下面的「甲」或「乙」建立**新的 database**。名稱用小寫英文、數字與連字號，例如 `restore-20300102`。
3. 做比對清單，並在新 database 上驗證 V0～V3（見 §4.4）。**事故後盡早做比對清單**：它要讀原本的資料庫過去的樣子，
   只能讀七天內的。
4. V0～V3 都通過才切換應用連線（§4.3.1）；不通過就換一個還原時間點重來。V4～V6 是切換之後才做的。
5. 原 database 保留至少 7 天，供調查使用；什麼時候可以刪，見 §4.6。

#### 甲、七天內：用時間點複製（優先用這個）

（未演練）時間用上面第 1 步核對過的那個 UTC。

> **以前切換過資料庫的，先看這裡。** 第 1 步的 `(default)` 要換成現在用的資料庫。第 2 步的工具不管現在用哪一個，
> 印出來的來源都是 `databases/(default)`；照貼會複製到已經停用的舊資料庫。貼上之前，把那一行
> `--source-database` 裡的 `(default)` 改成現在用的資料庫。

1. 先看最早可以選到什麼時候：

   ```bash
   gcloud firestore databases describe --database='(default)' --project=<C1 專案編號> \
     --format='value(pointInTimeRecoveryEnablement,earliestVersionTime)'
   ```

   **算過：** 是 `POINT_IN_TIME_RECOVERY_ENABLED`，而且最早時間早於你要的時間。不是就改用乙。

2. 印出複製指令。工具只印，不執行。第一行照**核准文件**抄那 40 碼，不要從終端機取：工具會拿它和現在的 commit 比，
   兩邊都從終端機取就永遠相同：

   ```bash
   export INTERNAL_TEST_RESTORE_SHA=<核准文件上的 40 碼 commit>
   export INTERNAL_TEST_RESTORE_PROJECT=<C1 專案編號>
   export INTERNAL_TEST_RESTORE_DESTINATION_DATABASE=<新資料庫>
   export INTERNAL_TEST_RESTORE_SNAPSHOT_TIME=<整分鐘 UTC，例如 2030-01-02T04:00:00Z>
   export INTERNAL_TEST_RESTORE_OPERATOR=<操作者代號>
   export INTERNAL_TEST_RESTORE_APPROVER=<核准者代號>
   corepack pnpm inspect:internal-test-backup -- plan $(git rev-parse HEAD)
   ```

   **算過：** 印出 `cloneCommand`。出現錯誤訊息就照訊息改：時間不是整分鐘、超過七天，或名稱不合規定。說 commit
   不符，就是這個資料夾不在核准的那一版，切到那一版再做，不要改那 40 碼。

3. 核對專案、來源資料庫（`--source-database` 是現在用的那一個）、時間、新名稱，再把 `cloneCommand` 那一行貼上執行。
4. 等它完成，看法在「乙」下面。

#### 乙、更早的時間：用備份還原

（未演練）

1. 列出備份，選事故**之前**最近的一份：

   ```bash
   gcloud firestore backups list --location=asia-east1 --project=<C1 專案編號> \
     --format='table(name,database,state,snapshotTime,expireTime)'
   ```

   **算過：** 找得到一份 `state` 是 `READY`、`database` 是原本的資料庫、`snapshotTime` 早於事故的。
   `name` 最後一段就是備份編號。

2. 還原成新的資料庫。**這個指令會改雲端：要負責人當次核准，由負責人執行。** `--destination-database` 不可以寫 `(default)`：

   ```bash
   gcloud firestore databases restore \
     --source-backup=projects/<C1 專案編號>/locations/asia-east1/backups/<備份編號> \
     --destination-database=<新資料庫> \
     --project=<C1 專案編號>
   ```

#### 看甲或乙做完了沒有

```bash
gcloud firestore operations list --database=<新資料庫> --project=<C1 專案編號>
gcloud firestore databases describe --database=<新資料庫> --project=<C1 專案編號>
```

**算過：** 第一個指令那筆工作是 `done: true` 而且沒有 `error`；第二個指令的 `locationId` 是 `asia-east1`、
`type` 是 `FIRESTORE_NATIVE`。還在 `PROCESSING` 就等，做完之前不能讀。有 `error` 就換一個名稱重做，
原本的資料庫不會受影響。

官方文件（2026-12-28 查）：
[Back up and restore data](https://docs.cloud.google.com/firestore/native/docs/backups)、
[Work with point-in-time recovery](https://docs.cloud.google.com/firestore/native/docs/use-pitr)、
[databases clone](https://docs.cloud.google.com/sdk/gcloud/reference/firestore/databases/clone)、
[databases restore](https://docs.cloud.google.com/sdk/gcloud/reference/firestore/databases/restore)、
[operations list](https://docs.cloud.google.com/sdk/gcloud/reference/firestore/operations/list)。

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
| 索引 | 會 | 確認都是可用狀態，並和 `firestore.indexes.json` 相符；少了就先部署到這個 database（下面 B、C） |
| 安全規則 | 不會；沒部署前瀏覽器端一律拒絕 | 把 `firestore.rules` 部署到這個 database（下面 B） |
| 自動刪除（TTL） | 不會 | 照 `infra/terraform/c5-firestore/main.tf` 裡列的全部重建，否則到期資料不會自動清除（下面 D） |
| 刪除保護、PITR、備份排程 | 官方文件沒寫會跟著來 | 逐項查；沒有就補。`c5-firestore` 只管 `(default)`，不會替新的補（下面 E） |
| 維護控制 `platform_controls/maintenance` | 會，但內容是**備份當時**的狀態 | 切換前先在新 database 寫成停寫；備份當時若是開放又還沒到期，一切過去就會開始收單（下面 A，**第一個做**） |

先登入（同一個終端機；未演練）。遠端機器打不開瀏覽器時，第一個加 `--no-launch-browser`，第二個加 `--no-localhost`：

```bash
gcloud auth login
firebase login
gcloud auth list
firebase projects:list
```

**算過：** 第三個指令標星號的是核准的操作帳號；第四個的清單裡有 C1 專案。

**A 到 E 都會改雲端：要負責人當次核准，指令由負責人執行。**（C 只是查看。）

每一項的指令（未演練；都對新資料庫下，不要漏掉 `--database`）：

- **A. 先把新資料庫寫成停寫：**

  ```bash
  FIRESTORE_DATABASE_ID=<新資料庫> node scripts/maintenance-control.mjs close
  FIRESTORE_DATABASE_ID=<新資料庫> node scripts/maintenance-control.mjs close --apply
  ```

  **算過：** `database` 是新資料庫的名稱、`state` 是 `paused`、`verified` 是 `true`。

- **B. 規則與索引。** `firebase.json` 沒有指定資料庫，只會部署到 `(default)`。在倉庫根目錄另外建一個
  `firebase.restore.json`（要放在根目錄，規則與索引的路徑才對得到；不要 commit，用完刪掉）：

  ```json
  {
    "firestore": [
      {
        "database": "<新資料庫>",
        "rules": "firestore.rules",
        "indexes": "firestore.indexes.json"
      }
    ]
  }
  ```

  ```bash
  firebase deploy --only firestore --config firebase.restore.json --project=<C1 專案編號>
  ```

  問要不要刪掉檔案裡沒有的索引時，回答不要。**算過：** 最後是 `Deploy complete!`；到 Firebase 主控台選新的資料庫，
  「規則」頁的內容和 `firestore.rules` 相同。

- **C. 索引是不是都好了：**

  ```bash
  gcloud firestore indexes composite list --database=<新資料庫> --project=<C1 專案編號> --format=json
  ```

  **算過：** `firestore.indexes.json` 裡的每一條都有，而且 `state` 都是 `READY`。是 `CREATING` 就等。

- **D. 自動刪除。** 現在有三條，以 `infra/terraform/c5-firestore/main.tf` 裡列的為準。加 `--async` 才不會卡在那裡等：

  ```bash
  gcloud firestore fields ttls update purgeAt --collection-group=bd_export_chunks --enable-ttl --async --database=<新資料庫> --project=<C1 專案編號>
  gcloud firestore fields ttls update purgeAt --collection-group=calendar_invariant_runs --enable-ttl --async --database=<新資料庫> --project=<C1 專案編號>
  gcloud firestore fields ttls update purgeAt --collection-group=return_sessions --enable-ttl --async --database=<新資料庫> --project=<C1 專案編號>
  gcloud firestore fields ttls list --database=<新資料庫> --project=<C1 專案編號>
  ```

  前三個只代表收下了，先做 E，再回來跑最後一個。**算過：** 最後一個指令列出這三條，狀態都是 `ACTIVE`。官方說一條至少要十分鐘。

- **E. 刪除保護、時間點還原、備份排程：**

  ```bash
  gcloud firestore databases update --database=<新資料庫> --delete-protection --enable-pitr --project=<C1 專案編號>
  gcloud firestore databases describe --database=<新資料庫> --project=<C1 專案編號>
  gcloud firestore backups schedules list --database=<新資料庫> --project=<C1 專案編號>
  ```

  **算過：** `deleteProtectionState` 是 `DELETE_PROTECTION_ENABLED`、`pointInTimeRecoveryEnablement` 是
  `POINT_IN_TIME_RECOVERY_ENABLED`。排程清單缺哪一種就補哪一種，補完再列一次，每日（30 天）與每週日（14 週）都要在：

  ```bash
  gcloud firestore backups schedules create --database=<新資料庫> --recurrence=daily --retention=30d --project=<C1 專案編號>
  gcloud firestore backups schedules create --database=<新資料庫> --recurrence=weekly --day-of-week=SUN --retention=14w --project=<C1 專案編號>
  ```

任何一項不過，就停在這裡，不要切換；舊資料庫還是停寫，兩邊都不會變。

官方文件（2026-12-28 查）：
[gcloud auth login](https://docs.cloud.google.com/sdk/gcloud/reference/auth/login)、
[firebase login、規則與索引指定資料庫](https://firebase.google.com/docs/cli)（Configuration for multiple Cloud Firestore databases）、
[indexes composite list](https://docs.cloud.google.com/sdk/gcloud/reference/firestore/indexes/composite/list)、
[fields ttls update](https://docs.cloud.google.com/sdk/gcloud/reference/firestore/fields/ttls/update)、
[TTL 要多久](https://docs.cloud.google.com/firestore/native/docs/ttl)、
[databases update](https://docs.cloud.google.com/sdk/gcloud/reference/firestore/databases/update)、
[backups schedules create](https://docs.cloud.google.com/sdk/gcloud/reference/firestore/backups/schedules/create)。

**切換步驟（指令由取得授權的人執行）：**

1. **先停寫。** 照 §4.2 停住寫入、暫停三個排程（outbox、日曆同步、每晚日曆檢查），
   並等執行中的工作結束。§4.2 是 BLOCKED 就不能往下。排程不管用什麼方式暫停，都要在
   私有設定檔把 `worker_schedule_paused`、`calendar_sync_schedule_paused`、
   `calendar_invariants_schedule_paused` 設成 `true`：排程的開關由設定檔決定，漏了的話，
   步驟 3 的計畫會多出「把排程打開」的變更，照著套用就提早恢復。
2. 確認上表每一項，且 §4.4 的 V0～V3 已通過。**員工驗證碼已切到新模式（`server`）的，再查誰要重新綁定：** 到主控台看**舊**資料庫的
   `staff_step_up_audit`，`at` 晚於還原時間點、`event` 是 `enrolled` 或 `reset` 的帳號都要，例如主管換過手機。
   有這種人而綁定沒開，他過不了驗證，永久刪除就做不下去。

   **抄下舊系統的回診頁。** 切換之前，工作臺讀的還是舊資料庫，還登入著的員工停寫時照樣看得到名單。請櫃台打開「回診」頁，把上面每一位的
   姓名、電話、寫的原因抄在紙上，「過了時間還沒處理的」和「之後再打」也要。§4.5.1 第一步第 10 點拿它對有沒有漏；切換之後就看不到了。
   沒有人還登入著，或頁面打不開：寫「沒有抄到」，照樣往下做。紙的規矩和 §4.5.1 第一步第 6 點一樣。
3. 在私有設定檔把 `firestore_database_id` 設成新 database 的名稱；步驟 2 查到有人要重新綁定的，同一次把
   `staff_step_up_enrollment_open` 設成 `true`。除了這些和步驟 1 的三個排程，其他值不動。產生計畫、存檔、轉成 JSON（未演練）：

   ```bash
   terraform -chdir=infra/terraform/c1-internal-test-run init \
     -backend-config=bucket=<放 state 的 bucket> \
     -backend-config=prefix=c1-internal-test-run
   terraform -chdir=infra/terraform/c1-internal-test-run plan -input=false \
     -var-file=<私有設定檔的完整路徑> -out=<私有資料夾的完整路徑>/switch.tfplan
   terraform -chdir=infra/terraform/c1-internal-test-run show -json \
     <私有資料夾的完整路徑>/switch.tfplan > <私有資料夾的完整路徑>/switch.plan.json
   ```

   bucket 照[C1 部署批次](../plans/2026-10-01-c1-batch-deployment-packet.md) §D。計畫檔與 JSON 裡的敏感值是明文，放在倉庫外，套用完就刪。
   官方文件（2026-12-28 查）：[plan](https://developer.hashicorp.com/terraform/cli/commands/plan)、
   [show](https://developer.hashicorp.com/terraform/cli/commands/show)。

   **算過：** 計畫只有三個服務（沒開日曆同步就是兩個）各多一個 `FIRESTORE_DATABASE_ID`，而且值相同，最多再加上
   三個排程改成暫停、API 的 `STAFF_STEP_UP_ENROLLMENT` 改成 `true`；有別的變更就停手。
   用開窗檢查確認（員工驗證碼已開窗的，再加上
   [staff-step-up.md](staff-step-up.md) 的 `--expect-step-up`；這次打開綁定的寫 `server:open`）：

   ```bash
   node scripts/c1-window-plan-check.mjs <計畫.json> \
     --expect-database <新 database 的名稱>
   ```

   開窗檢查不會提醒兩件事，要自己看：

   - 映像與其他環境變數有沒有跟著變：看 `terraform show <計畫檔>`。
   - 排程本來就沒有暫停、計畫又沒有要改它：看 `terraform show -json <計畫檔>` 裡三個排程的 `paused`。

4. 套用步驟 3 存下來、檢查過的那一份計畫。三個服務要在同一次套用裡一起換，不要分兩次：

   ```bash
   terraform -chdir=infra/terraform/c1-internal-test-run apply -input=false <計畫檔>
   ```

   **算過：** `Apply complete!`，而且 `destroyed` 是 0。失敗就不要往下，也不要開放寫入；先看哪幾個服務換了，
   重新產生計畫、檢查，再套用一次。
5. **重新部署 Hosting。** `/v1/**` 固定指向 Hosting 部署當下的 API 版本；不重新
   部署，客人與員工的操作仍會進舊版本，也就是寫進舊 database。設定檔用
   `firebase.isolated-api-preview.json`，不是 `firebase.json`。頻道與期限照核准的操作包，現在用的寫在
   [C1 部署批次](../plans/2026-10-01-c1-batch-deployment-packet.md) §E（未演練）：

   ```bash
   firebase hosting:channel:deploy internal-preproduction \
     --config=firebase.isolated-api-preview.json \
     --expires <核准的期限，例如 7d> \
     --project=<C1 專案編號>
   gcloud run services describe internal-test-api --region=asia-east1 --project=<C1 專案編號> \
     --format='yaml(status.latestReadyRevisionName,status.traffic)'
   ```

   **算過：** 第一個指令印出頻道網址與到期時間；第二個指令裡，最新的 `fh-` 開頭標籤指向的版本，就是
   `latestReadyRevisionName`，而且它接 100% 流量。不是的話 `/v1/**` 還在舊版本，不可以開放寫入。
   指令依官方文件（2026-12-28 查）：
   [Hosting 頻道](https://firebase.google.com/docs/hosting/manage-hosting-resources)。
6. **確認兩邊是同一個。** API 與 worker 啟動時各寫一行紀錄：

   ```json
   {"severity":"INFO","service":"api","event":"firestore_database_opened","databaseId":"restore-…"}
   ```

   對 `event="firestore_database_opened"` 查三個服務**現在接流量的版本**，每一行的
   `databaseId` 都要是新 database。還要確認 Hosting 指向的 API 版本就是這一版。服務沒有流量時不會啟動，所以先叫醒，再查
   （[gcloud logging read](https://docs.cloud.google.com/sdk/gcloud/reference/logging/read)，2026-12-28 查；未演練）。
   API 用瀏覽器開 `<頻道網址>/v1/health/live`；兩支背景程式只收排程的呼叫，所以手動執行排程。
   現在還在停寫，它們會啟動但不做事，執行結果失敗是正常的。沒開日曆同步的跳過第二行：

   ```bash
   gcloud scheduler jobs run internal-test-outbox-drain --location=asia-east1 --project=<C1 專案編號>
   gcloud scheduler jobs run internal-test-calendar-sync --location=asia-east1 --project=<C1 專案編號>
   gcloud logging read 'jsonPayload.event="firestore_database_opened"' \
     --project=<C1 專案編號> --freshness=1h \
     --format='table(timestamp,resource.labels.service_name,resource.labels.revision_name,jsonPayload.databaseId)'
   ```

   看不到不等於已經切過去；等一分鐘再查，還是沒有就停在這裡。暫停中的排程被拒絕執行時，做法見步驟 7.8。
7. **驗證與復原，順序不能換**（新 database 還在停寫，V5 建不了預約）：
   1. 做 §4.4 的 V4，不需要開放寫入。
   2. 做 §4.5 第 1 項：清掉跟著備份回來的舊登入與驗證狀態。沒清完不得開放。
   3. 做 [§4.5.1](#451-重新套用還原時間點之後的刪除) 的第一步：從舊資料庫把四張清單（刪除與收回、還要來的客人、過去補不回的、要打電話的客人）列好。
      只讀，開放之前就能做完，短暫開放的時間才不會花在找資料。
   4. **短暫開放**新 database 的寫入，到期時間設短，夠做完下面 5 到 8 就好。開放要另外核准；這段時間
      客人的預約也會進來。**先** `export FIRESTORE_DATABASE_ID=<新資料庫>`，再用 §4.2「恢復寫入」的
      `open` 指令；輸出的 `database` 不是新資料庫就停。把開放的時間（UTC）記下來。三支排程這時都還暫停著，不要恢復。
   5. **一開放就先做 §4.5.1 的第二步：** 主管重新登入（剛才全部結束了；步驟 2 查到的人先照
      [綁定](staff-step-up.md#綁定)重新綁定），重做刪除與收回，再重做改期、補建新預約。這幾件做完才做 V5，不然時段會先被別人約走。
   6. 做 V5。
   7. **對過還沒送出的日曆工作。** 工作送出時讀的是新資料庫**當下**的時間與狀態，不是工作裡寫的。所以漏了重做的改期，送出去就會用
      還原時間點的舊時間蓋掉日曆上較新的；蓋掉之後兩邊一樣，V6 最多說多了一格「改期」，看不出原本改到幾點。（未演練）
      1. 到主控台的 Firestore 選新資料庫，查 `outbox_jobs`：`status` 等於 `pending` 查一次，等於 `in_progress` 再查一次。
         **全部都要看**，不管什麼時候建立的：重做合併、封存也會產生新的工作。只有兩種不用對：V5 的合成預約、開放之後客人自己新約的。
         還在等員工按卡片的日曆工作，也是還沒送的，一起列、一起看（已經結案的不會出現在這裡，不用找）。
      2. 每一筆用 `appointmentId` 到 `appointments` 看現在的 `status` 與 `startsAt`（UTC，台北要加 8 小時），再和
         Google 日曆上那一格的時間、標題狀態比。有 `followUpSourceId` 的是回診提醒，對那筆回診決定的日期。
         剛補建的預約，日曆上還沒有新的一格，對清單上的時間就好。
      3. 一樣的不用動。這筆預約或這位客人已經刪除、封存的也不用動，工作只會把日曆那一格拿掉。
      4. 剛才重做的改期或取消，日曆還停在舊的樣子：正常，送出去就會對。
      5. 日曆比較新的：先確認哪一邊對，在工作臺把那筆預約改期或取消成和日曆一樣（回診提醒就重存那筆決定），改好再送。
      6. **怎樣算過：** 每一筆都是「一樣」「已刪除或封存」「剛重做的」或「已改好」。有一筆改不了（時段被占、預約已經結束、讀不懂），
         就不要做下一步，交決策者與工程師。
   8. 手動執行 outbox，送完再做 V6。outbox 排程還暫停著，V5 的預約和剛才重做的都不會自己寫進日曆；這一步也要列進核准的
      操作包。執行之前，先記下 `outbox_jobs` 裡 `status` 是 `dead_letter` 的有幾筆（跟著還原回來的）。手動執行一次
      （未演練；[scheduler jobs run](https://docs.cloud.google.com/sdk/gcloud/reference/scheduler/jobs/run)，2026-12-28 查）：

      ```bash
      gcloud scheduler jobs run internal-test-outbox-drain --location=asia-east1 --project=<C1 專案編號>
      gcloud logging read 'jsonPayload.event="outbox_drain_answered"' --project=<C1 專案編號> --freshness=10m --limit=5 \
        --format='table(timestamp,jsonPayload.outcome)'
      ```

      多了一行 `completed` 只代表這一輪跑完了，不代表都送到：一次最多送 50 筆，單筆失敗、日曆讀不到、時間不夠也會印 `completed`。
      每次執行完，到主控台查 `outbox_jobs`，還有 `pending` 就再執行一次。**算過：**

      - `pending` 與 `in_progress` 都是 0 筆；
      - `dead_letter` 沒有比執行之前多。

      **連續兩次沒有減少就停**，看那幾筆的 `lastError`，交工程師照[日曆同步失敗](calendar-sync-failure.md)處理。只有兩種可以留著往下做，先記下來，
      恢復同步後再看：編號 `outbox_calendar_review_` 開頭、`lastError` 是 `Calendar change is not read yet.` 的，它在等日曆同步；
      工程師確認是在等員工按卡片的。

      官方文件沒有寫暫停中的排程能不能手動執行；指令被拒絕時，先 `resume` 這一支，看到一行紀錄就馬上 `pause`。
   9. V4～V6 都過、§4.5.1 的「怎樣算過」也成立，才照 §4.5 第 3 項起正式恢復。

   **5 到 8 任何一步沒過，立刻改回停寫**（`close --apply`）。修不好、要換一份還原重來時，**先救開放期間的客人**：停寫之後，從失敗的
   這一份再列一次清單，查法同 §4.5.1 第一步，`<開始時間>` 用 7.4 記下的開放時間往前 5 分鐘。V5 的合成預約不列；照清單重做、
   補建的，原本的清單已經有，不要列兩次。剩下的（客人自己約的、取消的、改期的）併進原本的清單。
   失敗那一份 `outbox_jobs` 裡還沒送的也一起列；還在等員工按卡片的日曆工作，也是還沒送的，一起列、一起看。列完才可以回 §4.3。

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
- 本文件 §4.3 甲第 1 步的指令，以及第 2 步工具印出來的 `--source-database`；
- [日曆設定續期](c1-calendar-config-renewal.md)的設定讀回與續期稽核；
- [C1 部署批次](../plans/2026-10-01-c1-batch-deployment-packet.md)開關維護控制的兩個
  指令。關錯邊的話，舊的關了、新的還在收單。改用 §4.2 的 `scripts/maintenance-control.mjs`，它跟著
  `FIRESTORE_DATABASE_ID` 走，也會印出開的是哪一個。

**備份檢查：** `pnpm inspect:internal-test-backup` 目前只認 `(default)`，切換後不能用它
證明新 database 有備份，要直接看 §3 第 2、3 個查詢指令的輸出（第 2 個先換成新名稱）。
`scripts/internal-test-migration-inspect.mjs` 也只認 `(default)`。
worker 的「備份失敗」告警會跟著改看新 database。新 database 還沒有第一份 `READY` 備份就切過去，
會一直告警到有為止；這段時間照
[stage-e-operational.md](stage-e-operational.md)「Backup restore」處理，不要因此關掉告警。

**切回來：** 一樣先停寫，把 `firestore_database_id` 改回空字串，再從步驟 3 走一次
（步驟 6 的 `databaseId` 要是 `(default)`）。切換期間寫進新 database 的預約**不會**
自動回到 `(default)`；切回去之前先決定這段資料由誰、怎麼補登。切換期間在新 database 做的刪除與封存也一樣不會跟著
回去：照 §4.5.1 再做一次，這時「舊資料庫」是切換期間用的那一個，時間從開放它寫入那時算起。步驟 3 的計畫這時是三個服務各少一個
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
| V0 | 還原時間點選對了 | §4.3 第 1 步記下的 3～5 筆壞掉的資料，工程師到主控台的**新**資料庫一筆一筆打開，那一欄都是正確的樣子；時間的兩行有第二個人簽名。有一筆還是壞的，就是時間選太晚，換更早的重來 |
| V1 | 資料筆數 | 比對報告的 `checks.V1.status` 是 `PASS`：六種資料（預約、客人、時段、電話查詢索引、稽核、日曆工作）的筆數，和原本資料庫在還原時間點時相同 |
| V2 | 抽樣比對 | `checks.V2.status` 是 `PASS`：固定挑出的 10 筆預約，編號、狀態、時間、種類都相同 |
| V3 | 稽核沒有少 | `checks.V3.status` 是 `PASS`：還原時間點之前的每一筆稽核都在，時間相同，也沒有多出來的 |
| V4 | 不會重做已完成的動作 | **這一項是從 V1 推論的，沒有另外測。** V1 報告裡 `outbox_jobs` 的 `expected` 等於 `actual`，而且新資料庫是照 §4.3 甲或乙一次整個還原的，沒有手動補過或只還原一部分 |
| V5 | 應用可用 | 建立並完成一筆合成預約；另建立並取消一筆，全程成功。要先做 §4.5 第 1 項才能開放寫入。要完成的那一筆約**當天**的時段，還沒到那一天不能按到診。當天沒有時段的，見表下 |
| V6 | 日曆沒有不明的差異 | **這一步要工程師。** 手動跑一次日曆比對，`incomplete` 是 `false`，而且每一筆差異都查得出是還原時間點之後的變更造成的，列成清單交給 §6。說不出原因的一筆都不能有 |

**V5 當天沒有時段**（休診、太晚、約滿）：建立並取消那一筆約之後的日子照做；「完成」那一筆記成「沒有驗證」，由決策者決定
要不要先正式開放。開放的話，下一個看診日第一件事就補做。不要為了驗證去改營業時間。

> **V1～V3 是拿還原時間點的資料比它自己。** 時間選到已經壞掉之後，也會全部 `PASS`，所以要先做 V0。
>
> **V1～V3 也看不出刪除過的客人回來了，要做 [§4.5.1](#451-重新套用還原時間點之後的刪除)。** 這三項比的就是還原時間點
> 當時的樣子，那時候客人還沒刪，所以全部 `PASS`。V6 也看不出來。

**負責人 2026-12-28 同意的核對標準**（登記編號 `OWNER-ANSWERS-2026-12-28`）：預約、客人、營業時間的筆數，抽 10 筆預約對
紀錄，日曆沒有不明的差異。對應到上表：預約與客人的筆數是 V1，抽 10 筆是 V2，日曆是 V6。

**營業時間工具不會數，要自己看**（只讀，未演練）：到主控台看新資料庫 `schedules` 的 `current`，記下 `publishedVersion`
（第幾次發布）；再看新資料庫 `audit_events` 裡 `action` 是 `schedule_published` 的最後一筆。**算過：** 和那一筆的 `after.version`
相同。從來沒有發布過的，兩邊都沒有。這要在短暫開放之前看。還原時間點之後沒有再發布過的，再比新舊兩個資料庫 `schedule` 裡每一種
清單的筆數，要相同；發布過的，舊資料庫已經是新的內容，比不了，只看上面那個號碼。

筆數每天自動記一次，**還沒做**。做好之前，用 §4.4.1 的比對清單當比較的基準。

V4 為什麼這樣看：備份與時間點複製都是整個資料庫同一刻的樣子
（[官方說明](https://docs.cloud.google.com/firestore/native/docs/backups)，2026-12-28 查），日曆工作與防重複的
紀錄會和預約一起回到同一刻。日曆事件的編號由預約決定，重送寫的是同一格，不會多一格。

**最後一筆重做做完之後，等 10 分鐘再跑 V6。** 10 分鐘內動過的，比對會算成「處理中」，不算差異，筆數會偏少。

V6 怎麼跑（未演練）：

```bash
gcloud scheduler jobs run internal-test-calendar-invariants --location=asia-east1 --project=<C1 專案編號>
gcloud logging read 'jsonPayload.event="calendar_invariants_completed"' --project=<C1 專案編號> --freshness=10m --limit=1 \
  --format='yaml(timestamp,jsonPayload)'
```

看那一行的 `incomplete` 與 `violations`（差異筆數）；再到主控台看新資料庫 `calendar_invariant_runs` 最新的一份，`inProgress`
（處理中的筆數）不是 0，就再等 10 分鐘重跑。還原之後 `violations` 通常不是 0，這是正常的。結果只有筆數與代碼，不會說是哪幾筆，
所以要工程師逐筆找出來、寫下原因。找法照
[日曆同步失敗](calendar-sync-failure.md)「夜間日曆比對」；它只看前 30 天到後 120 天。`incomplete` 是 `true` 等於沒檢查，要重跑。
暫停中的排程被拒絕執行時，做法同 §4.3.1 步驟 7.8。

#### 4.4.1 做比對清單，再比對（V1～V3）

**第一步：做比對清單（manifest）。** `scripts/recovery-manifest.mjs` 讀**原本的**資料庫在過去某一分鐘的樣子，
事故之後也做得出來。它只讀，不寫資料庫。條件是原本的資料庫還在、時間點還原有開、時間在七天內而且是整分鐘。
（未演練）

```bash
gcloud auth application-default login
node scripts/recovery-manifest.mjs \
  --project <C1 專案編號> \
  --database '(default)' \
  --read-time <和還原用的時間相同，例如 2030-01-02T04:00:00Z> \
  --out <私有資料夾>/manifest.json
```

`--database` 是原本的資料庫；以前切換過的，寫當時在用的那一個。**算過：** 印出一行 JSON，有六種資料的筆數與
`manifestSha256`，把這一行存進開窗紀錄。檔案裡只有編號、狀態、時間、種類，沒有姓名、電話、生日、備註，但仍然放在
倉庫外（工具會拒絕寫進倉庫，也不會蓋掉已經有的檔）。

- 說 `The database has N appointments but no audit events at that time`：每筆預約都會留稽核，所以那個時間點的資料已經壞了。
  不要用這個時間還原，回 §4.3 第 1 步選更早的。
- 說預約不到 10 筆：這個時間點沒有足夠的資料可以抽樣，V1～V3 做不了。
- 說 `read_time` 太舊，或時間不在七天內：看 §4.3 甲第 1 步的最早時間。
- 說 `A sampled appointment is not readable.`：抽到的預約裡有一筆缺狀態，或欄位格式不對。
- 說 `N audit events have no readable time.`（`N` 是筆數）：有 N 筆稽核的時間讀不懂。

最後這兩種是那個時間點的資料本來就有壞的，重跑也一樣，不會產生檔案。不要手寫清單補上：V1～V3 記成「沒有驗證」，交決策者
決定要不要往下，並請工程師找出是哪幾筆。

`--read-time` 填什麼：

| 怎麼還原的 | 填什麼 |
| --- | --- |
| 甲、時間點複製 | 和 `INTERNAL_TEST_RESTORE_SNAPSHOT_TIME` 同一個時間 |
| 乙、備份，備份時間在七天內 | 備份的 `snapshotTime` 通常不是整分鐘。前一個與後一個整分鐘各做一份，用不同檔名；其中一份全部 `PASS` 就算過。兩份都 `FAIL`，代表那一分鐘內有好幾筆寫入，逐項看報告差在哪裡，由決策者判斷 |
| 乙、備份，備份時間超過七天 | 做不出來。只能用當時留下的清單；沒有留就要記成 V1～V3「沒有驗證」，不能寫通過，由決策者決定要不要開放 |

資料很多時不用另外分批：工具每次讀 500 筆，每一批都指定同一個過去時間，所以合起來還是同一刻，也不會碰到
Firestore 一次交易最長 270 秒的上限。官方文件（2026-12-28 查）：
[讀過去的資料](https://docs.cloud.google.com/firestore/native/docs/use-pitr)、
[交易上限](https://docs.cloud.google.com/firestore/quotas)。

**第二步：比對新資料庫。** 用下面的驗證器。比對要在新資料庫**還沒開放寫入**時做，開放後筆數就會變。

`scripts/recovery-clone-verify.mjs`（CP-06-S，PR #212）對一個**新建、具名**的
clone database 做唯讀的 V1～V3：六個 collection 的筆數、manifest 列出的 10 筆
合成預約的指定欄位、manifest 列出的 audit 收據清單。它不呼叫任何寫入方法。

**這支腳本只做 V1～V3。** V0 用眼睛看；V4 從 V1 的報告推論；V5、V6 在切換之後照 §4.3.1 步驟 7 做。第一次對真的還原做這些，
就是 CP-06-E 演練，要另外核准（見 [CP-06 執行包](../plans/2026-09-22-current-project-execution-packets.md)）。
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
  所以 manifest 一律用上面第一步的工具產生，不要自己寫，並留下它印出的
  `manifestSha256`（和 `sha256sum <manifest 檔>` 相同）。
- **`FAIL` 時：** 看 `V1.collections` 哪一種資料的 `expected` 和 `actual` 不同、`V2.mismatches` 差在哪些欄位。
  先確認清單的時間和還原的時間相同；相同還是不過，就不要切換，回 §4.3 換一個時間點重做。
- 報告含 `generatedAt`（UTC）與 `manifestSha256`（manifest **檔案位元組**的
  SHA-256，可用 `sha256sum` 重現）。把報告和操作者先前記下的雜湊對照：不一致就
  表示驗的不是原本那份 manifest，這次結果作廢。報告不含 project、database 名稱，
  也不含資料庫裡的任何值，只含筆數、符合數與不一致的欄位名稱。

### 4.5 復原後

1. 解除維護**之前**，先清掉跟著備份回來的舊登入與驗證狀態：撤銷全部 session、
   讓全部驗證記號失效、重套還原點之後的驗證器重設紀錄（見
   [員工驗證碼 runbook](staff-step-up.md)）。**現在還沒有一次結束全部登入的指令**，只能一個帳號一個帳號做
   （未演練）：

   1. 到 Firebase 主控台的 Authentication 抄下每一個員工帳號的代號（uid，不是信箱），停用的也要。
   2. 每一個帳號先試跑，再加 `--apply`：

      ```bash
      export FIRESTORE_DATABASE_ID=<新資料庫>
      node scripts/staff-step-up-admin.mjs end-sessions --actor <帳號代號> --operator <操作者的帳號代號>
      node scripts/staff-step-up-admin.mjs end-sessions --actor <帳號代號> --operator <操作者的帳號代號> --apply
      ```

      **算過：** 印出的 `Firestore database:` 是新資料庫，而且加 `--apply` 之後再試跑一次，寫的是
      `end 0 session(s)`。驗證記號存在登入紀錄裡，登入結束就一起失效。
   3. 到主控台的 Firestore 看**舊**資料庫的 `staff_step_up_audit`，找 `event` 是 `reset`、`at` 晚於還原時間點的。
      每一筆都要對新資料庫重做一次[重設](staff-step-up.md#重設)，不然掉了的手機又能用。印出 `That account has no authenticator.`
      代表新資料庫裡本來就沒有他的驗證器，這一筆算完成。重設過的，和還原點之後才綁定的人，短暫開放之後要重新綁定。
   4. **怎樣算清完：** 第 1 步抄的每一個帳號，試跑都是 0；第 3 步的每一筆都重做了。少一個都不能開放。

   為了這件事打開綁定的（§4.3.1 步驟 3），要重新綁定的人都綁完後就關掉：`staff_step_up_enrollment_open` 改回 `false`，照
   [staff-step-up.md](staff-step-up.md#開窗步驟)「第 6 步」套用並重新部署 Hosting。`firestore_database_id` 要留著。
2. **重新套用還原時間點之後的刪除，並補回預約與改期。** 照下面的 [§4.5.1](#451-重新套用還原時間點之後的刪除) 做，少一個都不能正式開放。
   停寫時網頁做不了刪除，所以在短暫開放（§4.3.1 步驟 7.4）之後、正式開放之前做完。
3. 只有上兩項、停寫、還原驗證與解禁授權均已確認後，才解除實際生效且經驗證的維護
   控制，恢復 worker 排程；不要以修改本機 static gate 或切換 UI 代替驗證。唯一的例外
   是切換 database 時，§4.3.1 步驟 7.4 的短暫開放：那一次另外核准，沒過
   就改回停寫，也不算正式恢復。**恢復日曆同步的排程之前，先看日曆同步設定**：`calendar_pilot_configuration` 的
   `active` 也退回還原時間點了。
   - `expiresAt`（到期日）變回續期前的日子，可能已經過期：照[日曆設定續期手冊](c1-calendar-config-renewal.md)再續一次。
   - 舊資料庫裡有 `disabledAt`，或 `inboundEnabled`、`outboundEnabled` 是 `false`，新資料庫卻是開的：還原時間點之後有人停用過，
     或舊的設定後來到期了。先查清楚；是人工停用的，不要恢復 `internal-test-calendar-sync` 排程，照續期手冊第 5 節經負責人核准再停用一次。
   - **日曆同步自己的佇列也退回去了。** 到主控台查新資料庫的 `calendar_pilot_outbox`，`status` 是 `pending` 或 `processing`、`kind` 是
     `calendar_projection_upsert` 或 `calendar_projection_restore` 的，一恢復同步就會寫日曆。每一筆拿 `calendar_pilot_appointments`
     的時間和 Google 日曆比；不一樣的先不要恢復同步，交工程師。還原後，等待中的工作（包括 `outbox_jobs` 裡的）可能指向已經不在的卡片；
     先照這個規則列出來看，不要直接放行。
   - **§4.5.1 的預約與改期都補完了，才恢復同步。** 同步不會刪掉「日曆上有、資料庫沒有」的那幾格
     （`tests/firestore/calendar-restored-database.test.ts`），只會各開一張卡片；先恢復的話，已經在補的客人也會變成一堆卡片。

   正式恢復之後，照 §4.2「恢復寫入」把設定檔的三個 `*_schedule_paused` 改回來。
4. 照 §6 處理日曆和預約不一樣的地方。系統不會自己補齊。
5. 把停機期間的[紙本紀錄](front-desk-guide.md#系統整個不能用時先記在紙上)交給櫃台補登。
6. 若涉及個資，走[事故應變 runbook](incident-response.md) 的隱私路徑。
7. 照 §4.6 清理用不到的資料庫。
8. 寫事後檢討。

#### 4.5.1 重新套用還原時間點之後的刪除

> **未演練。** 重做刪除的工具另外在做（做好之後不用等 30 天）。**工具做好前照這裡。**

**為什麼要做：** 還原時間點之後才永久刪除的客人，還原後資料和預約都會回來；刪除的紀錄反而只在舊資料庫裡。封存、法律保全、取消預約這些
「做了之後資料庫才記著」的動作也一樣會倒回去。反過來，還原時間點之後才約的客人、改過的時間，新資料庫都沒有；停寫時還沒送出的那幾筆，
日曆上也沒有，**只剩舊資料庫找得到**，V1～V6 都看不出來。

**誰做：** 工程師或維護者看主控台、列清單、核對結果；主管在工作臺重做（永久刪除、法律保全只有主管能做，維護者也不行）。
改期、補建預約、打電話櫃台可以一起做。

**第一步：從舊資料庫列清單**（只讀；停寫之後、短暫開放之前）

1. 到主控台的 Firestore，選**舊**資料庫，用查詢建立工具
   （[官方說明](https://firebase.google.com/docs/firestore/using-console)，2026-12-28 查）查兩次：
   - `bd_retention_log`，條件 `at` `>=` `<開始時間>`；
   - `audit_events`，條件 `occurredAt` `>=` `<開始時間>`。

   `<開始時間>` 是還原時間點**往前 5 分鐘**，型別選字串，寫成 `2030-01-02T03:55:00.000Z` 這個樣子。往前 5 分鐘是因為紀錄寫的是按下
   按鈕的時間，資料晚一點點才存進去。只下時間這一個條件，再自己看 `action`，不用另外建索引。結果沒有列完，就用最後一筆的時間接著查。
2. 每一筆先看**新**資料庫有沒有同一個文件編號。有，代表還原時就在，劃掉；沒有的才要重做。
3. 照下表記下來。`action` 是 `patient_search` 的只是查詢紀錄，不用管。

   | 動作 | 看哪個集合 | `action` | 對象是誰 |
   | --- | --- | --- | --- |
   | 永久刪除客人 | `bd_retention_log` | `permanent_delete` | `patientId`。`result.layers.patients` 大於 1，代表併進來的舊編號也一起刪了 |
   | 封存 | `bd_retention_log` | `archive` | `patientId` |
   | 取消封存 | `bd_retention_log` | `restore` | `patientId` |
   | 法律保全 | `bd_retention_log` | `legal_hold` | `patientId`；`result.legalHold` 是 `true` 為設定、`false` 為解除 |
   | 合併客人 | `bd_retention_log` | `confirm_identity` | `patientId` 是留下的編號，`result.provisionalPatientId` 是被併掉的 |
   | 刪除單筆預約 | `audit_events` | `appointment_deleted` | `resourceId` 是預約編號 |
   | 取消預約 | `audit_events` | `appointment_cancelled` | `resourceId` 是預約編號 |

4. **合併過的客人，兩個編號都要查。** 每一個永久刪除的 `patientId`，再用 `patientId` 等於它查一次舊資料庫的 `bd_retention_log`，這次**不限時間**。
   有 `confirm_identity` 的，把 `result.provisionalPatientId` 也加進永久刪除的清單，再拿新加的編號查一次，直到沒有新的。
   反過來不用：刪掉的是被併掉的那一個編號時，留下的那位客人還在用，不可以刪。
5. 看下面「會倒回去的動作」那張表，一列一列對，把有發生的一起列進來。
6. 到新資料庫的 `patients` 用編號查出姓名、電話末 3 碼、生日，單筆預約查出時間，寫在紙上當面交給主管：工作臺不顯示編號，主管只能用
   這些找人。紙做完當天碎掉，不要拍照、不要放進倉庫。查不到那個編號的，寫「新資料庫沒有」：
   - 法律保全：**要做**。這位客人是還原時間點之後才建立的，到舊資料庫的 `patients` 抄姓名、電話、生日，等補建完再設定（第二步第 4 點）。
   - 加上注意、合併：也是等補建完再做。
   - 其他的（刪除、封存、取消）：不用重做，新資料庫本來就沒有。
7. **列「還要來的客人」清單。** 查舊資料庫：
   - **新預約：** `appointments`，條件 `createdAt` `>=` `<開始時間>`。留下**看診時間還沒到**、`status` 是 `confirmed`、
     `cancellation_requested`、`arrived` 的，新資料庫已經有同一個編號的劃掉。
   - **改過的：** 用第 1 點查到的 `audit_events`，看下面這些 `action`，`resourceId` 是預約編號（回診決定是來源那次看診的編號）。
     回診還沒約的聯絡，`resourceId` 也是那次看診，`contact` 在 `patient_follow_up_states`。
     同一筆預約只抄**舊資料庫 `appointments` 現在的樣子**，不用抄中間每一次。
     這裡不列四種：上面已經抄過的新預約；後來又取消或刪除的（只做第 3 點表裡的取消、刪除）；改走又改回，時間和新資料庫一樣的；
     改到的時間已經過了的（看第 9 點）。
     時間已經過了，或已經看完、爽約、取消的新預約不在這張清單，看第 9、10 點。

     | `action` | 要抄什麼 |
     | --- | --- |
     | `appointment_rescheduled` | 現在的時間（`startsAt`） |
     | `cancellation_requested` | 客人提出取消，等櫃台確認 |
     | `appointment_arrived`、`appointment_no_show` | 到診或爽約 |
     | `appointment_completed`、`appointment_completed_without_nhi_card`，以及 `appointment_nhi_card_missing_` 開頭的 | 完成、有沒有帶健保卡 |
     | `appointment_notes_updated` | 備註 |
     | `appointment_consultant_assigned` | 諮詢師 |
     | `follow_up_decided` | 要不要回診、哪一天 |
     | `contact_outcome_recorded` | 聯絡的結果（`contact.lastOutcome`）、說好哪天再打（`contact.nextCallOn`） |
     | `contact_owner_changed` | 誰在追（`contact.ownerConsultantId`，名字查 `consultants`） |

   每一筆寫在紙上：時間（換成台北）、姓名、電話、生日月日（舊資料庫 `patients`）、國籍（那筆預約的 `intakeNationality`，
   `domestic` 是本國、`foreign` 是外國；回診的那筆沒有寫，就看同一位客人的初診那筆）、初診或回診、服務、備註、諮詢師。
   改期和取消再抄是誰要改的：舊資料庫那筆預約的 `contact.reason` 是 `rescheduled` 或 `cancelled`、而且 `openedAt` 就是那次改動的時間，是診所；
   其他的是客人。系統只收生日的月和日，不用問年份。紙的規矩和第 6 點一樣。
8. 每一筆新預約，再查舊資料庫的 `outbox_jobs`（`appointmentId` 等於它），在旁邊記一個字：有 `completed` 的寫「**有舊格**」，補建之後日曆上
   會多一格，§6 要刪；全部還沒送出的寫「**沒有舊格**」。
9. **列「過去、系統補不回」清單。** 已經過去的時間，系統不能建，也不能改過去。看舊資料庫：
   - **新預約：** 看診時間已經過了的，和已經完成、爽約的。已經取消的不用補，也不列在這裡。
   - **原本就有的預約，改到的時間已經過了的：** 旁邊寫「**取消舊時間**」，並照第 6 點加進主管要重做的紙上。新資料庫留著的是改之前的
     時間，客人不會照那個時間來，還占著時段；第二步要先取消它。
   - 上面兩種裡，已經看完的是**回診**、客人本來就在新資料庫的：旁邊寫「**改醫師指示**」，抄這一次看完醫師怎麼說（用這筆預約的編號查
     `follow_ups` 的 `decision`、`dueAt`；查不到就先問醫師）。新資料庫不知道他來過，回診頁會一直說他還沒約。

   只記編號、時間、狀態、日曆上有沒有那一格，不寫姓名。**決策者簽收**，並寫下日曆那幾格**留到哪一天**：那是系統外唯一的紀錄，在那之前
   誰都不可以刪。「取消舊時間」的那一格留不住：取消之後，系統會把它改回舊時間、標成取消，所以他到診的時間一定要寫在這張紙上。
   涉及完成的看診時，也要告訴算薪資的人。
10. **列「要打電話的客人」清單。** 有些客人，舊系統會提醒櫃台去聯絡，新資料庫卻不知道。看舊資料庫，符合任何一條就列，每一位寫姓名、電話、
    生日月日、國籍、為什麼要打。**兩種不列：** `contact.settledAt` 有值的，已經聯絡過，或客人說了不要再聯絡；已經封存的客人（舊資料庫
    `patients` 的 `archivedAt` 有值），舊系統的回診頁也不會有他。
    - **診所改期或取消、還沒告訴客人的：** 查 `appointments`，條件 `updatedAt` `>=` `<開始時間>`，看 `contact`：`reason` 是 `rescheduled`
      （改期）或 `cancelled`（取消），而且 `openedAt` 也在 `<開始時間>` 之後。**新預約和原本就有的都要看**，改走又改回、不用重做的也算。
      再寫客人知道的時間（`contact.previousStartsAt`）和現在的時間（`startsAt`）。
    - **醫師要他回診、還沒約的：** 查 `patient_follow_up_states`，條件 `updatedAt` `>=` `<開始時間>`，留下 `required` 是 `true`、沒有
      `activeFollowUpAppointmentId` 的。這裡的 `contact.settledAt` 有值，還要 `contact.openedAt` 和 `updatedAt` 一樣，才算聯絡過。
      加寫醫師希望哪一天（用 `sourceAppointmentId` 查 `follow_ups` 的 `dueAt`，換成台北；沒有就寫「沒指定」）。
    - **看完了、還沒登錄醫師指示的：** 第 9 點的預約裡，`status` 是 `completed`、用同一個編號查不到 `follow_ups` 的；或 `status` 還是
      `arrived`、看診時間已經過了的（來了，沒有按完成）。先問醫師要不要回診。
    - **沒有來、或過了時間沒有人處理的：** 第 9 點的預約裡，`status` 是 `no_show`、`confirmed`、`cancellation_requested` 的。

    **列完對一次。** 切換前抄下來的舊系統回診頁（§4.3.1 步驟 2），上面每一位都要找得到下面其中一個，都沒有就是漏了，補進來：
    - 在這張紙上；
    - 在第 7 點的紙上，重做之後新的回診頁會自己出現他；
    - 還原時間點之前就在回診頁上，之後沒有動過。

    這張紙交給櫃台，也給決策者看，規矩和第 6 點一樣。

舊資料庫讀不到、列不出清單時：記成「沒有驗證」，不能正式開放，交決策者。

**第二步：在新資料庫重做**（短暫開放之後馬上做）

**先看一次時間。** 「還要來的客人」清單列好之後，看診時間才過了的，現在移到「過去、系統補不回」清單（原本就有、改期改到那個時間的，加寫
「取消舊時間」），也寫進「要打電話的客人」清單：先問櫃台他有沒有來，來了就問醫師要不要回診。做到一半才過時間的，也這樣做。

1. **先做諮詢師名單，再發布休診與營業時間**（表裡有的話），不然客人會約到已經改成休診的日子。內容照舊資料庫的 `schedules`。
   還有客人約在要休診的那天，系統會擋下發布，說有預約會失去時段。照紙上做完再發布：
   1. 紙上寫**取消**、**刪除**的先做掉，寫**取消舊時間**的也是（第 4 點之 1）。
   2. 紙上寫**改期**的，先改到紙上的時間，**不要取消**。
   3. 改去的時間也是還原時間點之後才加開的，系統現在還沒有那個時段，要**分兩次發布**：第一次只發布加開的時間，不要放休診；
      改完期，再發布第二次，把休診加上去。
   4. 擋住的是紙上沒有的預約（例如剛剛才約進來的），打電話和客人改時間。
2. **其他的照原本的時間先後，一筆一筆做。** 做法見[管理者操作手冊](manager-operations-manual.md)第 5 節；原因選原本紀錄的 `reasonCode` 那一種。
   - 取消預約、刪除單筆預約：在工作臺打開那筆預約。客人還有未來的預約就不能封存，所以封存他之前要先做完這兩種。
     他還有到診、完成、爽約或備註要重做的，也先做完再封存：封存之後，工作臺的名單看不到他的預約。
   - 封存、取消封存、法律保全：在「封存與刪除」頁用「找患者」選人。
   - 刪除單筆預約被擋、說客人有法律保全：先停，交決策者，不要為了刪它去解除保全。
   - 改過期、後來又取消的：直接取消，不用先改期。
   - 合併：在「待確認的新紀錄」選。清單上沒有那一筆，代表它是還原時間點之後才建立的，等第 4 步補建預約之後再合併。
   - 一位客人在清單上的**最後一筆是永久刪除**時，他前面的合併、封存、取消封存都不用重做，直接做第 3 步。
3. **永久刪除**，清單上每一個編號：
   1. 看新資料庫 `patients` 的那一份。`legalHold` 是 `true`，就先解除法律保全：能刪掉，代表當時已經解除了。
   2. `archivedAt` 有值，而且 `restorableUntil` 已經過了：主管按 **重新登入並永久刪除**。
   3. 其他的現在刪不了，照下面「封存未滿 30 天」。
   4. **永久刪除不能復原，按之前核對姓名、電話末 3 碼、生日、最近的預約。** 兩筆看起來一樣、分不出來時先停，請工程師確認
      （兩筆都在清單上的，先刪哪一筆都可以）。每刪一位，
      工程師馬上查那個編號真的不見了，再做下一位。
4. **把還要來的客人補回來**，照第一步第 7 點的紙，馬上做，不要等到 §6：
   1. **先取消舊時間，再改期。** 寫「取消舊時間」的，在工作臺取消新資料庫那一筆，選 **客人要取消的**：診所沒有取消他，選另一個會多
      出一件要打的電話。其他的改到紙上的時間，空出來的時段才能給別人。被清單上另一筆占著的，先做那一筆再回來。
   2. **再做到診、完成、爽約和回診決定。** 一定要在補建之前：看診沒有完成、回診決定沒有存，系統不讓這位客人約回診，
      他的電話也可能還被原本那一筆占著。
      當天和已經過去的，都可以在新資料庫裡那筆預約上再按一次。完成的時間會記成**今天**，薪資照它算月份；
      跨月的先告訴算薪資的人再按。
      按了完成，再照紙上重存回診決定。
      寫「改醫師指示」的，在回診頁「醫師要他回診，還沒約」找到他：這次醫師說不用回診就按 **不用回診**，還要回診就按 **調整**，改成紙上的日期。
   3. **補建之前，先在 Google 日曆把舊格標出來。** 紙上寫「有舊格」的每一筆，在 Google 日曆打開那一格，標題最前面加一個「舊」字，
      其他都不要動。補建之後新舊兩格的時間和標題會一樣，靠這個字才知道 §6 要刪哪一格。只改標題，不會多開卡片，預約也不會變。
   4. **再補建新預約。** 先找這位客人在那個時間有沒有預約，沒有才建立，照紙上填。服務照舊資料庫填，查不到才填止鼾。
      新的預約編號會和原本不一樣。回診的從名單選那位客人。
      - **名單上沒有這位客人**（還原時間點之後才第一次來、當天看完又約了回診）：在「建立預約」選 **回診**，
        「這位客人在系統裡有看診紀錄嗎？」選 **沒有，系統上線前來過**，再照紙上填姓名、電話、生日、國籍和時間。這不是事實，
        只是系統現在能補的做法，所以**每一筆都寫進還原紀錄**：哪一筆、為什麼（負責人 2026-12-28 同意，見
        [登記簿](../product/phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)「補不回來的回診」，編號 `OWNER-ANSWERS-2026-12-28`）。約診小編看不到這個選項，要櫃台或主管做。
      - **名單上有他、系統卻說他不能約回診：** 他在「過去、系統補不回」清單上、已經看完的（例如寫「取消舊時間」的），是同一種情況：看診在還原
        時間點之後，系統不知道。一樣選 **沒有，系統上線前來過**，寫進還原紀錄。不在那張清單上的先停，交決策者。
   5. 時段已經被別人約走的，打電話和客人改時間，把新時間寫在紙上。
   6. **補建之後才能做的：** 還原時間點之後才建立的客人，法律保全、注意標記、合併現在做。設完法律保全，請工程師查那位客人的 `legalHold` 是 `true`。
      他只有過去的預約、補建不出來的，系統裡沒有地方可以設：交決策者，而且舊資料庫**不可以刪**。
   7. 其他的照紙上再做一次：已到診、等櫃台確認的取消、備註、諮詢師、誰在追、聯絡的結果。
      **聯絡的結果一定要在第 5 點打電話之前做完**，不然會又打給聯絡過的客人，或說了不要再聯絡的客人。新資料庫的回診頁上有他的，照紙上的
      結果再記一次；回診頁上沒有他的不用記。
5. **照「要打電話的客人」清單打電話。** 櫃台做，當天打完。**先看新資料庫的回診頁：** 上面已經有他的，在那一頁處理，紙上劃掉。剛才重做的
   診所改期和取消，會自己出現在那裡。其他的照紙上打：
   - 要回診的：問好時間，照第 4 點之 4 約回診：名單上有他就從名單選，沒有就選 **沒有，系統上線前來過**，並寫進還原紀錄。還沒約成的，把下次哪天打寫在紙上，留到約成為止；
     新資料庫的回診頁看不到他。
   - 約成的客人，這時才出現在新資料庫。法律保全、注意標記、合併的清單上有他，約完馬上做第 4 點之 6。
   - 診所取消的：告訴客人。診所改期的：告訴他現在是哪一天、幾點。沒有來的：問要不要再約。
   - 打完在紙上寫結果。

**這段時間客人的預約會進來，有沒有影響：**

- 其他客人的預約不受影響。還沒重做的單筆預約會先占著時段，刪掉或取消之後才空出來。
- 要刪的那位客人剛好又來約，而他在新資料庫是**已封存**的：系統會另開一筆新紀錄、標「待櫃台確認」。照樣刪舊的那一筆，新的預約不受影響；
  刪完再到那筆預約按 **舊資料已刪除**。
- 他在新資料庫是**沒有封存**的（用較舊的備份才會）：新預約會掛在舊的那一筆上，封存會被擋。不要替客人取消，停下來交決策者。

**封存未滿 30 天，系統會拒絕永久刪除：**

- **用七天內的時間點還原，不會碰到。** 能永久刪除，代表那時已經封存滿 30 天；還原時間點最多早七天，所以客人在還原時間點就已經封存
  超過 23 天，還原回來還是同一個封存日期，現在也已經滿 30 天。
- **用備份還原，而備份比封存那一天還早，才會碰到。** 這時客人回來是沒有封存的；重新封存的話，30 天從今天重新算。
- **碰到就停在這裡，由決策者逐案決定。** 這不算過，也不能自己先往下做。給決策者看：客人編號（不寫姓名）、原本哪一天刪的、現在為什麼刪不掉、
  重新封存的話哪一天才能刪。每一位的決定、誰追、哪一天之前，寫進還原紀錄並簽名。

**怎樣算過**（工程師逐一查新資料庫，少一個都不能正式開放）：

- 永久刪除清單上的每一個編號，包括併進來的：`patients` 沒有這一份，`appointments` 用 `patientId` 等於它也查不到。
  刪不掉的不算過，要有決策者逐案簽名的決定。
- 「還要來的客人」清單的每一筆，在新資料庫都找得到：改期的 `startsAt` 相同；新預約有一筆同一個人、同一個時間的。找不到的寫明原因
  （例如客人改了時間、客人說不來了）。
- 「過去、系統補不回」清單有決策者的簽名，和日曆那幾格留到哪一天。寫「取消舊時間」的，新資料庫那一筆 `status` 是 `cancelled`；寫「改醫師
  指示」的，`patient_follow_up_states` 裡他的 `required` 和紙上一樣。
- 「要打電話的客人」清單每一位：新資料庫的回診頁上有他，或紙上有結果，或寫了誰追、哪一天再打。
- 用「沒有，系統上線前來過」補建的每一筆，還原紀錄都有寫。
- 刪掉的每一筆單筆預約：`appointments` 沒有這一份。取消的每一筆：`status` 是 `cancelled`。
- 封存、取消封存、法律保全：每一位客人停在他最後那一筆的樣子（`archivedAt` 有沒有值、`legalHold` 是不是 `true`），包括補建之後才設的。
- 下面第一張表有發生的每一列都做完，或寫明為什麼做不到、誰追。寫「§6」和「§4.5 第 3 項」的是之後才做，這時只要列在清單上。

驗證沒過、換一份還原重來時，先照 §4.3.1 步驟 7 最後一段把開放期間的動作併進清單，再對新的那一份把這一整節做一次。

**會倒回去的動作**（查法同第一步：到舊資料庫看那個集合，時間用 `<開始時間>`；時間那一欄是 `at`，`audit_events` 和 `calendar_pilot_audit_events`
是 `occurredAt`，其他不一樣的寫在那一列。「主管」「負責人」是要按按鈕或做決定的人）：

| 動作 | 怎麼找 | 怎麼補 | 補完怎麼驗 | 補不回，由誰決定 |
| --- | --- | --- | --- | --- |
| 永久刪除客人 | `bd_retention_log`：`permanent_delete` | 第二步第 3 點 | `patients`、`appointments` 都查不到他 | 決策者逐案（封存未滿 30 天） |
| 封存、取消封存（包括系統到期自己封存的） | `bd_retention_log`：`archive`、`restore` | 第二步第 2 點 | `patients` 的 `archivedAt` 有沒有值，和舊資料庫一樣 | 決策者 |
| 設定、解除法律保全 | `bd_retention_log`：`legal_hold` | 第二步第 2 點；新客人在第 4 點之 6 | `patients` 的 `legalHold` 和舊資料庫一樣 | 決策者；那位客人補建不出來時，舊資料庫不可以刪 |
| 合併客人 | `bd_retention_log`：`confirm_identity` | 第二步第 2 點 | `patients` 只剩留下的那一位 | 決策者 |
| 刪除單筆預約 | `audit_events`：`appointment_deleted` | 第二步第 2 點 | `appointments` 沒有這一份 | 決策者（有法律保全的） |
| 取消預約（員工或客人） | `audit_events`：`appointment_cancelled` | 第二步第 2 點 | `status` 是 `cancelled` | 決策者 |
| 客人提出取消，等櫃台確認 | `audit_events`：`cancellation_requested` | 櫃台先確認：要取消就取消，客人改變主意就不動 | 那筆預約是 `cancelled`，或紙上寫了客人要留 | 主管 |
| 新預約 | `appointments` 的 `createdAt`；`audit_events`：`appointment_confirmed` | 還要來的：第二步第 4 點。過去的：第一步第 9、10 點 | 同一個人、同一個時間有一筆 | 決策者簽收「過去、系統補不回」清單 |
| 改期 | `audit_events`：`appointment_rescheduled` | 第二步第 4 點之 1；擋住休診的先做。改到的時間已經過了的，取消舊時間 | `startsAt` 和舊資料庫一樣；取消舊時間的是 `cancelled` | 改到過去的：決策者簽收「過去、系統補不回」清單 |
| 到診、完成、有沒有帶健保卡 | `audit_events`：`appointment_arrived`、`appointment_completed`、`appointment_completed_without_nhi_card`、`appointment_nhi_card_missing_recorded`、`appointment_nhi_card_missing_cleared` | 第二步第 4 點之 2 | `status` 和舊資料庫一樣；沒帶健保卡的標記一樣 | 新預約補不回：決策者，並告訴算薪資的人 |
| 爽約 | `audit_events`：`appointment_no_show` | 在那筆預約再按一次 | `status` 是 `no_show` | 新預約補不回：決策者；電話照打 |
| 更正爽約、到診改回 | `audit_events`：`appointment_no_show_corrected`、`appointment_arrival_corrected` | 直接按到舊資料庫最後的狀態。新資料庫已經是爽約或到診的，只有當天能更正 | `status` 和舊資料庫一樣 | 過了當天：主管，寫進檢討；影響薪資的告訴算薪資的人 |
| 備註、指派諮詢師 | `audit_events`：`appointment_notes_updated`、`appointment_consultant_assigned` | 照舊資料庫 `appointments` 現在的內容再存一次 | 打開那筆預約看，內容一樣 | 主管 |
| 醫師的回診決定 | `audit_events`：`follow_up_decided`；內容在 `follow_ups`、`patient_follow_up_states` | 第二步第 4 點之 2（舊客人來看的是新約的回診，改他上一次的指示）；新客人用第 5 點打電話 | `follow_ups` 的 `decision`、`dueAt` 一樣；新客人有回診預約或紙上有結果 | 決策者 |
| 登記聯絡結果（包括「不要再聯絡」） | `audit_events`：`contact_outcome_recorded`；結果在 `appointments` 或 `patient_follow_up_states` 的 `contact.lastOutcome` | 第二步第 4 點之 7，打電話之前做完：在回診頁照原本的結果再記一次 | 回診頁那一位的「上次結果」一樣；已經聯絡到、不要再聯絡的不在上面 | 主管 |
| 改「誰在追」 | `audit_events`：`contact_owner_changed` | 諮詢師名單做完之後，在回診頁那一位的「誰在追」再選一次 | 回診頁顯示的人和舊資料庫一樣 | 主管 |
| 發布休診與營業時間 | `schedules` 的 `current`；`audit_events`：`schedule_published` | 第二步第 1 點 | `schedules` 裡 `schedule` 的內容和舊資料庫一樣 | 負責人 |
| 判定「不是同一人」「舊資料已刪除」 | `audit_events`：`identity_review_not_same_person`、`identity_review_old_record_deleted` | 在那筆預約再按一次 | 那筆預約不再寫「待櫃台確認」 | 主管 |
| 加上、解除注意標記 | `audit_events`：`patient_flag_set`、`patient_flag_cleared` | 在那筆預約重做；原因不在紀錄裡，看舊資料庫的 `patients`。新客人等補建完 | 預約卡片上有（或沒有）注意標記 | 主管 |
| 新增、改名、停用、恢復諮詢師 | `consultants`；`audit_events`：`consultant_created`、`consultant_updated` | 在「人員與權限」照舊資料庫的名單補。要在指派諮詢師、改「誰在追」之前做；補的人編號會和原本不同，用名字認 | 名單的人數、名字、停用的人都一樣 | 主管 |
| 公告 | `announcements` 的 `current`；`audit_events`：`announcement_saved` | 在公告設定重存或收回；內容看舊資料庫 | 首頁看到的公告和舊資料庫一樣 | 主管 |
| 建立、撤銷匯出檔 | `bd_export_jobs`；`bd_export_log`：`created`、`revoked` | 撤銷過的：在「最近的匯出」打開那一份，再按 **撤銷匯出**。新建立的：還要用才重新匯出一次 | 撤銷的那一份 `revokedAt` 有值 | 主管 |
| 確認正式上線日、確認尾款、更正上線日 | `bd_milestones`；`bd_milestone_acknowledgement_log`：確認的看 `milestoneId` 是 `formal_launch` 或 `final_payment`，時間是 `acknowledgedAt`；更正的 `action` 是 `launch_date_corrected`，時間是 `correctedAt` | 照這個順序：先確認上線日，再更正上線日，最後才確認尾款（尾款確認後就不能更正上線日）。負責人確認後，在「用量與匯出」頁做 | 頁面上的上線日和尾款狀態和舊資料庫一樣 | 負責人。確認的時間會變成今天，原本的時間寫進還原紀錄 |
| 開立合作終止通知 | `bd_terminations`、`bd_termination_guards`；`bd_termination_log`：`created` | **先問負責人，不要自己重開。** 通知日期只能是當天，重開等於 30 天從今天重算。負責人同意才在「合作終止」頁再開 | 「合作終止」頁有這一案，或還原紀錄有負責人的決定 | 負責人：重開，還是照原本的書面日期另外處理 |
| 登記收據、送結案審查、取消終止通知 | `bd_termination_export_receipts`；`bd_termination_log`：`acknowledged`、`close_review_requested`、`cancelled` | 主管在「合作終止」頁照原本的順序重做：先登記收據，再送結案審查；取消的就取消。資料返還要先有同一份匯出檔 | 那一案的狀態和收據和舊資料庫一樣 | 負責人：匯出檔已經不在、30 天要重算的 |
| 從日曆上手打的格子建立的預約 | `calendar_event_takeovers`、`calendar_event_takeover_events`（時間看 `claimedAt`） | 照新預約補建，不要再按原本那張卡片。舊格就是手打的那一格，一樣先加「舊」字，§6 再刪（未演練） | 日曆上只剩補建的那一格 | 主管 |
| 處理日曆審核的卡片 | `calendar_pilot_candidates`；`calendar_pilot_audit_events`（時間看 `occurredAt`）：`calendar_candidate_accepted`、`calendar_candidate_rejected`、`calendar_candidate_accept`、`calendar_candidate_reject`、`calendar_candidate_resolve_system`、`calendar_candidate_resolve_google`、`calendar_candidate_corrected` | §6。處理時改到的預約，已經在上面的取消、改期裡 | §6 第 7 步 | 主管 |
| 對接手提醒按「知道了」 | `audit_events`：`calendar_takeover_notice_acknowledged` | 提醒又出現時再按一次 | 日曆審核頁沒有那一條提醒 | 主管 |
| 開啟、停用、續期、換日曆來源 | `calendar_pilot_configuration`、`calendar_pilot_sources`；`calendar_pilot_audit_events`：`calendar_pilot_activated`、`calendar_pilot_disabled`、`calendar_pilot_expiry_extended`、`c1_calendar_sync_bootstrapped`、`c1_calendar_sync_renewed`、`calendar_source_preflight_requested`、`calendar_source_activated` | §4.5 第 3 項。換過來源的先不要恢復同步，請工程師處理 | `calendar_pilot_configuration` 的到期日、開關、來源是現在該有的樣子 | 負責人 |
| 一次性清理舊卡片的工具 | `calendar_pilot_audit_events`：`calendar_pilot_stale_candidates_superseded`、`calendar_pilot_legacy_candidates_superseded` | 卡片又出現時，工程師照當時的核准重新申請再跑 | 日曆審核頁沒有那些舊卡片 | 負責人 |
| 還沒送出的日曆工作 | `outbox_jobs`、`calendar_pilot_outbox` | §4.3.1 步驟 7.7、7.8；§4.5 第 3 項 | `pending`、`in_progress` 是 0 筆 | 決策者與工程師 |
| 重設驗證器、給人重新綁定、綁定、結束登入 | `staff_step_up_factors`、`staff_step_up_permits`、`calendar_pilot_sessions`；`staff_step_up_audit`（時間看 `at`）：`reset`、`permit_created`、`enrolled`、`session_revoked`、`ended`、`sessions_ended` | §4.5 第 1 項：全部登入都結束，重設過的再重設；綁定的人重新綁定 | 每個帳號試跑都是 0；重設過的人用舊手機驗證不過 | 負責人；沒清完不能開放 |
| 停止寫入 | `platform_controls` 的 `maintenance` | §4.3.1 備妥表的 A | `state` 是 `paused` | 決策者 |
| 每月用量的計數 | `bd_usage_events`（時間看 `occurredAt`） | 不能補。看那個月的用量時，連舊資料庫的筆數一起看；補建的預約會多算一次 | 還原紀錄寫了哪一段時間的用量不準 | 負責人 |
| 操作紀錄本身 | 上面每一個 `_log`、`audit_events`、`_audit` 結尾的集合 | 不搬。重做時會留下新的一筆，時間是今天 | 還原紀錄寫了原本的紀錄在哪一個資料庫 | 決策者：刪舊資料庫之前（§4.6）決定要不要另外留 |

**不用做的**：

| 紀錄 | 為什麼不用做 |
| --- | --- |
| `bd_retention_log`：`patient_search` | 只是查過客人，沒有改資料 |
| `bd_export_log`：`downloaded` | 只是下載過，沒有改資料 |
| `staff_step_up_audit`：`enroll_started`、`enroll_failed`、`verify_failed`、`verified`、`locked`；`staff_step_up_attempts`、`staff_step_up_pending` | 登入過程的紀錄。鎖住最多 4 小時會自己解開，而且全部的人都要重新登入 |
| `authorization_denial_events`、`rate_limit_state` | 被擋下的操作和次數限制，沒有改資料 |
| `audit_events`：`case_manager_assigned`、`case_manager_reassigned`、`payroll_period_closed`、`payroll_adjustment_recorded` | 系統現在沒有會寫這四種紀錄的功能 |
| `slots`、`patient_booking_guards`、`phone_booking_guards`、`patient_lookup_index_v2`、`idempotency_keys` | 時段、防重複和找人用的資料，重做預約時系統會一起寫好 |
| `calendar_pilot_audit_events`：`calendar_external_change_detected`、`calendar_candidate_created`、`calendar_candidate_superseded`、`calendar_candidate_unmatched`、`calendar_sync_token_410_recovered`、`calendar_mapping_repaired`、`calendar_projection_restored`、`calendar_reconciliation_conflict`、`calendar_worker_lease_auto_unlocked` | 日曆同步自己記的。恢復同步後會重新讀一次日曆，該開的卡片會再開 |
| `calendar_pilot_mirrors`、`calendar_watch_channels`、`activation_copy_pages`、`calendar_pilot_lease_recovery`、`calendar_pilot_preflights`、`calendar_pilot_idempotency` | 日曆同步自己用的資料，恢復同步後會自己更新 |
| `calendar_pilot_audit_events`：`synthetic_appointment_create`、`synthetic_appointment_reschedule`、`synthetic_appointment_cancel`；`calendar_pilot_appointments`、`calendar_pilot_projections`、`calendar_pilot_availability_blocks`、`calendar_pilot_patients`、`calendar_pilot_patient_guards` | 只有日曆試用的合成資料，不是診所的預約。會不會寫日曆，§4.5 第 3 項已經看過 |
| `bd_export_chunks`、`return_sessions`、`calendar_invariant_runs` | 到期會自動清除；自動清除的設定要重新設，見 §4.3.1 備妥表的 D |
| 停用員工帳號、從員工名單拿掉 | 不在資料庫，不會倒回去。每次操作都會重看名單 |

### 4.6 清理用不到的資料庫

> **未演練。** 刪掉就救不回來。由決策者書面核准資料庫名稱之後，負責人執行；本文件不授權執行。

還原出來的每一份都有客人資料，包括已經刪除的客人，而且照 §4.3.1 的 E 每天還在產生新的備份。

| 哪一個 | 什麼時候可以刪 | 期限 |
| --- | --- | --- |
| 驗證沒過、換掉的還原副本；沒有切換過去的副本 | 開放過的，先把開放期間的動作併進清單（§4.3.1 步驟 7 最後一段） | 正式開放後 7 天內 |
| 原本的資料庫（出事的那一個） | §4.5.1 與 §6 都算過、「過去、系統補不回」清單簽收、「要打電話的客人」清單有結果、沒有只存在這裡的法律保全客人、決策者決定好還原時間點之後的操作紀錄要不要另外留、至少留了 7 天、調查與通報也不再需要它 | 條件都成立後 7 天內 |

期限的 7 天是建議值，由決策者核准時確認。原本的資料庫是 `(default)` 時，Terraform（`c5-firestore`）還管著它，不要照下面刪，請工程師先提出設定
怎麼改，另外核准。

1. **確認沒有人在用它。** 私有設定檔的 `firestore_database_id` 不是它，§4.3.1 步驟 6 的查詢裡三個服務也都不是它。
2. **先停備份。** 列出排程，一個一個刪；再列出它已經產生的備份，也一個一個刪：

   ```bash
   gcloud firestore backups schedules list --database=<要刪的資料庫> --project=<C1 專案編號>
   gcloud firestore backups schedules delete --backup-schedule=<排程編號> --database=<要刪的資料庫> --project=<C1 專案編號>
   gcloud firestore backups list --location=asia-east1 --project=<C1 專案編號> --format='table(name,database,snapshotTime,expireTime)'
   gcloud firestore backups delete --backup=<備份編號> --location=asia-east1 --project=<C1 專案編號>
   ```

   **算過：** 第一個指令是空的；第三個指令沒有 `database` 是它的。**原本的資料庫只刪排程，備份留著自然過期**（§5），還可能要用。
   官方文件沒有寫刪掉資料庫之後備份會怎樣，所以自己刪、自己看。
3. **再關刪除保護，刪掉：**

   ```bash
   gcloud firestore databases update --database=<要刪的資料庫> --no-delete-protection --project=<C1 專案編號>
   gcloud firestore databases delete --database=<要刪的資料庫> --project=<C1 專案編號>
   ```

   問要不要繼續時，核對名稱再回答。
4. **確認：** `gcloud firestore databases list --project=<C1 專案編號>` 沒有它，現在用的那一個還在，工作臺打得開。
   把名稱、時間、誰核准寫進還原紀錄。

官方文件（2026-12-28 查）：
[刪除保護](https://docs.cloud.google.com/firestore/native/docs/manage-databases)、
[databases delete](https://docs.cloud.google.com/sdk/gcloud/reference/firestore/databases/delete)、
[backups schedules delete](https://docs.cloud.google.com/sdk/gcloud/reference/firestore/backups/schedules/delete)、
[backups delete](https://docs.cloud.google.com/sdk/gcloud/reference/firestore/backups/delete)。

## 5. 備份與「刪除權」的衝突

患者要求刪除資料時，備份裡仍然有他的資料。這不是疏漏，是備份的本質。處理方式：

- 從**線上資料**刪除，並記錄刪除稽核事件；
- 備份中的副本隨保留期限自然過期，期間**不得**用於還原個別資料；
- 若必須從備份還原，還原後照 [§4.5.1](#451-重新套用還原時間點之後的刪除) 重做還原時間點之後的每一筆刪除，做完才能正式開放。
  清單來自舊資料庫的 `bd_retention_log`（只有編號、原因代碼與時間），所以舊資料庫在清單列完、重做完之前不可以刪（§4.6）。

這份例外處理必須寫進隱私政策，由法務確認（D-001～D-003）。工程端不能自行決定
「備份可以留多久」。

## 6. 還原後，日曆和預約不一樣怎麼辦

還原只換資料庫，Google 日曆不會跟著回到過去，所以兩邊一定會有幾筆不同。

**系統現在不會自己補齊。** 每晚的日曆比對只說有幾筆不同，不補、不刪；目前也沒有「一次重建整本日曆」的工具。
現在做得到的是把日曆讀回同步打開，由員工一張一張處理卡片。

> **先補預約，再刪日曆。** 日曆上有我們的標記、資料庫卻沒有這筆預約的那幾格，是**還原時間點之後才約的客人**。
> 他們當天會來。§4.5.1 已經照舊資料庫補建過，這裡是對日曆、抓漏掉的。沒有確認預約補建回來之前，**不可以刪掉那一格**。
> 還原之後，[日曆同步失敗](calendar-sync-failure.md)「診所已經沒有的預約，日曆上還有一格」那一節的刪除步驟先不要用。

**先做完 [§4.5.1](#451-重新套用還原時間點之後的刪除)，再做這一節。** 不然刪除過、取消過的預約會被當成「日曆上少了」，又寫回日曆。

**步驟**（只在模擬器試過卡片會怎麼出現；在雲端未演練）：

1. V6 跑完後，照 [日曆同步失敗](calendar-sync-failure.md)「夜間日曆比對」列出是哪幾筆：
   - `one_main_event`：預約還在，日曆上少了那一格。
   - `no_orphan_events`：日曆上有我們的一格，資料庫沒有這筆預約。
   - `event_matches_booking`、`reschedule_events`、`follow_up_events`：時間、狀態、改期或回診提醒不同。
   - `delivery_in_time`：有日曆工作沒送成功。這可能是還原當下就有的（§4.3.1 步驟 7.8 記下的 `dead_letter` 筆數）。照
     [日曆同步失敗](calendar-sync-failure.md)「重送一筆死信」處理，重送要負責人核准；處理完才會變 0。
2. 新資料庫**正式開放**、§4.5 第 3 項看過之後，恢復 `internal-test-calendar-sync` 與 `internal-test-outbox-drain` 兩支排程（指令見 §4.2
   「恢復寫入」）。等 5 到 10 分鐘，日曆審核頁會出現卡片。先告訴櫃台這是還原造成的。
3. **先處理日曆上多出來的那幾格。** 它們的卡片標題是「診所自己的一筆預約現在讀不到」。補建的預約編號不一樣，所以清單上寫「有舊格」的
   每一筆都會有一張；寫「沒有舊格」的不會有。已經看完或取消的新預約，日曆上有那一格的也會有一張。由主管做，當天做完，順序不能換：
   1. 到 Google 日曆打開那一格，看它是哪一種：
      - 在「過去、系統補不回」清單上：**不要刪**，留到決策者寫的那一天。卡片按 **標記已處理**，這一格就做完了。
      - 標題開頭是「舊」的，而且工作臺找得到這位客人同一個時間的預約（§4.5.1 補建的），或紙上寫了他改到別的時間：往下做。
      - 標題寫著已取消的：不用補建。先看「要打電話的客人」清單，要告訴客人的打完了，就跳過 2，按 **標記已處理**，再刪掉那一格。
      - 都不是，而且時間已經過了：補不回來。加進「過去、系統補不回」和「要打電話的客人」兩張清單，這一格留著，照上面第一種做。
      - 都不是，時間還沒到：漏掉了，這段時間在系統裡是空的，馬上補建。**平常看到這張卡片不要再新增預約，還原之後相反**；卡片不會提醒，
        要先跟櫃台講清楚。照那一格的時間、姓名、電話、生日月日、國籍、初診或回診、服務填，日曆上沒寫的查舊資料庫；時段已經被約走的，
        打電話改時間。補建前一樣先在舊格標題加「舊」。
   2. 確認日曆上已經有這筆預約新的一格，才回卡片按 **標記已處理**。
   3. 最後才到 Google 日曆刪掉標題開頭是「舊」的那一格。**刪錯了**（刪到沒有「舊」的那一格）：會出現一張預約在日曆被刪除的卡片，
      一律按 **保留診所預約**，系統會把那一格寫回去；不要按 **取消這筆預約**。
4. **日曆上少了的那幾格：** 卡片寫預約在日曆被刪除時，先確認客人是不是在還原時間點之後取消的。還要來的，按
   **保留診所預約**，系統會把那一格寫回去；真的取消了，按 **取消這筆預約**。
5. **時間不同的：** 先問清楚哪一邊是最新的。還原時間點之後改過期的客人，通常日曆那邊才是對的，按
   **採用 Google 的時間**。日曆上的時間已經過了，按了不會成功：他是漏掉的「取消舊時間」，照 §4.5.1 第一步第 9、10 點補列，再照第二步
   第 4 點之 1 取消。取消之後等 5 到 10 分鐘，卡片會自己消失；還在的話，按 **保留診所的時間**。要約回診的，**取消之後才約**，
   不然系統會說這支電話已經有預約。
6. **沒有卡片、比對卻說不同的，一格一格看標題：**
   - **標題開頭是「改期」的：** 工程師到新資料庫的 `appointments` 看那筆預約的 `calendarRescheduledFrom`（改過哪些時間，UTC）。
     有這個時間的，留著。沒有這個時間的，或新資料庫根本沒有那筆預約的，**直接到 Google 日曆刪掉那一格**。改過兩次、改完又取消、改走又改回、
     新預約改過期的，都會多出這種格子；讓預約再變更一次沒有用。刪「改期」那一格不會開卡片，預約也不會變。
     在「過去、系統補不回」清單上的那筆預約，先留到決策者寫的那一天。
   - **回診提醒，而新資料庫沒有那次看診，或那次看診是取消的（取消舊時間）：** 先確認這位客人的回診已經補建，或「要打電話的客人」清單有
     結果，再直接刪掉。
     看診還在的，重存那筆回診決定。
   - **寫著已取消、工作臺卻還在的：** 漏了重做的取消，在工作臺取消它。
   - **其他的：** 讓那筆預約再變更一次，做法見 [日曆同步失敗](calendar-sync-failure.md)「操作步驟」第 4 步。
7. 等 10 分鐘，再跑一次 V6 的日曆比對。**算過：** `incomplete` 是 `false`，而且剩下的每一筆差異都在簽收過的「過去、系統補不回」清單上；沒有那張清單的，
   `violations` 就是 0。有清單以外的，回第 1 步看是哪幾筆，不要為了變成 0 去刪清單上的那幾格。那一格過了 30 天，比對就不會再算它。

員工自己在日曆上建立、沒有我們標記的行程，比對不會算，系統也不會動。

## 7. 演練要求

**每季一次**，並在下列時機額外執行：

- 後續 C5/C6 Firestore／runtime slice 各自取得獨立 deployment authority 與
  apply approval，並首次實際建立含 Firestore 的 cloud staging 之後；C1
  isolated-foundation authority 本身不觸發此演練；
- 正式上線前（列入證據包，Stage 6）；
- 任何改動備份設定、資料模型或 PITR 視窗之後。

符合季度／上線 gate 的演練必須是**真的從 cloud backup／PITR 還原**，不是「確認
備份檔存在」，也不是 Emulator logical copy。通過條件是 §4.4 的 V0～V6 全部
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
| V0～V6 | 各項通過／失敗 |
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
- [worker 執行與對帳計畫](../architecture/worker-runtime-and-reconciliation-plan-2026-07-24.md) — 對帳的原始計畫，其中「會補、會取消」還沒有做
- [台灣隱私法規基線](../security/taiwan-privacy-legal-baseline.md) — 保存、刪除與通報義務
