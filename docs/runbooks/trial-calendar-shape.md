# 日曆格式統計（試營運遮罩讀回工具，第 1 級）

**用途：** 讓 AI 在**不讀任何真實內容**的情況下，知道診所日曆的寫法，用來設計副本試營運的匯入規則（副本試營運變更計畫 `docs/plans/2026-12-08-shadow-trial-plan.md` 第 3 節，另一個 PR 審閱中）。

**會輸出：** 筆數，以及狀態、時長、開始分鐘、星期、每日筆數的分布；標題與說明的「格式樣式」，例如 `L2 / 「止鼾」 「初診」 / H3 D10 _ D4`（H3＝三個中文字、D10＝十位數字、L2＝兩個英文字母、`_`＝空白）；電話與生日月日能不能抽出（沿用工作臺手建事件的同一套規則）；固定用語（初診、回診、止鼾等）出現的次數。每個分布都把少於 5 筆的格子合併成 `other`；期間少於 28 天或事件少於 20 筆時拒絕輸出，避免分布等於單筆紀錄。

**不會輸出：** 姓名、電話、生日、說明原文、地點、參加者、建立者、日曆名稱與日曆 ID。錯誤只印原因代碼。

**何時可以執行：** 登記簿 `TRIAL-CALENDAR-SHAPE-2026-12-08` 核准（Status: approved）、且本工具已合併到 `main` 之後。之前不要對真實日曆執行。

**誰執行、在哪執行：** 負責人，在 **Google Cloud Shell**（Google 提供的網頁終端機）執行。**不要**在跑 AI 的那台機器上執行，也不要用 AI 看得到的瀏覽器：通行碼與日曆 ID 只放在 Cloud Shell。

## 步驟

全程用手機或電腦的一般瀏覽器（例如 Chrome），登入**有該日曆唯讀權限**的 Google 帳號。

1. 打開 [Google Cloud Shell](https://shell.cloud.google.com)，等終端機出現。
2. 取得程式（只讀公開 repo，不需要任何權限；本工具合併到 `main` 後才有）：

   ```bash
   git clone --depth 1 https://github.com/waydefu/clinic.git && cd clinic
   ```

3. 取得日曆唯讀的暫時通行碼：另開分頁到 [OAuth 2.0 Playground](https://developers.google.com/oauthplayground/)。
   - Step 1 左下的輸入框填 `https://www.googleapis.com/auth/calendar.readonly`，按 **Authorize APIs**，用同一個帳號同意。
   - Step 2 按 **Exchange authorization code for tokens**，複製 **Access token**（約 1 小時失效）。
4. 取得日曆 ID：Google 日曆 → 設定 → 左側點該日曆 → 「整合日曆」→「日曆 ID」，複製。
5. 回到 Cloud Shell，先貼下面第一行並按 Enter，看到提示後再貼通行碼並按 Enter；日曆 ID 同樣做法。你貼的值**畫面不會顯示**，也不會留在指令紀錄裡。**不要**在一般提示字元直接貼通行碼（會留在紀錄裡）：

   ```bash
   read -rsp '貼上通行碼後按 Enter：' TRIAL_CALENDAR_ACCESS_TOKEN && echo && export TRIAL_CALENDAR_ACCESS_TOKEN
   ```

   ```bash
   read -rsp '貼上日曆 ID 後按 Enter：' TRIAL_CALENDAR_ID && echo && export TRIAL_CALENDAR_ID
   ```

6. 執行（日期是台北日期，含結束當天，28～400 天）：

   ```bash
   node scripts/trial-readback.mjs calendar-shape --from 2026-09-01 --to 2026-12-31
   ```

7. 檢查輸出：只應有數字與 `H3`、`D10`、`「初診」` 這類樣式，沒有任何姓名或電話。確認後再把整段輸出貼給 AI。
8. 收尾：

   ```bash
   unset TRIAL_CALENDAR_ACCESS_TOKEN TRIAL_CALENDAR_ID
   ```

   到 [Google 帳戶的第三方存取](https://myaccount.google.com/permissions) 移除「OAuth 2.0 Playground」，再關掉 Cloud Shell 分頁。

## 錯誤代碼

| 代碼 | 意思 | 怎麼辦 |
| --- | --- | --- |
| `MISSING_TOKEN`／`MISSING_CALENDAR_ID` | 第 5 步沒貼或分頁重開過 | 重做第 5 步 |
| `BAD_RANGE`／`RANGE_TOO_LONG`／`RANGE_TOO_SHORT` | 日期格式不是 `YYYY-MM-DD`、起訖顛倒，或不在 28～400 天 | 改日期 |
| `TOO_FEW_EVENTS` | 區間內事件少於 20 筆 | 拉長日期區間 |
| `CALENDAR_HTTP_401` | 通行碼過期 | 重做第 3、5 步 |
| `CALENDAR_HTTP_403`／`CALENDAR_HTTP_404` | 這個帳號沒有該日曆的權限，或日曆 ID 貼錯 | 確認帳號與日曆 ID |
| `CALENDAR_NETWORK`／`CALENDAR_BAD_JSON` | 連線或回應異常 | 稍後重試 |
| `INTERNAL` | 其他錯誤（刻意不印內容） | 告訴 AI 代碼即可 |

輸出裡 `truncated: true` 表示事件超過 125,000 筆被截斷，縮短日期區間再跑。

## 邊界

- 本工具只讀日曆、不寫入；只用 `calendar.readonly` 權限。
- 只產生登記簿 `TRIAL-CALENDAR-SHAPE-2026-12-08` 列出的欄位；那條核准前不執行。它不代表副本試營運 `SHADOW-TRIAL-2026-12-08`（提案中）已核准，匯入真實資料仍須該條目與計畫第 7 節的前置條件。
