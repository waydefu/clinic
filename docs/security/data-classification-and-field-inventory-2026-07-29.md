# Data classification and field inventory — 2026-07-29

**Status:** plan-only engineering draft. It inventories fields already present
in the synthetic browser or local Emulator code. It does **not** approve a
production field, lawful basis, retention period, processor, data location or
real-data flow. D-001～D-003 and D-011 remain the controlling privacy gates;
the expansion gates named below remain separate.

## 1. How to use this inventory

This document has three purposes:

1. make the current implementation visible before a production schema is
   proposed;
2. assign a conservative, provisional handling tier so engineering defaults
   fail closed; and
3. expose every blank that an authorised clinic/privacy owner must decide.

The tiers below are engineering safeguards, not statutory classifications.
When two tiers could apply, use the more restrictive one. An opaque identifier
is not anonymous when the system can link it back to a person.

| Tier | Meaning | Minimum engineering treatment before production |
| --- | --- | --- |
| `P0 Public` | Intentionally published clinic information | Integrity control, approved publication source and change review |
| `P1 Internal` | Non-public operational data not intended to identify a person | Authenticated access, encryption in transit/at rest and bounded logs |
| `P2 Linkable` | Pseudonymous or operational data that can be linked to a patient or staff member | Least privilege, access audit, no URL/analytics exposure, approved retention and export/delete handling |
| `P3 Restricted` | Direct identifier, appointment/health inference, free text, third-party data, clinical or financial data | MFA-protected purpose-based access, field minimisation, masking where appropriate, no browser persistence or external projection unless explicitly approved |
| `S Secret` | Credential, token, private key, password material or recovery/delegation secret | Secret manager only, no source/browser/log value, rotation, revocation and access logging |

## 2. Current browser-local synthetic inventory

Everything in this section is currently allowed only for synthetic test data.
The browser `localStorage` implementation is not a production storage design.
Its presence here is evidence of current code, not approval to copy the same
shape into Firestore or an API.

| Data group | Fields observed in the current preview | Provisional tier | Current location | Production decision still required |
| --- | --- | --- | --- | --- |
| Public clinic catalogue | clinic name, address, phone, hours, doctor/service educational copy | `P0` after publication approval | Static HTML/JS/assets | Authoritative content owner, review cadence and release approval |
| Patient record key | `patientId`, created/updated timestamps | `P2` | Browser state; last patient ID also has a separate localStorage key | Identifier generation, identity proofing, access scope, retention and merge/correction rules |
| Patient direct identity | name, phone, birth date | `P3` | Browser state | Necessity, required/optional status, Article 8 notice, lawful basis, access, retention and rights workflow |
| Government/travel identifier | national ID/new resident ID or passport number | `P3` | Browser state; masked in selected list views | Whether collection is necessary at all; verification, blind-index/encryption design, display access, retention and deletion exception |
| Patient self-cancel time | `appointments.patientCancelledAt` (UTC; C-07) | `P2` | API staff clinic list only | Operational timestamp for the front-desk reminder; never on the patient's own list, in logs or in the calendar |
| Patient self-reschedule time | `appointments.patientRescheduledAt` (UTC; CONTACT-TASKS-2026-12-17) | `P2` | API staff clinic list only | Set by the patient's own reschedule and removed by a staff reschedule; never on the patient's own list, in logs or in the calendar |
| Calendar reschedule history | `appointments.calendarRescheduledFrom` (UTC original start times, at most 20; CALENDAR-KEEP-EVENTS-2026-12-15) | `P2` | Server only; never in an API response | Every original time that may have a free "改期" event on the calendar (it only grows), so a permanent delete or an archive can take them down; carries no patient field |
| Return-lookup display | `maskedName` (one character hidden), `followUpDueAt` | `P3` | `POST /v1/return-lookup` response | Mask built on the server; full name, phone, birth date and codes are not returned |
| NHI-related facts | has-NHI-card intent; per-visit `nhiCardMissing` (can be recorded or removed after the visit is completed, NHI-CARD-CORRECTION-2026-12-27) | `P3` | Browser patient/appointment state | Necessity, purpose, notice, correction, role scope and retention |
| Clinic medical-record number | `medicalRecordNumber` | `P3` when linked to a patient | Browser patient state | Whether Phase 1 is allowed to store it, source of truth, role scope, correction and retention |
| Appointment linkage | appointment, patient and slot IDs; start time; booking kind; status; source follow-up ID | `P3` | Browser state | D-004/D-005 operating rules plus privacy purpose, role/read scope, retention and patient access |
| Service/request information | item IDs/labels, request tags, note tags | `P3` | Browser appointment state | Per-field necessity and whether a value implies health/medical information; D-004 and possibly D-014 |
| Free text | patient note, front-desk note, follow-up note | `P3` by default | Browser appointment/follow-up state | Prefer closed lists; otherwise purpose, prohibited-content rules, access, correction, retention and redaction/export behavior |
| Referral/source | source tags and optional referrer name | `P3` | Browser appointment state | Third-party notice/necessity, access, correction and retention; remove if it cannot be justified |
| Follow-up instruction | required/not required, due date/time, tags, certificate copies, recording actor/time | `P3` | Browser follow-up state | D-014 clinical boundary, decision source, correction history, role scope, retention and export |
| Schedule/availability | weekly hours, date exceptions, slot times | `P1`; `P2` once linked to a reservation | Browser state | D-004 capacity, occupancy, buffer and publication authority |
| Staff identity/role | actor ID, role and synthetic role-selection state | `P2` | Browser state | D-006 values are approved targets; real IdP mapping, lifecycle, session/revocation and access review remain unimplemented |
| Synthetic login password | `workspace.accounts[].password`; fixed demo passwords and plaintext passwords generated for added synthetic accounts | `S` even though values are synthetic | Browser `localStorage`; briefly present in the password input | Must not migrate: D-006 approves IdP-managed credentials and forbids recoverable passwords in application/Firestore documents. The approved 30-minute idle and 8-hour absolute values are **session expiry**, not a password-expiry policy; password lifetime/rotation remains unapproved |
| Synthetic delegation secret | `workspace.delegations[].authorizations[].secret`; plaintext value entered when an administrator adds a synthetic code | `S` even though values are synthetic | Browser `localStorage`; briefly present in add/delete password inputs | Must not migrate: D-006 approves salted memory-hard KDF storage, individual revocation, retry limiting, never re-display and audit without the secret. A fixed code lifetime/expiry/rotation policy is still proposed/pending; the browser has no expiry field |
| Audit history | actor/resource IDs, action, timestamps and selected before/after/reason metadata | `P2`; any free text would escalate to `P3` | Browser state; narrow Audit v2 contract in domain code | Append-only backend, read/export role, minimised state allowlist and approved retention/legal exception |
| Outbox/Calendar intent | job/appointment IDs, status, event key, retry/error metadata, trace IDs | `P2` | Browser state and local Emulator model | Worker service scope, error redaction, operational retention, D-009 and Stage 3 approval |
| Case assignment/workload | patient/appointment and manager IDs, effective dates, counts | `P3` | Browser state/domain plan | D-007 purpose, visibility, correction, retention and employee/patient notice |
| Payroll-derived records | manager/patient linkage, month, credit counts, adjustments/reasons | `P3` | Browser/domain plan only | D-008 and D-015; accounting purpose, amount scope, approvers, correction/lock, retention and export |
| Policy interaction | preview checkbox state; future policy version/display/acceptance evidence is not implemented | `P2` when linked to a person | Current preview only | D-003 immutable version, effective date, legal basis, evidence fields, accessibility/language and retention |

The preview must continue to reject real data. Synthetic fixtures should use
obviously fake values and must never be copied from clinic, patient, Calendar,
payroll, social-channel or NAS records.

## 3. Local Firestore/contract baseline

**Source refresh: 2026-10-28, base `a90d57f2f8d1bdcac27b2a13074c5fe095af3586`.**
The patient and business-delivery rows below cover the collection registries in
[`patient-directory.ts`](../../apps/api/src/patients/patient-directory.ts),
[`usage-events.ts`](../../apps/api/src/business-delivery/usage-events.ts),
[`business-delivery-export.repository.ts`](../../apps/api/src/firestore/business-delivery-export.repository.ts),
[`business-delivery-retention.repository.ts`](../../apps/api/src/firestore/business-delivery-retention.repository.ts)
and [`business-delivery-termination.repository.ts`](../../apps/api/src/firestore/business-delivery-termination.repository.ts),
plus the standalone `MILESTONE_ACKNOWLEDGEMENT_LOG` in
[`business-delivery.repository.ts`](../../apps/api/src/firestore/business-delivery.repository.ts).
These are source observations, not evidence of live documents, deployed TTL,
provider behaviour or an approved production schema. Internal-test execution
remains subject to the project, expiry and synthetic-data gates in
[AGENTS.md](../../AGENTS.md); public production and real-data use remain disabled.

The original six collection rows are the 2026-07-29 baseline, not re-verified
by this refresh. Sections 2 and 4 likewise remain dated snapshots. The added
rows summarise purpose and handling; current explicit write paths and unknown
boundaries are listed below. The per-field production approval worksheet in
section 5 is still required.

**Second source refresh: 2026-10-30, base `eced19a69b390ca01024462f8b84d0431564fd5c`
(E3-05).** It adds what ADR-0007 (identity review) and the two-year automatic
archive work (PRs #348–#352: automatic archive, identity review and relink,
calendar projection gate) put on the `patients`, `appointments`, `outbox_jobs`
and `bd_retention_log` rows below. The automatic archive entry
(`AutomaticPatientRetentionService.archiveIfExpired`) is source-only: it is not
registered in a module, controller or worker, and no scheduler, cloud resource or
credential exists for it. Nothing is deleted automatically: the archive keeps the
patient document, flags it and removes calendar events, and a manager restores
or relinks it. The ADR-0009 export collections were already covered by the
2026-10-28 refresh and are unchanged by it.

**Third source refresh: 2026-12-27, base `7966c378642bd3a684d7a6eedaa9170b9bc4338f`.**
It adds the Calendar sync, sign-in session, schedule, follow-up and platform
collections that had no row. Every collection in
[`collection-registry.json`](../../scripts/population-checks/collection-registry.json)
now needs a row here, and a test fails when one is missing. The rows come from
reading the source; no database was read.

| Collection/contract | Observed fields / purpose | Tier | Important boundary |
| --- | --- | --- | --- |
| `slots` | slot ID, kind, start time, optional reservation ID | `P1`/`P2` | Reservation ID makes the row linkable; D-004 still owns capacity and occupancy |
| `appointments` | appointment, patient and slot IDs; start time; booking kind; one item ID; status; timestamps | `P3` | Historical one-item baseline, not a current contract acceptance; D-004 reconciliation is separate |
| `appointments` (additional keys, 2026-10-30) | `patientNote` (patient free text, at most 120 characters, staff-visible list only); `patientArchived` (true while the owning patient is archived); `identityReviewRequired` (true when a new booking matched an archived patient; staff-only attention flag) | `P3` | Free text is `P3` and also the ADR-0002 calendar title note. The two flags are state markers: they carry no archive identity, and the private candidate patient IDs stay on the patient record, never on the appointment |
| `appointments` (additional keys, STAFF-NOTE-2026-11-28) | `noteTags` (at most 3 of `same_day`, `overseas`, `long_distance`) and `noteText` (staff free text, at most 120 characters): the counter's operational note on a booking, written with a staff booking, or by the notes update while the appointment is neither `cancelled` nor `no_show` (`front_desk`, `manager`, `system_admin`) | `P3` | Staff clinic list and the staff-note column of the business data export (`export_business_data`) only. Not in patient responses, Calendar, outbox, audit events or logs. It is removed with the appointment document |
| `appointments` (additional key, 2026-12-17) | `consultantId` (opaque roster id of the consultant, assigned after the booking is created and still selectable or changeable after arrival until the visit is completed (`CONSULTANT-AFTER-ARRIVAL-2026-12-26`); staff clinic list only) | `P3` | The name is never copied here. Not the case manager. Not in patient responses, Calendar, outbox, export or usage events; it is removed with the appointment document |
| `appointments` and `patient_follow_up_states` (additional key, 2026-12-17) | `contact` (`revision`, `reason`, `openedAt`, `openUntil`, `previousStartsAt`, `lastOutcome`, `lastOutcomeAt`, `nextCallOn`, `ownerConsultantId`, `sourceAppointmentId`, `sourceFollowUpId`, `settledAt`: codes, UTC times, a Taipei date, opaque ids and a version) | `P3` | CONTACT-TASKS-2026-12-17 "customers to call" state, one optional map on the existing document, no collection of its own. No name, phone or free text; staff clinic and contact list only. Not in patient responses, Calendar, outbox, export, usage events or logs; audit events carry codes, revision and the consultant id only. It is removed with the appointment or follow-up state document, so deleting the appointment or permanently deleting the patient leaves nothing behind |
| `appointments` (additional key, 2026-12-17) | `privacyNotice` (`version`, `channel`, `presentedAt`, optional `recordedBy.actorId` and `recordedBy.role`: the privacy notice version shown, when, through which channel, and for a staff create who recorded it) | `P3` | Written once in the reserve transaction, never rewritten. State only: no patient value. Not in any response, Calendar, outbox, export or usage event; the audit event carries only the version, as `policyVersion`; it lives and is removed with the appointment document. Appointments before this change have no such key and are not backfilled |
| `patients` (additional key, 2026-12-17) | `patientFlaggedAt` (UTC time a manager marked the person; absent when not marked) | `P3` | A staff reminder (`DEMO-REQUESTS-2026-12-14`), no reason or free text. Staff clinic list only, as `patientFlagged: true`. Not in patient responses, Calendar, outbox, export, usage events or logs, and no booking decision reads it. It is removed with the patient document and kept through archive and restore |
| `patient_follow_up_states` (additional keys, 2026-12-17) | `origin` (the code `pre_launch`) and `originAppointmentId` (the follow-up staff booked for a patient from before the system) | `P3` | `OWNER-ANSWERS-2026-12-17`: says there is no source visit, and which booking the contact list names when it falls through. No name, phone or free text; staff contact list only |
| `patients` (additional key, 2026-12-17) | `patientFlagReason` (one line of 1–40 characters a manager writes with the mark; absent on a mark made before reasons existed) | `P3` | `OWNER-ANSWERS-2026-12-17`: the screen tells the writer not to put illness, diagnosis or medication in it, but the field is free text a person wrote, so it is treated as personal data. Written and deleted with `patientFlaggedAt` in one transaction. Staff clinic list only, as `patientFlagReason`. Not in patient responses, audit events (the audit records only that a mark was set or cleared), Calendar, outbox, export, usage events or logs. It is removed with the patient document, kept through archive and restore, and carried with the mark when two records of one person are joined |
| `patients` (additional key, 2026-12-23) | `rejectedArchivedPatientIds` (at most 50 opaque patient ids: archived records staff said are another person; absent when there is none) | `P3` | `IDENTITY-REVIEW-EXITS-2026-12-23`: keeps the next booking from being flagged for the same archived record. Private references on the active patient record only, like `pendingArchivedPatientIds`. Not in any response, audit event, Calendar, outbox, export, usage event or log, and never on the appointment. It is removed with the patient document, its ids are removed when the record they name is permanently deleted (`RETENTION-DELETE-MERGED-2026-12-27`), and it is carried to the survivor when two records of one person are joined |
| `consultants` | `displayName` (staff name, at most 20 characters), `active`, timestamps; document keyed by a server-generated opaque id | `P2` | Staff roster maintained by manager/system_admin, at most 100 entries; no patient data, no account, email or phone. Entries are made inactive, not deleted. Permanent patient deletion does not touch it |
| `announcements` | one document `current`: `status` (draft or published), `title` (at most 40 characters), `body` (at most 200 characters), `revision`, `updatedAt`, `updatedByActorId` | `P0` once published, `P1` as a draft | The clinic's own public text shown above the booking page once published; a draft is staff-only. No patient data. Plain text, never parsed as HTML. Audit carries status, revision and length only |
| `patient_booking_guards` | active appointment ID, status, update time; document keyed by patient ID | `P2` | Concurrency guard only, not a patient profile or authentication record |
| `phone_booking_guards` (2026-12-17) | `pendingAppointmentIds` (opaque appointment ids a phone still has ahead) and `updatedAt`; document keyed by an unkeyed hash of the phone digits (`pbg1_`), a Taiwan mobile under its `09` form whichever way it was typed (documents from before 2026-12-28 may sit under another form; both are read) | `P2` | OR-22 concurrency guard (`OWNER-S1S4-2026-12-09` O6–O9). Holds no phone, name or patient id. The key is linkable, not anonymous: it stays inside the database and never enters a URL, log, error or response. An entry goes when its appointment is cancelled, attended, marked no-show, completed or deleted, or when its patient is permanently deleted; an empty document is deleted |
| `audit_events` | narrow Audit v2 envelope: actor/resource/trace IDs, action, time, result, reason code, policy version and allowlisted state | `P2` | No names, contacts, identifiers or notes; do not add generic payload/free-text fields |
| `outbox_jobs` | job/appointment/event/trace IDs, projection status, timing, attempts, error and lease metadata; for patient-retention jobs `retentionOperation` (`archive` or `restore`) and `retentionArchivedAt` (the archive episode) | `P2` | No patient profile; errors must stay generic/redacted. The retention keys only tell the worker whether a delayed job is still current; an `archive` job without `retentionArchivedAt` is refused |
| `idempotency_keys` | actor/scope/request hash, resource reference, recorded time | `P2` | Request hash is not a place to store a raw request or direct identifier |
| `patients` | `name`, `phoneDigits`, `birthMonthDay`, timestamps and retention state (`archivedAt`, `archivedByRef`, `restorableUntil`, legal hold); identity-review state: `identityReviewRequired`, `pendingArchivedPatientIds` (private references to archived candidates), `retiredIntoPatientId` (a retired provisional record points at its survivor and is permanently deleted with it); patient matching and approved contact/export support | `P3` | Current writes use birthday `--MM-DD`, never a year; storage is server-side and contacts stay out of usage/audit/log payloads. Calendar is only the ADR-0002 exception below |
| `patient_lookup_index` | legacy phone/full-birth-date hash lookup | `P2` | Registered as legacy; current directory neither reads nor writes it. No migration, backfill or inference from old hashes is authorised here |
| `patient_lookup_index_v2` | phone/month-day hash key, `patientIds` and update time; candidate matching | `P2` | A one-way lookup hash remains linkable, not anonymous; ambiguity must not select a patient arbitrarily |
| `return_sessions` | `patientId`, `createdAt`, `expiresAt`, `purgeAt`; short-lived return-booking lookup bridge | `P3` | Application expiry and declared C5 TTL source are not evidence of deployed Firestore TTL; no profile copy or new authentication authority |
| `patient_follow_up_states` | `required`, source appointment/follow-up IDs and active follow-up appointment ID | `P3` | Care/appointment inference; state is not permission to expose medical records or add clinical fields |
| `bd_usage_events` | schema/event ID, kind, runtime/maintenance class, occurrence time and optional `actorRef`; usage counting | `P2` | Staff reference is SHA-256 of UID, never raw UID, email, name, phone or birth value; hashing is not anonymisation |
| `bd_milestones` | first-use, capture-gap and owner-acknowledgement milestone records | `P2` | Usage/commercial-delivery evidence only; a marker is not proof that missing events were captured |
| `bd_milestone_acknowledgement_log` | schema/milestone/revision, evidence/actor references, acknowledgement, raw idempotency key, request hash and policy version | **Personal data, not anonymous — interim; P-level TBD** | Interim classification under the delegated decision recorded in PR #335; see the [engineering review draft](../legal/privacy-engineering-review-draft-2026-10-29.md). Append-only acknowledgement/replay purpose and existing API guards remain unchanged; no access beyond existing roles. Evidence-reference contents, P-level and field access still require section 5 approval. Retention TBD; no new automatic deletion |
| `bd_export_jobs` | export ID/range, row/byte/chunk counts, hash, creator reference, expiry/download/revocation state and policy version | `P3` | Describes a restricted export; metadata does not authorise a download or a production data flow |
| `bd_export_chunks` | `exportId`, `index`, CSV `content`, `purgeAt`; bounded export-file storage | `P3` | Content can include direct contact fields; it is not an opaque-ID-only collection. Download, revocation and retention controls remain separate |
| `bd_export_log` | export/action/actor references and time; export operation trail | `P2` | No CSV content or patient contact values in log entries |
| `staff_step_up_factors` | per-account authenticator: status, factor version, the secret sealed by Cloud KMS (bound to project, purpose, account and factor version), last accepted time step, enrolment and reset times | `S` | Server-only. The sealed secret is never logged or returned; created by enrollment, disabled by the owner-run reset script |
| `staff_step_up_pending` | an enrollment waiting for its first code: session, factor version, sealed secret, expiry | `S` | Server-only; deleted on confirmation; 10-minute expiry is checked on read, no TTL is required |
| `staff_step_up_permits` | one-time enrollment permit: SHA-256 of the permit, expiry, used time | `S` | Server-only; the permit itself is never stored |
| `staff_step_up_attempts` | per-account failure count, lock cycle, locked-until and last-failure times | `P2` | Server-only; no code or secret |
| `staff_step_up_audit` | enrollment, verification, failure, lock, early end, reset and permit events: opaque account id, event code, time, factor version, verification id | `P2` | Server-only, append-only; no code, secret, ciphertext, name or phone |
| `bd_retention_log` | action (archive, restore, legal hold, permanent deletion, `confirm_identity`), patient/actor references, time, request hash, result and optional reason code (`retention_expired` for the automatic archive, whose actor is the fixed system reference `system_retention_expiry`), and on `confirm_identity` an optional `nameReplaced: true` (only that the name was replaced: neither the old nor the new name is kept); patient-search actor/time and result count only on new rows | `P3` | Patient-linked retention/legal-hold/identity-confirmation evidence; no arbitrary free-text reason or new retention period is approved here. The automatic archive records no human actor |
| `bd_terminations` | state/version, notice and retention times, receipt/evidence references, cancellation time/actor/reason code, creator and policy version | `P3` | Contract-termination/return workflow; this inventory does not approve deletion, backup disposition or evidence retention |
| `bd_termination_log` | termination/action/actor references, time, request/idempotency hashes, version and result | `P3` | Replay/audit trail can retain receipt-linked state; keep it restricted and do not copy exported CSV into it |
| `bd_termination_export_receipts` | termination/export references, acknowledgement, hash and export-coverage facts | `P3` | Return-of-data evidence, not a copy of the export; receipt presence alone does not prove delivery or legal acceptance |
| `bd_termination_guards` | scope, last opened termination reference, time | `P3` | Makes two simultaneous notices conflict; never read as state and holds no person's data |
| Appointment command contracts | idempotency key, slot/service ID and booking kind; server supplies verified patient/actor context and timestamps | `P2`/`P3` | ADR-0005 keeps patient intake/verification separate; public production routes remain disabled |
| Calendar projection | appointment/event linkage and allowlisted title fields on the dedicated appointment calendar | `P3` when title includes identity or notes | Only the [ADR-0002 2026-09-29 amendment](../adr/0002-calendar-is-a-projection-not-the-lock.md#2026-09-29-修訂專用預約日曆的標題欄位) permits name, phone, birthday month/day, booking kind/service and patient booking note there. No other calendar, full birthday, government ID, medical record or credential; production still requires D-009 |
| `calendar_event_takeovers` (HANDMADE-TITLE-2026-12-14, OWNER-S1S4 O10-O12) | Keyed by appointment ID: candidate/source/event IDs, the event etags, state (`pending`, `taken_over`, `manual_required`, `released`), a reason code (closed set, includes `never_taken_over`), who linked and who acknowledged, and times | `P2` | Server only; the staff notice list serves appointment ID, reason code and time, plus the patient name and appointment time read from the appointment at answer time. Opaque IDs and etags only: no name, phone, birth value or event text. Kept until the worker has deleted or released the event, so it outlives a permanently deleted appointment |
| `calendar_event_takeover_events` | Keyed by a SHA-256 of source and event ID: appointment, candidate, source and event IDs and the claim time | `P2` | Server only; written with `create` in the booking transaction so one hand-made event is taken over once. No personal data |
| `calendar_invariant_runs` (CALENDAR-INVARIANTS-2026-12-17) | Keyed by the run start time: start and finish time, the range checked, an incomplete flag and its closed reason code, and per condition code the counts `checked`, `violations`, `inProgress` | `P1` | Written only by the worker's nightly read-only check; read by the worker's own health. Counts and fixed codes only: no booking, event, job, patient or person identifier, no name, phone, title or text. `purgeAt` is a Firestore TTL field (30 days) |
| `follow_ups` | One return-visit decision per appointment: appointment and patient IDs, `decision` (`required` or `not_required`), `dueAt`, `decidedAt` | `P3` | Care inference; no free text. Deleted with the appointment or the patient; an identity merge moves it to the surviving patient |
| `schedules` | One document `current`: published version and time, weekly hours, date exceptions, blocked times and closures (date, local times, closed reason code, optional adopted-Calendar block ID) | `P2` | The hours are the clinic's own operating data; the block ID links a closure to a Calendar entry. No patient or staff identifier. Replaced on each publish |
| `calendar_pilot_configuration` | One document `active`: source IDs, version, expiry, health, sync times, error code, inbound and outbound switches, worker lease, and the reconciliation cursor (Google event IDs, record IDs, page token) | `P2` | Shared by the C1 Calendar sync, not only the retired pilot. No name, contact or event title. No TTL |
| `calendar_pilot_sources` | Source name, enabled flag, state, sync times, error code and Google's incremental `syncToken` | `P1` | No Calendar ID and no credential. `syncToken` is a position marker that is useless without the service account; it never leaves the server |
| `calendar_pilot_preflights` | Result of checking a source before switching to it: source ID, version, readable and writable flags, event counts, completion and expiry times | `P1` | Counts and flags only. `expiresAt` is checked by the application; it is not a TTL |
| `calendar_pilot_mirrors` | Last seen state of each Google event: source and event IDs, etag, status, times, closed codes read from the title or its error codes, link to the local record | `P3` | The raw title, description and attendees are never stored, and neither is a name, phone, birth value or email. Restricted because the time and kind are linked to a booking. No TTL |
| `calendar_pilot_candidates` | Inbound Calendar changes for staff review: event, mirror, source and appointment IDs, kind, status, times before and after, the dates of an all-day event (`allDay`), closed codes, validation errors, suggested patient ID, reviewer ID and time | `P3` | Only `titlePrefill` (next row) holds a name, phone or birth month-day. The patient name staff see is added when the list is read, never stored. Kept after the decision; no TTL |
| `calendar_pilot_projections` | Adopted Calendar entry: kind, derived label, times, booking kind, service ID, busy reason | `P2` | The label is built from closed codes and a synthetic patient code. Deleted when a cancel or release is accepted |
| `calendar_pilot_availability_blocks` | Occupied time: kind, booking kind, times, derived label, source version | `P2` | The document ID links to the entry behind it. Deleted when that entry is cancelled or released |
| `calendar_pilot_appointments` | Synthetic pilot bookings: synthetic patient code, booking kind, service ID, times, status, version | `P3` | Synthetic codes `A01`–`A30` only; tiered like `appointments` because the shape is the same. A cancel keeps the document |
| `calendar_pilot_patient_guards` | Active record ID; document keyed by the synthetic patient code | `P2` | Concurrency guard only. Deleted on cancel |
| `calendar_pilot_patients` | `enabled`, `synthetic`; document keyed by the synthetic patient code | `P2` | A fixed synthetic list written by the seed script; no identity field |
| `calendar_pilot_idempotency` | Request fingerprint and the stored reply of a pilot or candidate command; document keyed by a hash of actor and key | `P2` | The raw key and request are not stored. A stored candidate reply leaves out `titlePrefill`, `allDay`, the patient name and the suggested patient ID. No TTL |
| `calendar_pilot_audit_events` | Action and time, with the actor ID and role, candidate, appointment and source IDs, switch states, lease and expiry metadata, a hash of the subject of a conflict (`subjectHash`), and the operator, reason and source commit of a maintenance script | `P2` | No name, contact or title. The scripts only check that `operator` and `reason` are not empty, so whoever runs them must give an opaque ID and a reason without personal data. No TTL |
| `calendar_pilot_outbox` | Calendar source and write jobs: kind, status, attempts, lease, times, error code, source, mirror and record IDs, expected etag, requeue actor and time | `P2` | IDs and codes only. Kept after completion |
| `activation_copy_pages` | Subcollection of a `calendar_pilot_outbox` source-switch job: source IDs, generation, source bindings, page number and the record IDs copied | `P2` | Resume receipts; deleted by the clean-up step of the same job |
| `calendar_pilot_lease_recovery` | One document `active`: time of the last automatic lease unlock | `P1` | A time only, overwritten in place |
| `calendar_pilot_sessions` | Staff sign-in session: account ID, role, CSRF hash, created, last-seen, expiry and revoked times, usage class, step-up state; document keyed by the SHA-256 of the cookie | `S` | Server only. The cookie, CSRF token, ID token and email are never stored. The application checks expiry and revocation; no TTL |
| `calendar_watch_channels` | Google push-channel IDs, Calendar ID, expiry and the channel `token` | `S` | Not in use: nothing in the running services writes it. Wiring it up needs its own decision |
| `platform_controls` | One document `maintenance`: whether the clinic's writes are paused (`underMaintenance`) and until when that holds (`expiresAtUtc`) | `P1` | Set by the operator; the API and the worker only read it. A missing, expired or unreadable document keeps writes closed |
| `rate_limit_state` | Attempt count, window start, lock end, update time and `purgeAt`; document keyed by a SHA-256 of the limit key | `P2` | The key can come from an account, a network address, or a hash of a phone number (with the birth month and day for a lookup), so the hash stays linkable to a person. No raw key in new documents. `purgeAt` is meant for a TTL policy, which is not declared |
| `authorization_denial_events` | Refused access: actor ID and type, action, resource type and ID, outcome, reason category, correlation ID, environment, time | `P2` | Written once, never read by the application. No name, contact or request body |
| `calendar_pilot_candidates.titlePrefill` | Service, booking kind, name, phone digits and birth month-day read back from a hand-made event's standard-format title | `P3` | Staff candidate list for Calendar-review roles only; a pre-fill for the approval form. The booking never trusts it: the server uses what staff send at approval. Removed in the same write that closes the candidate (accepted, rejected or superseded by a newer revision); a candidate that stays open as a conflict keeps it. An open candidate has no expiry of its own (no TTL, no scheduled clean-up; one manual script closes candidates left from an earlier source and removes the field), so the field stays as long as it stays open, or until the patient it names (same phone, birthday and name) is archived or permanently deleted: the same transaction then removes it, and the suggested patient ID with it, and the card stays (2026-12-28). Two exceptions: an archive leaves it in place while the patient is under a legal hold, and the permanent deletion that follows once the hold is lifted removes it; and while the same person is still a patient under another record, also one a joined record went into, the card only loses the suggestion. A card that suggests the patient under another name only loses the suggestion |

### Current explicit write paths and variants

Paths below are source keys, not example record values or an assertion that
every key is present on every document. Dotted paths and `[]` describe nested
objects/arrays; `$milestone` means an existing `BusinessMilestoneId` key. The
collection row above supplies purpose and proposed handling, not production
approval. Source-local interfaces are not runtime validation or proof that
historical documents contain no other fields.

- `patients` — `FirestorePatientDirectory.planIntakeWithin` writes `patientId`, `name`, `phoneDigits`, `birthMonthDay`, `createdAt` and `updatedAt`. `FirestoreBusinessRetentionRepository.archive`, `restore` and `setLegalHold` additionally write or remove `archivedAt`, `archivedByRef`, `restorableUntil`, `legalHold`, `legalHoldReasonCode`, `legalHoldUpdatedAt` and `legalHoldUpdatedByRef`. The automatic archive (`archiveExpiredPatient`) writes the same archive keys with the system actor reference and reason code `retention_expired`, only when the latest appointment is at least two years old and there is no legal hold. `FirestorePatientDirectory` adds `identityReviewRequired` and `pendingArchivedPatientIds` when a new intake matches an archived record (it never revives or copies the archived record), and `confirmArchivedIdentity` restores the archived record, writes `retiredIntoPatientId` on the provisional record and removes `identityReviewRequired` and `pendingArchivedPatientIds`. Permanent deletion removes the whole document, in the same transaction also the records retired into it, and takes the deleted ids out of other records' `pendingArchivedPatientIds` and `rejectedArchivedPatientIds` (`RETENTION-DELETE-MERGED-2026-12-27`). Partial updates preserve unmentioned fields, so any additional historical keys are **UNKNOWN**, not silently inventoried or authorised.
- `appointments` (2026-11-29 addition) — `itemIds` (2 to 5 opaque service ids, written only when several items were chosen; the primary `itemId` is unchanged). It is a display list for the staff list and CSV export, not a Calendar field.
- `appointments` (2026-12-17 addition) — `consultantId`, written or removed by `FirestoreBookingRepository.assignConsultant` while the appointment is `confirmed` or `arrived`, and by `reserve` when staff name a consultant in the create form.
- `appointments` (2026-12-17 addition) — `privacyNotice`, written by `FirestoreBookingRepository.reserve` from the server-built `ReserveOptions.privacyNotice`; no other writer.
- `appointments` and `patient_follow_up_states` (2026-12-17 addition) — `contact`, written by `reschedule` and `transition` in the same transaction as a clinic reschedule or cancel (opens it) or a patient's own change, an arrival or a completion (ends it), and by `FirestoreContactRepository.recordOutcome` and `assignOwner`. `appointments.patientRescheduledAt` is written by `reschedule`. A follow-up state's `contact` is bound to the round by `sourceAppointmentId` and `sourceFollowUpId`; a re-registered round does not rewrite it, and a record of another round is ignored on read.
- `patients` (2026-12-17 addition) — `patientFlaggedAt`, written or removed by `FirestoreBookingRepository.setPatientFlag`. `confirmArchivedIdentity` copies it to the surviving record when only the provisional one carries it, so joining two records of one person does not drop the mark.
- `patient_follow_up_states` (2026-12-17 addition) — `origin` and `originAppointmentId`, written by `reserve` when staff register a patient from before the system, and moved to the newest booking when the same round is booked again; read by `FirestoreContactRepository`. They stay when that booking is cancelled or missed; completing the visit, or a round the doctor records, removes both, and deleting that booking moves `originAppointmentId` to the newest other follow-up on record, or deletes the whole state when there is none.
- `patients` (2026-12-17 addition) — `patientFlagReason`, written and removed with `patientFlaggedAt` by the same transaction; `confirmArchivedIdentity` copies it from the record whose mark time it keeps.
- `patients` (2026-12-23 addition) — `rejectedArchivedPatientIds`, written by `FirestoreBookingRepository.resolveIdentityReview`, which in the same transaction removes `identityReviewRequired` and `pendingArchivedPatientIds` and drops ids whose record no longer exists; `confirmArchivedIdentity` moves the union of both records' lists to the survivor. `planIntakeWithin` reads it. Permanent deletion removes deleted ids from it.
- `phone_booking_guards` (2026-12-17 addition) — `planPhoneOccupancyWithin` writes `pendingAppointmentIds` and `updatedAt` for `FirestoreBookingRepository.reserve`, for a past appointment moved by `reschedule`, and for `correctNoShow` while the appointment is still ahead. `planPhoneReleaseWithin` removes entries for `transition`, `deleteAppointment` and `FirestoreBusinessRetentionRepository.permanentlyDelete`. A phone can be shared, so permanent deletion removes only that patient's entries and does not report the guard as one of its `layers`.
- `patients` (2026-12-17 addition) — `confirmArchivedIdentity` fills `phoneDigits` and `birthMonthDay` on the surviving record when it has none, so the appointments it takes over stay findable by phone.
- `announcements` — `FirestoreAnnouncementRepository.save` replaces the single `current` document with `schemaVersion`, `status`, `title`, `body`, `revision`, `updatedAt`, `updatedByActorId`. Reads validate this shape; an unreadable record reads as no announcement.
- `consultants` — `FirestoreConsultantRepository.create` writes `schemaVersion`, `displayName`, `active`, `createdAt`, `updatedAt`; `update` changes `displayName` and/or `active` and `updatedAt`. Reads validate this shape and skip an unreadable entry.
- `appointments` (2026-10-30 additions) — archive writes `patientArchived: true` on every appointment of the patient and restore removes it; the booking writer sets `identityReviewRequired: true` on a booking that matched an archived patient, identity confirmation removes it and re-points `patientId`, and `resolveIdentityReview` (2026-12-23) removes it; `patientNote` is written by the appointment command. The base appointment keys are the historical baseline above.
- `outbox_jobs` (2026-10-30 additions) — archive and restore write `retentionOperation` (`archive` or `restore`) and, for archive, `retentionArchivedAt` through `planRetentionCalendarProjections`. The worker (`decideRetentionProjection`) re-reads the patient and decides `proceed`, `remove` or `skip`; it does not copy patient fields into the job.
- `patient_lookup_index` — only the legacy registry entry is observed in the directory; it has no current directory read/write path. Stored field names, types and historical contents are **UNKNOWN**. Do not infer them from the legacy hash comment or authorise a migration.
- `patient_lookup_index_v2` — directory candidate binding reads `patientIds` and writes `patientIds`, `createdAt`, `updatedAt`. Existing index data is spread into writes, so other historical keys remain **UNKNOWN**. The lookup hash is the document key, not a copied phone or birthday field.
- `return_sessions` — directory `lookupReturn` writes `patientId`, `createdAt`, `expiresAt` (ISO string, the only field that decides use) and `purgeAt` (Firestore Timestamp, `expiresAt` + 24 hours, the field targeted by the C5 Terraform TTL declaration); application lookup checks `expiresAt`. This is not evidence of a deployed TTL policy or authority for a new session flow.
- `patient_follow_up_states` — directory reads and booking repository writers cover `required`, `activeFollowUpAppointmentId`, `sourceAppointmentId`, `sourceFollowUpId` and `updatedAt`. `reserve`, `recordFollowUp` and `releaseActiveFollowUp` merge/update these keys and can delete the active pointer. Existing extra keys remain **UNKNOWN**; this does not refresh the historical booking collection rows.
- `bd_usage_events` — `bookingCreatedUsageEvent` / `staffLoginUsageEvent` produce `schemaVersion`, `eventId`, `kind`, `eventClass`, `occurredAt` and staff-login-only `actorRef`. Runtime/maintenance are values of `eventClass`, not separate fields.
- `bd_milestones` — first-use marker: `schemaVersion`, `occurredAt`, `eventId`; capture-gap marker: `schemaVersion`, `month`, `firstObservedAt`, `reason`; acknowledgement record: `schemaVersion`, `revision`, `$milestone.evidenceRef`, optional `$milestone.launchDate`, `$milestone.acknowledgedAt`, `$milestone.actorRef`, `$milestone.idempotencyKey`, `$milestone.requestHash`, `$milestone.policyVersion`, and optional `launch_corrections[]` (`launchDate`, `previousLaunchDate`, `reasonCode`, `correctedAt`, `actorRef`, `idempotencyKey`, `requestHash`, `policyVersion`; the reason is one of three fixed codes, never free text). `FirestoreBusinessDeliveryRepository.acknowledge` spreads the prior acknowledgement record, so untyped historical keys remain **UNKNOWN**.
- `bd_milestone_acknowledgement_log` — the same `acknowledge` writer adds `schemaVersion`, `milestoneId`, `revision` and the acknowledgement entry's `evidenceRef`, optional `launchDate`, `acknowledgedAt`, `actorRef`, `idempotencyKey`, `requestHash`, `policyVersion`. `correctLaunchDate` adds `schemaVersion`, `milestoneId`, `action`, `revision` and the correction entry's `launchDate`, `previousLaunchDate`, `reasonCode`, `correctedAt`, `actorRef`, `idempotencyKey`, `requestHash`, `policyVersion`. The standalone collection export must be checked alongside object registries; a mention only in prose is not an inventory row.
- `bd_export_jobs` — `StoredExportJob` and `create` / `download` / `revoke` cover `schemaVersion`, `exportId`, `format`, `from`, `to`, `rowCount`, `byteLength`, `sha256`, `chunkCount`, `createdAt`, `createdByRef`, `downloadExpiresAt`, `maxDownloads`, `downloadCount`, `purgeAt`, `revokedAt`, `idempotencyKey`, `requestHash`, optional `revokeIdempotencyKey`, `policyVersion`. `purgeAt` is a Firestore `Timestamp`; returned `status` is computed, not a field in the create literal.
- `bd_export_chunks` — export creation writes `exportId`, `index`, `content`, `purgeAt`; the literal has no `schemaVersion`. `content` is CSV text, not a nested record with only opaque identifiers. It is removed on revocation; a source delete/TTL field is not deployment or deletion evidence.
- `bd_export_log` — `appendLog` writes `schemaVersion`, `exportId`, `action`, `actorRef`, `at`, without copying CSV content.
- `bd_retention_log` — `writeLog` writes `schemaVersion`, `action`, `patientId`, `actorRef`, `at`, `requestHash`, `result`, optional `reasonCode`. Result variants: archive has `patientId`, `state`, `restorableUntil`; restore has `patientId`, `state`; `confirm_identity` has `patientId`, `provisionalPatientId`, `state` (its log entry carries a non-expiry `reasonCode`, and `nameReplaced: true` when the name the patient gave this time differs from the stored one; it says only that, and holds neither name); legal hold has `patientId`, `legalHold`; permanent deletion has `patientId`, `state`, `layers`. The last variant's layer-count keys are `patients`, `appointments`, `patient_booking_guards`, `patient_follow_up_states`, `return_sessions`, `follow_ups`, `patient_lookup_index_v2`; these are counts in the log, not copies or a refreshed inventory of those collections. Patient search uses a separate non-idempotent audit entry with `schemaVersion`, `action=patient_search`, empty `patientId`, `actorRef`, `at`, `result.count` only. Do not retain query text, length or a deterministic hash; historical patient-search records may contain the legacy `requestHash` / `queryLength` and remain restricted personal data pending separately authorized disposition.
- `bd_terminations` — `StoredTermination` covers `schemaVersion`, `terminationId`, `state`, `noticeDate`, `noticeStartedAt`, `noticeDueAt`, `noticeExceptionReference`, `returnManifestReference`, `recipientConfirmationReference`, `returnCompletedAt`, `controlledRetentionUntil`, `receipts`, `version`, `createdAt`, `createdByRef`, `updatedAt`, `closeReviewRequestedAt`, `policyVersion`, `scope`, and, only once cancelled, `cancellation.cancelledAt`, `.cancelledByRef`, `.reasonCode` (one of three fixed codes, no free text). Receipt variants use `receipts[].receiptKind`, `.actorRef`, `.acknowledgedAt`, and variant/legacy-dependent `.exportId`, `.evidenceRef`, `.sha256`, `.from`, `.to`, `.rowCount`, `.byteLength`. A case can hold several `data_return` receipts; the top-level return references and times are those of the last one. `returnCoverage` in the single-case response is computed on read and never stored.
- `bd_termination_log` — `writeOperationLog` stores `schemaVersion`, `terminationId`, `action`, `actorRef`, `at`, `idempotencyKeyHash`, `version`, `requestHash`, `result`. `result` is the `view` response: `terminationId`, `state`, `noticeDate`, `noticeStartedAt`, `noticeDueAt`, `controlledRetentionUntil`, `version`, `receipts` (the variants above), `closeReadiness.ready`, `closeReadiness.missingSteps`, optional `cancellation` (time and reason code, without the actor), optional `replayed`; it is not a raw termination-document copy.
- `bd_termination_export_receipts` — the data-return acknowledgement writes `schemaVersion`, `exportId`, `terminationId`, `actorRef`, `acknowledgedAt`, `sha256`, `from`, `to`, `rowCount`, `byteLength`. Older embedded receipt variants can omit coverage; that does not establish delivery or legal acceptance.
- `bd_termination_guards` — opening a notice writes `schemaVersion`, `scope`, `terminationId`, `updatedAt` to one document per scope.

The writer observations above also use
[`booking.repository.ts`](../../apps/api/src/firestore/booking.repository.ts)
only for the shared follow-up-state path, and the existing usage-marker writers
in [`calendar-pilot-session.ts`](../../apps/api/src/auth/calendar-pilot-session.ts).
No provider, document contents, migration or restore was inspected.
Free-form evidence references and
passthrough historical fields require owner review; their contents must not be
assumed harmless. The new acknowledgement-log row deliberately leaves its
classification, field access and retention unapproved instead of guessing.

These refreshes add no field, collection, permission, retention duration or legal
basis; they only record what the source already writes. They do not re-verify all
UI/API fields, historical data, deployed access controls or data-subject-rights
workflows. The 2026-10-30 refresh closes the E3-05 gap named above (fields and
collections added by ADR-0007, ADR-0009 and the two-year archive work) and does
not by itself close the privacy packet.

## 4. Secrets and authentication material

| Material | Tier | Required handling | Current status |
| --- | --- | --- | --- |
| Google service-account private key and OAuth access token | `S` | Secret manager injection, official token endpoint, workload-only access, rotation and no logging | Client code exists; 2026-07-23 test-only authority permits an owner-run dedicated test-calendar smoke, but it has not run; no repository credential and no D-009-approved production connection |
| Identity provider credentials/session tokens | `S` | Provider/secret manager only, secure cookie/session design, revocation and access logging | D-006 target approved; implementation and deployment not authorised |
| Local-account password verifier and TOTP seed | `S` | Approved IdP only; no recoverable password in application/Firestore, protected verifier/seed handling, recovery/rebind approval and no application-log value | D-006 approves local TOTP plus 30-minute idle／8-hour absolute **session expiry**; password policy/credential lifetime, recovery implementation and evidence remain pending C0 review |
| Delegation authorisation code | `S` | Salted memory-hard KDF, individual revoke, retry limiting, never re-display, secret-free audit; any fixed expiry/rotation requires separate approved parameters | The handling principles are D-006 approved. Exact limit/backoff/unlock and any fixed code lifetime/expiry/rotation are proposed/pending; no production store or route exists. Superseded by `OWNER-ANSWERS-2026-12-17`; the server code was removed on 2026-12-27 |
| Break-glass credential | `S` | Separate approved design, dual control, time-bound activation and post-use review | **NOT PROVISIONED**; remain fail closed |

Expiry terms must not be conflated: D-006 approved 30 minutes idle and 8 hours
absolute for a staff **session** (since 2026-10-03: absolute 12 h, no idle timeout, per `STAFF-SESSION-12H-2026-10-03`, itself superseded on 2026-11-09 by an absolute 7-day session, no idle timeout, per the decision register entry "員工 session 時效"; 10-minute reauth for sensitive operations unchanged; original text kept as history). It did not approve password expiry or a fixed
delegation-code lifetime. Those credential/code parameters remain proposed
until named technical/security review; individual delegation-code revocation is
already approved.

## 5. Field approval worksheet

Before any production schema or migration, the authorised owners must complete
one row per field. Group approval is insufficient for direct identifiers,
free text, third-party data, appointment/health inference or Expansion S.

| Field/path | Exact purpose | Required or optional | Legal basis and notice category | Read/write roles and purpose | Retention trigger/period | Correction, export, deletion/anonymisation and backup exception | Processor/location | Decision/evidence |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `intake.name`（`PatientIntakeSchema`） | 辨識病患、櫃台核對與預約聯絡 | 必填（新病患） | 待法律確認 | 依 `packages/domain/src/roles.ts` 與 API 授權檢查，不在此逐欄改寫 | 預約資料看診後保存 2 年，滿 2 年封存、不自動刪除（decision register D-002、2026-10-30 條） | 當事人請求更正／刪除須處理（register D-002）；備份與刪除語意依 `BACKUP-B-2026-11-15` | Firestore（`asia-east1`，D-010）；日曆標題欄位僅限 ADR-0002 修訂所列 | `pending`（逐欄核准未完成；register D-001／D-002／D-003） |
| `intake.phone` | 聯絡預約與病患比對鍵（只存數字） | 必填（新病患） | 待法律確認 | 依 `packages/domain/src/roles.ts` 與 API 授權檢查，不在此逐欄改寫 | 預約資料看診後保存 2 年，滿 2 年封存、不自動刪除（decision register D-002、2026-10-30 條） | 當事人請求更正／刪除須處理（register D-002）；備份與刪除語意依 `BACKUP-B-2026-11-15` | Firestore（`asia-east1`，D-010）；日曆標題欄位僅限 ADR-0002 修訂所列 | `pending`（逐欄核准未完成；register D-001／D-002／D-003） |
| `intake.birthDate`（只有月日，`--MM-DD`，無年份） | 同名同電話時的身分比對 | 必填（新病患） | 待法律確認 | 依 `packages/domain/src/roles.ts` 與 API 授權檢查，不在此逐欄改寫 | 預約資料看診後保存 2 年，滿 2 年封存、不自動刪除（decision register D-002、2026-10-30 條） | 當事人請求更正／刪除須處理（register D-002）；備份與刪除語意依 `BACKUP-B-2026-11-15` | Firestore（`asia-east1`，D-010）；日曆標題欄位僅限 ADR-0002 修訂所列 | `pending`（逐欄核准未完成；register D-001／D-002／D-003） |
| `intake.nationality`（`domestic`／`foreign`） | 本國／外國分類（用途待負責人確認） | 必填（新病患） | 待法律確認 | 依 `packages/domain/src/roles.ts` 與 API 授權檢查，不在此逐欄改寫 | 預約資料看診後保存 2 年，滿 2 年封存、不自動刪除（decision register D-002、2026-10-30 條） | 當事人請求更正／刪除須處理（register D-002）；備份與刪除語意依 `BACKUP-B-2026-11-15` | Firestore（`asia-east1`，D-010）；日曆標題欄位僅限 ADR-0002 修訂所列 | `pending`（逐欄核准未完成；register D-001／D-002／D-003） |
| `intake.privacyConsent`（只能為 `true`）及「已閱讀告知」版本與時間 | 留存已告知紀錄 | 必填 | 待法律確認 | 依 `packages/domain/src/roles.ts` 與 API 授權檢查，不在此逐欄改寫 | 舊告知版本與同意紀錄保存 2 年（register 2026-08-16 答案、privacy v1.0 第 4 節） | 當事人請求更正／刪除須處理（register D-002）；備份與刪除語意依 `BACKUP-B-2026-11-15` | Firestore（`asia-east1`，D-010）；日曆標題欄位僅限 ADR-0002 修訂所列 | `pending`（逐欄核准未完成；register D-001／D-002／D-003） |
| `slotId`、`serviceId`、`serviceIds`（至多 5）、`bookingKind` | 指定時段與療程、初診／回診 | 必填（`serviceIds` 選填） | 待法律確認 | 依 `packages/domain/src/roles.ts` 與 API 授權檢查，不在此逐欄改寫 | 預約資料看診後保存 2 年，滿 2 年封存、不自動刪除（decision register D-002、2026-10-30 條） | 當事人請求更正／刪除須處理（register D-002）；備份與刪除語意依 `BACKUP-B-2026-11-15` | Firestore（`asia-east1`，D-010）；日曆標題欄位僅限 ADR-0002 修訂所列 | `pending`（逐欄核准未完成；register D-001／D-002／D-003） |
| `patientNote`（至多 120 字，病患自填） | 病患自述的預約備註；依 `PHASE1-DECISIONS` 決定會寫入日曆標題 | 選填 | 待法律確認 | 依 `packages/domain/src/roles.ts` 與 API 授權檢查，不在此逐欄改寫 | 預約資料看診後保存 2 年，滿 2 年封存、不自動刪除（decision register D-002、2026-10-30 條） | 當事人請求更正／刪除須處理（register D-002）；備份與刪除語意依 `BACKUP-B-2026-11-15` | Firestore（`asia-east1`，D-010）；日曆標題欄位僅限 ADR-0002 修訂所列 | `pending`（逐欄核准未完成；register D-001／D-002／D-003） |
| `appointments` 狀態與時間戳（`status`、建立／更新時間） | 預約流程與稽核 | 系統產生 | 待法律確認 | 依 `packages/domain/src/roles.ts` 與 API 授權檢查，不在此逐欄改寫 | 預約資料看診後保存 2 年，滿 2 年封存、不自動刪除（decision register D-002、2026-10-30 條） | 當事人請求更正／刪除須處理（register D-002）；備份與刪除語意依 `BACKUP-B-2026-11-15` | Firestore（`asia-east1`，D-010）；日曆標題欄位僅限 ADR-0002 修訂所列 | `pending`（逐欄核准未完成；register D-001／D-002／D-003） |
| `appointments.noteTags`（至多 3 個固定標籤）與 `appointments.noteText`（櫃台備註，自由文字，至多 120 字） | 櫃台記下這筆預約要注意的營運事項（`STAFF-NOTE-2026-11-28`） | 選填 | 待法律確認 | 寫：`front_desk`、`manager`、`system_admin`；讀：診所清單上的員工，業務資料匯出（`export_business_data`）另含備註欄；客人端、稽核、日曆、日誌都沒有 | 隨預約文件保存與刪除；保存期限同預約資料 | 當事人請求更正／刪除須處理（register D-002）；備份與刪除語意依 `BACKUP-B-2026-11-15` | Firestore（`asia-east1`，D-010）；不進日曆 | `pending`（逐欄核准未完成；register D-001／D-002／D-003） |
| `patients.patientFlaggedAt`（主管標記的時間） | 櫃台處理該病人的預約時看到提醒（`DEMO-REQUESTS-2026-12-14`）；不影響能不能預約，不存原因 | 選填 | 待法律確認 | 依 `packages/domain/src/roles.ts` 與 API 授權檢查，不在此逐欄改寫 | 隨病人紀錄保存，永久刪除時一併刪除；封存後復原仍保留 | 當事人請求更正／刪除須處理（register D-002）；備份與刪除語意依 `BACKUP-B-2026-11-15` | Firestore（`asia-east1`，D-010）；不進日曆 | `pending`（逐欄核准未完成；register D-001／D-002／D-003） |
| `patients.patientFlagReason`（標記時主管寫的一句原因，1–40 字；舊的標記沒有） | 讓櫃台知道為什麼要多留意這位客人（`OWNER-ANSWERS-2026-12-17`）；畫面提示不要寫病情、診斷、用藥；不影響能不能預約 | 選填 | 待法律確認 | 看得到標記的員工（能讀診所清單者）看得到；客人端、稽核、日曆、匯出、日誌都沒有 | 與 `patientFlaggedAt` 同進同出；解除時一併刪除，永久刪除病人時隨病人文件刪除；封存後復原仍保留 | 當事人請求更正／刪除須處理（register D-002） | Firestore（`asia-east1`，D-010）；不進日曆 | `pending`（逐欄核准未完成；register D-001／D-002／D-003） |
| `patients.rejectedArchivedPatientIds`（員工確認過不是同一人的封存資料編號，至多 50 個；不含姓名電話） | 下次預約不再因為同一份封存資料標「待櫃台確認」（`IDENTITY-REVIEW-EXITS-2026-12-23`） | 系統產生 | 待法律確認 | 寫：`front_desk`、`manager`、`system_admin` 按「不是同一人」時；不提供給任何人看，任何回應、稽核、日曆、匯出、日誌都沒有 | 隨病人紀錄保存，永久刪除時一併刪除，所指的紀錄被永久刪除時移除該編號；封存後復原仍保留 | 當事人請求更正／刪除須處理（register D-002）；備份與刪除語意依 `BACKUP-B-2026-11-15` | Firestore（`asia-east1`，D-010）；不進日曆 | `pending`（逐欄核准未完成；register D-001／D-002／D-003） |
| `appointments.contact` 與 `patient_follow_up_states.contact`（聯絡狀態：代碼、時間、諮詢師編號、版本；不含姓名電話、不收自由文字） | 櫃台記得要打電話給改期、取消的客人、需要回診沒約的人（`CONTACT-TASKS-2026-12-17`） | 選填 | 待法律確認 | 依 `packages/domain/src/roles.ts` 與 API 授權檢查，不在此逐欄改寫 | 隨預約或回診狀態文件保存；刪除預約、永久刪除病人時一併刪除；改期取消的聯絡到客人原本時間或新時間（較晚者）自動結束 | 當事人請求更正／刪除須處理（register D-002）；備份與刪除語意依 `BACKUP-B-2026-11-15` | Firestore（`asia-east1`，D-010）；不進日曆 | `pending`（逐欄核准未完成；register D-001／D-002／D-003） |
| `consultants.displayName`（至多 20 字，主管建立） | 櫃台在看診完成前指派諮詢師時辨識人員（`DEMO-FOLLOWUP-2026-12-15`、`CONSULTANT-AFTER-ARRIVAL-2026-12-26`） | 選填 | 待法律確認 | 依 `packages/domain/src/roles.ts` 與 API 授權檢查，不在此逐欄改寫 | 待確認（停用後保留，未定期限） | 當事人請求更正／刪除須處理（register D-002）；備份與刪除語意依 `BACKUP-B-2026-11-15` | Firestore（`asia-east1`，D-010）；不進日曆 | `pending`（逐欄核准未完成；register D-001／D-002／D-003） |
| `audit_events`（actor／resource／trace ID、action、結果、原因碼，不含個資） | 安全稽核與權利請求稽核 | 系統產生 | 待法律確認 | 依 `packages/domain/src/roles.ts` 與 API 授權檢查，不在此逐欄改寫 | 稽核／安全紀錄 3 年（register「永久刪除後的稽核紀錄」） | 當事人請求更正／刪除須處理（register D-002）；備份與刪除語意依 `BACKUP-B-2026-11-15` | Firestore（`asia-east1`，D-010）；日曆標題欄位僅限 ADR-0002 修訂所列 | `pending`（逐欄核准未完成；register D-001／D-002／D-003） |

上表依 `packages/contracts/src/appointments.ts`（`PatientIntakeSchema`、`CreateAppointmentRequestSchema`）與第 3 節的 collection 清單填寫，2026-12-07 建立；全部欄位僅為合成資料的設計紀錄，不含任何真實值。「法律依據」欄在負責人與法律確認前一律為「待法律確認」，不得視為已核准。

For every approved field, record the schema version and map it to:

- its collection/API path and source of truth;
- input validation and maximum length/cardinality;
- server-side read/write authorisation;
- masking or reveal workflow;
- audit event (without copying the sensitive value);
- log, metric, trace, URL, export, Calendar and backup behavior; and
- migration, rollback and deletion behavior.

## 6. Explicit exclusions and no-copy zones

Until a separate decision approves them:

- do not collect symptoms, diagnosis, medical history, prescriptions, images,
  payment-card data, social-message bodies or NAS document contents;
- do not put patient identity, service/medical detail or notes in Calendar,
  analytics, metrics, traces, URLs, document IDs, error messages or audit
  free text;
- do not treat masking, hashing or an opaque ID as anonymisation;
- do not copy the browser-local synthetic shape wholesale into a backend; and
- do not infer that D-006 identity approval authorises a patient/clinical field.

Expansion S surgery/anesthesia/clinical-timeline fields require D-014.
Payment/refund/settlement amounts and accounting fields require D-015.
Calendar inbound matching/review/conflict/delete fields require D-016 as well
as D-009. Case assignment and payroll remain behind D-007/D-008.

## 7. Exit criteria for a production-ready inventory

This draft may be called “proposal ready”; it must not be called approved or
implemented until all of the following have evidence:

1. D-001～D-003 approve controller/contact, field purpose/basis, notice,
   retention/deletion/backup exceptions and vendor/location records.
2. D-004/D-005 resolve the service, capacity, cancellation and no-show fields;
   D-011 approves the publication/launch scope.
3. Every applicable expansion/integration decision is approved separately.
4. API contracts, persistence schema, field-level authorisation, masking,
   log/telemetry allowlists and migrations match the approved inventory.
5. Retention/deletion/anonymisation/export and verified data-subject-request
   workflows have negative tests and operational evidence.
6. Privacy, security and technical owners sign the versioned inventory, and
   later schema changes cannot bypass that review.

Related authority:

- [Taiwan privacy legal baseline](taiwan-privacy-legal-baseline.md)
- [Privacy approval packet](../legal/phase-1-privacy-approval-packet.md)
- [Production target architecture](../architecture/production-target-architecture-2026-07-23.md)
- [ADR-0005 — patient intake and appointment commands are separate](../adr/0005-patient-intake-and-appointment-command-are-separate.md)
