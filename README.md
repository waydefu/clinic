# Beau Essence Appointment Platform

Enterprise appointment-platform workspace for Beau Essence Clinic. The future
system will receive bookings through a dedicated website, write the source of
truth through a domain API, and project confirmed changes to Google Calendar
through an idempotent outbox worker. The design keeps a path open for Android,
iOS and a future NAS integration without direct database access.

## Status and authority routing

The status snapshot below retains an older checkpoint, not a live deployment report. For current scoped work, start with
the [task retrieval map](docs/INDEX.md), then the
[Phase 1 execution plan](docs/phase-1-execution-plan.md) and the routed Canon.
The [generated state](docs/state/current.md) is a projection, not approval.
Preview availability and other remote state are `UNVERIFIED` by this README;
local code, dated evidence and an expired preview are not deployment authority.

## Historical status snapshot: Phase 1 Stage 1 — owner decisions in progress

Phase 0 is complete. The browser prototype covers the full booking flow, and
the Firestore write path — reservation, every state transition, reschedule and
the outbox worker with backoff and dead-lettering — is proven against the local
Emulator. None of it is routed: the Phase 1 gate forbids a booking write
endpoint before the privacy, appointment-policy and role decisions land.

One isolated Firebase project (`beauessence-clinic-staging`) hosts an expiring
static preview. It has no cloud database, backend, authentication, Calendar
connection, service-account credential, social-webhook secret or NAS
connection.

The synthetic patient form currently accepts name, phone, birth month/day with
an optional year, national ID or passport, NHI-card intent, a short patient
note, the approved request/source tags and a conditional optional referrer
name. Those values stay in the visitor's own browser and are never transmitted
to or stored by the clinic. Screen and list views mask identity documents; the
synthetic intake print can show the complete test value for local verification.
LineID and gender are not collected. D-001 through D-003 remain pending; D-006
is approved but not implemented. The preview must not be relied on to collect
real patient data operationally.

**Booking MVP final UI checkpoint (2026-08-22, PR #23):** exact C3
`d9b6965c0e3ae62df33e89744f12c6d7fcc16480` passed all 11 required GitHub jobs,
was deployed only to the expiring `noindex` `synthetic-review` channel and
passed 474/474 online checks. It contains the corrected synthetic Case form and
date-column calendar, a three-step patient flow, dual-field booking lookup and
the synthetic `>20 minutes` self-cancel boundary. The preview expires
2026-08-29 13:08 Asia/Taipei. Payroll remains frozen and Calendar alignment
(007) remains documentation only. This unmerged branch checkpoint does not
change Stage 1, approve D-005 or any other D-series item, enable a production
backend or authorise real data.

See [docs/roadmap.md](docs/roadmap.md) for what can be built without approval
and what is blocked. The
[current execution and approval plan](docs/product/current-execution-and-approval-plan.md)
puts the remaining repository, C0, D-series and C1～C6 approvals in one
plain-language sequence.

## Start here

1. Read [AGENTS.md](AGENTS.md) for mandatory guardrails, task routing and the
   private-to-public repository boundary.
2. Read the [Roadmap](docs/roadmap.md) and
   [Phase 1 execution plan](docs/phase-1-execution-plan.md) for the current
   position, permitted work and prohibitions.
3. Check the
   [Phase 1 decision register](docs/product/phase-1-decision-register.md);
   formal clinic approvals are recorded only there.
4. The [execution and approval plan](docs/product/current-execution-and-approval-plan.md)
   remains an approval-packet reference; the
   [Phase 1 RC delivery plan](docs/plans/2026-11-08-phase1-rc-delivery-plan.md)
   is a plan-only progress ledger.
5. Use the
   [production target architecture](docs/architecture/production-target-architecture-2026-07-23.md)
   for technical boundaries; the
   [production-readiness delivery plan](docs/product/production-readiness-delivery-plan-2026-07-23.md)
   provides historical implementation context.
6. Read the
   [enterprise readiness review](docs/reviews/2026-07-23-enterprise-production-readiness-review.md)
   for the evidence baseline and unresolved findings.
7. Use [docs/README.md](docs/README.md) — the canonical index of every
   architecture, approval, runbook and review document.
8. Before changing the public reference, read the
   [sanitized public mirror publication record](docs/reviews/2026-07-29-sanitized-public-mirror-publication.md)
   and repeat its release gate.

## Commands

```powershell
corepack pnpm install --frozen-lockfile
corepack pnpm exec playwright install chromium webkit
corepack pnpm verify
corepack pnpm test:rules
corepack pnpm test:e2e
corepack pnpm capture:ui
```

These are explicit setup and verification commands, not progress-inspection
commands. To confirm project status, read Git history/remote refs and the
current roadmap first. Do not run pnpm merely to produce a status report. If
`node_modules` is absent or incomplete, or `corepack` is unavailable, stop and
fix the machine setup deliberately; pnpm can otherwise begin an implicit
dependency install. On a copied or moved workspace, use the fresh-clone
procedure below before running any package command.

Before changing computers, commit the intended changes, record the exact branch
name and push that branch:

```powershell
$branch = git branch --show-current
git status
git push -u origin $branch
```

On the next computer, install Git 2.x, pnpm `11.9.0` and JDK 21. Use Node
`24.20.0` or any later 24.x that satisfies `engines.node` (`>=24.20.0 <25`).
CI pins exact `24.20.0` (`SCM-R02`). Do not install `24.14.0`. Close and reopen
PowerShell after installation so the updated `PATH` and `JAVA_HOME` are loaded.
Clone the
branch that was just pushed into a folder owned by the current computer's user:

```powershell
$branch = 'main' # Replace this with the exact branch pushed above.
git clone --branch $branch https://github.com/waydefu/clinic.git
Set-Location .\clinic
corepack pnpm install --frozen-lockfile
corepack pnpm exec playwright install chromium webkit
corepack pnpm verify
corepack pnpm test:rules
corepack pnpm test:e2e
```

For an existing clone on the next computer, first make sure it tracks all
remote branches with `git remote set-branches origin '*'`, then use
`git fetch --prune`, switch to the same branch and run `git pull --ff-only`;
do not reclone over that working tree. This repairs clones created by the older
`--single-branch` instruction. GitHub may prompt for a browser sign-in
through Git Credential Manager. HTTPS removes the SSH
host-key step but does not bypass GitHub authorization.

Never copy `.git`, `node_modules`, a pnpm store or the Playwright browser cache
between computers or drives; recreate them from the repository and package
lock. Their ownership metadata, hardlinks and junctions can retain the old
computer's SID or absolute path. JDK 21 is required only by the local Firestore
Emulator gate. See
[Phase 0 local development](docs/phase-0-local-development.md#moving-between-computers)
for the complete handoff and local-state rules.

Gate composition is defined by the `verify`, `test:rules` and `test:e2e` scripts in [`package.json`](package.json); CI runs them through [`verify.yml`](.github/workflows/verify.yml). None uses a cloud Firebase project.

To see the pages, start the local site — no API window is needed, because the
browser holds its own state. See [apps/web/README.md](apps/web/README.md).

Page routes, audience and indexability: [apps/web/public-pages.json](apps/web/public-pages.json) (single source); redirects: `firebase.json`.

## Security reports

See [SECURITY.md](SECURITY.md). Do not put credentials, secrets, or real
patient, staff, or other private data in public Issues or Pull Requests.
