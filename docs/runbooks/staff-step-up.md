# 員工敏感操作驗證碼（STAFF-STEP-UP-2026-12-17）

**狀態：第一步已寫好，以舊模式部署時行為不變。** 本頁不授權部署、雲端變更、建立金鑰或權限；
每一項仍須負責人逐窗核准。決定與取捨見
[決策登記](../product/phase-1-decision-register.md) `STAFF-STEP-UP-2026-12-17`。

## 三個環境變數

| 變數 | 沒設時 | 說明 |
| --- | --- | --- |
| `STAFF_STEP_UP_MODE` | 等於 `firebase` | `firebase`：照舊，只認重新登入憑證，驗證端點回 409。`server`：只認後端記號。其他值啟動就失敗。改了要重新部署。 |
| `STAFF_STEP_UP_ENROLLMENT` | 綁定關閉 | 只有 `true` 才開放綁定；關著時綁定端點回 404。第一步部署時必須沒設。 |
| `STAFF_STEP_UP_KMS_KEY` | 沒有金鑰 | Cloud KMS 的 `cryptoKeys` 完整資源名稱（不含版本）。沒設時 API 照常啟動，只有綁定與驗證端點回 503。 |

這三個變數與金鑰、權限**不要在雲端手動加**：Terraform 沒有宣告，下一次 apply 會移掉手動值，
開窗檢查（`scripts/c1-window-plan-check.mjs`）也會擋下 `STAFF_STEP_UP_*`。要啟用時先改 Terraform
與開窗檢查，再部署。

## 第一步部署後會是什麼狀態

- `firebase` 模式：登入照舊；敏感操作照舊看重新登入憑證，刪除預約與法律保全自 2026-12-27 起也要，下載匯出檔照舊不問。
- 新增一個查狀態端點與四個驗證碼端點：`GET /staff-step-up`、`POST /staff-step-up/enrollment/start`、
  `/enrollment/confirm`、`/verify`、`/end`。`firebase` 模式下 `verify`、`end` 回 409；綁定關閉。
- 新增的伺服器專用集合：`staff_step_up_factors`、`staff_step_up_pending`、`staff_step_up_permits`、
  `staff_step_up_attempts`、`staff_step_up_audit`；session 文件多幾個欄位。Firestore Rules 全部拒絕客戶端直連。
- 不需要新的複合索引，也不需要 TTL（過期文件留著無害；稽核紀錄不該自動消失）。

## 切到新模式前必做

1. 建立測試與正式各自的金鑰；只有 API 服務帳號有加解密權限，worker 與重設腳本沒有。
2. 設定 `STAFF_STEP_UP_KMS_KEY`，確認綁定與驗證端點不再回 503。
3. 主管與維護者當面綁定（見下）。維護者也要綁：敏感操作看的是操作，不是人。
4. 把檢查移進各敏感操作自己的交易（**2026-12-27 程式已完成**，切換時不用再做）、驗證後換 CSRF 值（[決策登記](../product/phase-1-decision-register.md) 切換的第三步）。10 分鐘是否到期，以那次請求進來的時間為準。網頁 6 位數對話框已先做好（見下方「網頁」），不必等這一步。
5. 設 `STAFF_STEP_UP_MODE=server`，重新部署 Hosting 與 API 並讀回它指向的版本。
6. 停用員工帳號的程序要同時撤銷該帳號所有 session。
7. 曾切到 `server` 再退回 `firebase` 時，刪除預約與法律保全仍要重新登入憑證（**2026-12-27 程式已完成**）。
   `firebase` 模式下這兩項一律要，不分有沒有切換過；沒有憑證或憑證不對就回 403，不寫入。
8. 業務紀錄交給 domain 規劃器的 `reauthenticated` 由檢查結果帶出，不再是固定值（**2026-12-27 程式已完成**，
   兩種模式都是）。到期自動封存是系統動作，沒有人可以驗證，不經過這道檢查。

### 確定不再退回之後才做

切到新模式、負責人確定不再退回之後，才移除下面兩項。在那之前不能移除：舊模式和退回都要用到。

- 8 分鐘沿用與 `x-reauth-id-token`。
- 登入時的 Firebase 綁定分支。

## 網頁

網頁每次打開商務頁會查一次 `GET /v1/staff-step-up`。只有回答 `mode: "server"`（或網址帶
`stepUpSetup=1`）才由工作臺載入驗證碼模組並改流程；`firebase` 模式或查不到（舊版 API、斷線）
一律照舊，不下載模組、不顯示任何新東西。模組的大小另有一桶預算（`PERF-STAFF-STEP-UP-2026-12-21`）。

- **新模式的敏感操作**（`apps/web/public/modules/staff-step-up.js`）：商務頁原本要重新登入的操作、
  下載匯出檔與法律保全，送出前跳出 6 位數驗證碼框（單一欄位，可貼上「123 456」），驗證完回到原來那一步，
  用同一個冪等鍵送出；伺服器回 `STEP_UP_REQUIRED`（剛好到期）時問一次再送一次。工作臺的刪除預約先照常送出，
  伺服器回 `STEP_UP_REQUIRED` 才跳框，驗證後換一個新的冪等鍵重送（第一次在寫入前就被擋下，不會刪兩次）。
  商務頁頂端顯示「幾點以前不用再輸入」與「現在結束」。
- **舊模式的刪除預約與法律保全**：按下確認的當下用 Google 重新登入，通過才送出；憑證只放在
  `x-reauth-id-token` 標頭。伺服器不收時回 403，不回 401，因為網頁會把 401 當成登入結束。刪除預約在打開
  確認框時先查是哪一種模式，查不到就不送出，並說明原因。
- **登入**：`GET /v1/calendar-session/client-config` 的 `loginSecondFactor` 由 `STAFF_STEP_UP_MODE` 決定。
  `none`（新模式）選好 Google 帳號就進工作臺，不要求設定舊的驗證器；帳號還綁著舊驗證器的人，照舊輸入那組碼。
  `firebase` 或沒有這一欄（舊版 API）時照舊。
- 驗證器 App 裡這一列叫「一森渼 操作確認」（連結產生或手動輸入都一樣），和登入用的「一森渼」
  那一列分開：切換第二步到第四步之間，同一支手機兩列並存。換手機時兩列分別由不同的人重設
  （登入那列找主管，這一列找負責人，見「重設」）。
- **設定（綁定）**：新模式下還沒設定的人，商務頁頂端直接出現設定流程。舊模式（切換第二步，
  負責人當面開放綁定時）只有網址帶 `stepUpSetup=1` 才看得到：`/staff?stepUpSetup=1#business-section`；
  送出前照舊用 Google 重新登入。設定金鑰只顯示在畫面上，完成或重來就清掉。
- 刪除預約只給主管與維護者；「櫃台出示授權碼刪預約」已由 `OWNER-ANSWERS-2026-12-17` 取代，
  那組委派刪除的伺服器端程式已於 2026-12-27 移除。

## 綁定

執行 `permit` 或 `reset` 前先核對 `GOOGLE_CLOUD_PROJECT` 是要操作的專案；先乾跑，確認輸出裡
`project` 後面的專案編號正確，才加 `--apply`。

1. 負責人當面執行 `scripts/staff-step-up-admin.mjs permit`（預設乾跑，加 `--apply` 才寫入；
   許可碼由環境變數 `STAFF_STEP_UP_PERMIT` 提供，腳本不印出也不儲存明文，只存雜湊；10 分鐘、用一次）。
2. 本人在自己的裝置登入後，用許可碼開始綁定、掃描設定金鑰、輸入第一組驗證碼確認。
3. 綁定成功會撤銷該帳號其他 session；綁定用過的那組碼不能拿來驗證。
4. 舊模式期間綁定，另要 10 分鐘內、同一帳號、含第二因子的重新登入憑證。

## 重設

不提供線上重設。負責人當面確認本人後執行 `scripts/staff-step-up-admin.mjs reset`
（`--actor`、`--operator`、`--reason`、`--confirmation in_person|self_reset`；預設乾跑）。
腳本在同一交易停用驗證器、版本加 1、撤銷該帳號全部 session、清鎖定、刪除尚未使用的綁定許可、寫稽核；不產生也不讀金鑰。
維護者自己的驗證器掉了，由執行腳本的人自行重設，紀錄寫 `self_reset`。腳本直接寫資料庫，
是「`apps/api` 是唯一寫入者」的例外，只限負責人執行。

## 還原備份後

撤銷全部 session、讓全部記號失效、重套還原點之後的重設紀錄。

## 稽核與紀錄

只有代號、事件代碼、時間、版本；不含驗證碼、金鑰、密文、姓名電話。驗證紀錄寫入失敗時，通過也不算數。
金鑰服務或資料庫出錯而回 503 時，API 另記一筆只含固定原因代碼的結構化紀錄
（沒設定金鑰 `STEP_UP_KEY_NOT_CONFIGURED`、金鑰服務失敗 `STEP_UP_KEY_UNAVAILABLE`、資料庫失敗 `STEP_UP_STORE_ERROR`、驗證器紀錄壞掉 `STEP_UP_RECORD_UNREADABLE`），
不記驗證碼、密文、金鑰名稱或任何帳號資料。
