# 模組地圖與加功能的步驟

- 用途：接手的人用這一頁找到「這件事歸誰管、資料存在哪、要從哪裡改」，以及加一個功能要走哪幾步。
- 依據：[登記簿](../product/phase-1-decision-register.md) `PRODUCT-DIRECTION-2026-12-15`。寫入路徑與不變條件在[領域邊界](domain-boundaries.md)，瀏覽器端的檔案直接看 `apps/web/public/modules/`；[預約網站模組化架構](synthetic-web-modular-architecture.md)是早期的紀錄，清單不完整，只供查歷史。
- 內容由 2026-12-17 的程式整理。與程式不同時以程式為準，並回來改這一頁。

## 程式分成五塊

| 位置 | 責任 | 可以依賴 |
| --- | --- | --- |
| `packages/domain` | 診所規則：時段、預約狀態、身分比對、角色、稽核動作、日曆標題。純函式，不碰資料庫與網路 | 無 |
| `packages/contracts` | API 進出的資料形狀（zod schema） | 只有 zod |
| `apps/api` | 唯一能改預約與病人資料的地方：驗身分、驗權限、一次交易寫完資料、稽核與待送工作 | domain、contracts |
| `apps/worker` | 把待送工作送到 Google 日曆，並把日曆上的變更帶回來成為待審項目 | domain、contracts |
| `apps/web` | 病人預約頁、工作臺、日曆審核頁。domain 規則走 `public/vendor/domain` 同步副本，不手改 | domain 副本、API |

依賴方向由 `pnpm check:architecture` 檢查。

## API 的模組

資料欄列的是 Firestore 集合；「擁有」表示由這個模組決定寫入規則。

| 模組（`apps/api/src/`） | 責任 | 擁有的資料 | 主要入口 |
| --- | --- | --- | --- |
| `appointments/` | 預約的建立、改期、取消、到診、未到、備註、回診決定、諮詢師指派、注意標記 | `appointments`、`follow_ups`、`patient_follow_up_states`、每位病人與每支手機的預約占用；存取在 `firestore/booking.repository.ts`（讀取與轉呼叫）與 `firestore/booking/`（寫入，依操作分檔）、`firestore/phone-booking-guards.ts` | `appointment.controller.ts` |
| `announcement/` | 客人預約頁的一則公告：主管存草稿或發布，客人頁只讀已發布的 | `announcements`（只有 `current` 一筆）；存取在 `firestore/announcement.repository.ts` | `announcement.controller.ts` |
| `consultants/` | 諮詢師名單 | `consultants`；存取在 `firestore/consultant.repository.ts` | `consultant.controller.ts` |
| `contacts/` | 要聯絡的客人清單：診所改期取消、回診沒約、過時沒處理；登記結果、轉交 | 沒有自己的集合：狀態在 `appointments` 與 `patient_follow_up_states` 的選填 `contact`；存取在 `firestore/contact.repository.ts`，改期取消時由 `firestore/booking/contact-write.ts` 同交易寫入 | `contact.controller.ts` |
| `schedule/` | 營業時間發布、時段產生 | 發布的班表與時段；存取在 `firestore/schedule.repository.ts` | `schedule.controller.ts` |
| `patients/` | 找出或建立病人、合併、回診身分確認 | `patients`、查詢索引、`return_sessions` | `patient-directory.ts`（由預約流程呼叫） |
| `calendar/` | 工作臺的日曆審核、日曆來源切換、Google 推播入口 | 待審項目與鏡像；存取在 `firestore/calendar-pilot.repository.ts`（入口，只轉呼叫）與 `firestore/calendar-pilot/`（依操作分檔）、`firestore/clinic-calendar-review.repository.ts` | `calendar-pilot.controller.ts`、`calendar-watch.controller.ts` |
| `auth/` | 員工登入、7 天登入狀態、登出、登入次數限制 | `calendar_pilot_sessions` | `calendar-pilot-session.controller.ts` |
| `auth/step-up/` | 員工敏感操作的驗證碼：綁定、驗證、立即結束、共用的敏感操作檢查（`STAFF-STEP-UP-2026-12-17`；預設 `firebase` 模式，行為不變） | `staff_step_up_factors`、`staff_step_up_pending`、`staff_step_up_permits`、`staff_step_up_attempts`、`staff_step_up_audit`，以及 session 上的驗證欄位 | `staff-step-up.controller.ts` |
| `business-delivery/` | 匯出、保存期與刪除、終止返還、使用情形 | 匯出工作與分塊、刪除與終止紀錄、使用事件 | 同目錄各 `*.controller.ts` |
| `platform/` | 權限表、錯誤格式、維護模式、次數限制、健康檢查與紀錄 | `rate_limit_state`、`authorization_denial_events` | 各模組共用 |
| `idempotency/` | 重複送出時回同一個結果 | 由各 repository 在自己的交易內寫入 | 各 repository 共用 |
| `internal-test-booking/` | 把以上模組組裝成目前開放的那一套，並控制開關 | 無 | `internal-test-booking.module.ts` |
| `book-pilot/` | 早期的合成試辦入口，只用於測試環境 | 無 | `book-pilot.controller.ts` |

檔名裡的 `pilot`、`internal-test` 是歷史名稱，不代表只供測試；正名排在第一期交付之後。

## 背景程式的模組

| 位置（`apps/worker/src/`） | 責任 |
| --- | --- |
| `outbox-processor.ts`、`google-calendar.ts` | 送出 `outbox_jobs`：建立或更新 Google 日曆事件，失敗重試，多次失敗進人工處理 |
| `calendar-title-source.ts` | 送出前重新讀取資料，組出日曆標題 |
| `calendar-sync/` | 每幾分鐘讀回 Google 的變更、比對差異、寫成待審項目；推播通道與執行權也在這裡 |
| `pilot/` | 測試環境匯入用的工具 |

## 一個動作會經過哪些檔

以「櫃台改期」為例：

1. `apps/web`：工作臺送出請求（`modules/booking-request-map.js` 把畫面動作對應到 API 路徑，`modules/internal-test-booking-transport.js` 送出）。
2. `appointment.controller.ts`：驗身分、檢查格式。
3. `appointment.application-service.ts`：檢查權限。
4. `booking.repository.ts` 轉給 `firestore/booking/` 裡對應的操作檔：在同一個交易裡檢查規則（呼叫 `packages/domain`），寫入預約、稽核紀錄與一筆待送工作。
5. `apps/worker`：讀到待送工作，更新 Google 日曆。

交易裡不呼叫外部服務；畫面顯示成功，代表第 4 步已完成，不代表日曆已更新。

## 加一個功能的步驟

先確認[登記簿](../product/phase-1-decision-register.md)有一條核准這個行為；沒有就先問，不要先寫。

1. **規則**：`packages/domain`。需要新規則或新的稽核動作（`audit.ts`）時才改；改完執行 `node scripts/sync-domain-vendor.mjs`。
2. **資料形狀**：`packages/contracts`。新欄位一律選填，舊資料與舊網頁才不會壞；稽核前後狀態也在這裡。
3. **權限**：`platform/authorization/rbac.ts` 加動作，`rbac-appointment-policy.test.ts` 的端點權限表加一列，`docs/architecture/rbac-matrix.md` 同步。漏了這一列，測試會紅。
4. **寫入**：新資料開新模組（照 `consultants/` 的三個檔：controller、application-service、repository-port，加上 `firestore/` 的 repository）；改既有預約資料就在 `firestore/booking/` 新增或修改對應的操作檔（共用的寫入步驟在 `booking-writes.ts`），再由 `booking.repository.ts` 轉呼叫。每個寫入都要有稽核紀錄與重複送出保護。
5. **組裝**：`internal-test-booking.module.ts` 註冊；`scripts/booking-route-truth.mjs` 與 `apps/api/unrouted-inventory.json` 記錄新路由。
6. **病人看不看得到**：在回應組裝處逐欄挑選，並加一個「病人端沒有這個欄位」的測試。日曆標題、匯出與日誌也要各確認一次。
7. **保存與刪除**：個人資料要寫進[欄位清單](../security/data-classification-and-field-inventory-2026-07-29.md)，並確認匯出、永久刪除與終止返還都處理到。
8. **畫面**：工作臺的新畫面放進用到才載入的模組（照 `modules/slot-pickers.js`）；首頁的初始大小有上限，檢查用 `pnpm check:perf`。瀏覽器的權限判斷只影響顯示，真正的限制在 API。
9. **測試**：規則與 repository 用單元測試；交易、同時送出用 `tests/firestore` 的 Emulator 測試；畫面流程用 `tests/e2e`。
10. **驗證與送審**：照 `/verify-gates` 選檢查；推送後以 CI 的 `Verification evidence` 為準。

### 量測：諮詢師（2026-12-17）

用同一個功能量「加功能要動多少地方」，之後每次大功能照樣量一次，看數字有沒有下降。

| 項目 | 後端 | 畫面（含注意標記） |
| --- | --- | --- |
| 動到的檔案 | 46 | 15 |
| 其中測試 | 17 | 6 |
| 其中功能本身的新檔（不含測試） | 5 | 2 |
| 其餘：既有程式、設定與文件的接線 | 24 | 7 |
| 動到的套件 | 4（domain、contracts、api、worker；worker 只有測試） | 3（web、api、contracts） |

接線最多的三處，也是之後拆分的候選：

- 冪等操作名稱同時列在 `packages/domain/src/idempotency.ts`、`packages/contracts/src/idempotency.ts` 與 `apps/api/src/idempotency/appointment-idempotency.ts`。
- 路由同時列在權限表測試、`booking-route-truth.mjs`、`unrouted-inventory.json` 與 [API 合約](api-v1-contract.md)。
- `booking.repository.ts` 的寫入已依操作拆到 `firestore/booking/`；`booking-writes.ts`（約 330 行）是兩個以上操作共用的寫入步驟，改它會影響多個操作。
