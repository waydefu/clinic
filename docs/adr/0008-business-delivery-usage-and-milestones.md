# ADR-0008：商務交付用量與里程碑（CP-03）

**狀態：** 已接受（依業主決定 `BD-POLICY-2026-09-29`）
**日期：** 2026-09-29

## 背景

業主 2026-09-29 決定：每月「完全未使用」以伺服器紀錄判定、排除測試／維護帳號、
月底後 5 天截止、缺漏改人工確認；`CURRENT_PROJECT_ACCEPTANCE` 只是工程驗收，
尾款需真實運行滿一個日曆月＋負責人確認；測試期 20 天（含當天）＋最多調 10 天
（見[政策封板](../product/2026-09-29-business-delivery-policy-decisions.md)）。
#149／#152 已有純 domain 計算，但沒有事件來源、儲存、API 與權限。
本 ADR 固定 CP-03 的技術映射，不改政策。

## 決定

### 事件在同一個交易裡寫

- **員工登入：** allowlist 有效時，`CalendarPilotSessionService.create` 在同一個
  Firestore 交易裡建立
  session、`bd_usage_events` 的 `staff_login`，以及第一次 runtime 登入時的
  `bd_milestones/first_eligible_use`（測試期起算）。
- 員工登入 allowlist 未就緒時，仍在同一交易建立 session 與
  `bd_milestones/staff_usage_capture_gap_YYYY-MM`；不推定 runtime、不寫用量事件或首次使用
  milestone。gap 只記月份、首次發現 UTC 時間與固定原因，不記身份。月報按 marker 的存在
  將該月 completeness 降為 `partial`，不論晚到事件期限是否已過；文件缺漏或格式異常也按
  有 gap 處理。此 marker 與事件同在既有 server-only milestones collection。
- **預約建立：** `FirestoreBookingRepository.reserve` 在預約交易裡寫
  `booking_created`，文件 ID 由預約 ID 雜湊而來、用 `set` 冪等；重送在寫入前就返回，
  所以一筆預約只算一次。病患或員工建立的預約都算，因為兩者都走同一條寫入路徑。
- 事件不含 email、UID、姓名、電話、生日。員工以 UID 的 SHA-256 代表，只用來算人數。
- 維護／開發帳號由 `BUSINESS_DELIVERY_MAINTENANCE_EMAILS` 在**登入當下**分類，
  之後改設定不會改寫歷史。
- 可分類事件寫入不跟報表開關綁在一起；allowlist 未就緒的員工登入會留下月度 gap，
  不會被報表開關或 `BUSINESS_DELIVERY_OBSERVED_SINCE` 假裝成完整覆蓋。有效 allowlist
  下，即使報表路由關閉，事件仍會原子寫入。

`BUSINESS_DELIVERY_OBSERVED_SINCE` 必須代表完整且分類設定已就緒的 capture 起點，不是單純
初次部署時間；此設定不能覆蓋伺服器記錄到的 gap。`assessMonthlyUsageCompleteness` 依觀測
起點、晚到事件期限和月度 gap marker 判定 `complete`／`partial`／`unknown`；
非 `complete` 一律 `insufficient_evidence`，維護費顯示為 `null`（要人工確認），
絕不當成零。

### 里程碑

> 2026-11-24 更新：`BD-POLICY-2026-11-24` 將測試期改為 30 天、調整上限 30 天、
> 維護費改自正式上線日起算（見[對齊紀錄](../product/2026-11-24-business-delivery-policy-contract-alignment.md)）。
> 以下為 09-29 版（`maintenanceStart = day_after_final_payment`）的原文。

- 測試期：由 `first_eligible_use` 算，20 天含當天。
- 正式上線日：**業主確認**的日期（第一次用真實資料開放病患預約），不由系統推定。
- 正式運行滿月：上線日＋1 個日曆月（月底夾到較短月份）。
- 尾款：滿月前一律 `blocked`，滿月後仍要業主確認；時間經過本身永遠不會付款。
- 維護費：尾款確認的隔天（台北日期）起算。

確認寫在 `bd_milestones/acknowledgements`（樂觀版本號＋冪等鍵，同鍵異內容回 409），
並在同一個交易裡建立 `bd_milestone_acknowledgement_log` 的只增紀錄。人與時間由伺服器
session 與時鐘決定，請求只帶證據參照與上線日期。

> 2026-12-23 修訂（[決策登記](../product/phase-1-decision-register.md)
> `BUSINESS-CORRECTIONS-2026-12-23`）：上線日填錯可以更正。`formal_launch` 永遠是第一次確認的
> 原始紀錄；每次更正在同一份文件的 `launch_corrections` 加一筆（新舊日期、原因代碼、人、時間），
> 並在同一個交易裡加一筆 `bd_milestone_acknowledgement_log`。滿月與維護費起算日以最後一筆為準。
> 請求要帶讀到的版本；兩人同時更正只有一筆成功。尾款確認後一律拒絕（409，
> `LAUNCH_DATE_FINAL_PAYMENT_CONFIRMED`），由人工處理。沒有更正過的舊紀錄照讀。

### 路由與權限

| 路由                                                         | 權限                                       |
| ------------------------------------------------------------ | ------------------------------------------ |
| `GET /v1/business-delivery/monthly-usage?month=YYYY-MM`      | `read_business_delivery`                   |
| `GET /v1/business-delivery/milestones`                       | `read_business_delivery`                   |
| `POST /v1/business-delivery/milestones/:id/acknowledgements` | `acknowledge_business_milestone`＋重新驗證 |
| `POST /v1/business-delivery/milestones/formal_launch/corrections` | `acknowledge_business_milestone`＋重新驗證 |

- 兩個權限只給 `manager`（連 `system_admin` 都不給）。
- 所有路由需要 Google＋TOTP 員工 session（POST 另需 CSRF）。
- 確認動作另需 `x-reauth-id-token`：重新登入取得的 ID token，須未撤銷、同一人、
  有 TOTP，且登入時間在 10 分鐘內。token 不儲存、不記錄。
  > 2026-12-17 修訂（[決策登記](../product/phase-1-decision-register.md) `STAFF-STEP-UP-2026-12-17`，核准並切換到新模式後生效）：員工 session
  > 改為只用 Google 登入；確認動作改查後端 session 上的驗證紀錄（輸入驗證碼起固定 10 分鐘），
  > 不再送 `x-reauth-id-token`。切換前照上文。
- `BUSINESS_DELIVERY_ENABLED`、`_POLICY_VERSION`、`_SCOPE`、`_OBSERVED_SINCE`
  任一缺漏或不合法，路由一律回 404，並且在授權檢查之前就回。
- 政策版本只有已核准的 `BD-POLICY-2026-09-29`，且只核准 `internal_synthetic`。
  > 2026-12-08 更新：程式現允許 `BD-POLICY-2026-09-29` 與 `BD-POLICY-2026-11-24` 兩個版本，現行版本為 11-24（見[對齊紀錄](../product/2026-11-24-business-delivery-policy-contract-alignment.md)）；上句為 09-29 時的歷史原文。

## 不在本 ADR

- **工作臺 UI。** `/index.html` 的傳輸預算只剩 5 B，加任何入口都超過。要不要另開
  staff 頁（自己的預算）或調整預算，需另外決定；API 先交付。
- 雲端部署、設定 `BUSINESS_DELIVERY_*`、C1 runtime 證據，都依 R-DEPLOY 另外核准。
- 自動開帳單、扣款、停權。

## 後果

- 登入從一次寫入變成一個交易，並多讀一份文件。
- 月報每次查詢都讀該月全部事件；一間診所一個月的量不大，目前不另建彙總表。
- 事件文件與預約／session 同生命週期規則，保存與刪除屬 CP-05。
