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

這三個變數與金鑰、權限**不要在雲端手動加**，下一次 apply 會移掉手動值。一律改
`infra/terraform/c1-internal-test-run/` 的私有設定檔：`staff_step_up_key_enabled`、`staff_step_up_mode`、
`staff_step_up_enrollment_open`。三個都用預設值時，不建立金鑰，也不輸出任何 `STAFF_STEP_UP_*`。
開窗檢查（`scripts/c1-window-plan-check.mjs`）沒帶 `--expect-step-up` 時照舊擋下這三個變數的任何變更，
見「[開窗步驟](#開窗步驟)」。

## 第一步部署後會是什麼狀態

- 現有登入與敏感操作行為不變（`firebase` 模式）：既有要重新登入的操作照舊看重新登入憑證；刪除預約、法律保全、下載匯出檔照舊不問。
- 新增一個查狀態端點與四個驗證碼端點：`GET /staff-step-up`、`POST /staff-step-up/enrollment/start`、
  `/enrollment/confirm`、`/verify`、`/end`。`firebase` 模式下 `verify`、`end` 回 409；綁定關閉。
- 新增的伺服器專用集合：`staff_step_up_factors`、`staff_step_up_pending`、`staff_step_up_permits`、
  `staff_step_up_attempts`、`staff_step_up_audit`；session 文件多幾個欄位。Firestore Rules 全部拒絕客戶端直連。
- 不需要新的複合索引，也不需要 TTL（過期文件留著無害；稽核紀錄不該自動消失）。

## 切到新模式前必做

1. 建立測試與正式各自的金鑰；只有 API 服務帳號有加解密權限，worker 與重設腳本沒有。
2. 設定 `STAFF_STEP_UP_KMS_KEY`，確認綁定與驗證端點不再回 503。
3. 主管與維護者當面綁定（見下）。維護者也要綁：敏感操作看的是操作，不是人。
4. 把檢查移進各敏感操作自己的交易、驗證後換 CSRF 值、移除 8 分鐘沿用與 `x-reauth-id-token`、移除登入時的 Firebase 綁定分支（[決策登記](../product/phase-1-decision-register.md) 切換的第三步）。網頁 6 位數對話框已先做好（見下方「網頁」），不必等這一步。
5. 設 `STAFF_STEP_UP_MODE=server`，重新部署 Hosting 與 API 並讀回它指向的版本。
6. 停用員工帳號的程序要同時撤銷該帳號所有 session。
7. 曾切到 `server` 再退回 `firebase` 時，刪除預約與法律保全仍要重新登入憑證。**目前未實作**：
   `firebase` 模式下這兩項目前照舊什麼都不問，切換前要補成要重新登入憑證，否則退回後這兩項就沒有這道檢查。
8. 業務紀錄交給 domain 規劃器的 `reauthenticated` 目前在 `business-delivery-termination.repository.ts` 與
   `business-delivery-retention.repository.ts` 仍是固定值。兩種模式下都要檢查通過才會走到那裡，但 `firebase`
   模式的檢查沒有回傳值可以推導，所以尚未改成由檢查結果產生；切換前要讓檢查結果帶出此值（需改共用檢查的回傳形狀）。

## 網頁

網頁每次打開商務頁會查一次 `GET /v1/staff-step-up`。只有回答 `mode: "server"`（或網址帶
`stepUpSetup=1`）才由工作臺載入驗證碼模組並改流程；`firebase` 模式或查不到（舊版 API、斷線）
一律照舊，不下載模組、不顯示任何新東西。模組的大小另有一桶預算（`PERF-STAFF-STEP-UP-2026-12-21`）。

- **新模式的敏感操作**（`apps/web/public/modules/staff-step-up.js`）：商務頁原本要重新登入的操作、
  下載匯出檔與法律保全，送出前跳出 6 位數驗證碼框（單一欄位，可貼上「123 456」），驗證完回到原來那一步，
  用同一個冪等鍵送出；伺服器回 `STEP_UP_REQUIRED`（剛好到期）時問一次再送一次。工作臺的刪除預約先照常送出，
  伺服器回 `STEP_UP_REQUIRED` 才跳框，驗證後換一個新的冪等鍵重送（第一次在寫入前就被擋下，不會刪兩次）。
  商務頁頂端顯示「幾點以前不用再輸入」與「現在結束」。
- 驗證器 App 裡這一列叫「一森渼 操作確認」（連結產生或手動輸入都一樣），和登入用的「一森渼」
  那一列分開：切換第二步到第四步之間，同一支手機兩列並存。換手機時兩列分別由不同的人重設
  （登入那列找主管，這一列找負責人，見「重設」）。
- **設定（綁定）**：新模式下還沒設定的人，商務頁頂端直接出現設定流程。舊模式（切換第二步，
  負責人當面開放綁定時）只有網址帶 `stepUpSetup=1` 才看得到：`/staff?stepUpSetup=1#business-section`；
  送出前照舊用 Google 重新登入。設定金鑰只顯示在畫面上，完成或重來就清掉。
- 刪除預約只給主管與維護者；「櫃台出示授權碼刪預約」已由 `OWNER-ANSWERS-2026-12-17` 取代，
  那組委派刪除的伺服器端程式已於 2026-12-27 移除。

## 開窗步驟

這一節是切換當天的順序。「[切到新模式前必做](#切到新模式前必做)」的每一項都完成後才能開始。
指令由負責人自己執行；一步的檢查沒過，就停在那一步，照那一步的退回方法處理。**還沒有演練過。**

開窗檢查每次都要帶 `--expect-step-up <模式>:<open|closed>`，寫出這次要的狀態。計畫裡的三個值和它
不完全一樣，或漏了任何一個，檢查就會擋下。切換之後的每一次開窗也一樣要帶。

**第 0 步：準備**

- 做：確認需要的程式都已合併，凍結的那個 commit CI 全綠。記下目前的 Hosting 版本與 API 版本。
- 退回：不需要，還沒有變更。

**第 1 步：建金鑰，用舊模式開放綁定**

- 做：私有設定檔寫 `staff_step_up_key_enabled = true`、`staff_step_up_mode = "firebase"`、
  `staff_step_up_enrollment_open = true`，API 用新映像。開窗檢查加上：

  ```bash
  node scripts/c1-window-plan-check.mjs <計畫.json> \
    --expect-sha <凍結的 40 碼 commit> \
    --expect-step-up firebase:open \
    --allow-create 'google_project_service.stage_f["cloudkms.googleapis.com"]' \
    --allow-create 'google_kms_key_ring.step_up["enabled"]' \
    --allow-create 'google_kms_crypto_key.step_up["enabled"]' \
    --allow-kms-iam-create 'google_kms_crypto_key_iam_member.step_up_api["enabled"]'
  ```

  worker 讀備份清單的唯讀權限如果還沒套用，同一份計畫會多出這一條，改用這個指令：

  ```bash
  node scripts/c1-window-plan-check.mjs <計畫.json> \
    --expect-sha <凍結的 40 碼 commit> \
    --expect-step-up firebase:open \
    --allow-create 'google_project_service.stage_f["cloudkms.googleapis.com"]' \
    --allow-create 'google_kms_key_ring.step_up["enabled"]' \
    --allow-create 'google_kms_crypto_key.step_up["enabled"]' \
    --allow-kms-iam-create 'google_kms_crypto_key_iam_member.step_up_api["enabled"]' \
    --allow-backup-viewer-iam-create 'google_project_iam_member.worker_backups_viewer[0]'
  ```

  這份計畫也要恢復 outbox 排程時，再加
  `--allow-unpaused 'google_cloud_scheduler_job.outbox_drain[0]'`。告警和驗證碼排在同一次開窗時，先做到
  第 2 步，再照[告警開窗順序](stage-e-operational.md#告警開窗順序)確認心跳、套用告警模組並實測，然後才往下做
  第 3 步。

- 檢查：套用後讀回 API 服務的三個變數，模式是 `firebase`、綁定是 `true`、金鑰是這個專案的那一把。
- 退回：`staff_step_up_enrollment_open` 改回 `false` 再套用（`--expect-step-up firebase:closed`）。
  金鑰留著，不要刪除，也不要停用或銷毀任何版本：已綁定的驗證器要靠它解密，刪掉的金鑰名稱也不能再用
  （[官方說明](https://docs.cloud.google.com/kms/docs/delete-kms-resources)，2026-12-27 查）。設定檔會擋下刪除。

**第 2 步：部署 Hosting**

- 做：重新部署 Hosting。Hosting 固定指向部署當下的 API 版本，所以每次換 API 都要再部署一次。
- 檢查：登入、讀名單、做一次要重新登入的操作，都和以前一樣。記下這個 Hosting 版本，後面退回要用。
- 退回：Hosting 還原到第 0 步記下的版本。

**第 3 步：綁定**

- 做：負責人照「[綁定](#綁定)」開許可，本人在自己的裝置綁定。
- 檢查：至少一個人綁定成功才往下。沒有就停在這裡，舊模式照常用。
- 退回：綁錯人或綁錯裝置，照「[重設](#重設)」處理。

**第 4 步：切到新模式**

- 做：`staff_step_up_mode` 改成 `"server"`，套用（`--expect-step-up server:open`），再部署 Hosting。
- 檢查，五項都要過：
  1. 故意輸錯一次驗證碼，會被拒絕。
  2. 輸入正確的驗證碼，會通過。
  3. 刪除一筆合成預約，成功。
  4. 按「現在結束」後再做一次敏感操作，會重新要驗證碼。
  5. 稽核裡有上面這幾次的紀錄。
- 退回：先把 Hosting 還原到第 2 步的版本，再把模式改回 `"firebase"` 套用、重新部署 Hosting。金鑰留著，
  已綁定的驗證器也留著。

**第 5 步：清掉 Firebase 的舊第二因子**

- 前提：第 4 步五項都過了。沒過就不做這一步。
- 做：先乾跑看人數，和預期的員工人數相符才加 `--apply`。

  ```bash
  node scripts/staff-step-up-admin.mjs retire-login-factor
  ```

- 檢查：再乾跑一次，人數是 0。登出再登入，只選 Google 帳號就進得去。通知員工登入方式改了。
- 退回：和第 4 步相同。但舊驗證器已經清掉，每個人下次登入都要重新設定一次舊驗證器。

**第 6 步：關閉綁定**

- 做：要綁的人都綁完後，下一次部署把 `staff_step_up_enrollment_open` 改成 `false`
  （`--expect-step-up server:closed`），再部署 Hosting。
- 檢查：綁定端點回 404，已綁定的人照常使用。
- 退回：改回 `true` 再套用。之後有人要綁或重綁，也是這樣暫時打開。

## 管理腳本

`scripts/staff-step-up-admin.mjs` 只由負責人執行。四個指令預設都是乾跑，只說會做什麼，加 `--apply` 才寫入。
輸出不含許可碼、驗證碼、密鑰、email。

| 指令 | 做什麼 |
| --- | --- |
| `permit` | 開一次性的綁定許可，見「[綁定](#綁定)」 |
| `reset` | 重設一個人的驗證器，見「[重設](#重設)」 |
| `end-sessions` | 結束一個員工帳號的全部登入並寫稽核。**先停用帳號，再執行這個指令。** 要 `--actor` 與 `--operator` |
| `retire-login-factor` | 清掉這個專案裡所有帳號的 Firebase 舊第二因子，只印人數；只在「[開窗步驟](#開窗步驟)」第 5 步用 |

- **能操作哪個專案：** `GOOGLE_CLOUD_PROJECT` 要和登記的測試專案（`scripts/internal-test-c1-identity.mjs`
  的 `ISOLATED_C1_PROJECT_ID`）完全相同，名稱相似的不行。
- **其他專案（例如正式專案）：** 另外要帶 `--production-project <專案編號>`，和 `GOOGLE_CLOUD_PROJECT`
  完全相同才會繼續，乾跑也一樣。加 `--apply` 時要在終端機再打一次編號；不是有人在操作的終端機就拒絕。
- **停用員工帳號的先後：** 先把帳號從允許名單拿掉或停用，確認已生效，再執行 `end-sessions`。順序反過來，
  那個人可以馬上再登入一次。
- 設了 `FIRESTORE_EMULATOR_HOST` 或 `FIREBASE_AUTH_EMULATOR_HOST` 就拒絕執行，避免把模擬器的結果當成真的。
- `retire-login-factor` 中途失敗會繼續清其他帳號，最後說還剩幾個；再跑一次即可。它不寫進系統的稽核，
  結果要記在開窗紀錄。依據：
  [Firebase：移除全部第二因子](https://firebase.google.com/docs/auth/admin/manage-mfa-users)（2026-12-27 查）。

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
