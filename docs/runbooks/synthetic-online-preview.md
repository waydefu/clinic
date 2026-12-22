# 合成資料線上預覽操作手冊

## 用途

本預覽只供診所負責人以手機與不同電腦測試 UI/UX。它不是正式預約網站，且不得
輸入、貼上、截圖上傳或以任何方式處理真實病患、職員、薪資、行事曆或醫療資料。

Firebase Hosting preview URL 雖含隨機字串，仍是知道網址的人都能存取的公開頁面。
預覽使用瀏覽器 `localStorage` 保存固定合成資料，不使用 Firebase Database、
Firestore、Functions、Cloud Run、Google Calendar、LINE、Meta 或 NAS。不同瀏覽器
不共享資料，清除網站資料即可清空；預覽頻道到期後網址失效。

## 部署前檢查

本 runbook 是操作程序，不是 standing deployment authority。最後有日期證據的
`synthetic-review` 頻道排定於 2026-08-04 到期，2026-08-11 未驗證遠端現況。每次
建立或更新都要先取得新的具名核准，記錄 exact commit、Firebase project、channel、
expiry、operator 與 approver；舊授權或舊 URL 不可重用。

Isolated C1 internal-preproduction（Booking Page + Workbench + fail-closed
API）的事故與 rollback 程序見
[stage-e-operational.md](stage-e-operational.md)「Isolated preview
deployment」。那條路徑仍需要 fresh exact-SHA packet；本文件的
`synthetic-review` 靜態預覽授權不可重用。

```powershell
corepack pnpm verify
firebase login:list
firebase projects:list
```

只能部署到名稱明確含 `staging` 的一森渼診所專用 Firebase 專案。不得部署到其他
既有專案，也不得將 `.firebaserc` 的本機假 project ID 當作雲端目標。

## 建置產物

Hosting 的 `public` 指向 `apps/web/dist`（內容雜湊過的產物），而非原始的
`apps/web/public`。`firebase.json` 的 `hosting.predeploy` 會在每次部署前自動跑
`corepack pnpm run build`（編譯 domain → 同步 vendor → 產生 `dist`），因此部署的
一定是最新建置，不會有手動漏跑的風險。要在本機預覽建置產物：

```powershell
$env:WEB_ROOT='dist'; $env:TEST_ONLY_WEB_ENABLED='true'; node apps/web/server.mjs
```

雜湊過的 `*.js`／`*.css` 以 `Cache-Control: public, max-age=31536000, immutable`
長期快取（改一版就是新檔名）；HTML 進入點維持穩定檔名與 `no-cache`，每次重用前
都會向 Hosting 驗證，再取得最新的雜湊參照。CSP 不因打包而放寬——產物仍是一份份
`script-src 'self'` 的
ES module，只是檔名帶了雜湊。

## 建立／更新七天預覽

只有在上述 per-deploy approval 已記錄後才可執行：

```powershell
firebase hosting:channel:deploy synthetic-review --expires 7d --project [clinic-staging-project-id]
```

部署命令只允許 Hosting preview channel；不得改用 `firebase deploy` 發布 live，亦
不得包含 Firestore、Functions、Storage 或其他服務。

## 驗收

1. 首頁顯示 `ONLINE PREVIEW`，並說明網址持有人皆可存取。
2. 患者端只出現合成測試允許清單內的欄位：姓名、電話、生日（月日必填、年份選填）、
   身分證／居留證或護照、健保卡攜帶意向、本次門診與來源標籤、條件式介紹人
   姓名、120 字患者備註及確認勾選。LineID、性別或任何其他資料欄位都屬異常；
   應停止測試並回頭確認 `scripts/check-web-ui.mjs` 的允許清單。
3. 患者端明確告知「資料只會保存在這台裝置的瀏覽器」，且工作臺清單顯示的
   身分證、居留證或護照為遮罩形式（如 `A12****789`），不得完整外露。
4. 排班、預約、取消、改期、未到、到診、回診確認與清除資料均只影響目前瀏覽器。
5. HTML 進入點的回應包含 CSP、`X-Robots-Tag: noindex`、`Referrer-Policy:
   no-referrer` 與 `Cache-Control: no-cache`；雜湊過的 `*.js`／`*.css` 則回
   `Cache-Control: ... immutable`，且沿用同一組 CSP 與安全標頭。
6. 不存在對 API、Firestore、Calendar 或其他外部服務的網路要求。
7. 瀏覽器分頁標題為 `【測試用】…`，且所有 preview route 維持 `noindex`。現有
   `WEB_PUBLIC_INDEXABLE` 是全域開關，不能作為每頁法律／內容核准；正式參數出現在
   preview 即停止驗收。`WEB-P0-01` 已於 2026-09-07 以每頁 `requiresDecision`
   fail-closed 關閉；任何 route 的 index release 仍須該頁核准，`/privacy` 另須
   D-003。不得因全域開關放行。
8. `/privacy` 可開啟，明示測試版與草稿；同時必須有 meta/header `noindex` 且不得進
   preview sitemap。D-003 final policy/policyVersion 前，不得因 global switch 被放行。

部署完成後用實際 URL 產生可機讀證據；腳本只接受專用 staging project 的
`synthetic-review` preview hostname，避免誤驗 live 或其他專案：

```powershell
corepack pnpm verify:preview -- https://beauessence-clinic-staging--synthetic-review-[random].web.app
```

結果寫入 git 忽略的 `output/evidence/preview-deployment.json` 與 `.md`，包含
commit SHA、時間、URL、安全標頭、內容標記、雜湊資產與 cache policy。其中的
commit SHA 是執行腳本那份程式碼的版本，不是從預覽頁讀回來的部署版本。

> 2026-07-21 首次取得合成測試授權，允許姓名、電話、生日與身分證；2026-07-27
> 依業主要求擴充為上述測試允許清單。這些值只存在測試者自己的瀏覽器，不會傳送
> 或保存於診所。
> 決定與其緩解措施記錄於
> [決策登錄](../product/phase-1-decision-register.md)；D-001～D-003 仍為 pending，
> 因此**不得以此預覽蒐集真實病患資料作為營運用途**。

## 下架

頻道預設七天到期；若需提前下架：

```powershell
firebase hosting:channel:delete synthetic-review --project [clinic-staging-project-id] --force
```

下架不會刪除使用者瀏覽器的 `localStorage`；測試者仍應自行清除網站資料。本預覽
沒有可匯入正式環境的資料。
