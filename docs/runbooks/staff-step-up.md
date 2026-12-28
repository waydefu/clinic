# 員工敏感操作驗證碼（STAFF-STEP-UP-2026-12-17）

**狀態：程式已寫好。以舊模式部署時，除了刪除預約與法律保全會多一次重新登入，其他行為不變。** 本頁不授權部署、雲端變更、建立金鑰或權限；
每一項仍須負責人逐窗核准。決定與取捨見
[決策登記](../product/phase-1-decision-register.md) `STAFF-STEP-UP-2026-12-17`。

## 三個環境變數

| 變數 | 沒設時 | 說明 |
| --- | --- | --- |
| `STAFF_STEP_UP_MODE` | 等於 `firebase` | `firebase`：照舊，只認重新登入憑證，驗證端點回 409。`server`：只認後端記號。其他值啟動就失敗。改了要重新部署。 |
| `STAFF_STEP_UP_ENROLLMENT` | 綁定關閉 | 只有 `true` 才開放綁定；沒設或 `false` 都是關著，綁定端點回 404。這批程式第一次上線時還沒有金鑰，必須沒設；要到「[開窗步驟](#開窗步驟)」第 1 步建好金鑰，才設成 `true`。 |
| `STAFF_STEP_UP_KMS_KEY` | 沒有金鑰 | Cloud KMS 的 `cryptoKeys` 完整資源名稱（不含版本）。沒設時 API 照常啟動，只有綁定與驗證端點回 503。 |

這三個變數與金鑰、權限**不要在雲端手動加**，下一次 apply 會移掉手動值。一律改
`infra/terraform/c1-internal-test-run/` 的私有設定檔：`staff_step_up_key_enabled`、`staff_step_up_mode`、
`staff_step_up_enrollment_open`。三個都用預設值時，不建立金鑰，也不輸出任何 `STAFF_STEP_UP_*`。
開窗檢查（`scripts/c1-window-plan-check.mjs`）沒帶 `--expect-step-up` 時照舊擋下這三個變數的任何變更，
見「[開窗步驟](#開窗步驟)」。

## 程式第一次上線後（還沒開窗）會是什麼狀態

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
4. 把檢查移進各敏感操作自己的交易（**2026-12-27 程式已完成**，切換時不用再做）。驗證後不換 CSRF 值：換了會中斷員工正在送出的操作（[決策登記](../product/phase-1-decision-register.md) `OWNER-ANSWERS-2026-12-27`）。10 分鐘是否到期，以那次請求進來的時間為準。網頁 6 位數對話框已先做好（見下方「網頁」），不必等這一步。
5. 設 `STAFF_STEP_UP_MODE=server`，重新部署 Hosting 與 API 並讀回它指向的版本。
6. 停用員工帳號的程序要同時撤銷該帳號所有 session：停用後立刻執行 `end-sessions`，見「停用員工帳號的先後」。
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

## 開窗步驟

這一節是切換當天的順序。「[切到新模式前必做](#切到新模式前必做)」的第 4、6、7、8 項完成後才能開始；
第 1、2、3、5 項由下面的步驟完成：第 1、2 項在第 1 步，第 3 項在第 3 步，第 5 項在第 4 步。
這裡的步驟編號和決策登記的「切換分四步」不同：登記的第二步是這裡的第 1 到 3 步，第三步是第 4 步，
第四步是第 5 步。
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
  第 2 步，再照[告警開窗順序](stage-e-operational.md#告警開窗順序)確認心跳、套用 `c1-foundation`
  與告警模組並實測，然後才往下做第 3 步。

- 檢查：套用後讀回 API 服務的三個變數，模式是 `firebase`、綁定是 `true`、金鑰是這個專案的那一把。
- 退回：`staff_step_up_enrollment_open` 改回 `false` 再套用（`--expect-step-up firebase:closed`）。
  金鑰留著，不要刪除，也不要停用或銷毀任何版本：已綁定的驗證器要靠它解密，刪掉的金鑰名稱也不能再用
  （[官方說明](https://docs.cloud.google.com/kms/docs/delete-kms-resources)，2026-12-27 查）。設定檔會擋下刪除。

**第 2 步：部署 Hosting**

- 做：重新部署 Hosting。Hosting 固定指向部署當下的 API 版本，所以每次換 API 都要再部署一次。
- 檢查：登入、讀名單、做一次要重新登入的操作，都和以前一樣。記下這個 Hosting 版本，後面退回要用。
- 退回：Hosting 還原到第 0 步記下的版本。第 0 步之後切換過資料庫的不可以還原 Hosting，原因見第 4 步的退回；
  改照 [backup-and-restore.md](backup-and-restore.md) §4.3.1，用舊映像加上現在的設定部署成新的版本。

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
  5. 稽核裡有上面這幾次的紀錄。查最新的幾筆（只查詢，不寫入；`<資料庫>` 沒切換過就是 `(default)`）：

     ```bash
     curl -sS -X POST -H "Authorization: Bearer $(gcloud auth print-access-token)" \
       -H "Content-Type: application/json" \
       "https://firestore.googleapis.com/v1/projects/<專案編號>/databases/<資料庫>/documents:runQuery" \
       -d '{"structuredQuery":{"from":[{"collectionId":"staff_step_up_audit"}],"orderBy":[{"field":{"fieldPath":"at"},"direction":"DESCENDING"}],"limit":20}}'
     ```

     要看到 `verify_failed`（第 1 項）、`verified`（第 2 項）、`ended`（第 4 項）。刪除預約記在另一個集合：把
     `staff_step_up_audit` 換成 `audit_events`、`at` 換成 `occurredAt` 再查一次，要有 `appointment_deleted`，
     而且它的 `stepUpId` 和 `verified` 那一筆相同。
- 退回：先把 Hosting 還原到第 2 步的版本，再把模式改回 `"firebase"` 套用、重新部署 Hosting。金鑰留著，
  已綁定的驗證器也留著。
- **第 2 步之後切換過資料庫的，不可以還原 Hosting。** 舊的 Hosting 版本指向開著舊資料庫的 API，還原等於把
  資料寫回舊資料庫（見 [backup-and-restore.md](backup-and-restore.md) §4.3.1）。這時直接用現在的設定把模式改回
  `"firebase"` 套用，再重新部署 Hosting。

**第 5 步：清掉 Firebase 的舊第二因子**

- 前提：第 4 步五項都過了。沒過就不做這一步。
- 做：先乾跑，看印出的專案編號與人數。人數是 0，或和預期的員工人數不同，就先停下來查是不是選錯專案。

  ```bash
  GOOGLE_CLOUD_PROJECT=<專案編號> node scripts/staff-step-up-admin.mjs retire-login-factor
  ```

  都對了才真的清掉：

  ```bash
  GOOGLE_CLOUD_PROJECT=<專案編號> node scripts/staff-step-up-admin.mjs retire-login-factor --apply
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
| `end-sessions` | 結束一個員工帳號的全部登入、撤銷 Google 那邊的登入，並寫稽核。**先停用帳號，再執行這個指令。** 要 `--actor` 與 `--operator` |
| `retire-login-factor` | 清掉這個專案裡所有帳號的 Firebase 舊第二因子，只印人數；只在「[開窗步驟](#開窗步驟)」第 5 步用 |

- **能操作哪個專案：** `GOOGLE_CLOUD_PROJECT` 要和登記的測試專案（`scripts/internal-test-c1-identity.mjs`
  的 `ISOLATED_C1_PROJECT_ID`）完全相同，名稱相似的不行。
- **其他專案（例如正式專案）：** 另外要帶 `--production-project <專案編號>`，和 `GOOGLE_CLOUD_PROJECT`
  完全相同才會繼續，乾跑也一樣。加 `--apply` 時要在終端機再打一次編號；不是有人在操作的終端機就拒絕。
- **`--actor` 與 `--operator` 填什麼：** Firebase 的帳號代號（uid），不是信箱；填信箱會被拒絕。在 Firebase
  主控台的 Authentication 使用者清單查得到。
- **切換過資料庫之後：** 先在終端機設定 `FIRESTORE_DATABASE_ID`，並核對腳本印出的 `Firestore database:`。
  沒設定會開到舊的資料庫：印出的是舊資料庫裡的登入數，可能是 0，也可能不是，不能用數字判斷；加
  `--apply` 也結束不了那個人現在的登入。`retire-login-factor` 不開資料庫，不會印這一行。見
  [backup-and-restore.md](backup-and-restore.md) §4.3.1。
- **寫入前先看乾跑印出的數字：** `end-sessions` 與 `reset` 會印出要結束幾個登入，`retire-login-factor` 會印出
  人數。0 代表代號或專案可能打錯，也可能是那個人現在沒有登入；先核對代號再加 `--apply`。`permit` 不檢查
  代號存不存在，打錯時本人會綁定失敗，要用對的代號重開一張。
- **停用員工帳號的先後：** 先把帳號從允許名單拿掉或停用，確認已生效，再執行 `end-sessions`。順序反過來，
  那個人可以馬上再登入一次。
- **誰來停用：** 主管通知維護者，由維護者照上一條做。工作臺沒有停用按鈕。
- **離職的信箱要給新人用：** 先把信箱從原本的名單拿掉，確認已生效，再加到新人的名單。同一個信箱同時在兩份
  名單時，那一位不能登入，其他人不受影響；`/v1/health/ready` 的設定檢查也會不通過。把多的那一份拿掉就恢復。
- **恢復帳號之前：** 一律先執行一次 `end-sessions`，再恢復；做過的再做一次沒有害處。停用期間那個人只要送出過
  一次請求（包含重新登入），伺服器也會自己結束他全部的登入（2026-12-28 起；只在那些登入寫上結束時間，不另寫
  稽核），但那一次沒寫成時只會在記錄留一行 `AUTH_SESSION_END_ALL_FAILED`，所以不要只靠它。
- **`end-sessions` 或 `reset` 說 `the Google sign-in is not revoked`：** 資料庫那邊已經做完，只剩 Google 那邊。
  照訊息再跑一次 `end-sessions`；**不要重跑 `reset`**，那會讓驗證器版本再加 1。說 `Firebase has no such
  account` 有兩種可能：
  - 那個帳號在 Firebase 已經刪掉了：資料庫那邊已做完，不用再做。
  - `--actor` 填錯了：用對的代號再執行一次原本的指令。這個代號不要重跑，`reset` 會讓版本再加 1。
- 設了 `FIRESTORE_EMULATOR_HOST` 或 `FIREBASE_AUTH_EMULATOR_HOST` 就拒絕執行，避免把模擬器的結果當成真的。
- `retire-login-factor` 中途失敗會繼續清其他帳號，最後說還剩幾個；再跑一次即可。它不寫進系統的稽核，
  結果要記在開窗紀錄。依據：
  [Firebase：移除全部第二因子](https://firebase.google.com/docs/auth/admin/manage-mfa-users)（2026-12-27 查）。

## 綁定

執行 `permit` 或 `reset` 前先核對 `GOOGLE_CLOUD_PROJECT` 是要操作的專案；先乾跑，確認輸出裡
`project` 後面的專案編號正確，才加 `--apply`。

1. 負責人當面執行 `scripts/staff-step-up-admin.mjs permit`（`--actor` 是要綁定的人、`--operator` 是負責人，
   都填 Firebase 帳號代號，不是信箱；預設乾跑，加 `--apply` 才寫入；
   許可碼由環境變數 `STAFF_STEP_UP_PERMIT` 提供，腳本不印出也不儲存明文，只存雜湊；10 分鐘、用一次）。
2. 本人在自己的裝置登入後，用許可碼開始綁定、掃描設定金鑰、輸入第一組驗證碼確認。
3. 綁定成功會撤銷該帳號其他 session；綁定用過的那組碼不能拿來驗證。
4. 舊模式期間綁定，另要 10 分鐘內、同一帳號、含第二因子的重新登入憑證。

## 重設

不提供線上重設。負責人當面確認本人後執行 `scripts/staff-step-up-admin.mjs reset`
（`--actor`、`--operator`、`--reason`、`--confirmation in_person|self_reset`；預設乾跑）。
`--actor` 與 `--operator` 是 Firebase 帳號代號，不是信箱。乾跑會印出要結束幾個登入；0 代表本人現在沒有登入，
或代號打成了別人的，先核對再加 `--apply`。
腳本在同一交易停用驗證器、版本加 1、撤銷該帳號全部 session、清鎖定、刪除尚未使用的綁定許可、寫稽核，
接著撤銷 Google 那邊的登入；不產生也不讀金鑰。
維護者自己的驗證器掉了，由執行腳本的人自行重設，紀錄寫 `self_reset`。腳本直接寫資料庫，
是「`apps/api` 是唯一寫入者」的例外，只限負責人執行。

## 還原備份後

撤銷全部 session、讓全部記號失效、重套還原點之後的重設紀錄。

## 稽核與紀錄

只有代號、事件代碼、時間、版本；不含驗證碼、金鑰、密文、姓名電話。驗證紀錄寫入失敗時，通過也不算數。
金鑰服務或資料庫出錯而回 503 時，API 另記一筆只含固定原因代碼的結構化紀錄
（沒設定金鑰 `STEP_UP_KEY_NOT_CONFIGURED`、金鑰服務失敗 `STEP_UP_KEY_UNAVAILABLE`、資料庫失敗 `STEP_UP_STORE_ERROR`、驗證器紀錄壞掉 `STEP_UP_RECORD_UNREADABLE`），
不記驗證碼、密文、金鑰名稱或任何帳號資料。其中只有資料庫失敗（`STEP_UP_STORE_ERROR`）會計入 5xx 告警；
金鑰與紀錄壞掉的不計入，要直接看記錄。
