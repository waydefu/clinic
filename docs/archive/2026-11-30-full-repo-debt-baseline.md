# 2026-11-30｜全倉庫零基準稽核：已確認事項與待審範圍

**性質：** 日期化部分稽核證據，非 Canon、非業主核准、非 RC 或部署證據。此紀錄先固定已確認事項，不宣稱完成六代理全倉庫稽核或零缺陷。

## 基準及證據

- [PR #617](https://github.com/waydefu/clinic/pull/617)：整合驗證專用 Draft，禁止直接合併。
- Source head `2796af9b7b521425685b7a5d6f4306ad8ddf1dee`，PR 基準 main `ffbf34d48acd6051edcf93f18103fa07f99f3827`；候選 Git tree `0d2e8996b055417ceb4344c46fa5ec79350ee9fd`。
- 已讀回 #617 的 199 個變更檔名及四個 GitHub Actions 成功結果：[Verify](https://github.com/waydefu/clinic/actions/runs/46284952074)、[Container](https://github.com/waydefu/clinic/actions/runs/46284952064)、[SOL visual](https://github.com/waydefu/clinic/actions/runs/46284951973)、[RC-08](https://github.com/waydefu/clinic/actions/runs/46284952008)。這不是本輪重新執行的測試。
- 本輪直接讀取固定 SHA 的原始碼並依既有 [RC-08 script](https://github.com/waydefu/clinic/blob/2796af9b7b521425685b7a5d6f4306ad8ddf1dee/scripts/maintainability-baseline.mjs) 重算六檔物理行數和重複行；未計算 AST 複雜度，未執行完整測試，未使用真實資料。

## 實測維護性熱點

連續五個非空白行的 trim 後文字完全相同才算重複視窗；在六個目標檔（包含檔內）比對，重複行去重計數，物理行數為分母。不是語意 clone detection，也不是缺陷率。

| ID | 固定來源 | 行數 | 重複行 | 比例 |
| --- | --- | ---: | ---: | ---: |
| TD-01 | [Calendar repository](https://github.com/waydefu/clinic/blob/2796af9b7b521425685b7a5d6f4306ad8ddf1dee/apps/api/src/firestore/calendar-pilot.repository.ts) | 1442 | 265 | 18.4% |
| TD-02 | [Admin bootstrap](https://github.com/waydefu/clinic/blob/2796af9b7b521425685b7a5d6f4306ad8ddf1dee/apps/web/public/admin-bootstrap.js) | 2438 | 56 | 2.3% |
| TD-03 | [Patient app](https://github.com/waydefu/clinic/blob/2796af9b7b521425685b7a5d6f4306ad8ddf1dee/apps/web/public/patient-app.js) | 1883 | 117 | 6.2% |
| TD-04 | [Clinic CSS](https://github.com/waydefu/clinic/blob/2796af9b7b521425685b7a5d6f4306ad8ddf1dee/apps/web/public/clinic-site.css) | 3662 | 122 | 3.3% |
| TD-05 | [Shared CSS](https://github.com/waydefu/clinic/blob/2796af9b7b521425685b7a5d6f4306ad8ddf1dee/apps/web/public/styles.css) | 2852 | 94 | 3.3% |
| TD-06 | [Workbench CSS](https://github.com/waydefu/clinic/blob/2796af9b7b521425685b7a5d6f4306ad8ddf1dee/apps/web/public/workbench.css) | 2681 | 112 | 4.2% |

判定：量測已確認；重構價值、模組切割與可消除重複程度仍須逐段審查。大檔或重複視窗本身不證明 bug；CSS 規則尤其可能因 selector、cascade 或響應式需求而刻意重複。不得直接改動凍結 UI。

## 已確認的設計限制與待處理事項

| ID | 判定 | 來源與證據 | 後續驗收 |
| --- | --- | --- | --- |
| TD-07 | 確認設計限制；擴展性風險，P2 候選 | [Retention repository](https://github.com/waydefu/clinic/blob/2796af9b7b521425685b7a5d6f4306ad8ddf1dee/apps/api/src/firestore/business-delivery-retention.repository.ts#L406-L435)（1323 行）；封存、復原、身分合併、永久刪除讀取未分頁的相關歷史集合 | 以合成歷史資料量測讀取、交易延遲及失敗邊界；不能直接分拆原子交易 |
| TD-08 | 確認硬上限；長期可用性風險，P2 候選 | [寫入限制](https://github.com/waydefu/clinic/blob/2796af9b7b521425685b7a5d6f4306ad8ddf1dee/apps/api/src/firestore/business-delivery-retention.repository.ts#L271-L273)：MAX_TRANSACTION_WRITES 為 400，超額以 ConflictError 拒絕；封存、復原、合併、刪除均有上限檢查 | 測試 399/400/401 寫入與重播、零部分寫入、法定保留、恢復路徑；若需分階段處理，先設計具恢復能力的持久狀態機 |
| TD-09 | 確認治理覆蓋限制；改善候選 | [RC-08](https://github.com/waydefu/clinic/blob/2796af9b7b521425685b7a5d6f4306ad8ddf1dee/scripts/maintainability-baseline.mjs) 僅六個目標檔，且結果為 informational，不是 merge gate | 擴至全倉庫，建立複雜度、重複及變動趨勢基準，先量測再制定有證據門檻 |
| TD-10 | 依賴維護候選，未證明當前漏洞 | [pnpm workspace overrides](https://github.com/waydefu/clinic/blob/2796af9b7b521425685b7a5d6f4306ad8ddf1dee/pnpm-workspace.yaml) 有多筆相依修補及解除條件 | 逐筆確認父套件 range、lockfile、安全版本與相容性；不得為清除 override 引入回歸 |
| TD-11 | 未結案的整合工作 | [#609](https://github.com/waydefu/clinic/pull/609) 與 [#617](https://github.com/waydefu/clinic/pull/617) 仍 open；整合候選已有衝突解法，但尚未在正式依賴鏈完成（2026-12-01 已結案，見文末更新） | 正式 PR 依賴重定向、保留 CLI 與 WebKit 配置，實際 main SHA 重新驗證 |

TD-07/08 是已讀原始碼確認的限制；未在本輪重現實際使用者失敗，不列為已實證 bug。其他項目也不得以猜測填補證據。

## 後續六代理任務包（尚未執行）

| 分工 | 研究範圍 |
| --- | --- |
| A 架構 | 全 repo 清冊、依賴方向、循環耦合、重複 domain rule、死碼與抽象邊界 |
| B 後端 | API、契約、狀態轉移、身份、交易、冪等與錯誤行為 |
| C 資料 | Firestore 規則、索引、完整性、留存、大量歷史資料、復原及 outbox |
| D 前端 | 官網、預約、工作台、非同步狀態、無障礙、效能及瀏覽器相容 |
| E 品質 | 正負向測試、覆蓋缺口、競態、故障注入、變異測試、測試隔離 |
| F DevSecOps | 供應鏈、CI、工具、IaC、證據一致性、部署與治理閉鎖 |

獨立研究後各五輪：發現、交叉反證、重現與驗收設計、修復／相容性方案、最終裁決。每個發現應記錄路徑、行號、嚴重度、證據、適用版本與 PASS／FAIL／NOT_RUN／UNAVAILABLE；沒有重現不得標成已證實 bug。修復須在隔離分支驗證，保留業主規則、freeze30、現場及部署閘門。此任務包不代表代理已啟動。

## 本輪裁決

| 閘門 | 狀態 |
| --- | --- |
| #617 既有 CI 讀回 | PASS（歷史確切候選） |
| 六檔量測、留存設計限制源碼檢查 | PASS（僅指定範圍） |
| 完整倉庫新一輪掃描與六代理複審 | NOT_RUN |
| 本輪重新執行 build、unit、Emulator、E2E | NOT_RUN |
| 正式 main 合併、現場、RC、業主及部署驗收 | NOT_RUN |

**HOLD：不得宣告零技術債或零 bug。** 本次只交付已確認事項及後續稽核工作包，不改產品程式、不合併、不部署、不使用真實患者資料。當前對話未提供獨立子代理調度，不能將單一助手的抽查冒充六代理審查。

## 2026-12-01 更新（第一期範圍變更後）

本節只追加，不改上面的量測。

- **TD-11 結案**：#609 已在 11/30 合併；#617 已在 12/1 關閉，因為內容已由 #611 合入 main。
- **TD-04 與任務包 D 的官網部分不列入第一期**：`clinic-site.css` 只給官網 `clinic.html` 用。第一期不做官網，見決定登記簿 `PHASE1-SCOPE-2026-11-30`。
- **複雜度**：`scripts/maintainability-baseline.mjs` 本身也會輸出複雜度。在 main 2c0a5582 重跑，`calendar-pilot.repository.ts` 最大值是 43；六檔的重複率和本文相同。
- **後續審查的基準**：
  - TD-01（日曆 repository 重複 18.4%、最大複雜度 43）作為日曆雙向程式審查的基準之一。
  - 六代理任務包都沒有涵蓋 2026-12-01 的新規則：`booking_assistant` 權限、C-02 前置時限、C-03 爽約更正、5 分鐘輪詢、手建事件接手、拒絕後還原日曆、PWA。第一期的 UI/UX 審查與日曆審查，改依登記簿 `PHASE1-DECISIONS-2026-12-01`、`PHASE1-BOOKING-ASSISTANT-2026-12-01`、`PHASE1-CALENDAR-DELIVERY-2026-12-01` 另訂範圍。
