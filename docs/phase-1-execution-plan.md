# Phase 1 Execution Plan

**2026-12-01 overlay:** Current Phase 1 scope and the 12/10 delivery definition: [decision register](product/phase-1-decision-register.md) `PHASE1-SCOPE-2026-11-30` and `PHASE1-CALENDAR-DELIVERY-2026-12-01`. The browser-local preview wording under Objective and Permitted work is pre-2026-09 history, not current delivery.

Status: Active  
Started: 2026-07-20  

Scope: Synthetic-only design and preparation. An explicitly authorised static
Firebase Hosting preview is permitted. Production data, general cloud backends,
production Google Calendar, social webhooks and NAS connections remain out of
scope. The Decision Register records a separate, expiring, synthetic-only
CAL-PILOT sub-scope for D-009/D-016; that exception is not production Calendar
or general cloud authority. Isolated C1 fail-closed InternalTestBookingModule
is IP-001 (not public production).

## Objective

Prepare a reviewed, testable appointment write-path design. Phase 1 does not
enable an operational public booking form or accept real patient data; only the
explicit synthetic, `noindex`, browser-local preview may exercise that UI.

Stage 0 of the
[production-readiness delivery plan](product/production-readiness-delivery-plan-2026-07-23.md),
using the boundaries in the
[production target architecture](architecture/production-target-architecture-2026-07-23.md),
completed Checkpoint A on 2026-07-24. The active gate is now Stage 1 owner
decisions and governance approval. D-010 target architecture/SLO was approved
on 2026-07-28, followed by full D-006 identity/security approval. The decision
prerequisites for Stage 2 are present, but a separately reviewed change plan
and deployment approval still gate cloud staging. Decision approval is not
deployment authority and does not itself create any cloud resource.

The 2026-08-20 BOOK-MVP convergence on unmerged PR #23 has independently
validated the synthetic Booking Preview and isolated frozen Case/Payroll
runtime reachability. It remains test-only: no cloud backend, Calendar
connection, real data or production write route was enabled, and no pending
D-series decision changed status.

## Workstreams

| Stream | Deliverables | Blocking decisions |
| --- | --- | --- |
| Privacy and governance | Approved policy version, retention, data-controller/contact and vendor/data-region record | D-001 to D-003 |
| Appointment policy | Service catalogue, resources, operational slot/capacity, visit-time actual timestamps, booking horizon, cancellation/no-show policy | D-004, D-005 |
| Identity and roles | Staff-role matrix, completion authority, audit ownership and retention | D-006 |
| Booking transaction | Firestore document model, reservation transaction, idempotency, audit/outbox and local tests | D-004 to D-006 |
| Case management | Assignment/reassignment flow, payroll metric/rule version and month-close review | D-007, D-008 |
| Calendar readiness | Calendar ownership, authorization model, scopes, minimal projection and failure drills | D-009 |

## Permitted work

- Add local-only domain rules, contracts, API guards, Emulator tests and
  documentation using synthetic opaque identifiers.
- Build a disabled-by-default transaction test harness after its decisions are
  approved, or under the explicitly documented synthetic-only profile in
  `docs/product/test-only-sandbox-baseline.md`.
- Build a loopback-only browser test surface under that profile only when its
  API and Web environment flags are both explicitly enabled. It must use the
  in-memory synthetic model, not Firestore or any external service.
- Review and version the privacy-policy text without recording a real consent.
- Maintain the completed Stage 0 contracts, domain requests, disabled API
  application boundary, explicit patient booking guard, audit v2 and synthetic
  Emulator evidence without enabling a route.
- Prepare decision packets, record named-owner evidence and review the
  plan-only
  [Stage 2 identity/cloud change plan](architecture/stage-2-identity-and-cloud-change-plan-2026-07-28.md).
  No cloud resource may be created or applied before that plan and a separate
  deployment action are explicitly approved.
- Maintain the
  [Expansion S plan](product/2026-07-28-surgery-follow-up-expansion-plan.md)
  as requirements/decision work only. Do not add surgery, clinical or money routes before D-014／D-015 and their mapped existing gates. Calendar inbound: C1 Phase 1 per register `PHASE1-CALENDAR-DELIVERY-2026-12-01`; production stays gated by D-009／D-016.
- Deploy the documented static synthetic site to the expiring
  `synthetic-review` channel of `beauessence-clinic-staging`; it must use only
  browser-local synthetic state and follow the online-preview runbook.

## Prohibited work

- Accept a real appointment or process real patient/contact data.
- Enable any cloud Firebase backend, Authentication, Calendar, LINE, Meta,
  email or NAS, except (1) the static Hosting preview recorded in the AGENTS.md
  Safety Floor and (2) the Decision Register's CAL-PILOT synthetic-only
  sub-scope. Neither exception is production, real data, or Stage 2 authority. Isolated C1 internal-test work follows the AGENTS.md Safety Floor “Internal test (IP-001)” section.
- Deploy the Firebase Hosting live channel or enter real data in the preview.
- Relax Firestore deny-by-default Rules or add a direct client path.
- Treat the privacy-policy draft as published or infer an unresolved policy.

## Required booking-path sequence

1. Record the relevant approved decisions in the Phase 1 decision register.
2. Update domain and contract tests first.
3. Design authentication, role authorization, validation, rate limits,
   idempotency and audit before enabling a route.
4. Define the Firestore transaction plus outbox; never make an external call
   inside the transaction.
5. Add local tests for success, slot conflict, duplicate idempotency key and
   direct-client denial. The active-booking invariant must also cover the same
   patient concurrently requesting different slots through one guard document.
6. Review Calendar projection separately; it is never an availability lock.

## Exit criteria

1. Privacy policy is approved, immutable, versioned and publishable, including
   contact, retention and vendor/data-region details.
2. Capacity, cancellation, no-show and identity/role decisions are approved.
3. Local transaction, idempotency and audit/outbox tests pass with synthetic
   data.
4. A security review confirms API-only Firestore access remains enforced.
5. Production Calendar scope and failure runbook are ready for review.
   Production D-009/D-016 remain pending. CAL-PILOT is the register's
   synthetic-only exception and must not be read as a production connection.

## Current gate

The project is in Stage 1, the decision-and-governance portion of Phase 1. Stage
0 architecture hardening and Checkpoint A are complete: contract/domain
alignment, application-boundary interfaces, `patient_booking_guards`, audit v2
and synthetic tests have executable evidence. 2026-09-11 owner direction is
recorded (`OWNER_DIRECTION_APPROVED`); engineering C0 in
`stage-2-gate-status.json` remains `revise`. No booking write endpoint may be
enabled until every relevant blocking decision is approved, and D-006 plus
D-010 are Stage 2 prerequisites. Both are now approved as targets; the reviewed
change plan and separate deployment approval still block Stage 2 cloud
staging.
The test-only profile may exercise pure local domain transitions with synthetic
IDs, including its documented synthetic manager-workload aggregation, but it
is not a route, assignment rule, compensation policy or production capability.

## Test-only checkpoint

On 2026-07-20, the explicit synthetic-only profile completed its local booking
state, idempotency, cancellation, completion/audit/outbox and direct-Firestore
denial checks. Evidence and limitations are recorded in
[`reviews/phase-1-test-only-checkpoint-2026-07-20.md`](reviews/phase-1-test-only-checkpoint-2026-07-20.md).
Formal decisions remain pending.

## Synthetic online preview checkpoint

On 2026-07-21, the project owner authorised a temporary real-device online
preview. The static Hosting channel, browser verification, security headers,
expiry and prohibited capabilities are recorded in
[`reviews/phase-1-synthetic-online-preview-checkpoint-2026-07-21.md`](reviews/phase-1-synthetic-online-preview-checkpoint-2026-07-21.md).
