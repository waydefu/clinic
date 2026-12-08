# CP-10 現有專案業主驗收清單（2026-10-01）

**狀態：** `BLOCKED / NOT_SIGNED`。這份表是待填核對清單，沒有完成 runtime 驗收、商務文件同步、付款驗收或業主簽署。

目前 source readback（2026-10-03，歷史值）：#213～#216 均已合併（#216 merge commit `6131c7fc54f09369842f6edf73a26d42fed4c729`）；三支新 head 的 exact CI 均 12/12 PASS。這只更新 source reference，不填 API/worker readback、runtime 結果、業主簽名、日期或批准；CP-10 維持 `BLOCKED / NOT_SIGNED`。
**範圍：** C1 隔離合成環境；不是 production、真實病患資料授權或正式上線核准。
**依據：** [現有專案驗收矩陣](2026-09-22-current-project-acceptance-matrix.md)、[CP-08 回歸 worksheet](2026-10-01-cp-08-regression-evidence-worksheet.md)、`BD-POLICY-2026-09-29`、`OWNER-BATCH-2026-09-29B`。

## 驗收識別資料

| 欄位 | 驗收前填寫 |
| --- | --- |
| source SHA（L2b～L6 source 與 CP-03～CP-07 相依變更都合併後；可包含本清單文件 commit） | `<待填：12/9 中午凍結 SHA；驗收 SHA 以該凍結 SHA 為準>`（文件 commit 單獨不構成部署授權；`6131c7fc` 為 10/03 歷史值） |
| API / worker artifact digest 與 revision | `<待實際 readback>` |
| Hosting version / channel / expiry | `<待實際 readback>` |
| project / database / scope | C1 isolated synthetic；部署 packet 的實際 readback 待填 |
| policy version / approved crosswalk | 現行 `BD-POLICY-2026-11-24`（窗口 2 讀回確認後才可標為 Drive 對齊；見 A-10 條件與下方 11-24 更新）；`BD-POLICY-2026-09-29` 為歷史值 |
| CP-08 evidence set / release manifest | `<NOT_RUN>` |
| 驗收日期（UTC） | `<待填>` |

## 工程交付驗收

每項只可填 `PASS`、`FAIL`、`NOT_RUN` 或具 owner 決定依據的 `NOT_APPLICABLE`。`PASS` 須指向同一 release、可讀取的證據；來源合併、CI 或本清單本身不能取代 C1 runtime 或人證。

| ID | 業主應檢查 | 通過條件 | 狀態 | 證據／issue ref |
| --- | --- | --- | --- | --- |
| A-01 | 發佈版本與授權範圍 | exact source SHA、API/worker digest、Hosting version、C1 project/database、政策版本和 owner 核准時窗一致；只用合成資料 | NOT_RUN | — |
| A-02 | CP-08 全系統回歸 | 84 個目前適用 matrix rows 有同 release 的逐列結果與證據；無 mandatory FAIL；人工 reauth 與 human AT 均完成；BKG-06 N/A 僅沿用既有 owner 決定 | NOT_RUN | — |
| A-03 | 新預約及 Workbench 操作 | 業主觀察新預約、回診、預約列表及狀態更新；新欄位和敏感資料最小化 assertion 均通過 | NOT_RUN | — |
| A-04 | CP-03 月用量與里程碑 | 成功事件與服務端 receipt 對得上；缺漏/重播/負向情境安全；Workbench 顯示與人確認流程可用；無自動認定付款 | NOT_RUN | L3 PR #216 head `91da1cce…`; gate fix passed 32 focused tests and independent review; CI800 passed 12/12. PR READY; merged at `6131c7fc` (#216), not deployed; C1 runtime and owner evidence remain pending |
| A-05 | CP-04 CSV 匯出 | 業主在 Workbench 經核准權限與 fresh reauth 匯出合成 CSV；欄位/期間正確、中文可讀、拒絕過期／跨 scope／未授權請求 | NOT_RUN | L3 PR #216 head `91da1cce…`; actual label is `預約 CSV 匯出`; gate fix passed 32 focused tests and independent review; CI800 passed 12/12. PR READY; merged at `6131c7fc` (#216), not deployed; C1 runtime remains pending |
| A-06 | CP-05 封存與資料權限 | 封存、復原、legal hold、到期判斷、永久刪除負向條件皆有逐層結果；備份尚在保存期時不宣稱已徹底刪除。現行 API 沒有 preview/fingerprint endpoint；不得以不存在的預覽畫面或 hash-bound 確認宣稱驗收完成 | NOT_RUN | — |
| A-07 | Google 真實 restore（CP-06-E） | 在獨立核准的 C1 演練資源中 restore 到新 database，資料與 audit/idempotency 抽查一致、RPO/RTO 實測、隔離與清理有證據；原 database 未覆蓋 | NOT_RUN | — |
| A-08 | 合作終止與返還收據 | merged release 具 CP-07 case；通知期 30 日屆滿後記錄資料返還 receipt，receipt 後另保留 30 日；缺 receipt/steps 或期限未到時 close 拒絕（預期 409）；期滿且條件齊全 close 只進 `manual_close_review`，不可當日正向結案。每個 POST 均以操作者 fresh Google＋TOTP 通過。人工 backup/audit/access receipts 只是聲明，不是雲端刪除或權限撤銷證據；不執行真實停診 | NOT_RUN | PR #213 head `e517f387…` CI799 12/12, READY; merged at `4ccc752e` (#213), not deployed |
| A-09 | 繁中管理手冊盲走與截圖 | 管理者按手冊盲走登入、預約、月報／里程碑、CSV、archive/restore/legal hold/delete 與終止流程；只用 fresh synthetic captures，無 PII/secret | NOT_RUN | L3 PR #216 head `91da1cce…`; gate fix passed 32 focused tests and independent review; CI800 passed 12/12, READY; merged at `6131c7fc` (#216), not deployed; C1 runtime and 16 fresh synthetic acceptance captures remain pending |
| A-10 | Drive 00～08 文件與規則 crosswalk | owner 已解決 CP-09 中 00 index 與 repo policy 的價格／分期／試用與調整期差異；逐份 remote file readback 和本地/執行行為一致 | BLOCKED — owner reconciliation | sanitized CP-09 discrepancy; private source details remain outside repo |
| A-11 | AWS 與官網範圍 | 確認 AWS/網站排序仍在本次 CURRENT_PROJECT_ACCEPTANCE 之後；不以尚未做 AWS/網站阻擋本 gate，也不宣稱已建置 | RECORDED — 範圍聲明，無 runtime PASS | `CURRENT-PROJECT-SEQUENCE-2026-09-22` |

## 2026-12-08 範圍更新（12/10 驗收；只記範圍與備註，不填結果）

依據：[交接總規劃](2026-12-02-phase1-handover-master-plan.md) §4.1，決策登記簿 `PHASE1-GOVERNANCE-2026-12-01`（只就第一期三項核心與 C1 合成環境簽署）與 `PHASE1-AUDIT-GOVERNANCE-2026-12-07`。
上表「狀態」欄維持 `NOT_RUN`／`BLOCKED`，**驗收時才填**，本節不代表任何一項已通過。
簽署區仍留白；決議（ACCEPT／REJECT／DEFER）與業主核准分列，結果欄不等於業主簽署。付款數字以登記簿 `PHASE1-PRICE-TWO-PAYMENTS-2026-12-07` 為準，本清單不重述。

| ID | 12/10 範圍 | 備註 |
| --- | --- | --- |
| A-01 | 在範圍 | 驗收 SHA、映像 digest、Hosting、排程、維護狀態以讀回為證 |
| A-02 | 在範圍（只核心列） | CP-08 核心列必過、其他列 N/A 或 NOT_RUN，見[CP-08 worksheet](2026-10-01-cp-08-regression-evidence-worksheet.md)「12/10 範圍分類」；人工無障礙 NOT_RUN（#633），不以 axe 代替；原本「84 列全數」的通過條件改依登記簿 `PHASE1-GOVERNANCE-2026-12-01` |
| A-03 | 在範圍 | |
| A-04 | **在範圍** | `PHASE1-AUDIT-GOVERNANCE-2026-12-07` 建議案（負責人 12/8 確認）；屬工作台商務分頁 |
| A-05 | 在範圍 | 驗收 SHA 上以合成資料核對 CSV 欄位、範圍及權限（含「患者備註」「櫃台備註」兩欄）；留判定與去識別證據；未執行標 NOT_RUN；不上傳原始 CSV、憑證或真實資料（總規劃 §6.3，#676） |
| A-06 | **在範圍** | 同 A-04；備份在保存期內不宣稱已徹底刪除；現行 API 沒有 preview／fingerprint endpoint，不宣稱有預覽確認 |
| A-07 | 不在 12/10 範圍，NOT_RUN | 正式上線前條件 GATE-03（#631） |
| A-08 | 只含拒絕路徑 | 通知期 12/28 才滿；期滿路徑 NOT_RUN |
| A-09 | 取決於手冊是否完成 | 未完成就 NOT_RUN，寫明缺哪一份 |
| A-10 | 條件式 | 只有窗口 2 切換私有設定並讀回 Drive 文件時才可簽；否則 `BLOCKED`，寫「待私有設定切換與讀回」（#630）。簽署不由本清單代行 |
| A-11 | 在範圍（文件） | 記錄「官網由原廠商維護，第一期不做」 |
| 驗收列 1～3 | 同上表 | 試用期與真實營運月 NOT_STARTED；A-07 未做不得把工程驗收標 PASS |

## 測試期、調整期與付款驗收（彼此分開）

> **2026-11-24 更新（A-10 已決定）**：負責人已決定外部合約優先，見[對齊紀錄](../product/2026-11-24-business-delivery-policy-contract-alignment.md)。
> 新政策版本 `BD-POLICY-2026-11-24`：測試期 30 個台北日曆天＋最多 30 天調整、維護費自正式上線日起算、尾款 25,000 元；其餘同 09-29。
> 下文與表中的 20 天／10 天為 09-29 版的歷史記錄。A-10 與試用期列仍為 BLOCKED，待私有 tfvars 切換到新版本並完成 Drive 文件 readback 後才可解除。

本地 `BD-POLICY-2026-09-29` 記錄的工程測試期是 **20 個台北日曆天（含起算當天）＋最多 10 天調整**（歷史值；現行 `BD-POLICY-2026-11-24` 為 30 天＋最多 30 天）；起算點是第一位真實員工登入當天，測試／維護帳號不啟動。此期間不是付款里程碑。現有 C1 synthetic 工程驗收不會啟動這個期間。

尾款／正式付款確認是獨立條件：只有正式開放真實資料營運後滿 **一個真正日曆月**，並由診所負責人確認，才可完成本地 policy 所記錄的尾款 gate；日期或 synthetic event 不可代替。`CURRENT_PROJECT_ACCEPTANCE` 本身不包含這個真實營運月，也不能自動計費或標記已付款。

目前 fresh CP-09 文件 readback 的 00 index 與本地記錄在總價／分期金額及測試、調整期間存在差異。差異只用上述去識別摘要登錄；在 owner 對正式條款作出明確決定前，保留本地 policy 原值作為已核准記錄，不覆寫、不選新值、不對外承諾，並將 `DOC-01`、`USE-04`、`MILE-03` 及此清單 A-10 保持 `BLOCKED`。需另將已核准 policy crosswalk 綁定 C1 runtime 與正式付款期限；本清單不能代替 owner 決策。

| Acceptance | 要求 | 狀態 | Owner 證據 ref／日期 |
| --- | --- | --- | --- |
| Engineering current-project acceptance | 同一 C1 synthetic release 的 CP-08 通過；必要 CP-06-E 真 restore 完成；CP-09 文件 reconciliation 完成；無未解重大缺陷 | NOT_RUN / BLOCKED | — |
| Trial / tuning period | 20 台北日曆天＋最多 10 天調整（歷史值，09-29 版）；現行 11-24 版為 30 天＋最多 30 天；以第一位真實員工登入才起算，並先解決 remote/local policy 差異 | BLOCKED | — |
| True-calendar-month payment | 真實營運開始後完整一個日曆月＋診所負責人明確確認；完全獨立於工程驗收 | NOT_STARTED | — |

## 業主驗收簽署（留白）

簽署只在所有相應 gate 的可訪問證據齊備、CP-09 商務條款決議完成後進行。此文件沒有代簽，也不包含 credential 交接。

| 欄位 | 業主填寫 |
| --- | --- |
| 決議 | `<ACCEPT / REJECT / DEFER>` |
| 核准 source SHA / release manifest ref | `<待填>` |
| 未結缺陷／延期項及 owner | `<待填；無則寫「無」>` |
| 診所負責人姓名／簽名 | `<留白>` |
| 簽署日期（Asia/Taipei） | `<留白>` |
| 私下 credential custody receipt（不含秘密） | `<另行安全保存；不寫入公開 repo>` |

**目前結果：** `BLOCKED / NOT_SIGNED`。未完成CP-08、CP-06-E、CP-09 reconciliation 或 owner signature 前，`CURRENT_PROJECT_ACCEPTANCE` / `GATE-02` 維持 `BLOCKED`；CP-06-E 依 owner batch 可列為 test-delivery 後 tuning，但仍是最終現有專案 acceptance 的前置。
