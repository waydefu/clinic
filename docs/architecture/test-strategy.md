# 測試策略

**狀態：** 現行策略權威；測試層級與 gate 規則屬現行規範。測試檔數、案例數及
通過狀態只以同一 commit 的 CI 或日期化證據為準；尚未存在的分組與層級為 plan-only。

**撰寫日期：** 2026-08-04；**修訂日期：** 2026-08-11（唯讀靜態查核，未重跑測試）

本文件把既有的測試層級與 [前端與供應鏈品質把關](web-quality-gates-2026-07-24.md)
所定義的 gate 整理成一份策略，並標示哪些層級尚未存在。

---

## 1. 測試層級

| # | 層級 | 現況 | 執行方式 |
| --- | --- | --- | --- |
| 1 | Unit tests | 已實作 Vitest suite；數量與通過狀態查同一 commit 的 CI／日期化證據 | `pnpm test:unit`（vitest） |
| 2 | Firestore Emulator rules tests | ✅ | `pnpm test:rules`（需 JDK 21） |
| 3 | Cloud Functions integration tests | ❌ **不存在** | 無 Functions 可測（專案未部署 Cloud Functions；health 與 CAL-PILOT 都不是 Functions） |
| 4 | Playwright desktop E2E | ✅ | `pnpm test:e2e` |
| 5 | Playwright mobile E2E | ✅ 部分 | `mobile-layout`、`responsive` |
| 6 | axe 無障礙 | ✅ | `accessibility.spec.ts` |
| 7 | RBAC 直連 URL 測試 | ⚠️ 部分 | `delegated-deletion`、`role-maintenance-responsive` |
| 8 | Google Calendar sync tests | ⚠️ 僅假服務 | Emulator 內的 outbox／死信演練 |
| 9 | Offline／retry／idempotency | ✅ | outbox 重試、冪等鍵、`api-client` 錯誤映射 |
| 10 | Visual regression | ⚠️ 參考基線 | 十張截圖＋SHA-256 manifest，**非跨 OS 像素 gate** |

第 3 項值得說明：**沒有 Cloud Functions 可以測，因為一個都沒部署。** 這一層要等
C1～C6 slice 取得 deployment authority 之後才有意義。

第 10 項的限制是刻意的：跨作業系統的像素比對會因字型渲染差異持續誤報，因此
[2026-08-10 UI 視覺基線](../reviews/ui-visual-baseline-2026-08-10.md) 定位為
**參考證據**，不是阻擋性 gate。

---

## 2. E2E 分組

### 2.1 現行七組

`e2e` 為 matrix job。分組與切片定義的唯一真實來源是
[`scripts/e2e-groups.mjs`](../../scripts/e2e-groups.mjs)。五分鐘內跑不完的組會先依瀏覽器
引擎、再用 Playwright 的 `--shard` 切成數個 job，PR 上看到的名稱是
`e2e-<分組>-<引擎>-<第幾片>of<片數>`；沒切的組維持 `e2e-<分組>`。

| 分組 | Spec |
| --- | --- |
| `e2e-auth-rbac` | delegated-deletion.spec.ts、role-maintenance-responsive.spec.ts、business-tab.spec.ts、business-boot-race.spec.ts、business-step-up.spec.ts、settings-pages.spec.ts、calendar-pilot-correction.spec.ts、calendar-steps.spec.ts、workbench-followup.spec.ts、business-unsure-result.spec.ts、settings-saved-words.spec.ts |
| `e2e-appointments` | reauth-totp-dialog.spec.ts、legacy-login-flash.spec.ts、signin.spec.ts、session-resume.spec.ts、week-calendar.spec.ts、workbench-booking.spec.ts、workbench-lifecycle.spec.ts、workbench-unsure-result.spec.ts |
| `e2e-patient-portal` | clinic-announcement.spec.ts、clinic-site.spec.ts、internal-test-booking.spec.ts、booking-page-2026-12-25.spec.ts、booking-complete-result.spec.ts、booking-polish-w12.spec.ts、patient-booking.spec.ts、privacy-policy.spec.ts、public-404-recovery.spec.ts |
| `e2e-mobile` | mobile-layout.spec.ts、responsive.spec.ts |
| `e2e-phone` | phone-matrix.spec.ts、workbench-look-tail.spec.ts、scroll-place.spec.ts、scroll-glide.spec.ts、workbench-phrases.spec.ts、workbench-press.spec.ts、workbench-own-write.spec.ts、confirm-double-tap.spec.ts |
| `e2e-accessibility` | accessibility.spec.ts、manual-accessibility-preconditions.spec.ts、no-script.spec.ts、evidence-themes-axe.spec.ts |
| `e2e-ui` | affordance.spec.ts、painted-contrast.spec.ts、performance.spec.ts、theme.spec.ts、typography.spec.ts、ui-redesign.spec.ts、workbench-polish-w12.spec.ts、workbench-shell.spec.ts、workbench-glance.spec.ts、evidence-surfaces.spec.ts、ink-tint.spec.ts |

案例數不在策略文件硬編碼。分組成員的唯一真實來源是
`scripts/e2e-groups.mjs`；案例數與通過狀態須查同一 commit 的 CI。2026-08-04 的
191 項只屬分組建立時的歷史快照；2026-08-10 的 60 files／958 unit 與相關 E2E
亦只屬該日證據，本次 2026-08-11 未重跑。

### 2.2 目標八組與現行分組的差異

負責人 2026-08-04 指定的目標分組為：`auth-rbac`、`appointments`、`follow-up`、
`surgery`、`patient-portal`、`calendar-sync`、`mobile`、`accessibility`。

| 目標分組 | 現況 | 何時建立 |
| --- | --- | --- |
| `follow-up` | 回診測試目前散在 `workbench-lifecycle` 內 | 回診 spec 拆出時 |
| `surgery` | **無任何 spec**；手術功能未實作 | P4，D-014 核准後 |
| `calendar-sync` | 同步測試目前在 Emulator 層，非 E2E | P3，D-009／D-016 核准後 |
| `phone` | 目標清單未涵蓋；三個介面在各種手機尺寸的檢查 | 已建立，**必須保留** |
| `ui` | 目標清單未涵蓋，但有 8 支 spec 需要歸屬 | 已建立，**必須保留** |

**空的 job 不建立。** 一個永遠綠燈的 `e2e-surgery` 會讓人以為手術流程有測試覆蓋，
比沒有這個 job 更危險。功能實作時才建立對應分組。

### 2.3 分組漂移防護

拆成多個 job 後多了一個單一 job 沒有的失敗模式：**新增的 spec 沒被分進任何一組，
於是不再執行，而 CI 仍然全綠。** 漏跑的測試看起來和通過一模一樣。

`check:e2e-groups`（接在 `pnpm verify` 內）驗證三件事：每支 spec 剛好屬於一組、
清單裡的檔案都存在、workflow 的 matrix 與 outputs 和清單算出的 job 一致。新增分組或
改片數時必須同時更新 `scripts/e2e-groups.mjs` 與 workflow，否則 gate 會擋下來。

執行後再核對一次：每個 job 回報自己跑了幾個測試，`Verification evidence` 少收到任何一份
就是紅燈。WebKit 首次導覽逾時的放行上限（每組 3 個）也在那裡跨片加總，不因切片變多。

---

## 3. 角色測試

每個角色都需要一組**直連 URL** 測試：以該角色登入後，直接輸入其他角色的工作區
網址，必須被擋下且不洩漏資料。

前端隱藏不算通過。驗收標準是：

1. Router guard 擋下導覽；
2. API 回傳授權失敗；
3. 回應**不因目標是否存在而不同**（避免 NOT_FOUND enumeration oracle）；
4. 稽核紀錄有這次被拒絕的嘗試。

完整矩陣見 [角色權限矩陣](rbac-matrix.md) §6。目前 `e2e-auth-rbac` 只涵蓋委派刪除與
角色維護頁，五個角色的完整交叉測試尚未建立——這是 P0 的工作項。

---

## 4. 行動版 viewport 矩陣

| 尺寸 | 現況 |
| --- | --- |
| 320 × 568 | 有精確窄版／壓力情境；本次未重跑 |
| 360 × 800 | 有精確情境，但不是所有 route／行為 |
| 390 × 844 | 有多個精確情境 |
| 412 × 915 | 412px 寬度有掃描；未見完整精確 915px 高度矩陣 |
| 430 × 932 | 精確尺寸只見角色維護情境，非全站矩陣 |
| 768 × 1024 | 768px 寬度有掃描；未見完整 tablet/touch 情境 |

以上六個尺寸仍是目標矩陣；完成狀態須按 route、行為與裝置語意分開記錄。僅量到
相同寬度不得宣稱精確 viewport 或實體平板已驗收。詳見
[行動版 UX 規劃](../design/mobile-ux-plan.md) §7。

---

## 5. 無障礙

三個層級，**不可互相取代**：

| 層級 | 工具 | 現況 |
| --- | --- | --- |
| 自動掃描 | axe-core | gate 僅阻擋 serious／critical；目前不保存或列出 moderate／minor；通過狀態須查 commit-bound evidence |
| CSS 回歸預檢 | Playwright `forcedColors: active` | ✅ |
| 人工實測 | 螢幕閱讀器、強制色彩、鍵盤、縮放 | ❌ **從未執行** |

第三層有備妥的 [runbook](../runbooks/manual-accessibility-test.md)，但尚未有人執行過。
依 [文件生命週期規則](../document-lifecycle.md) §4：**自動 axe 成功不等於螢幕閱讀器
與人工驗收成功。** 這一項不得在任何驗收條件中被自動 gate 取代。

---

## 6. CI gate

| Job | 內容 | 阻擋 |
| --- | --- | --- |
| `verify` | 結構、架構、UI 邊界、頁面、tokens、文件、E2E 分組、secrets、格式、型別、lint、同步、效能預算、單元測試 | ✔ |
| `rules`（2 片） | Firestore Emulator | ✔ |
| `e2e-*`（清單見 §2） | Playwright ＋ axe | ✔ |
| `supply-chain` | tracked secrets、dependency audit、SBOM、授權政策 | ✔ |
| `sast`（呼叫 `sast-scan.yml` 的可重用 workflow） | Semgrep CE | ✔ finding／掃描器／規則測試失敗都會變紅 |
| `evidence` | 綁定 commit 的驗證證據 | ✔ **唯一的 branch protection required check**，彙總上面五項 |

`evidence` 是 `main` 的唯一 strict required check。**自 2026-08-18（`SCM-R01`）起它
綁定五項**：`verify`、`rules`、`e2e`、`supply-chain` 與 `sast`，全部繫在同一個
commit SHA 上。SAST 的實作在 `.github/workflows/sast-scan.yml`（`workflow_call`），
由 `verify.yml` 在同一個 run 內呼叫——GitHub Actions 沒有跨 workflow 的 `needs`，
那正是先前拿不到 SAST 結果的原因。

驗收是行為的：故意失敗的 PR #19（候選 `d49330c8`、run `32101192719`）讓 `sast` 與
`Verification evidence` 在同一個 commit 上同時變紅，其餘十個 job 全綠，PR 被
branch protection 擋下且未使用 admin bypass。對照組 PR #18（候選 `351e4034`、run
`32100761005`）全綠。2026-08-11 的唯讀快照（唯一 required context 是
`Verification evidence`、PR #14 的獨立 Semgrep 綠燈不能救紅的聚合）仍然成立且未變動；
遠端設定不得由任何一份日期化證據推論為永久不變。

**CodeQL 已於 2026-08-01 被 Semgrep 取代**，見
[SAST 遷移紀錄](../reviews/2026-08-01-sast-migration-and-audit-governance-delivery.md)。
任何提到「修正 CodeQL 問題」的規劃都是基於過期資訊。

---

## 7. 每個階段的測試要求

新增功能時，下列問題必須在 PR 描述中有答案：

1. 這個變更屬於哪一個 E2E 分組？若需要新分組，`e2e-groups.mjs` 是否已更新？
2. 涉及角色嗎？是否有直連 URL 測試？
3. 涉及行動版嗎？六個 viewport 是否都測過？
4. 涉及外部效果嗎？是否走 outbox、是否冪等？
5. 新增了受決策阻擋的能力嗎？`unrouted-inventory.json` 的 blocker 是否已登記？

第 5 點由 `check:architecture` 強制執行，不是靠自律。

---

## 8. 相關文件

- [前端與供應鏈品質把關](web-quality-gates-2026-07-24.md) — 各 gate 的細節與效能預算
- [角色權限矩陣](rbac-matrix.md) — 角色測試矩陣
- [行動版 UX 規劃](../design/mobile-ux-plan.md) — viewport 驗收
- [人工無障礙測試 runbook](../runbooks/manual-accessibility-test.md)
- [2026-08-10 UI 視覺基線](../reviews/ui-visual-baseline-2026-08-10.md)
- [2026-08-01 gate 覆蓋率檢討](../reviews/2026-08-01-gate-coverage-tw-01-05.md)
