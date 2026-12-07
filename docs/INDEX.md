# AI retrieval map

Minimum task Canon; catalogue: [README](README.md). Authority:
[GOVERNANCE](../GOVERNANCE.md). Safety Floor: [AGENTS](../AGENTS.md). Projection
(not Canon): [current](state/current.md). Dated conflicts: [conflicts](state/conflicts.md).

Load the matching route only; no backend/security/deployment evidence for UI-only tasks.

| Scope | Canon | ADR / contract | State | Procedure |
| --- | --- | --- | --- | --- |
| frontend/UI | [ui-ux-rules](design/ui-ux-rules.md) R-1–R-26; [test-only-operations-ui](design/test-only-operations-ui.md); sandbox [test-only-sandbox-baseline](product/test-only-sandbox-baseline.md) | ADR-0001, ADR-0003 (browser never writes Firestore) | visual baseline [README.md](README.md) §4 | `.claude/rules/web-ui.md`; [UI skills](../.claude/skills) |
| API/domain | [domain-boundaries](architecture/domain-boundaries.md); `packages/domain`; `packages/contracts`; observability [stage-e-monitoring.md](architecture/stage-e-monitoring.md) | ADR-0001, ADR-0004, ADR-0005, ADR-0008–0011 | decision register for policy changes; IP-001 `INTERNAL_TEST_ROUTE_AUTHORIZED` vs `PUBLIC_PRODUCTION_ROUTE_NOT_AUTHORIZED`; signed WP-B1～B11 / `IP-001-SCOPE-2026-09-15` (Booking Page + Workbench; no marketing homepage); [BOOK-PILOT proposal](product/2026-09-07-book-pilot-proposal.md) is historical, plan-only | `.claude/rules/domain-and-api.md` |
| Firestore/rules | [firestore-local-baseline](architecture/firestore-local-baseline.md) | ADR-0003 | Emulator only without deployment authority | `test:rules`; domain-and-api rule |
| auth/RBAC | `packages/domain/src/roles.ts`; D-006 in the [register](product/phase-1-decision-register.md) | ADR-0001 | register status; not UI `admin` strings | domain-and-api rule; `physician` stays empty-permission |
| Calendar | [calendar-event-id](architecture/calendar-event-id.md); D-009 / D-016 in the register; Phase 1 C1: `PHASE1-CALENDAR-DELIVERY-2026-12-01`; CAL-PILOT is synthetic-only, not production Calendar; 2026-09-11 product SLO in [first-stage C0 authority](architecture/first-stage-c0-authority.md) — `events.watch` is **not** on the executable path | ADR-0002 | [architecture/stage-2-gate-status.json](architecture/stage-2-gate-status.json) | [calendar-sync-failure](runbooks/calendar-sync-failure.md); [C1 日曆續期](runbooks/c1-calendar-config-renewal.md); [CAL-PILOT runbook](runbooks/cal-pilot-30-day-bidirectional-sync.md) (historical); [Stage E ops](runbooks/stage-e-operational.md) |
| data/privacy | [privacy-policy-checklist](security/privacy-policy-checklist.md); [taiwan-privacy-legal-baseline](security/taiwan-privacy-legal-baseline.md); D-001–D-003 | - | register; [privacy-policy-draft](legal/privacy-policy-draft.md) is draft | AGENTS Safety Floor item 1; CONTRIBUTING 3–4; [SECURITY.md](../SECURITY.md) (report intake only) |
| CI/gates | [document-lifecycle.md](document-lifecycle.md); D-013 in the register | - | CI evidence is dated, not approval | `.claude/rules/gates-and-ci.md`; skill `verify-gates`; `pnpm verify` |
| deployment | D-010; Safety Floor 8; live split [first-stage C0 authority](architecture/first-stage-c0-authority.md) (`OWNER_AUTHORITY_CONFIRMED`; C0～C6 `completed` synthetic); C1～C6 [execution](architecture/first-stage-c1-c6-execution.md) | - | `stage-2-gate-status.json`; preview runbooks; WP-B1 A is API *direction*, not a Cloud Run packet; [2026-09-15 WP-B / F closure](reviews/2026-09-15-wp-b1-b11-signed-authority-and-f-closure.md) | `.claude/hooks/guard-commands.mjs`; [C1 packet](runbooks/c1-local-execution-packet.md); [C2～C6 packet](runbooks/c2-c6-local-execution-packet.md); `scripts/sequential-c-gate.mjs`; [synthetic-online-preview](runbooks/synthetic-online-preview.md); [Stage E ops](runbooks/stage-e-operational.md); [Stage F matrix](architecture/stage-f-deployed-acceptance-matrix.md); [Stage F source readiness](architecture/stage-f-source-readiness.md) |
| supply-chain | CONTRIBUTING 9; [security/audit-exceptions.json](../security/audit-exceptions.json) | - | projection `auditExceptions` counts | `check:supply-chain`; gates-and-ci rule; auditor: `gh attestation verify sbom.cdx.json --repo waydefu/clinic --signer-workflow waydefu/clinic/.github/workflows/verify.yml` (SLSA-aligned, not a SLSA level) |
| documentation/evidence | [document-lifecycle.md](document-lifecycle.md); this catalogue [README.md](README.md) | - | [current](state/current.md) | `.claude/rules/docs-and-evidence.md`; skills `handoff-record`, `closeout` |
| governance-change | [GOVERNANCE.md](../GOVERNANCE.md); AGENTS Safety Floor; this file | no ADRs for meta-governance | [conflicts](state/conflicts.md); waivers `docs/governance/waivers.json` | `.claude/README.md`; `check:governance` |

D-series answers are only in the [decision register](product/phase-1-decision-register.md);
current Phase 1 decisions: its `PHASE1-*` entries.
Owner input is not approval. Do not guess.

Fixed locations: [safety-floor-map](governance/safety-floor-map.md), [failure-log](governance/failure-log.md),
[metrics](governance/metrics.md), [shortcut-ledger](governance/shortcut-ledger.md).

## Phase 1 runbook 一覽（C1 合成環境、12/10 交接）

`docs/runbooks/` 沒有自己的索引；完整目錄在 [README](README.md)，這裡只列第一期交接適用的。
所有 runbook 都不授權部署或雲端變更；每次窗口仍須負責人逐窗核准。

| Runbook | 第一期適用範圍 |
| --- | --- |
| [calendar-sync-failure](runbooks/calendar-sync-failure.md) | 5 分鐘輪詢、候選審核、`worker_lease_stuck`／`sync_stale`、D2 自動解鎖 |
| [stage-e-operational](runbooks/stage-e-operational.md) | API、預約寫入、Firestore、Calendar、死信、回滾等事故動詞與處置 |
| [incident-response](runbooks/incident-response.md) | 分級、角色、隱私事故路徑；告警收件人只寫角色，C1 沒有告警投遞 |
| [c1-calendar-config-renewal](runbooks/c1-calendar-config-renewal.md) | C1 日曆設定續期（上限 2026-12-31） |
| [manager-operations-manual](runbooks/manager-operations-manual.md) | 管理者操作（更新中） |
| [backup-and-restore](runbooks/backup-and-restore.md) | 備份與還原；真實還原演練 NOT_RUN（GATE-03） |
| [calendar-pilot-synthetic-fault-observations](runbooks/calendar-pilot-synthetic-fault-observations.md) | 日曆收斂 Gate 2 觀察作業單（至少 50 次） |
| [manual-accessibility-test](runbooks/manual-accessibility-test.md)、[synthetic-online-preview](runbooks/synthetic-online-preview.md)、[public-mirror-sync](runbooks/public-mirror-sync.md)、[c1-local-execution-packet](runbooks/c1-local-execution-packet.md)、[c2-c6-local-execution-packet](runbooks/c2-c6-local-execution-packet.md) | 輔助：人工無障礙、預覽、公開鏡像、C1／C2～C6 本機封包 |

**歷史，不適用第一期：** [cal-pilot-30-day-bidirectional-sync](runbooks/cal-pilot-30-day-bidirectional-sync.md)
（CAL-PILOT 30 天 staging 已於 2026-11-28 到期、不續期）、
[cal-pilot-import](runbooks/cal-pilot-import.md)（已停用）、
[calendar-go-live](runbooks/calendar-go-live.md)（僅合成接線邊界）、
[2026-11-16-rc-window-runsheet](runbooks/2026-11-16-rc-window-runsheet.md)（已執行）。
`month-close`、`luna-development-environment` 不屬第一期三項核心。
