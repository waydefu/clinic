# C1 日曆設定續期手冊

**適用範圍：** C1 專案 `beauessence-clinic-stg-c1a01` 的 `calendar_pilot_configuration/active`
（合成來源 `c1_synthetic_calendar`、專用測試日曆）。
**不適用：** CAL-PILOT staging（已到期，見 [CAL-PILOT 手冊](cal-pilot-30-day-bidirectional-sync.md)）、
正式日曆、真實資料。

**授權：** 本手冊不授權任何雲端操作。續期在窗口內由主代理準備指令，負責人對該窗口的雲端變更核准後才執行；
session 不自行對雲端執行腳本。依據：[決策登記簿](../product/phase-1-decision-register.md)
`PHASE1-FIX-PLAN-DECISIONS-2026-12-02` D3（窗口 2 提前續期）與 `APPROVAL-RC-2026-11-14`（上限 2026-12-31）。

工具：`scripts/c1-calendar-sync-bootstrap.mjs --renew-expired`。旗標名稱沿用舊名，
現在到期前、到期後都可續期。

## 腳本行為

- 同一筆 Firestore 交易內：讀設定與來源，驗證後只改 `expiresAt`，並新增一筆
  `c1_calendar_sync_renewed` 稽核（前後到期、`previousHealth`、`switchesRestored`、操作者、原因）。
- **不改 `version`。** `version` 是來源世代的圍欄：待審候選的 `sourceVersion`、outbox 工作的
  `generation` 都要等於它。續期沒有換來源，若加 1，待審候選會一律 409、還沒送出的 outbox
  工作會被標成 `superseded` 丟掉。所以續期只改到期日，與 `scripts/extend-cal-pilot.mjs` 相同。
  換來源（activate）仍會加 1，這道圍欄的用途不變。
- 到期後 worker 只要跑過一輪，就會把 `health` 設成 `expired`、兩個開關設成 `false`。續期時若
  `health` 是 `expired` 且沒有人工停用紀錄（`disabledAt`），同一筆交易把兩個開關打開、`health`
  改 `idle`，稽核記 `switchesRestored: true`。有 `disabledAt` 代表人工停用，腳本不會打開。
- 拒絕且不寫入：不是 synthetic C1 設定或來源、`workerLeaseOwner` 有值、目前到期不是合法 UTC、
  新到期沒有晚於目前到期、新到期超過 31 天或超過上限（見第 4 節）。
- 交易前在 stderr 印一行 `{"pendingCandidates":N,"queuedOutboxJobs":M}`。
- 交易後讀回：`expiresAt` 與 `version` 不符就失敗；兩個開關不是都 `true` 時，以非零狀態結束並印出讀回值。

## 1. 續期前：清理或確認待審候選

1. 唯讀確認 `calendar_pilot_configuration/active`：`expiresAt`、`version`、`health`、
   `inboundEnabled`、`outboundEnabled`、`workerLeaseOwner`（應為 `null`）、有沒有 `disabledAt`。
2. 在工作台日曆審核頁處理完能處理的待審候選，記下剩下的數量。續期不改 `version`，
   留下的待審候選續期後仍可審核，outbox 工作仍會送出。
3. `sourceVersion` 早於目前 `version` 的舊候選（11/16 續期把版本從 1 改成 2 留下的）本來就會 409，
   續期不會修好也不會變多；另案處理，不在本手冊範圍。
4. 若 `workerLeaseOwner` 有值，等 worker 這一輪結束再續期；不要手動清 lease。

## 2. 續期指令

窗口內由主代理準備、負責人核准後執行。`<…>` 由執行當下填入，私有值不寫進 repo：

```text
GOOGLE_CLOUD_PROJECT=beauessence-clinic-stg-c1a01 \
C1_CALENDAR_SYNC_BOOTSTRAP_CONFIRM=YES \
C1_CALENDAR_SYNC_AUTHORITY_SHA=<含本修補的 40 位 main SHA> \
C1_CALENDAR_SYNC_EXPIRES_AT=2026-12-31T04:51:37Z \
C1_CALENDAR_SYNC_OPERATOR=<操作者代號> \
C1_CALENDAR_SYNC_RENEW_REASON=<原因與核准引用> \
node scripts/c1-calendar-sync-bootstrap.mjs --renew-expired
```

- 必須從含本修補的 main checkout 執行；舊版腳本會把 `version` 加 1，而且到期前一律拒絕。
- 沒有 dry-run。指令前先完成第 1 節。
- 成功時 stdout 是一行 JSON：`expiresAt`、`version`、`health`、`inboundEnabled`、
  `outboundEnabled`、`pendingCandidates`、`queuedOutboxJobs`。

## 3. 讀回檢查

腳本結果與另一次唯讀讀取都要對：

| 欄位 | 預期 |
| --- | --- |
| `expiresAt` | 與指令的 `C1_CALENDAR_SYNC_EXPIRES_AT` 相同 |
| `version` | 與續期前相同（不加 1） |
| `inboundEnabled`、`outboundEnabled` | 都是 `true` |
| `health` | 到期前續期：與續期前相同；到期後且 worker 跑過：`idle`，下一輪同步後變 `syncing`／`healthy` |
| `workerLeaseOwner` | `null` 或正常輪替中的 worker |
| 稽核 | 新增一筆 `c1_calendar_sync_renewed`，`previousExpiresAt` 是續期前的值 |

唯讀讀取的指令形式（不寫入）：

```text
curl -sS -H "Authorization: Bearer $(gcloud auth print-access-token)" \
  "https://firestore.googleapis.com/v1/projects/beauessence-clinic-stg-c1a01/databases/(default)/documents/calendar_pilot_configuration/active"
```

讀回寫進當天窗口的讀回紀錄（`docs/reviews/`），不含 token、帳號或真實資料。

## 4. 上限 2026-12-31

- 上限是 `2026-12-31T04:51:37Z`（台北 12/31 12:51:37），程式常數
  `C1_CALENDAR_SYNC_MAX_EXPIRES_AT`，取自 `scripts/cal-pilot-extension-policy.mjs` 的
  `CAL_PILOT_EXTENDED_EXPIRY`。超過就拒絕，不寫入。
- 另有單次 31 天限制：窗口 2 在 11/30 12:51（台北）之後執行，一次就能續到上限。
- 12/31 之後要不要續，須先在登記簿另有決定並改程式常數；本手冊不授權。

## 5. 失敗時怎麼回復

| 情況 | 狀態 | 做法 |
| --- | --- | --- |
| 續期前驗證失敗（SHA、到期、上限、操作者、lease、非 C1） | 沒有寫入 | 修正輸入或等 lease 結束後重跑 |
| 交易失敗或中斷 | Firestore 交易不寫部分結果 | 讀回確認未變後重跑 |
| 讀回 `expiresAt`／`version` 不符 | 可能有人同時改設定 | 停止，讀稽核與設定，回報主代理，不要重跑 |
| 非零結束且提示 sync is still disabled | 到期日已延長，開關仍關（通常是 `disabledAt` 人工停用） | 先查清楚停用原因；要重新打開須負責人另行核准，不要手改 |
| 續期後要撤回 | 到期日已延長 | 經負責人核准，把 `expiresAt` 改回稽核裡的 `previousExpiresAt`，或改成現在時間讓同步立刻 fail closed；兩個開關改 `false` 就是停用開關。`version` 沒動，候選與 outbox 不受影響 |
| 錯過 12/16 12:51（台北）才續期 | 到期期間同步與審核停擺（審核回 503） | 照第 2 節續期即可；worker 已跑過時腳本會一併打開開關 |
