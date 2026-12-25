# ADR-0011：商務交付合作終止與資料返還（CP-07）

**狀態：** 已接受（依 `BD-POLICY-2026-09-29` §6 與 `OWNER-BATCH-2026-09-29B` 第 7 項）
**日期：** 2026-10-01
**適用：** C1 合成隔離環境 `internal_synthetic`。
**不授權：** production、真實資料、雲端部署、服務停用、帳號撤銷或資料刪除。
production 套用仍需專業隱私／法律審閱及另行明確授權。

## 決定

1. `BD-POLICY-2026-09-29` 的 `minimumNoticeDays = 30` 與
   `controlledCopyRetentionDays = 30` 由版本化 policy 提供。建立通知要求今天的台北日期；
   伺服器時鐘記錄實際 UTC 開始時間並由現有 domain planner 計算 30 天邊界。
2. 所有寫入只限 `manager`，需要員工 session、CSRF 與 10 分鐘內 Google＋TOTP 重新驗證。

   > 2026-12-17 修訂（[決策登記](../product/phase-1-decision-register.md) `STAFF-STEP-UP-2026-12-17`，核准並切換到新模式後生效）：員工 session
   > 改為只用 Google 登入；建立、確認、結案改查後端 session 上的驗證紀錄（輸入驗證碼起固定 10 分鐘），
   > 不再送 `x-reauth-id-token`。切換前照上文。

   每個成功操作在一筆 Firestore transaction 中保存版本、冪等結果與追加式稽核事件；close
   另要求 `expectedVersion`。
3. 資料返還簽收只帶伺服器匯出 ID。伺服器交易讀取 `bd_export_jobs`，要求 CSV 工作有成功下載、
   未撤銷、未到清除期限，並把工作中已記錄的 SHA-256、伺服器時間和目前 manager actor ref
   寫入收據。請求不能提供雜湊、簽收人或時間；同一匯出不能用於兩個終止案件。收據也記錄所返還
   匯出的日期範圍（`from`、`to`）、筆數（`rowCount`）與位元組大小（`byteLength`）；這只記錄事實，
   不定義何謂「完整」匯出，該定義仍是 `BD-POLICY-2026-09-29` 第 6 節下尚待業主決定的事項。
4. 同一個 acknowledgements 路由接受 `backup_disposition`、`audit_disposition` 與
   `access_revocation` 清單證據。每項只接受 opaque `evidenceRef`；操作者與時間由伺服器記錄。
   這代表經理在系統內留下人工完成聲明與證據參照，不證明雲端或身分供應商已執行相應變更。
   API 不呼叫 Google Cloud 或身分供應商，也不停止服務、不撤銷權限。
5. 資料返還簽收開始受控副本 30 天保存期。結案檢查由伺服器讀取返還收據、期限與三項清單
   證據；缺少步驟時回 409 並列出缺項。符合條件時，現有 domain planner 只允許進入
   `manual_close_review`。此狀態不是自動合約終止或刪除。備份依原保存政策自然到期，稽核紀錄
   依獨立政策保存；本 ADR 不排程或執行刪除。

> 2026-12-23 修訂（[決策登記](../product/phase-1-decision-register.md)
> `BUSINESS-CORRECTIONS-2026-12-23`）：
>
> - **一次一張。** 同一範圍已有 `termination_pending`、`returned` 或 `controlled_retention` 的
>   個案時，開新的一張回 409 `TERMINATION_ALREADY_OPEN`。是否有進行中的個案只看
>   `bd_terminations`；每次開案另外讀寫 `bd_termination_guards` 的一份範圍文件，讓兩個同時的
>   請求互相衝突，因為[交易只會鎖住讀過的文件](https://firebase.google.com/docs/firestore/transaction-data-contention)，
>   別人還沒寫入的個案鎖不到。先前已經同時存在的多張照樣讀得到，也照樣能各自走完，不自動改動。
> - **可取消。** 只有 `termination_pending` 且一份收據都沒有的個案能取消，要重新驗證、讀到的
>   版本與固定的原因代碼。個案改為 `cancelled` 並記下時間、人與原因，同一個交易加一筆
>   `bd_termination_log`；不刪除任何紀錄。已開始返還的回 409 `TERMINATION_NOT_CANCELLABLE`。
>   取消後不能復原，要終止就再開一張，通知期重新起算。
> - **返還收據可登記多份。** 一次匯出的日期有上限，資料多時分幾份返還。受控保留期間可以再登記
>   另一份匯出；`returnCompletedAt`、`controlledRetentionUntil`、`returnManifestReference` 與
>   `recipientConfirmationReference` 都換成最後一份的，所以 30 天從最後一份起算。先前登記的收據
>   與三項清單證據都保留。同一份匯出再送一次仍是原本那張收據，不重算期限；別的個案用過的匯出
>   照舊拒絕；送交人工結案審查或取消以後不能再加。
> - **涵蓋日期。** 單筆讀取多回 `returnCoverage`：合計涵蓋的日期（相連或重疊的併起來）、中間缺的
>   日期，以及沒有記錄期間的舊收據有幾份。這是讀取時算的，不寫進個案或操作紀錄。它只陳述日期，
>   不判定是否「完整」，也不擋結案；完整的定義仍待業主決定。
> - **退回舊版。** 舊程式讀得到有多份收據的個案，但不能再加新的一份。舊程式不認得 `cancelled`：讀那一案會失敗，清單會略過它並記一筆代碼；其他
>   個案不受影響。

## 路由

| 路由 | 權限 | 另外 |
| --- | --- | --- |
| `POST /v1/business-delivery/terminations` | `manage_business_termination` | 重新驗證；body 為冪等鍵與今天的台北 `noticeDate` |
| `GET /v1/business-delivery/terminations/:id` | 同上 | 回案件、收據、版本與結案缺項 |
| `POST /v1/business-delivery/terminations/:id/acknowledgements` | 同上 | 重新驗證；嚴格依 `receiptKind` 限制匯出 ID 或 opaque evidence ref |
| `POST /v1/business-delivery/terminations/:id/close` | 同上 | 重新驗證；只收冪等鍵與 `expectedVersion` |
| `POST /v1/business-delivery/terminations/:id/cancel` | 同上 | 重新驗證；只收冪等鍵、`expectedVersion` 與 `reasonCode` |

功能開關、policy version、scope 或觀測起始設定不完整時，API 回 404。政策目前只核准
`internal_synthetic`；D-002 與專業隱私／法律審閱仍阻止 production 使用。

## 驗證與操作

- Firestore transaction 原子保存狀態、版本、冪等紀錄及稽核事件；所有 actor 值是 UID SHA-256。
- 收據 evidence ref 與下載匯出只用合成、不含身分的測試資料。
- 復原副本、備份到期、實際撤權、服務停止與刪除皆是其他明確人工／維運程序；CP-07 API
  不會代替它們或宣稱已發生。
