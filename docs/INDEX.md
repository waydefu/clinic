# AI retrieval map

Minimum task Canon; catalogue: [README](README.md). Authority:
[GOVERNANCE](../GOVERNANCE.md). Safety Floor: [AGENTS](../AGENTS.md). Projection
(not Canon): [current](state/current.md). Dated conflicts: [conflicts](state/conflicts.md).

Load the matching route only; no backend/security/deployment evidence for UI-only tasks.

| Scope | Canon | ADR / contract | State | Procedure |
| --- | --- | --- | --- | --- |
| frontend/UI | [ui-ux-rules](design/ui-ux-rules.md) R-1–R-26; [design-language](design/design-language.md); [test-only-operations-ui](design/test-only-operations-ui.md); sandbox [test-only-sandbox-baseline](product/test-only-sandbox-baseline.md) | ADR-0001, ADR-0003 (browser never writes Firestore) | visual baseline [README.md](README.md) §4 | `.claude/rules/web-ui.md`; [UI skills](../.claude/skills) |
| API/domain | [domain-boundaries](architecture/domain-boundaries.md); [module-map](architecture/module-map.md); `packages/domain`; `packages/contracts`; observability [stage-e-monitoring.md](architecture/stage-e-monitoring.md) | ADR-0001, ADR-0004, ADR-0005, ADR-0008–0011 | decision register for policy changes; IP-001 `INTERNAL_TEST_ROUTE_AUTHORIZED` vs `PUBLIC_PRODUCTION_ROUTE_NOT_AUTHORIZED`; signed WP-B1～B11 / `IP-001-SCOPE-2026-09-15` (Booking Page + Workbench; no marketing homepage); [BOOK-PILOT proposal](product/2026-09-07-book-pilot-proposal.md) is historical, plan-only | `.claude/rules/domain-and-api.md` |
| Firestore/rules | [firestore-local-baseline](architecture/firestore-local-baseline.md) | ADR-0003 | Emulator only without deployment authority | `test:rules`; domain-and-api rule |
| auth/RBAC | `packages/domain/src/roles.ts`; D-006, `MAINTAINER-ROLE-2026-12-15`, `STAFF-STEP-UP-2026-12-17` in the [register](product/phase-1-decision-register.md) | ADR-0001 | register status; not UI `admin` strings | domain-and-api rule; `physician` stays empty-permission; [staff-step-up](runbooks/staff-step-up.md) |
| Calendar | [calendar-event-id](architecture/calendar-event-id.md); [calendar-invariants](architecture/calendar-invariants.md); D-009 / D-016 in the register; Phase 1 C1: `PHASE1-CALENDAR-DELIVERY-2026-12-01`; CAL-PILOT is synthetic-only, not production Calendar; 2026-09-11 product SLO in [first-stage C0 authority](architecture/first-stage-c0-authority.md) — `events.watch` is **not** on the executable path | ADR-0002 | [architecture/stage-2-gate-status.json](architecture/stage-2-gate-status.json) | [calendar-sync-failure](runbooks/calendar-sync-failure.md); [C1 日曆續期](runbooks/c1-calendar-config-renewal.md); [CAL-PILOT runbook](runbooks/cal-pilot-30-day-bidirectional-sync.md) (historical); [Stage E ops](runbooks/stage-e-operational.md) |
| data/privacy | [privacy-policy-checklist](security/privacy-policy-checklist.md); [taiwan-privacy-legal-baseline](security/taiwan-privacy-legal-baseline.md); D-001–D-003 | - | register; [privacy-policy-draft](legal/privacy-policy-draft.md) is draft | AGENTS Safety Floor item 1; CONTRIBUTING 3–4; [SECURITY.md](../SECURITY.md) (report intake only) |
| CI/gates | [document-lifecycle.md](document-lifecycle.md); D-013 in the register | - | CI evidence is dated, not approval | `.claude/rules/gates-and-ci.md`; skill `verify-gates`; `pnpm verify` |
| deployment | D-010; Safety Floor 8; live split [first-stage C0 authority](architecture/first-stage-c0-authority.md) (`OWNER_AUTHORITY_CONFIRMED`; C0～C6 `completed` synthetic); C1～C6 [execution](architecture/first-stage-c1-c6-execution.md) | - | `stage-2-gate-status.json`; preview runbooks; WP-B1 A is API *direction*, not a Cloud Run packet; [2026-09-15 WP-B / F closure](reviews/2026-09-15-wp-b1-b11-signed-authority-and-f-closure.md) | `.claude/hooks/guard-commands.mjs`; [C1 packet](runbooks/c1-local-execution-packet.md); [C2～C6 packet](runbooks/c2-c6-local-execution-packet.md); `scripts/sequential-c-gate.mjs`; [synthetic-online-preview](runbooks/synthetic-online-preview.md); [Stage E ops](runbooks/stage-e-operational.md); [Stage F matrix](architecture/stage-f-deployed-acceptance-matrix.md); [Stage F source readiness](architecture/stage-f-source-readiness.md); C1 owner-window steps are kept outside this repository (ask the owner) |
| supply-chain | CONTRIBUTING 9; [security/audit-exceptions.json](../security/audit-exceptions.json) | - | projection `auditExceptions` counts | `check:supply-chain`; gates-and-ci rule; auditor: `gh attestation verify sbom.cdx.json --repo waydefu/clinic --signer-workflow waydefu/clinic/.github/workflows/verify.yml` (SLSA-aligned, not a SLSA level) |
| documentation/evidence | [document-lifecycle.md](document-lifecycle.md); this catalogue [README.md](README.md) | - | [current](state/current.md) | `.claude/rules/docs-and-evidence.md`; skills `handoff-record`, `closeout` |
| governance-change | [GOVERNANCE.md](../GOVERNANCE.md); AGENTS Safety Floor; this file | no ADRs for meta-governance | [conflicts](state/conflicts.md); waivers `docs/governance/waivers.json` | `.claude/README.md`; `check:governance` |

D-series answers are only in the [decision register](product/phase-1-decision-register.md);
current Phase 1 decisions: its `PHASE1-*` entries.
Owner input is not approval. Do not guess.

Fixed locations: [safety-floor-map](governance/safety-floor-map.md), [failure-log](governance/failure-log.md),
[metrics](governance/metrics.md), [shortcut-ledger](governance/shortcut-ledger.md).
