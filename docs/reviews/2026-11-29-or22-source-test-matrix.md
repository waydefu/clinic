# OR-22 來源層驗收矩陣（2026-11-29）

**PLAN-ONLY／非 Canon／未執行**。供下次已具名授權的來源方案驗收使用；不是驗收通過、方案採用或秘密設定的核准。本輪沒有改 OR-22 執行邏輯、讀取實際聯絡資料、建立 secret、轉換資料或部署。

## 規則與現況

- [決策 Register](../product/phase-1-decision-register.md)（OR-22，2026-11-14 RC 對齊）：同一手機號碼視為同一人，同時最多一筆尚未到診的預約；共用手機的例外另案決定。手機儲存與比對受 D-003 限制。
- 目前 `packages/domain/src/appointment-rules.ts` 的 `ACTIVE_BOOKING_LIMIT = 2` 使用含 `arrived` 的 `OPEN_STATUSES`；`packages/domain/src/booking-transaction.ts` 及 `apps/api/src/firestore/booking.repository.ts` 以患者 ID 的 guard 在 transaction 內檢查未結束預約。該機制不等同手機層的一筆尚未到診上限；不能僅把常數改成 1，也不能把到診當成釋放時段。
- `apps/api/src/patients/patient-directory.ts` 的 v2 lookup 可保留同電話、不同月日的患者；`packages/domain/src/patient-lookup-identity.node.ts` 的識別用途不同。不能因 OR-22 而把共用手機一律合併成一個患者或以既有 lookup key 當手機層的等價鍵。
- 同一 Register Q5／Q7 的核定僅限不依賴 IP 的來源方案、HMAC 原始碼及測試；secret、轉換與部署另次逐項核准。此矩陣不選定 OR-22 的識別鍵、guard schema、版本相容性或舊資料處理方案。任何無法驗證既有占用的舊資料情境須有明確處置，不能以「沒有 guard」直接視為可預約。

## 合成測試矩陣

每一案例使用虛構的患者 ID、相同或不同的測試手機字串、可獨立預約的兩個合法合成時段與本機 Emulator。以下是規則層的預期，不宣稱現行 API 有既定 error code 或已具備該實作。

| ID | 合成情境 | 預期 |
| --- | --- | --- |
| OR22-T01 | 同一手機、同患者，第一筆 confirmed 後第二筆請求 | 第一筆合法成立；第二筆拒絕。 |
| OR22-T02 | 同一手機、不同月日／患者 ID（含家人共用手機） | 不合併患者身分；同時最多一筆尚未到診，不容許跨 ID 繞過；不揭露另一人的預約資訊。 |
| OR22-T03 | 相同手機僅空白、連字號差異 | 依既有 digits 正規化得到同一比對結果；不臆定國碼、外國手機或其他等價轉換。 |
| OR22-T04 | 兩個獨立 client、同一手機、不同時段／患者 ID、不同 idempotency key 同時送入 | 只有一筆 transaction commit；敗方的 slot、appointment、audit、usage、outbox、idempotency 及患者寫入皆不得留下孤兒。 |
| OR22-T05 | 同一手機、第一筆 cancellation_requested、第二筆預約 | 第一筆仍尚未到診；第二筆不得成立。 |
| OR22-T06 | 同一手機、第一筆 arrived、第二筆有效預約 | 到診不屬尚未到診，不應僅基於手機規則拒絕；原已到診預約的時段與生命週期仍保留，其他獨立規則照用。 |
| OR22-T07 | 第一筆已 cancelled／no_show／completed，再送同手機新預約 | 先前終局記錄不計入尚未到診；其他獨立規則照用。 |
| OR22-T08 | 同手機改期，與另一時段的新預約競爭 | 改期不增加一筆尚未到診；舊時段釋放、新時段占用與 guard 同一 transaction；新預約不得與改期結果同時形成兩筆。 |
| OR22-T09 | 同 key／同 fingerprint replay；同 key／不同內容 | 成功 replay 回原結果、不增加計數；不同內容拒絕且無副作用。 |
| OR22-T10 | 不同手機的獨立患者與時段 | 不因手機規則互相阻擋；同時段仍受既有時段競爭限制。 |
| OR22-T11 | initial、follow_up 各一筆，分別用不同患者 ID 但同手機 | 合法回診仍受同一手機上限；已核准的回診 entitlement 與 booking kind 等其他限制不被弱化。 |
| OR22-T12 | 無 secret、舊資料缺聯絡資訊／新 guard、未知版本、損壞或過期 pointer | 不能證明沒有占用時，不得默默跳過限制或假裝完成切換；由下一次具名核准方案明確定義過渡／拒絕／相容流程並做負向測試。 |
| OR22-T13 | 拒絕、成功與錯誤日誌／audit／outbox／usage／idempotency/public response | 不新增 raw phone、可枚舉含手機 key 或跨患者資訊；不得輸出 secret 或實際識別資料。 |
| OR22-T14 | 更換 IP、重試、不同入口及返回既有 session（如該入口本身已核准） | 不改變手機層判定或放寬其他認證；不因測試而引入未核准入口。 |

實作時先以 domain 純測試鎖定狀態（尤其 `arrived` 與 `OPEN_STATUSES` 的差異），再用實際 Firestore transaction 測 OR22-T04/T08/T09，逐 collection 比對前後資料；最後確認 API／UI 錯誤正規化與跨患者不洩漏。回診、取消、改期、刪除及 legacy guard 的現有回歸不得退步。這份矩陣不替代已核准 booking 流程測試。

## 證據邊界

| 項目 | 結果 |
| --- | --- |
| OR22-T01～T14 | NOT_RUN — 只有測試設計；未選定方案、未新增 OR-22 runtime／測試 fixture。 |
| 實際 HMAC secret、舊資料轉換與實際部署 | NOT_RUN — 需要另次精確授權，且本次僅本地合成。 |
| OR-22 生產／C1 路徑驗收 | NOT_RUN — 不以純來源檢查代替外部驗收或當前拒絕行為證明。 |

這份文件不宣稱 OR-22 已完成，也不修改 Canon 或現行 RC／C1 狀態。文件的 commit 查詢使用 `git log -- docs/reviews/2026-11-29-or22-source-test-matrix.md`。
