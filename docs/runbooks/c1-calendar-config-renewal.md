# C1 日曆設定續期手冊

**適用範圍：** C1 專案 `beauessence-clinic-stg-c1a01` 的 `calendar_pilot_configuration/active`
（合成來源 `c1_synthetic_calendar`、專用測試日曆）。
**不適用：** CAL-PILOT staging（已到期，見 [CAL-PILOT 手冊](cal-pilot-30-day-bidirectional-sync.md)）、
正式日曆、真實資料。

**授權：** 本手冊不授權任何雲端操作。續期在窗口內由主代理準備指令，負責人對該窗口的雲端變更核准後才執行；
session 不自行對雲端執行腳本。依據：[決策登記簿](../product/phase-1-decision-register.md)
`PHASE1-FIX-PLAN-DECISIONS-2026-12-02` D3（窗口 2 提前續期）與 `APPROVAL-RC-2026-11-14`（上限 2026-12-31）。
D3 只授權續期；續期時打開同步開關要負責人另外核准（見第 1 節第 5 步）。

**執行前：** 操作者先在本機用自己的帳號設好 ADC（`gcloud auth application-default login`，腳本經
firebase-admin 使用），並以 `gcloud auth login` 登入（讀回指令用 `gcloud auth print-access-token`）。
不用金鑰檔。

工具：`scripts/c1-calendar-sync-bootstrap.mjs --renew-expired`。旗標名稱沿用舊名，
現在到期前、到期後都可續期。

## 腳本行為

- 交易前先數待審候選（`calendar_pilot_candidates` 的 `pending`）與待送工作（`calendar_pilot_outbox`
  的 `pending`／`processing`），在 stderr 印一行 `{"pendingCandidates":N,"queuedOutboxJobs":M}`。
  數不出來就中止，不寫入。
- 同一筆 Firestore 交易內：讀設定與來源，驗證後只改 `expiresAt`，並新增一筆
  `c1_calendar_sync_renewed` 稽核（前後到期、`previousHealth`、`previousInboundEnabled`、
  `previousOutboundEnabled`、`switchesRestored`、操作者、原因）。
- **不改 `version`。** `version` 是來源世代的圍欄：待審候選的 `sourceVersion`、outbox 工作的
  `generation` 都要等於它。續期沒有換來源，若加 1，待審候選會一律 409、還沒送出的 outbox
  工作會被標成 `superseded` 丟掉。所以續期只改到期日；只有「不動 version」這一點與
  `scripts/extend-cal-pilot.mjs` 相同，其餘檢查兩者不同。換來源（activate）仍會加 1。
- `C1_CALENDAR_SYNC_EXPECTED_VERSION` 必須等於交易內讀到的 `version`，不符就拒絕。這把第 1 節
  第 1 步讀到的狀態鎖住：中間若有人換來源，續期不會照舊值寫下去。
- **開關預設不動。** 到期後 worker 只要跑過一輪，不管開關原本是什麼，都會寫成 `health: expired`、
  兩個開關 `false`。所以「人工先關、之後到期」和「單純到期」看起來一模一樣。腳本只在以下四項
  同時成立時，才在同一筆交易把兩個開關打開、`health` 改 `idle`，稽核記 `switchesRestored: true`：
  `C1_CALENDAR_SYNC_RESTORE_SWITCHES=YES`；`health` 是 `expired`；兩個開關都是 `false`；
  沒有 `disabledAt`。
- 帶了 `YES` 時，新到期可以等於目前到期（只打開、不延長），稽核照寫。帶了 `YES` 但四項有任何
  一項不符，在寫入前就拒絕，不會先把到期延到上限。
- `disabledAt` 是人工停用的紀錄，但 **C1 沒有任何工具會寫它**（`scripts/disable-cal-pilot.mjs`
  只允許 staging）。人工停用時必須在同一次更新寫入它（見第 5 節），否則腳本無法分辨。
- 拒絕且不寫入：不是 synthetic C1 設定或來源；有 worker lease（`workerLeaseOwner` 或
  `workerLeaseExpiresAt` 任一不是 `null`，與 worker 的判定相同）；版本與
  `C1_CALENDAR_SYNC_EXPECTED_VERSION` 不符；帶了 `YES` 但上述四項不全成立；目前到期不是合法 UTC；
  新到期沒有晚於目前到期（帶 `YES` 時可以相等）；
  新到期的小數秒超過 3 位、超過 31 天或超過上限（見第 4 節）。
- 交易後讀回：`expiresAt` 與 `version` 不符就失敗；兩個開關不是都 `true` 時，以非零狀態結束並
  印出讀回值（`sync is still disabled`）。到期日此時已經延長。

## 1. 續期前：確認狀態與待審候選

1. 唯讀讀取 `calendar_pilot_configuration/active`（指令形式見第 3 節），記下 `expiresAt`、
   `version`、`health`、`inboundEnabled`、`outboundEnabled`、`workerLeaseOwner`、
   `workerLeaseExpiresAt`、有沒有 `disabledAt`。`version` 就是第 2 節的
   `C1_CALENDAR_SYNC_EXPECTED_VERSION`。
2. 在工作台日曆審核頁處理完能處理的待審候選。續期不改 `version`，留下的待審候選續期後仍可審核，
   outbox 工作仍會送出；腳本會在交易前印出兩個數量，確認數量合理。
3. `sourceVersion` 早於目前 `version` 的舊候選（11/16 續期把版本從 1 改成 2 留下的）本來就會 409，
   續期不會修好也不會變多；另案處理，不在本手冊範圍。
4. `workerLeaseOwner` 或 `workerLeaseExpiresAt` 有值時，等一個排程週期（約 5 分鐘）再讀一次。
   設定已過期或開關已關時，lease 不會自己清掉，等多久都一樣：`acquire` 在判斷 lease 之前就返回，
   D2 自動解鎖也不運作。過了一個週期仍有值，照
   [calendar-sync-failure.md](calendar-sync-failure.md)「人工清除 owner」，由負責人核准後清除。
5. 開關：
   - 兩個開關都是 `true`：照第 2 節續期，不加 `C1_CALENDAR_SYNC_RESTORE_SWITCHES`。
   - `health: expired` 且兩個開關都是 `false`：可能是單純到期，也可能是到期前有人人工停用。
     查清楚之後，若負責人另外核准打開，第 2 節才加 `C1_CALENDAR_SYNC_RESTORE_SWITCHES=YES`；
     沒有核准就不加，腳本只延長到期並以非零結束。
   - 其他組合（例如 `disabledAt` 有值、只關一個、`health` 不是 `expired`）：腳本不會打開。
     先查原因並回報主代理。

## 2. 續期指令

窗口內由主代理準備、負責人核准後執行。`<…>` 由執行當下填入，私有值不寫進 repo：

```text
GOOGLE_CLOUD_PROJECT=beauessence-clinic-stg-c1a01 \
C1_CALENDAR_SYNC_BOOTSTRAP_CONFIRM=YES \
C1_CALENDAR_SYNC_AUTHORITY_SHA=<含本修補的 40 位 main SHA> \
C1_CALENDAR_SYNC_EXPIRES_AT=2026-12-31T04:51:37Z \
C1_CALENDAR_SYNC_EXPECTED_VERSION=<第 1 節第 1 步讀到的 version> \
C1_CALENDAR_SYNC_OPERATOR=<操作者代號> \
C1_CALENDAR_SYNC_RENEW_REASON=<原因與核准引用> \
node scripts/c1-calendar-sync-bootstrap.mjs --renew-expired
```

- 只有第 1 節第 5 步負責人另外核准打開開關時，才在指令前加 `C1_CALENDAR_SYNC_RESTORE_SWITCHES=YES \`。
  這時 `C1_CALENDAR_SYNC_EXPIRES_AT` 也可以等於目前到期（只打開、不延長）。
- 必須從含本修補的 main checkout 執行；舊版腳本會把 `version` 加 1，而且到期前一律拒絕。
- 沒有 dry-run。指令前先完成第 1 節。
- 成功時 stdout 是一行 JSON：`expiresAt`、`version`、`health`、`inboundEnabled`、
  `outboundEnabled`、`pendingCandidates`、`queuedOutboxJobs`。

## 3. 讀回檢查

續期後立刻讀一次，腳本結果與唯讀讀取都要對：

| 欄位 | 預期 |
| --- | --- |
| `expiresAt` | 與指令的 `C1_CALENDAR_SYNC_EXPIRES_AT` 相同 |
| `version` | 與續期前相同（不加 1） |
| `inboundEnabled`、`outboundEnabled` | 都是 `true` |
| `health` | 到期前續期：與續期前相同；有核准打開開關：`idle` |
| `workerLeaseOwner`、`workerLeaseExpiresAt`、`workerLeaseAcquiredAt` | 都是 `null`（剛好遇到排程在跑時，等該輪結束再讀） |
| 稽核 | 新增一筆 `c1_calendar_sync_renewed`，`previousExpiresAt` 是續期前的值，`switchesRestored` 與核准一致 |

再確認排程沒有暫停（應為 `ENABLED`）：

```text
gcloud scheduler jobs describe internal-test-calendar-sync \
  --location=asia-east1 --project=beauessence-clinic-stg-c1a01 --format="value(state)"
```

若是 `PAUSED`，下一步的同步檢查不會通過；恢復排程是另一項窗口變更（Terraform
`calendar_sync_schedule_paused`），不屬於續期。

排程每 5 分鐘一輪。約 5 分鐘後再讀一次設定：`lastSuccessfulSyncAt` 晚於稽核的 `occurredAt`，
`health` 是 `healthy`。

唯讀指令形式（都不寫入）：

```text
# 設定
curl -sS -H "Authorization: Bearer $(gcloud auth print-access-token)" \
  "https://firestore.googleapis.com/v1/projects/beauessence-clinic-stg-c1a01/databases/(default)/documents/calendar_pilot_configuration/active"

# 續期稽核（只查詢，不寫入）
curl -sS -X POST -H "Authorization: Bearer $(gcloud auth print-access-token)" \
  -H "Content-Type: application/json" \
  "https://firestore.googleapis.com/v1/projects/beauessence-clinic-stg-c1a01/databases/(default)/documents:runQuery" \
  -d '{"structuredQuery":{"from":[{"collectionId":"calendar_pilot_audit_events"}],"where":{"fieldFilter":{"field":{"fieldPath":"action"},"op":"EQUAL","value":{"stringValue":"c1_calendar_sync_renewed"}}}}}'
```

讀回寫進當天窗口的讀回紀錄（`docs/reviews/`），不含 token、帳號或真實資料。

## 4. 上限 2026-12-31

- 上限是 `2026-12-31T04:51:37Z`（台北 12/31 12:51:37），程式常數
  `C1_CALENDAR_SYNC_MAX_EXPIRES_AT`，取自 `scripts/cal-pilot-extension-policy.mjs` 的
  `CAL_PILOT_EXTENDED_EXPIRY`。超過就拒絕，不寫入。小數秒最多 3 位，避免比較時被截掉而越過上限。
- 另有單次 31 天限制：窗口 2 在 11/30 12:51（台北）之後執行，一次就能續到上限。
- 12/31 之後要不要續，須先在登記簿另有決定並改程式常數；本手冊不授權。

## 5. 失敗時怎麼回復

| 情況 | 狀態 | 做法 |
| --- | --- | --- |
| 續期前驗證失敗（SHA、到期、上限、版本、操作者、lease、非 C1） | 沒有寫入 | 修正輸入、重讀第 1 節；lease 有值時照第 1 節第 4 步 |
| 數待審候選或待送工作失敗 | 交易前就中止，沒有寫入 | 查 ADC、權限與網路後重跑 |
| 交易失敗或中斷 | Firestore 交易不寫部分結果 | 讀回確認未變後重跑 |
| 讀回 `expiresAt`／`version` 不符 | 可能有人同時改設定 | 停止，讀稽核與設定，回報主代理，不要重跑 |
| 非零結束且提示 `sync is still disabled` | 到期日已延長，開關仍關（沒有帶 `YES`；帶了 `YES` 但條件不符時，腳本在寫入前就拒絕） | 查清楚停用原因。要打開須負責人另外核准，優先用腳本：帶 `C1_CALENDAR_SYNC_RESTORE_SWITCHES=YES` 重跑，`C1_CALENDAR_SYNC_EXPIRES_AT` 可沿用目前到期（已在上限時只打開、不延長），四項不全成立時腳本會在寫入前拒絕。真的必須人工寫入時，同一筆交易裡要建立一筆 `calendar_pilot_audit_events`，欄位比照腳本的 `c1_calendar_sync_renewed`（含續期前的 `health` 與兩個開關、`switchesRestored`、操作者、原因） |
| 需要人工停用同步 | — | 經負責人核准，在同一次更新寫入 `inboundEnabled: false`、`outboundEnabled: false`、`disabledAt: <UTC 時間>`。少了 `disabledAt`，之後到期再續期時腳本無法分辨人工停用 |
| 續期後要撤回 | 到期日已延長 | 經負責人核准，把 `expiresAt` 改回稽核裡的 `previousExpiresAt`，或改成現在時間讓同步立刻 fail closed；要停用就照上一列。`version` 沒動，候選與 outbox 不受影響 |
| 錯過 12/16 12:51（台北）才續期 | 到期期間同步與審核停擺（審核回 503）；worker 跑過後兩個開關已是 `false` | 照第 1、2 節續期；要打開開關須照第 1 節第 5 步另外核准 |
