# 2026-11-29｜六代理五輪交叉複審：可本機提前的來源工作

**性質：** 日期化複審紀錄，非 Canon、非核准、非 RC／部署證據。原計畫與決策登記維持權威。基準為 PR #611 的 head `569938bd66cbb5ef3edbe12b97852abfc6e19ca5`，tree `7cd0bf4e8c3d49b0f379234dcd87c9caac8b7af7`。本機合成測試、GitHub PR 測試與實地 C1／正式環境驗收必須分開。

來源：[RC 交付計畫](../plans/2026-11-08-phase1-rc-delivery-plan.md)、[RC 封板驗收準備](../plans/2026-11-26-freeze-cp08-cp10-readiness.md)、[決策登記](../product/phase-1-decision-register.md)、[CP-08 worksheet](../plans/2026-10-01-cp-08-regression-evidence-worksheet.md)、[CP-10](../plans/2026-10-01-cp-10-current-project-acceptance-checklist.md)。

## 複審決議與 30 輪次意見

六代理各五輪：R1 獨立查證、R2 互相挑戰、R3 確定可執行測試、R4 交叉反證與回退界線、R5 決議與實作。下表摘要的是實際交叉溝通，不等於 30 個獨立缺陷。

| 代理 | R1 獨立發現 | R2 交叉挑戰 | R3 測試計畫 | R4 最終反證 | R5 結論 |
| --- | --- | --- | --- | --- | --- | --- |
| Auth | fresh provider 缺口、opaque path、跨路由 quota | 指出匯出 decoder 與 GET 副作用；拒絕以 verb 判斷寫入 | 缺/錯 provider、合法 Google、畸形 ID 無 doc read | 保留 revoke、相容既有 opaque contract；真正 SDK 尚需 C1 | 優先既有 Google＋TOTP、opaque 校驗；quota 不擅改 |
| Booking | active precedence、owner check、completed consume；OR-22 差距 | 與 auth/Calendar/data 區分 false required、跨患者、同輪/新輪 | domain state、lookup/reserve/transition 原子與無副作用 | 只允合法同患者 terminal/missing；新輪保留、invalid 不放行 | 共用 helper、read/write parity；OR-22 留離線驗證矩陣 |
| Calendar | 舊候選 ETag/link、無日期提醒殘留、D-17 計數 | 質疑 canonical ID、exact replay、舊重試取消新提醒 | 同交易 mirror 版本/來源、保留既有合法 opaque ID；worker current state | invalid 不當作 missing；保留 exact replay、舊時間 fallback，不混合雲端證據 | 優先 mirror 與提醒；D-17 不擴新契約 |
| UI | session expiry、pending race、opaque-only 匿名假入口 | 允許 existing 僅管理；正式 HTTP401 與舊 session 競爭 | token+epoch、實際 header；pending snapshot 及回復 | 不假造初診匿名授權；保留成功摘要與正常初診流程 | 精確清理、合法 session fixture、pending 防護 |
| Data | export decoder、待刪清單重掃、authenticated rules coverage | 舊兩版 policy，不以 current config 拒歷史；owner 優先 | malformed persisted fields 無寫；雙鍵 cursor；直接 CRUD deny | 同向 __name__ 隱含尾鍵，壞資料 continuation；保留合法 UTC | decoder、rules、bounded pagination（驗證索引方可落地） |
| Gates | C1 開窗預檢、假綠、88+7 回歸分組 | 不改 boot/部署，區分 PR merge SHA 和 RC SHA | 本機純 lint，實際 artifact shape，缺失必 NOT_READY | connector artifact 缺 attempt，不能假稱經認證 | 獨立 preflight、matrix lint、source consistency，無授權變化 |

## 前置工作／責任界線

- 源碼加速：CP-04/05/07 fresh Google＋TOTP；SEC-08 safe identifier；WP-B8/B11 回診資格；Calendar 候選/提醒；R-9/R-21 async UI；SEC-12 direct rules；CP-08/RC freeze 前置 lint。
- 設計／等待：OR-22 手機級額度的 secret、資料遷移與原子切換仍需明確核准；A-02 初診跨裝置身份與 GET 副作用 CSRF 均須明確契約。D-17 的同步回應/監控契約不在這次改動。
- 真實 Google/calendar、50 次 Gate 2、CP-08 C1 實測及 CP-10 負責人簽核、Stage 6 真實還原與人工驗收，皆不以本地或 PR CI 取代。
- 不動部署、通知外送、真實病患資料、正式環境、業主批准、30 個凍結檔案、安全門檻。

## 基準 PR #611 讀回（2026-11-29）

PR 仍 open，未合併。`verify` run 46276603294、`Container source verification` run 46276603268、`RC-08 maintainability baseline` run 46276603221、`SOL visual evidence` run 46276603316 均 completed/success；`verify` 中 Terraform credential-free mock/noop step success。這是 PR 專屬結果，不是 exact main freeze/雲端 apply。容器 artifacts 名稱使用 checkout merge SHA `a8668f45ce392e24eea5ad966e12dca4924389a6`，metadata head SHA 是上述 PR head；不得混作同一版本證據。

## 有界 closure set（18 項）

此 ID 僅用於本輪來源複審，並非新增業主決定。每一項以現行 Canon、原計畫及已核准內測範圍為準。後續測試完成時回填實際結果；資料、政策、授權及部署閉鎖均維持原狀。

| ID | 範圍 | 完成條件／阻擋 |
| --- | --- | --- |
| ACC-A1 | Fresh provider／TOTP | 已核准的 Google＋TOTP，合法正向、異常 claim 拒絕、無資安副作用；真實 Google 另行驗證 |
| ACC-A2 | Opaque return-session identity | 畸形 persisted 或 adapter 輸出在 doc path／身分使用前拒絕 |
| ACC-A3 | 跨路由 actor quota | semantic mutation 分類與 CSRF 契約未定；不調整運行規則 |
| ACC-B1 | 回診 active precedence／owner | 同患者、follow_up、合法活躍狀態；required=false 仍僅管理既有預約 |
| ACC-B2 | 回診完成／新輪資格 | 舊 completed 不再開同一輪；新 source／取消／合法 missing 正確；異常 fail-closed；交易回歸 |
| ACC-B3 | OR-22 同手機 | source characterization／合成驗證矩陣，不切換 guard；金鑰與 migration 待核准 |
| ACC-C1 | Calendar stale candidate | 同交易 mirror/link/ETag 版本檢核，exact replay 原結果、舊/異常候選零寫 |
| ACC-C2 | Calendar reminder | 無日期取消 stable ID，舊工作按 current state，無外部 provider |
| ACC-C3 | D-17 envelope telemetry | 不偷改同步輸出契約；保留異常頁 fail-closed，外部測試未授權 |
| ACC-U1 | Patient UI session expiry | 真 401 + 實際 token + 同世代；晚到舊回應不清新憑證 |
| ACC-U2 | Patient UI pending request | 按固定 snapshot 送出與結果；只鎖必要操作並可恢復 |
| ACC-U3 | 匿名查詢假入口 | 不以不受後端支持的匿名 opaque 查詢取代合法 session；初診已成立摘要不消失 |
| ACC-D1 | Export persisted decoder | 既有政策兩版、合理 schema bounds；異常 fail-closed，無額外 write |
| ACC-D2 | Pending deletion pagination | 同時間戳雙鍵游標、已刪 anchor 前進，不增 provider composite index、無資料修改 |
| ACC-D3 | Firestore direct access regression | 已登入各角色/偽 claims 直接 CRUD/list/nested 被拒；不更改 rules 或雲端 IAM |
| ACC-G1 | C1 local preflight | 指定精確目標與有效窗口，將已關旗標與過期 open 分開，不授權部署 |
| ACC-G2 | Evidence inputs consistency | PR merge SHA、main SHA、artifact/readback 分離；不一致→NOT_READY，一致不等於驗收 |
| ACC-G3 | CP-08 matrix structure lint | 88 矩陣 + 7 manual，分組 23/10/33/9、9 deferred、1 N/A、3 OOS 保持不變 |

## 操作前置工具

- `node scripts/rc-window-preflight.mjs <local-window-input.json>`：以當下 UTC 時計檢查指定 C1 專案、精確 SHA 與兩個開窗效期；`CLOSED_FLAGS` 不是開窗準備完成。
- `node scripts/cp08-matrix-readiness.mjs`：唯讀計算 worksheet、freeze plan 與驗收矩陣歸屬；本輪結果 `MATRIX_STRUCTURE_CONSISTENT`（88 / 7 / 23 / 10 / 33 / 9 / deferred 9 / N/A 1 / OOS 3）。
- `node scripts/cp08-source-evidence.mjs <local-input-bundle.json>`：以已下載的 GitHub workflow、artifact metadata 與 JSON 內容核對一致性；`CONSISTENT_SOURCE_INPUTS` 不是經認證的 GitHub/雲端證據，也不能標記任一 CP-08 row PASS。

三者均有 `--help`，不發出網路請求、不調整配置、不變更核准。外部資料仍須以真正 exact main SHA、run/attempt、archive custody、資料庫及現場讀回驗證。

## R5 隔離工作區測試紀錄（非完整整合結果）

| 工作包 | 已通過的 targeted source / emulator 測試 |
| --- | --- |
| Auth | 14 files / 512 tests；API build、lint、format |
| Booking | Domain 29、API 338、Emulator 95；14 個 OR-22 案例為 PLAN-ONLY／NOT_RUN |
| Calendar | 最終 unit 54、4 套 Emulator 149 |
| UI | transport unit 85；dialog guard unit 28；隔離 Chromium 14、WebKit 7、demo 2 |
| Data | export unit 60、index/pending unit 31、export Emulator 26、retention Emulator 33、authenticated rules/export 初次 Emulator 35 |
| Gates | local check unit 73；真實計畫文件矩陣核對一致 |

計數可能互相重疊，不能相加冒充單次完整驗證。各工作區以同一來源基準獨立提交；整合版本的完整驗證見該次 PR 描述與 CI。未對營運或真實資料取得新證據。

## 交叉整合後發現的同類缺口

| ID | 同類缺口 | 界線 |
| --- | --- | --- |
| ACC-D4 | 匯出分塊 exportId/index 損壞時誤判清除或下載 | 固定 writer 文件路徑（最多 20）和既有 linked query；metadata-only readback；不代表備份/TTL 已清除 |
| ACC-B4 | 回診來源指標屬另一患者，可能排出對另一患者的提醒 | 既有 source 預約須驗同患者；保留合法 missing historical source 行為；取消／未到診／刪除本身不得因無法驗證投影而被阻礙 |
| ACC-C4 | 候選資料 ID 與文件 ID 不符或不安全 appointment path | 拒絕損壞的新審核；精確 replay 仍回原決策 |
| ACC-C5 | Worker job／來源／決策之 identifier 或 owner 不相符 | 拒絕異常外部效應；同交易讀回，fake provider 而非實際行事曆 |

## 來源工作的終態與仍待授權項目

- `FIXED`（來源與本機 targeted evidence）：ACC-A1、A2、B1、B2、B4、C1、C2、C4、C5、U1、U2、U3、D1、D2、D3、D4、G1、G2、G3（19 項）。所有實際 provider／C1／部署證據均獨立保留。
- `BLOCKED`：ACC-B3 的手機級 runtime（[14 項測試設計](../reviews/2026-11-29-or22-source-test-matrix.md) 已完成，但需身份／金鑰、資料遷移、部署核准）；ACC-A3 的跨路由額度／CSRF，需先確定各語意寫入契約。無新限流或 secret 實作。
- `DEFERRED`：ACC-C3 D-17 的對外回應／監控擴充未在本切片變更；保留原 RC packets 與 12 月外部驗證。

驗收矩陣、owner decisions、正式 RC tag 不在本紀錄更新。上列「FIXED」不表示 RC acceptance、public production readiness 或 real patient data 授權完成。
