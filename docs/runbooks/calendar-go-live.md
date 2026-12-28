# Calendar 接線邊界（僅合成來源準備）

**狀態：來源準備，不是部署或連線授權。** 舊的金鑰下載與真實連線步驟已退役，
下方僅作歷史追溯。現階段的實際操作須依
[決定登記簿](../product/phase-1-decision-register.md) 及 fresh exact-SHA／精確目標／到期授權；
不得讀真實病患日曆或建立、下載、讀取憑證。

## 現行來源契約

- Cloud Run 測試整合使用 `GOOGLE_CALENDAR_AUTH=CLOUD_ADC` 與附加服務身分；
  此模式拒絕 `GOOGLE_SERVICE_ACCOUNT_JSON` 與 `GOOGLE_APPLICATION_CREDENTIALS`，
  不掛載私鑰檔。不因本頁而核准新的身分、角色或 Calendar ACL。
- 本機 `SERVICE_ACCOUNT_JSON` 是程式保留的相容模式，不是本輪建立或準備金鑰的指示。
- 未明確啟用測試模式時不得連線；只可依現有合成來源回歸核對允許與拒絕分支。
- Google HTTP 的單次等待既有預設為 30 秒；outbox 的重試仍由原工作契約決定。
  操作工具的有界等待不授權重送未知結果的身分變更。
- [30 日合成 CAL-PILOT](cal-pilot-30-day-bidirectional-sync.md) 與
  [C2～C6 操作 packet](c2-c6-local-execution-packet.md) 是各自受限的準備入口，
  不是 production、憑證、IAM 或真實資料權限。失敗恢復見
  [calendar-sync-failure](calendar-sync-failure.md)。

## 部署、換金鑰或換日曆來源之前，先處理審核頁的卡片

| 什麼時候 | 先做什麼 | 為什麼 |
| --- | --- | --- |
| 部署修好「複製的忙碌時段」的版本之前（2026-12-28） | 還開著的「日曆上多了忙碌時段」都按「不新增忙碌時段」。還要的，之後在 Google 動一下那一格，會有新的卡片 | 舊的卡片還記著被複製的那一格，按「新增」會把那一格的時間打開 |
| 換 `CALENDAR_PILOT_PSEUDONYM_KEY` 之前 | 開著的卡片全部處理完 | 換了之後，舊的卡片不會自己關，按下去會照它寫的舊時間改 |
| 換日曆來源之前，換回原本的來源之前也一樣 | 待審的卡片全部處理完 | 換過去再換回來，換之前沒處理的卡片不會再列出來 |

<details><summary>退役的歷史接線步驟；不可照做</summary>

## 歷史狀態

**狀態：** 用戶端已完成，尚未實際連線。依 2026-07-23 專案負責人的測試授權
（見[決策登錄](../product/phase-1-decision-register.md)）。D-009 正式核准仍為
pending，正式上線不適用本文件。

```text
PRODUCTION_CALENDAR_INBOUND = GO_LIVE_DEFERRED
code ready ≠ production activated
```

本文件可準備 production 操作，但**不得** register watch、啟用 webhook、
或變更真實病患 Calendar。Stage E 沒有部署授權。

## 要「服務帳號」，不是「OAuth 用戶端」

Google Cloud 有兩種容易混淆的憑證，**這裡要的是服務帳號**：

| | 服務帳號（要這個） | OAuth 用戶端（不是這個） |
| --- | --- | --- |
| 用途 | 背景服務自己的身分，直接簽章換 token | 代表某個使用者，需開瀏覽器按「同意」 |
| JSON 欄位 | `client_email`、`private_key` | `client_id`、`client_secret` |
| 適合 | 沒有人在旁邊的 worker | 有使用者互動的網頁登入 |

worker 沒有人可以按同意畫面，因此用服務帳號：把測試日曆**分享給服務帳號的
email**（可編輯權限）即可，不需要任何同意流程。若手邊已建了 OAuth 用戶端，
那份用不到，請直接刪除或停用（它的 `client_secret` 是機密）。

## 誰做什麼

| 步驟 | 由誰做 | 為什麼 |
| --- | --- | --- |
| 建 Google Cloud 專案、啟用 Calendar API | **專案負責人** | 涉及建立帳號 |
| 建**服務帳號**（IAM 與管理 → 服務帳號 → 建立），並「新增金鑰 → JSON」下載 | **專案負責人** | 涉及憑證，助理不做也不能做 |
| 建一個**專用測試日曆**，在日曆設定裡把它分享給服務帳號 email（可編輯） | **專案負責人** | 事件寫在這裡，不得用醫師私人或正式日曆 |
| 設定環境變數把憑證注入 worker | **專案負責人** | 金鑰只走 env，絕不進 repo |
| 用戶端程式（insert／patch／delete、409／410、欄位最小化） | 已完成 | `apps/worker/src/google-calendar.ts` |

## 設定

worker 執行環境需要明確的測試模式與兩個 credential 變數（**不要**寫進 `.env`
或提交任何金鑰檔）：

```bash
# 僅允許 test；未設定或 disabled 時不連線。production 尚未開放
GOOGLE_CALENDAR_INTEGRATION_MODE=test
# 專用測試日曆的 ID（形如 xxxx@group.calendar.google.com）
GOOGLE_CALENDAR_ID=...
# 服務帳號 JSON 的完整內容（一行字串），由密鑰管理注入，不落地
GOOGLE_SERVICE_ACCOUNT_JSON={"client_email":"...","private_key":"..."}
```

`createCalendarPort()` 只會在模式明確為 `test` 且**兩個 credential 都齊備**時
回傳真實用戶端。完全未設定時回退到假日曆；只設定一半、停用模式卻夾帶憑證，
或使用未知模式時會直接啟動失敗，不把設定錯誤偽裝成成功。用戶端在啟動時驗證
服務帳號 email、PKCS#8 private key、可選的 `type`，並把 token exchange 固定在
Google 官方 endpoint；若誤放 OAuth 用戶端或不受信任的 `token_uri` 會直接被拒。

## HTTP timeout 與重試邊界

- token exchange 與 Calendar API 呼叫預設 30 秒中止；可注入的測試設定只接受
  1～60,000 毫秒的整數。
- 一次投影的 token、insert、409 patch 與 response body 共用總期限（預設 90 秒、
  設定上限 110 秒）。Processor 還會依該 job 實際 `leaseExpiresAt` 再縮短，並
  保留 10 秒給 Firestore 結算；安全餘裕已耗盡時不呼叫 Calendar，改排可重試。
- 網路中斷／timeout、HTTP 408、429 與 5xx 視為暫時性，可交回 outbox 退避重試。
- Calendar 回 401 時換一次新的 token 再送。仍是 401，或是 403，代表整本日曆的
  登入或權限問題：這筆工作退避重試，這一批不再領新工作，下一批再繼續。403 的
  原因是 `forbiddenForNonOrganizer` 時只關係到那一個事件，同樣重試，但不停下整批。403 本文
  標成 `userRateLimitExceeded`、`rateLimitExceeded` 或 `quotaExceeded` 的只算
  那一筆限流。400、422 與其他 4xx 不重試，避免無效請求一直打外部服務；404 例外，見下一條。
- 404 有兩種意思：那個事件不在，或整本日曆我們看不到
  （[Google 錯誤說明](https://developers.google.com/workspace/calendar/api/guides/errors)，2026-12-28 查）。
  - 新增或列出事件回 404：一定是整本日曆，照上面的 403 處理。
  - 新增回 409、接著更新卻回 404：分不出是哪一種，這筆工作退避重試，下一次從新增開始，不停下整批。
  - 移除事件回 404：先列一次日曆，列得到就再刪一次，還是 404 或 410 才算已經移除；列不到就照上面的
    403 處理。第一次就回 410 不用再確認。
  - 讀取、更新或移除接手的手打事件回 404：同樣先列日曆、再讀一次那個事件，才決定要不要放棄接手。
- 403 錯誤本文最多解析 65,536 個字元；adapter／網路的底層訊息不寫進 outbox
  `lastError`，避免 URL 或供應商細節外洩。

## 本機煙霧測試（負責人執行）

> **狀態（2026-07-23）：** 負責人已備妥專用測試日曆 ID 與服務帳戶金鑰檔（金鑰
> 留在本機、未進版控）。真實連線的煙霧測試**尚未執行**，須由負責人自行在本機
> 跑下列指令——助理不讀金鑰內容，也不代跑會在真實日曆建立／刪除事件的連線。

`apps/worker/src/calendar-smoke.ts` 會對真實日曆做一次 upsert 再 cancel，只建立
並隨即刪除**一筆**合成、無 PII 的事件；未注入憑證時直接中止、不對外呼叫。

PowerShell（把金鑰檔內容讀進 env，不落地、不入庫）：

```powershell
corepack pnpm --filter @beauessence/worker build
$env:GOOGLE_CALENDAR_INTEGRATION_MODE = 'test'
$env:GOOGLE_CALENDAR_ID = '<你的測試日曆 ID>'
$env:GOOGLE_SERVICE_ACCOUNT_JSON = Get-Content '<你的服務帳戶金鑰檔路徑>' -Raw
node apps/worker/dist/calendar-smoke.js
```

預期輸出兩個 ✓（建立、刪除）並印出完成訊息。跑完後清掉環境變數：

```powershell
Remove-Item Env:GOOGLE_SERVICE_ACCOUNT_JSON, Env:GOOGLE_CALENDAR_ID, Env:GOOGLE_CALENDAR_INTEGRATION_MODE
```

> 界線：此測試只碰**測試日曆**與合成事件，**不代表** D-009 核准，也不允許連
> 正式／私人日曆、真實病患資料或線上預覽。

## 驗收

在測試日曆上，用一筆合成預約走一輪：

1. 建立 → 日曆出現一個事件（目前合成 fixture 為一小時、綠色、標題只有
   「診所名 掛號別」）。此一小時不代表正式服務／實際療程時長；正式整合應投影
   系統核准的 operational reservation interval。
2. 改期 → **同一個事件**移到新時間，不新增第二個。
3. 到診 → 事件內容更新，仍是同一個。
4. 取消 → 事件消失。
5. 事件內容檢查：**沒有**姓名、電話、身分證、手術種類或備註。

同步失敗時的重試、退避、死信與人工補回，見
[calendar-sync-failure runbook](calendar-sync-failure.md)。

## 界線

- 只連測試日曆、只用合成資料。真實病患資料需 D-001～D-003 核准。
- 服務帳號金鑰永遠不進 Git、日誌或前端。
- 工作臺（瀏覽器）永遠不直接呼叫 Google——只有 worker 會，且經 outbox
  （ADR-0002、ADR-0003）。

</details>
