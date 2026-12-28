# Documentation Map

這一頁只列**現行文件**：現在還在用的規則、計畫、設計、手冊與待核准資料。
已執行、已關閉、已取代的文件，以及所有日期證據，在[歷史紀錄索引](HISTORY.md)。

Together the two pages are the canonical index of every document in `docs/`.
`README.md` and `AGENTS.md` link here rather than keeping their own copies of the
list, so a new document only has to be registered in one place.

Adding a document means: create it, register it, and add it to
`scripts/check-structure.mjs` if it must never be deleted. Register it

- in the right section below when it guides current work;
- in **Review record** on the [history page](HISTORY.md#review-record) when it is
  a dated review, readback or handoff under `docs/reviews/`.

When a document stops guiding current work, move its line to the history page
unchanged. `scripts/check-docs-links.mjs` fails on a document that is on neither
page.

How to distinguish current authority, dated evidence, drafts and superseded
material is defined in [Document lifecycle and evidence rules](document-lifecycle.md).
Meta-governance (authority scopes, not product policy) is
[GOVERNANCE.md](../GOVERNANCE.md). The compact AI retrieval map is
[INDEX.md](INDEX.md); it is not a second catalogue.

## 0. Governance v2 surfaces

These are routing and projection files, not a second decision register.

- [AI retrieval map](INDEX.md) — minimum Canon by task scope
- [Current state projection](state/current.md) — generated projection, not Canon
- [Governance conflicts](state/conflicts.md) — live-state conflict record (open and closed)
- [Security reporting](../SECURITY.md) — private intake procedure; not a second Safety Floor
- [Safety Floor 對照表](governance/safety-floor-map.md) — 底線八條各由哪些機器護欄執行；由 `scripts/governance-locations.test.mjs` 鎖住
- [失敗紀錄](governance/failure-log.md) — 回滾、被護欄擋下的嘗試、事故、不實回報，各有根因與後續
- [Agent 工作指標](governance/metrics.md) — 五項指標的定義、資料來源與每期數字（待量測）
- [shortcut 台帳](governance/shortcut-ledger.md) — 程式碼內 `shortcut:` 註解的清單與複查期限

## 1. Start here

Read in this order before changing a boundary or enabling a capability.

| # | Document | Why |
| --- | --- | --- |
| 0 | [Document lifecycle and evidence rules](document-lifecycle.md) | How to tell current authority from dated evidence, plan-only material and superseded history |
| 1 | [Roadmap](roadmap.md) | Where the project actually stands, what can be built without any approval, and what is blocked |
| 2 | [Phase 1 execution plan](phase-1-execution-plan.md) | Current scope, permitted and prohibited work, exit criteria |
| 3 | [Phase 1 decision register](product/phase-1-decision-register.md) | Live status of all D-series decisions (summary table) and of the other ID series (`PHASE1-*`, `APPROVAL-RC-*`, `BACKUP-B-*`, `PERF-*`, `STAFF-*`, `C1-*`, `BOOKING-*`, dated entries), which are tracked only as `##` sections, not in the table, including the separate D-014～D-016 expansion gates; nothing policy-dependent may be built ahead of them |
| 4 | [Current execution and approval plan](product/current-execution-and-approval-plan.md) | Human approval-packet index; **not** the live C-slice status (machine file wins if they conflict) |
| 5 | [Production target architecture (2026-07-23)](architecture/production-target-architecture-2026-07-23.md) | The retained boundaries, required architecture changes and target data flows |
| 6 | [Production-readiness delivery plan (2026-07-23)](product/production-readiness-delivery-plan-2026-07-23.md) | The gated implementation sequence from the synthetic preview to production evidence |
| 7 | [Domain boundaries](architecture/domain-boundaries.md) | Which package owns which rule |
| 8 | [Enterprise project plan](enterprise-appointment-project-plan.md) | The whole programme background, data model, privacy and historical gap register |
| 9 | [Phase 1 approval gate](reviews/phase-1-approval-gate.md) | Live gate path exception (document-lifecycle §1); its dashboards are 2026-08-11 snapshots — D-series status is in the register (#3) |
| 10 | [產品定位與長期方向](product/product-vision.md) | Plan-only product positioning, the roles it serves, the twelve core capabilities with what blocks each, and the current boundary that none of it may be read as built |

## 2. Decisions and approval packets

Formal answers are recorded by the clinic, not inferred by implementers.

- [Phase 1 decision register](product/phase-1-decision-register.md) — the live status of every decision; the summary table covers D-001～D-016 only, other series are the `##` sections of the same file
- [Decision register index](product/decision-register-index.md) — generated one-row-per-section finding aid for every series in the register (title, date, first `Status` line); the register text stays the Canon
- [第一期現行規則（查找用）](product/current-rules.md) — 依主題整理的現行結論，每條連回登記簿原條目；有出入時以登記簿為準，不核准也不取代任何決定
- [商務交付政策封板（2026-09-29）](product/2026-09-29-business-delivery-policy-decisions.md) — `BD-POLICY-2026-09-29`：業主對匯出、保存刪除、月用量、驗收尾款、還原演練、終止返還及測試期天數的回答；只適用 C1 合成環境，production 仍需專業審閱與另行授權
- [商務交付政策對齊外部合約（2026-11-24）](product/2026-11-24-business-delivery-policy-contract-alignment.md) — `BD-POLICY-2026-11-24`：A-10 六項對齊結果；尾款 25,000 元、維護費自正式上線日起算、試用與調整期各 30 天；取代 09-29 版的對應項目
- [Luna local authorized playbook](product/luna-local-authorized-playbook.md) — 2026-09-12 的筆電 Luna 執行卡；執行者指派以決策登記簿為準。Not production authority
- [Luna remaining-work map](product/luna-local-project-completion-master-plan.md) — 2026-09-12 的 Luna 執行地圖；執行者指派以決策登記簿為準；§8 由 C1 packet 引用。Not production authority
- [Current execution and approval plan](product/current-execution-and-approval-plan.md) — human approval-packet checklist
- [Consolidated owner-request index (2026-07-31)](product/owner-requests-consolidated-2026-07-31.md) — every owner request from the 2026-07-26～28 desktop notes numbered OR-01…OR-69 with its current state, the four contradictions still needing an owner answer, and the decision blocking each unbuilt item
- [Surgery, follow-up, payment and settlement expansion plan (2026-07-28)](product/2026-07-28-surgery-follow-up-expansion-plan.md) — plan-only normalization of the owner-provided surgery workflow into a separate Expansion S track, including Calendar inbound review, clinical/financial data boundaries and D-014～D-016
- [Stage 2 identity and cloud change plan (2026-07-28)](architecture/stage-2-identity-and-cloud-change-plan-2026-07-28.md) — plan-only translation of approved D-006/D-010 values into reviewable identity, MFA, session, revocation, delegation-code and isolated-staging slices
- [第一期交接總規劃（2026-12-02）](plans/2026-12-02-phase1-handover-master-plan.md) — PLAN-ONLY：12/10 交接的窗口、驗收單、文件與交付後維運清單；決策見登記簿 `PHASE1-FIX-PLAN-DECISIONS-2026-12-02`、`PHASE1-DELIVERY-2026-12-02`；不是核准或證據。
- [正式環境 readiness 清單與審批包（2026-12-08）](plans/2026-12-08-production-readiness-checklist.md) — PLAN-ONLY：GO／HOLD／NO-GO 清單、各項證據與負責人、負責人簽核項；目前整體 NO-GO，不授權部署或真實資料
- [副本試營運變更計畫（2026-12-08）](plans/2026-12-08-shadow-trial-plan.md) — PLAN-ONLY：診所名下新專案、日曆單向唯讀複製、只開員工工作臺；AI 只讀遮罩工具輸出；待負責人核准與業主確認，不授權真實資料
- [第一期已知限制與延後清單（2026-12-08）](plans/2026-12-08-phase1-known-limitations.md) — 不交付、NOT_RUN／UNAVAILABLE、正式上線前條件與 12/10 後維運項目的彙整；不是核准或證據
- [第一階段 RC 交付計畫（2026-11-08）](plans/2026-11-08-phase1-rc-delivery-plan.md) — PLAN-ONLY／進度台帳（交付定義與 RC 條件現況見登記簿 `PHASE1-SCOPE-2026-11-30`），含 CP-10 歸屬、待決期限、時程與 59 包總表；不是核准或證據。
- [11/26 凍結準備：CP-08 凍結回歸執行計畫與 CP-10 A-10 商務差異選擇表（2026-11-26）](plans/2026-11-26-freeze-cp08-cp10-readiness.md) — PLAN-ONLY／待負責人核准：11/26 凍結版 CP-08 四階段回歸分工與時程（完整核對 88 個矩陣 ID）及去識別 CP-10 A-10 逐條選擇表；不是核准、不是證據、不覆寫既有政策
- [第一階段 RC 細部包（2026-11-08）](plans/2026-11-08-phase1-rc-packets.md) — PLAN-ONLY：70 包（manifest 59＋RC-01～RC-11）逐包作法與 254 個 finding 對照。
- [RC-11 治理分工與每週讀回](plans/2026-11-09-rc11-governance-review.md) — 待負責人審閱的角色分工提案與每週檢查清單；不授權部署或雲端操作。
- [E3-07 共用停寫來源候選（2026-11-02）](plans/2026-11-02-sol-maintenance-source-control.md) — SOURCE-ONLY：共用到期 reader、unknown-default 拒絕、API／worker／排程准入及在途 callback 計數；不建 store、不接 provider，計數不是全域零寫入或還原授權。
- [Phase 1 Chinese approval checklist](product/phase-1-chinese-approval-checklist.md) — D-001…D-006, D-011 in the clinic's working language
- [Stage B/C approval request](product/stage-b-c-approval-request.md) — D-006, D-010 and D-009 consolidated into one sheet; D-006/D-010 are approved, while change/deployment review still gates cloud staging and D-009 gates the Calendar projection
- [Appointment operations approval packet](product/phase-1-appointment-operations-approval-packet.md) — service catalogue, slots, cancellation and no-show policy
- [Case management and payroll approval packet](product/phase-1-case-management-payroll-approval-packet.md) — D-007, D-008 assignment and compensation basis
- [Integration and launch approval packet](product/phase-1-integration-launch-approval-packet.md) — D-009…D-011 Calendar, social channels and launch
- [Privacy approval packet](legal/phase-1-privacy-approval-packet.md) — D-001…D-003 privacy, retention and vendor record

## 2a. Reusable templates

- [D-series approval packet template](templates/d-series-approval-packet-template.md) — standardised metadata, ceremony checklist, and register update procedure for every D-series approval
- [Human blocker template](templates/human-blocker-template.md) — exact format for every HUMAN BLOCKER; copy verbatim, do not improvise
- [Stage F exact-SHA authority packet template](templates/stage-f-exact-sha-authority-packet.md) — post-merge artifact bound to `origin/main`; not a self-invalidating docs commit; owner checkbox stays unchecked
- [六體系評估標準 v2.0（2026-12-07 凍結）](governance/enterprise-scorecard-standard-v2.md) — 稽核工具：六個獨立體系 119 項（產品與工程、專案治理、生產就緒、設計體驗、公開網站、Agent 自主治理）、逐項三級計分、上線阻擋清單與自主等級、附錄 B 基線；取代 v1

## 3. Architecture and contracts

- [現有專案完整驗收主計畫（2026-09-22）](plans/2026-09-22-current-project-acceptance-master-plan.md) — plan-only：P1-09 → 新預約需求 → BD runtime／Google 真還原 → 回歸／Drive 同步／業主驗收；AWS 與官網後置，不構成雲端授權。
- [現有專案逐包執行計畫（2026-09-22）](plans/2026-09-22-current-project-execution-packets.md) — Luna-ready：每包 24 個 PR 欄位、來源入口、步驟、測試、回退、停止條件與交辦內容。
- [P1-09 C1 有界操作 packet（2026-09-22）](plans/2026-09-22-p1-09-operator-packet.md) — 19 gates、兩階完整 Terraform plan、獨立 config mutation、固定期限及最多 20 次限流驗證；待新明確核准。
- [現有專案驗收矩陣（2026-09-22）](plans/2026-09-22-current-project-acceptance-matrix.md) — 88 項分層證據、原 F-01～14 對帳與技術／現有專案／production 的獨立 gate，不以 CI 代替現場或人證。
- [SOL-00 current-evidence closeout](plans/2026-10-06-sol00-safe-manifest-closeout-plan.md) — CLOSED_PENDING_PROTECTED_MERGE：254唯一primary，31 provenance永久closed-with-gap／historical claims未驗；40原Sol與全部舊rows保留，3 Luna-ready／cap2／parent不並行；只docs，不施工。

- [Sol v2 外部驗收測試單（2026-10-25）](plans/2026-10-25-external-acceptance-runsheet.md) — PLAN-ONLY／NOT_RUN：INGRESS、NOTIFICATION、MAINTENANCE、LEASE、SECRETS 的逐項人工操作、反例、停止／回復與安全證據；附不含 secret 的 publisher／topic／subscription 來源清單及未審定隱私草稿，不授權任何實測或部署。
- [SOL-CALENDAR-LEASE 嚴格零派送協調設計（2026-10-22）](plans/2026-10-22-sol-calendar-lease-coordination.md) — design-proposed：D-05／D-12 保留零派送承諾；排空後生效、未知狀態停止的 admission 邊界待核，既有一次窗口與文件 CI 不是 provider 證據。
- [SOL-00 逐 ID 安全摘要索引](plans/2026-10-06-sol00-finding-manifest.md) — 244 原列與 NEW 去重／精確 blocker 表；不將 source 閱讀當 runtime 驗證。
- [SOL-00 machine manifest／packet graph](plans/2026-10-06-sol00-safe-manifest.json) — source blobs、逐列必要欄位、primary owners、lease/DAG/waves 與 future handoff；v3 `/activeCloseout` 完成至current-evidence limit；frozen舊ledger非目前狀態，沒有implementation authority。
- [C1 商務交付批次部署 packet（2026-10-01）](plans/2026-10-01-c1-batch-deployment-packet.md) — C1 source/release 綁定、exact-SHA、Terraform/Hosting expiry 與 runtime gate；目前 source 已整合，cloud plan/apply 與 C1 驗收仍 BLOCKED。
- [CP-08 全系統回歸 worksheet（2026-10-01）](plans/2026-10-01-cp-08-regression-evidence-worksheet.md) — 88 個既有 ID、84 個適用列與同一 release 的逐列 evidence；目前 CP-08 與人工驗收仍 NOT_RUN。
- [CP-10 現有專案業主驗收清單（2026-10-01）](plans/2026-10-01-cp-10-current-project-acceptance-checklist.md) — owner review/sign/date 欄與 CP-06-E、policy reconciliation、工程／付款驗收分界；目前 BLOCKED / NOT_SIGNED。
- [SOL-BUSINESS 可追溯試用調整模型（2026-10-22）](plans/2026-10-22-sol-business-adjustment-design.md) — design-proposed：D-24 重用 milestone state／既有 log，不新增 collection／API；合法輸入、批准來源、撤銷重播與原起點綁定送業主審，未實作不算關帳。
- [SOL-NOTIFICATION 告警通知 publisher／consumer 提案（2026-10-30）](plans/2026-10-30-sol-notification-design.md) — design-proposed：10-31 已核准來源施工；§8 補 application publisher／subscription／DLQ 配對與 worker fake/mock 用例，真實身分及送達仍待外證，B-08 不標關帳。
- [正式交付與商務需求的後續程式規劃（2026-09-18）](plans/2026-09-18-business-delivery-follow-up.md) — plan-only：九份本地商務文件的需求對照、BD-00～BD-07 程式工作包與驗收條件；原檔不入庫，不構成政策核准、施工或正式上線授權。

- [ADR-0001 — the domain API is the only write path](adr/0001-domain-api-is-the-only-write-path.md)
- [ADR-0002 — Calendar is a projection, not the lock](adr/0002-calendar-is-a-projection-not-the-lock.md)
- [ADR-0003 — direct Firestore client access is deny by default](adr/0003-firestore-direct-client-access-is-deny-by-default.md)
- [ADR-0004 — the browser and the server share one compiled domain, with no bundler](adr/0004-browser-and-server-share-one-compiled-domain.md)
- [ADR-0005 — patient intake/verification and appointment commands are separate](adr/0005-patient-intake-and-appointment-command-are-separate.md)
- [ADR-0006 — index release requires per-page publication approval](adr/0006-index-release-requires-per-page-approval.md)
- [ADR-0007 — minimized booking intake and fail-closed identity resolution](adr/0007-minimized-booking-intake-and-identity-resolution.md)
- [ADR-0008 — business-delivery usage events and milestones (CP-03)](adr/0008-business-delivery-usage-and-milestones.md)
- [ADR-0009 — business-delivery safe export (CP-04)](adr/0009-business-delivery-export.md)
- [ADR-0010 — business-delivery patient retention (CP-05)](adr/0010-business-delivery-retention.md)
- [ADR-0011 — business-delivery termination and data return (CP-07)](adr/0011-business-delivery-termination.md)
- [ADR-0012 — application alert delivery pairing and quarantine acknowledgement](adr/0012-application-alert-delivery-pairing.md) — proposed/source-only，不是維運或 IAM 核准
- [Domain boundaries](architecture/domain-boundaries.md) — package ownership and forbidden dependencies
- [Module map](architecture/module-map.md) — what each module owns, and the steps for adding a feature
- [角色權限矩陣 (RBAC matrix)](architecture/rbac-matrix.md) — plan-only convergence of the three incompatible role tables now in the repository, the target permission matrix, resource scopes, the six places every rule must be enforced, and the four questions the owner must answer first
- [Google Calendar 雙向同步規劃](architecture/calendar-bidirectional-sync-plan.md) — production remains plan-only and blocked by production D-009/D-016; a 2026-09-11 banner records the owner product SLO (watch then `syncToken`, 1–5 minute compensation) without making `events.watch` executable; a 2026-08-30 banner still points to the separately approved synthetic-only five-minute poll
- [API v1 contract baseline](architecture/api-v1-contract.md) — navigation layer for the schemas in `packages/contracts`
- [Stage E monitoring and operational contract](architecture/stage-e-monitoring.md) — health vs readiness, WP-B4 thresholds, PII-safe signals, widget CSP `CURRENT_WIDGET_EMBED = DISABLED`; not apply authority
- [Stage F deployed acceptance matrix](architecture/stage-f-deployed-acceptance-matrix.md) — spec-only Booking / Workbench / Calendar / security / persistence cases; not a deployment
- [Stage F source readiness (E1–E7)](architecture/stage-f-source-readiness.md) — isolated Hosting rewrite, Cloud Run, images, worker, WP-B4, config contract, indexes; `IMPLEMENTED_NOT_DEPLOYED`; not apply
- [Local Firestore baseline](architecture/firestore-local-baseline.md) — Emulator-only project and Rules baseline
- [Synthetic Web modular architecture](architecture/synthetic-web-modular-architecture.md) — browser module boundaries and how they are later replaced by the real API
- [Calendar and database integration plan](architecture/calendar-and-database-integration-plan.md) — staged route from the browser prototype to Firestore and a Calendar projection, and which decision blocks each stage
- [Calendar event ID and outbox key](architecture/calendar-event-id.md) — why the outbox key is base32hex, where it is generated, and what to check before changing it
- [Calendar invariants (nightly check)](architecture/calendar-invariants.md) — the six conditions that must always hold between bookings, events and jobs, how each is judged, and where the result goes
- [Production target architecture (2026-07-23)](architecture/production-target-architecture-2026-07-23.md) — architecture verdict, required changes, target containers, data model, transactions and migration boundaries
- [Infrastructure and operations plan (2026-07-24)](architecture/infrastructure-and-operations-plan-2026-07-24.md) — plan-only environment split, Terraform layout, IAM, secrets, Firestore backup/PITR, monitoring, budget, deploy and rollback
- [Stage 2 C0 readiness artifacts (2026-07-29)](architecture/stage-2-c0-readiness-artifacts-2026-07-29.md) — proposal-ready／approval-pending logical resource manifest, Cloud IAM matrix, cost-input model, DR option analysis and test/rollback evidence template; no Terraform or cloud execution
- [First-stage C0 authority](architecture/first-stage-c0-authority.md) — live split: `OWNER_AUTHORITY_CONFIRMED`; C0～C6 `completed`; named-reviewer metadata pending; not production/DNS
- [C0 engineering recommendations (2026-09-11)](architecture/c0-engineering-recommendations.md) — IAM/JIT, 50/80/100, DR A+B, MFA, new isolated C1; owner-accepted as C0-ENG-ACCEPT; not C1 PASS
- [First-stage C1～C6 execution packet](architecture/first-stage-c1-c6-execution.md) — C1～C6 synthetic `PASS` on `beauessence-clinic-stg-c1a01`; booking UNROUTED; `PRODUCTION_AUTHORIZED=NO`
- [Stage 2 machine-readable gate status](architecture/stage-2-gate-status.json) — canonical C0 review plus separate C1～C6 deployment-authority and execution/evidence status consumed by architecture checks
- [Worker runtime and reconciliation plan (2026-07-24)](architecture/worker-runtime-and-reconciliation-plan-2026-07-24.md) — plan-only trigger design, at-least-once semantics, Calendar reconciliation, dead-letter operator permissions and credential rotation

## 4. Building and testing

- [Clinic UI/UX 研究、六方案與設計系統](design/2026-09-07-ui-ux-redesign-research.md) — tokens、元件、Figma、候選評分。

- [UI/UX 重設計計畫（2026-09-07）](design/2026-09-07-ui-ux-redesign-plan.md) — scope, invariants, files, review dependencies, verification and rollback for the owner-requested redesign PR

- [設計語言](design/design-language.md) — 三個介面的設計主張、招牌與各元素的角色（字、顏色、版面、圖示、空白畫面、錯誤語氣、主題、動效）；怎麼量看下一條
- [第一期三個介面的美術與版面標準](design/art-layout-standard.md) — 預約頁、工作臺、日曆審核，手機優先；逐條準則判定、證據類別與嚴重度，不打總分；`ui-art` 技能照這份審查
- [診所官網的美術、版面與醫療廣告標準](design/official-site-standard.md) — 官網的驗收標準（廠商維護）；醫療廣告不合格一律 P1
- [官網廠商交接包](design/official-site-vendor-handover.md) — 官網與預約頁的一致項目（SITE-H）與廠商驗收清單 22 項；不含診所私有資料、價格或合約
- [網頁設計、動效與美學評分研究（2026-10-12）](design/2026-10-12-design-research.md) — 得獎評審標準、第一印象證據、專業流程、繁中排版與動效的具體值、醫療網站模式，以及程式化美學評分的指標與使用紀律；評分工具已於 2026-12 刪除

- [官網改版（2026-10-11～12）](design/2026-10-11-clinic-homepage-redesign.md) — 首頁品牌牆與相簿、內頁改版、療程插圖替換與素材權利、動效取捨、預算，以及待業主審的文案對照表；2026-10-20 起不等 C1，合併時機見決策登記簿同日條目

- [Phase 0 local development](phase-0-local-development.md) — what exists locally and how to verify it
- [Test-only sandbox baseline](product/test-only-sandbox-baseline.md) — the authority and limits of the synthetic-only profile
- [Test-only scheduling and follow-up workbench](product/test-only-scheduling-follow-up-workbench.md) — scope of the synthetic scheduling and follow-up surface
- [Front-desk follow-up and patient UX spec (2026-07-23)](product/front-desk-followup-and-patient-ux-spec-2026-07-23.md) — the authoritative requirement list for the follow-up queue transform, today filter, past-slot rule, cancellation contact popup and the nav bell
- [Test-only operations UI guide](design/test-only-operations-ui.md) — safety, accessibility and layout rules for the browser harness
- [Boutique Clinical Command (2026-07-25)](design/boutique-clinical-command-2026-07-25.md) — the approved visual direction, the six-stage sequence, what is done, and the rules a new implementer must follow
- [Clinic website and booking integration (2026-07-27)](design/clinic-site-integration-2026-07-27.md) — clinic/doctor/nasal-function route scope, visual bridge to `/booking`, medical-content boundary and implementation structure
- [介面規則書 (UI/UX rules)](design/ui-ux-rules.md) — **binding** rules on buttons versus links, clickable affordance, target size, label wrapping and when layouts may stack, each with its authority and the test that enforces it
- [VERIFIED STAGING 施工計畫 v1.3（FROZEN）](plans/verified-staging-execution-plan-v1.3-frozen.md) — execution context only：最短合法路徑到 VERIFIED STAGING 的雙線任務契約；repository authority／Decision Register／Governance 高於本計畫；不產生核准或部署授權
- [INTERNAL_PREPRODUCTION 補強施工計畫（2026-09-14）](plans/2026-09-14-internal-preproduction-remediation-plan.md) — execution context only：`a9a445a` 獨立唯讀稽核結論 `INTERNAL_PREPRODUCTION_COMPLETE = FAIL`（C1 無 API）。WP-B1～B11 已於 2026-09-15 簽署；F 項工程仍開。不是 Cloud Run 授權
- [Phase 1 completion packets（2026-09-17）](plans/2026-09-17-phase1-completion-packets.md) — plan-only：以 #139 merged main 為起點的 P1-00～P1-09 critical path、共用 context capsule、CHAIN_STATE 與嚴格 completion matrix；不授權施工、merge、cloud 或 human actions
- [Agent 工具導入評估與計畫（2026-09-14）](plans/2026-09-14-agent-tooling-adoption.md) — 多 agent（Claude Code／Codex／Cursor／Grok／Kimi／Luna）省 token 工具的日期化評估：原版 repo 與 fork 查證、本 repo 的 gate 影響、guard `rtk` 前綴繞過修正（T-00）與導入順序；不授權安裝
- [Booking web vendor evaluation package](integration/booking-web-vendor-evaluation.md) — dated C6 vendor handoff. **2026-09-15 current-vs-stale banner:** Widget+API remains current; `/reservations/` as this-stage delivery, localStorage SoT, identity-document lookup, and expired C6 URL are stale. Live Canon is signed WP-B / `IP-001-SCOPE-2026-09-15`
- [Booking frontend payload report](integration/booking-frontend-payload-report.md) — 2026-08-22 exact-C4 GitHub-build gzip payload, resource counts, budgets, content hashing and cache behavior for `/booking`, `/clinic` and the staff workbench
- [App Shell 與日程工作區重構規劃](design/ui-shell-and-scheduling-redesign-plan.md) — plan-only P1/P2 design: the global shell, navigation grouping that keeps visit types as event filters rather than top-level items, the scheduling workspace, event-type versus status tokens, and the five-step reversible page migration
- [行動版 UX 規劃](design/mobile-ux-plan.md) — plan-only drawer navigation, day-list default, table-to-card rules, full-screen sheets and the six-viewport acceptance matrix
- [測試策略](architecture/test-strategy.md) — the ten test layers with what does and does not exist, the six E2E groups and how they differ from the eight-group target, role direct-URL tests, and why automated axe never replaces the manual pass
- [2026-09-29 CP-01 UI visual reference set](reviews/ui-visual-cp01-2026-09-29.md) and [manifest](reviews/assets/ui-visual-cp01-2026-09-29/manifest.json) — **the current technical reference set**: seventeen warm-theme reference-only captures retaken after the CP-01 minimized Step 3 form; also fixes three capture-spec drifts (`/staff` front door, same-day 10:00 cancellation cutoff, the documented CAL-PILOT probe 404); not a cross-OS pixel gate, not new owner approval and not acceptance of every later UI change. Historical C4 approval remains dated evidence, separate from this technical reference
- [Production-readiness delivery plan (2026-07-23)](product/production-readiness-delivery-plan-2026-07-23.md) — work packages, decision gates, suggested sequence, acceptance criteria and rescoring checkpoints
- [Web and supply-chain quality gates (2026-07-24)](architecture/web-quality-gates-2026-07-24.md) — which gate enforces what, the performance budget, the CycloneDX SBOM and licence policy, and the SAST layers
- [Manual accessibility test runbook](runbooks/manual-accessibility-test.md) — the screen-reader, forced-colors, keyboard and zoom checks axe cannot make, with pass criteria and an evidence template

## 5. Operations

- [日曆格式統計（試營運遮罩讀回工具，第 1 級）](runbooks/trial-calendar-shape.md) — 負責人在 Google Cloud Shell 執行，只輸出筆數與格式樣式，不輸出任何真實內容
- [Phase 1 runbook 一覽](runbooks/README.md) — 第一期（C1 合成環境、12/10 交接）適用的 runbook 與範圍；哪些已成歷史
- [櫃台操作說明（繁體中文）](runbooks/front-desk-guide.md) — 櫃台登入、預約清單、建立、到診、改期取消、備註、日曆審核與主畫面捷徑；含約診小編過渡做法；截圖窗口 2 補
- [管理者操作手冊（繁體中文，source-readiness draft）](runbooks/manager-operations-manual.md) — merged L3 UI 的操作標籤與 fresh reauth 邊界；C1 runtime、盲走、CP-08 captures 與 owner acceptance 仍待完成
- [Luna 開發環境與額度使用流程](runbooks/luna-development-environment.md) — 固定工具、明確依賴安裝、cache／網路準備；已從官方 GitHub 查證 Luna 定位並試派有界文件工作。
- [Stage E operational runbook](runbooks/stage-e-operational.md) — API outage, booking write, Firestore, Calendar 410/watch, dead-letter, backup verbs, auth, rate-limit, IAM, rollback, isolated preview; not apply
- [CAL-PILOT synthetic fault observations](runbooks/calendar-pilot-synthetic-fault-observations.md) — unexecuted 50-trial observation protocol and offline sanitized-evidence checker; no authority to operate real services
- [Public mirror sync runbook](runbooks/public-mirror-sync.md) — what the mirror actually is, the transform each file class needs, the patterns the public gate rejects outright, the default disposition table and the stop conditions; read this before touching the public repository
- [Synthetic online preview runbook](runbooks/synthetic-online-preview.md) — deploying and expiring the static Hosting preview
- [C1 local execution packet](runbooks/c1-local-execution-packet.md) — ADC/CLI commands for the new isolated C1 project; no secrets; C1 foundation smoke PASSed on `beauessence-clinic-stg-c1a01`
- [C2～C6 local execution packet](runbooks/c2-c6-local-execution-packet.md) — sequential Identity/session/RBAC/Firestore/Calendar dry-run and apply packets; SHA-gated; booking stays UNROUTED
- [C1 日曆設定續期手冊](runbooks/c1-calendar-config-renewal.md) — C1 `calendar_pilot_configuration/active` 到期前或到期後續期、版本不變、讀回與回復；上限 2027-03-31；不授權雲端操作
- [Calendar sync failure runbook](runbooks/calendar-sync-failure.md) — outbox retry, dead letter and manual recovery
- [Staff step-up runbook](runbooks/staff-step-up.md) — three environment variables, what must be done before switching modes, enrollment permit and reset script
- [Calendar 合成接線邊界](runbooks/calendar-go-live.md) — current CLOUD_ADC versus local compatibility contract; historical credential steps are retired, not current operation instructions
- [Backup and restore runbook](runbooks/backup-and-restore.md) — what is protected, approved RTO/RPO targets whose capability remains unverified, the restore procedure and the quarterly drill requirement
- [Incident response runbook](runbooks/incident-response.md) — severity levels, roles, communication, the privacy-incident path and the postmortem template
- [Month close runbook](runbooks/month-close.md) — provisional list, review, approval and lock
- [Month close specification](payroll/month-close-spec.md) — countable credit definition and uniqueness rules

## 6. Privacy, security and legal

- [Threat model](security/threat-model.md) — CI/CD and deployment-plane assets, trust boundaries, threat classes and existing controls (other planes are not yet consolidated)
- [Taiwan privacy legal baseline](security/taiwan-privacy-legal-baseline.md) — statutory baseline for Phase 1 design, including the Enforcement Rules Article 12 clause-by-clause control map
- [Data classification and field inventory (2026-07-29)](security/data-classification-and-field-inventory-2026-07-29.md) — plan-only inventory of fields already present in the synthetic browser and local Emulator, conservative handling tiers and the blank approval worksheet; no production field or real-data flow is approved
- [Privacy policy checklist](security/privacy-policy-checklist.md) — what a publishable policy must contain
- [技術／資安決定事項回填草稿 (2026-08-23)](security/technical-security-decision-draft-2026-08-23.md) — draft answers for the previously blank 21-item technical/security list: nine回填 from repository evidence, eight recommendations bounded by approved D-006/D-010, and four explicitly left blank (test-environment pricing date, the non-existent regional-failure plan, the C0 approval switch and every approval signature). It approves nothing and does not move C0 out of `revise`
- [Privacy policy draft](legal/privacy-policy-draft.md) — draft text, not published and not a recorded consent
- [Privacy engineering review draft (2026-10-29)](legal/privacy-engineering-review-draft-2026-10-29.md) — field differences, blank retention worksheet, interim personal-data acknowledgement-log inventory, role-mailbox placeholder and protected-source exclusions; engineering preparation only, not final legal copy or packet closeout
