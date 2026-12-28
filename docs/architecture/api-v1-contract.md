# API v1 Contract Baseline

Status: Stage 0 baseline completed; current delivery stage is Stage 1. This
file is the human navigation layer for the executable schemas in
`packages/contracts`. Public production booking endpoints are **not**
authorised. `AppModule` registers `GET /v1/health`, the Decision Register's
CAL-PILOT synthetic-only exception (`/v1/calendar-session`, `/v1/calendar`),
and IP-001 `InternalTestBookingModule` (`POST /v1/bookings`, fail-closed
503 unless the isolated-test gate is explicitly open; query, cancel,
reschedule, complete, no-show, follow-up and administrator delete are on
the same gate). CAL-PILOT is not a
production booking route.

## Boundary

- All public endpoints are under `/v1`.
- `apps/api` is the only writer for appointments, availability, cases, payroll
  credits, policy acceptances and audit records.
- Browser, future mobile apps, social channels and NAS integrations must not
  read or write Firestore directly.
- Every future write endpoint requires authentication, role authorization,
  schema validation, idempotency handling and an audit event before it is
  declared ready.

## Current routed surfaces

| Method | Path | Contract | Purpose |
| --- | --- | --- | --- |
| `GET` | `/v1/health` | `HealthResponseSchema` | Process liveness only (`{service:'api', status:'ok'}`). Exposes no patient data. |
| `GET` | `/v1/health/live` | `HealthResponseSchema` | Same liveness contract for infrastructure probes. |
| `GET` | `/v1/health/ready` | `HealthResponseSchema` | 503 when required config is missing, when booking is switched on but its end date has passed or cannot be read, when the maintenance control cannot be read from Firestore within 2 seconds, or when that control is missing or its window has ended (every other route refuses then too). Otherwise 200, also during a deliberate pause. Dead-letter and Calendar lag stay ready. Infrastructure probes use `/live`, which never reads Firestore. |
| `GET` | `/v1/health/operational` | `OperationalHealthResponseSchema` | Always 200. Body distinguishes `healthy` / `degraded` / `unhealthy`; a check nothing probes is `unknown` and makes the status `degraded` at best. `checks` and `firingAlerts` are empty without a valid staff session cookie. See [Stage E monitoring](stage-e-monitoring.md). |
| CAL-PILOT session / calendar | `/v1/calendar-session/*`, `/v1/calendar/*` | CAL-PILOT contracts in `@beauessence/contracts` | Decision Register synthetic-only sub-scope: Google+TOTP, closed synthetic fields, expiry and exclusions in the register. Not production D-009/D-016, not public production booking. |
| Staff step-up | `GET /v1/staff-step-up`, `POST /v1/staff-step-up/enrollment/start`, `POST /v1/staff-step-up/enrollment/confirm`, `POST /v1/staff-step-up/verify`, `POST /v1/staff-step-up/end` | `StaffStepUp*Schema` in `@beauessence/contracts` | `StaffStepUpController`; staff session cookie, CSRF on every POST. Enrollment also needs a permit and reauthentication. |
| IP-001 internal-test booking | `POST /v1/bookings`, `GET /v1/bookings` (list, see below), `GET /v1/bookings/:id`, `POST /v1/bookings/:id/cancel`, `POST /v1/bookings/:id/reschedule`, `POST /v1/bookings/:id/complete`, `POST /v1/bookings/:id/no-show`, `POST /v1/bookings/:id/correct-no-show`, `POST /v1/bookings/:id/follow-up`, `POST /v1/bookings/:id/delete` | Appointment command/query schemas, `RecordFollowUpRequestSchema` / `RecordFollowUpResponseSchema`, and `DeleteAppointmentRequestSchema` / `DeleteAppointmentResponseSchema` | Fail-closed isolated-test reads/writes. Default 503. Follow-up is scheduling-only (`required` / `not_required` + target time); clinical notes, certificate count and case-manager assignment stay off this command. Delete is administrator record hygiene with a closed `reasonCode` list; the appointment row is removed and the audit event survives. Front-desk delegated codes stay unrouted. Patient-initiated erasure is not this endpoint. Not public production. |
| IP-001 self-cancel record | `POST /v1/bookings/:id/cancel` (patient) | `GetAppointmentResponseSchema.patientCancelledAt` | A patient's own cancel stores `patientCancelledAt` (UTC) on the appointment (C-07). Returned only on the staff clinic list (`scope=clinic`), never on the patient's own list; staff cancels and older rows omit it. |
| IP-001 self-reschedule record | `POST /v1/bookings/:id/reschedule` (patient) | `GetAppointmentResponseSchema.patientRescheduledAt` | A patient's own reschedule stores `patientRescheduledAt` (UTC) on the appointment; a staff reschedule removes it (CONTACT-TASKS-2026-12-17). Returned only on the staff clinic list, never on the patient's own list. |
| IP-001 booking source | `GET /v1/bookings` (staff clinic list) | `GetAppointmentResponseSchema.bookedOnline` | `true` when the patient booked it online, derived from the server-written `privacyNotice.channel`; absent for a counter booking, for rows without that record and on the patient's own list. The notice record itself is never returned. |
| IP-001 nobody reached the patient | `GET /v1/bookings` (staff clinic list) | `GetAppointmentResponseSchema.contactMissed` | Present when the clinic moved or cancelled the visit, its time (or the day a call was promised for) is over, nobody reached the patient and the patient never came (OWNER-ANSWERS-2026-12-28). `{}` when no call was registered, otherwise `lastOutcome` (`no_answer` or `call_later`) and `lastOutcomeAt`. Worked out when read; nothing is stored. Only for a role with `manage_contacts`; never on the patient's own list or on `GET /v1/bookings/:id`. An older server omits it. |
| IP-001 arrival | `POST /v1/bookings/:id/arrive` | `CancelAppointmentRequestSchema` / `TransitionAppointmentResponseSchema` | `AppointmentController` in `InternalTestBookingModule`; internal-test gate, authenticated and authorized transition. Default 503. Not public production. |
| IP-001 return lookup | `POST /v1/return-lookup` | `ReturnLookupRequestSchema` / `ReturnLookupResponseSchema` | `ReturnLookupController` in `InternalTestBookingModule`; internal-test gate. A request without credentials may use accountless lookup; presented invalid or mixed credentials deny lookup. Durable rate limits are applied before lookup. The response adds optional `maskedName` (server-side mask, one character hidden, e.g. `王○傑`; the full name is never sent) and, on the `schedule` outcome only, `followUpDueAt` (UTC, from the source follow-up decision). Default 503. Not public production. |
| IP-001 internal-test schedule | `GET /v1/slots`, `GET /v1/schedule`, `POST /v1/schedule/publish` | `ListSlotsResponseSchema`, `GetPublishedScheduleResponseSchema`, `PublishScheduleRequestSchema` / `PublishScheduleResponseSchema` | Fail-closed published grid. Slot occupancy is lazy. `GET /v1/slots` takes `?kind=` (`initial` or `follow_up`) and `?month=YYYY-MM` (`ListSlotsQuerySchema`, strict) and answers one listing window: without `month`, Taipei today through the booking horizon for a customer, or through the end of next month for staff; with `month`, that month from today on. A customer never sees past the booking horizon (BOOKING-HORIZON-2026-12-17: three months, `PATIENT_BOOKING_HORIZON_MONTHS`); `BOOKING_HORIZON_EXEMPT_ROLES` (`manager`, `front_desk`, `system_admin`) have no limit. The response also carries `months` (Taipei months covered completely for this caller) and `lastMonth` (month of the customer's last bookable date, `null` for exempt roles); a month wholly past or beyond the limit gives `slots: []`. `Schedule.closures` (SCHEDULE-CLOSURE-2026-12-17: date, span, closed reason code) removes every overlapping slot; `GET /v1/schedule` returns it to staff only (`[]` when none) and omits the key for patients and anonymous callers; a closure may carry `calendarBlockId` (the calendar projection id) when staff adopted a Google busy event, set only by that adoption and carried unchanged by `POST /v1/schedule/publish`, so it too is staff-only (adopting runs `publish` in the review transaction: same customer check and version rule, audit `schedule_published` with reason code `calendar_adoption`; refusals `SCHEDULE_ORPHANS_APPOINTMENTS`, `CALENDAR_SCHEDULE_NOT_PUBLISHED`, `SCHEDULE_CLOSURES_FULL`, all 409, and `SCHEDULE_INTERVALS_OVERLAP`, 400; the candidate stays pending); a draft that omits `closures` while the published schedule has some is refused with `SCHEDULE_VERSION_CONFLICT`; an extra opening from today on that overlaps the weekly hours is refused with 400 and reason `SCHEDULE_INTERVALS_OVERLAP`, whose message names the dates. Default 503. Not public production. |

## Business-delivery routed inventory

`BusinessDeliveryModule` is mounted by `AppModule`; its four controllers use
`CalendarPilotSessionGuard`. Writes pass that guard's CSRF check. The service
feature switch and role checks still apply; selected sensitive writes require
fresh reauthentication. When business delivery is disabled, services fail
closed; authentication can reject a request before it reaches that check.
Routes being mounted is not production, real-data or deployment authority.

- `GET /v1/business-delivery/monthly-usage`
- `GET /v1/business-delivery/milestones`
- `POST /v1/business-delivery/milestones/:milestoneId/acknowledgements`
- `POST /v1/business-delivery/milestones/formal_launch/corrections`
- `GET /v1/business-delivery/exports` (newest first, 10 a page; `nextCursor` in the body, present only when earlier exports follow, goes back as `?cursor=`)
- `POST /v1/business-delivery/exports`
- `GET /v1/business-delivery/exports/:exportId`
- `GET /v1/business-delivery/exports/:exportId/download`
- `POST /v1/business-delivery/exports/:exportId/revoke`
- `POST /v1/business-delivery/retention/archive`
- `POST /v1/business-delivery/retention/restore`
- `GET /v1/business-delivery/retention/identity-candidates`
- `GET /v1/business-delivery/retention/identity-reviews` (newest 20 records that still have a booking marked for review, whatever its status; one opening looks up the bookings of at most 200 records, and `hasMore` says whether others are not listed, also when the list is empty)
- `POST /v1/business-delivery/retention/patient-search` (manager or system_admin session + CSRF; strict JSON body `{ q: string }`, never a URL query parameter; newest 20, `hasMore` as above)
- `POST /v1/business-delivery/retention/confirm-identity`
- `POST /v1/business-delivery/retention/permanent-delete`
- `POST /v1/business-delivery/retention/legal-hold`
- `GET /v1/business-delivery/retention/pending-deletion`
- `POST /v1/business-delivery/terminations`
- `GET /v1/business-delivery/terminations`
- `GET /v1/business-delivery/terminations/:terminationId`
- `POST /v1/business-delivery/terminations/:terminationId/acknowledgements`
- `POST /v1/business-delivery/terminations/:terminationId/close`
- `POST /v1/business-delivery/terminations/:terminationId/cancel`

Roles (MAINTAINER-ROLE-2026-12-15): `manager` and `system_admin` read usage
and milestones and run exports, retention and termination; only `manager`
acknowledges a milestone (launch confirmation and final payment), corrects
the launch date, or calls `retention/permanent-delete` and
`retention/legal-hold` (OWNER-CONFIRM-2026-12-23; `system_admin` gets 403).
In `firebase` mode `retention/legal-hold` and `POST /v1/bookings/:id/delete`
take the re-login token in `x-reauth-id-token` and answer 403, not 401, when it
is missing or refused (STAFF-STEP-UP-2026-12-17).
A launch date correction needs the version read, a reason and fresh re-authentication,
keeps the first confirmation, and is refused with
`LAUNCH_DATE_FINAL_PAYMENT_CONFIRMED` once the final payment is confirmed
(BUSINESS-CORRECTIONS-2026-12-23).

One termination case is in progress per scope: opening another is refused with
`TERMINATION_ALREADY_OPEN`. A notice can be cancelled, with the version read, a
reason and fresh re-authentication, until its first receipt; after that the
refusal is `TERMINATION_NOT_CANCELLABLE` (BUSINESS-CORRECTIONS-2026-12-23).
During controlled retention further `data_return` acknowledgements with other
exports are accepted, and retention restarts from the last one. The single
`GET` then carries `returnCoverage`: the returned dates, the dates missing
between them, and how many receipts have no recorded period.

An acknowledgement that is refused is a 409 with a `reason`; the first that
applies is returned. For a `data_return`: `TERMINATION_CASE_CLOSED` (sent for
review or cancelled), `TERMINATION_EXPORT_UNREADABLE`,
`TERMINATION_NOTICE_NOT_DUE`, then the export itself:
`TERMINATION_EXPORT_NOT_FOUND`, `TERMINATION_EXPORT_MISMATCH`,
`TERMINATION_EXPORT_ALREADY_SIGNED`, `TERMINATION_EXPORT_REVOKED`,
`TERMINATION_EXPORT_PURGED`, `TERMINATION_EXPORT_NOT_DOWNLOADED`. A valid opaque
identifier that is not an export ID (`exp_` and 40 lowercase hex digits) is
`TERMINATION_EXPORT_NOT_FOUND` whatever state the case is in. For the other
kinds: `TERMINATION_CASE_CLOSED`, `TERMINATION_NOTICE_NOT_DUE`,
`TERMINATION_RETURN_REQUIRED` (no data return recorded yet),
`TERMINATION_RECEIPT_EXISTS` (recorded with other evidence; receipts are never
corrected). The `TERMINATION_NOTICE_NOT_DUE` message carries the due time the
case already shows. A request that conflicts for any other reason, such as a
reused idempotency key, keeps the generic conflict without a reason
(OWNER-ANSWERS-2026-12-27).

Contracts and per-operation validation are owned by the corresponding
business-delivery application services and `@beauessence/contracts` schemas;
the CSV download uses `text/csv` and `Cache-Control: no-store`. This inventory
does not claim that every other mounted controller has been individually
catalogued.

## CAL-PILOT routed inventory

`CalendarPilotModule` (mounted by `AppModule`) registers
`CalendarPilotSessionController` and `CalendarPilotController`. This list is the
exact decorator inventory at the time of writing; guards, roles and the
synthetic-only scope are defined in the controllers and the Decision Register,
and mounting a route is not production or deployment authority.

- `GET /v1/calendar-session/client-config`
- `GET /v1/calendar-session/me`
- `POST /v1/calendar-session`
- `DELETE /v1/calendar-session`
- `GET /v1/calendar/status`
- `GET /v1/calendar/sources`
- `POST /v1/calendar/sources/:sourceId/preflight`
- `POST /v1/calendar/sources/:sourceId/activate`
- `GET /v1/calendar/sources/preflights/:preflightId`
- `POST /v1/calendar/sources/rollback`
- `GET /v1/calendar/candidates`
- `POST /v1/calendar/candidates/:candidateId/accept`
- `POST /v1/calendar/candidates/:candidateId/reject`
- `POST /v1/calendar/candidates/:candidateId/resolve`
- `POST /v1/calendar/candidates/:candidateId/correct`
- `GET /v1/calendar/availability`
- `POST /v1/calendar/synthetic-appointments`
- `GET /v1/calendar/synthetic-appointments`
- `GET /v1/calendar/synthetic-patients`
- `POST /v1/calendar/synthetic-appointments/:appointmentId/reschedule`
- `POST /v1/calendar/synthetic-appointments/:appointmentId/cancel`

`client-config` carries the optional `loginSecondFactor` (`firebase` or `none`),
which follows `STAFF_STEP_UP_MODE`; without it the page behaves as `firebase`
(STAFF-STEP-UP-2026-12-17).

Roles (MAINTAINER-ROLE-2026-12-15): staff sign in through the manager,
front-desk or maintainer (`system_admin`) allowlist; an address on more than
one list is refused, and an empty maintainer list means no maintainer.
`manager`, `front_desk` and `system_admin` read status, candidates and
availability and review candidates (accept, reject, resolve, correct), and read
`GET /v1/calendar/synthetic-patients` because the correction dialog offers its
codes. The `sources` routes and the `synthetic-appointments` routes are
`system_admin` only.

`GET /v1/calendar/candidates` names the days of an all-day Google event in the
optional `allDay: { startDate, endDate? }` (OWNER-ANSWERS-2026-12-27). Both are
`YYYY-MM-DD` dates, never instants; `endDate` is the first day after the event,
as [Google defines it](https://developers.google.com/workspace/calendar/api/v3/reference/events),
and is left out for a one-day event. `startsAt` and `endsAt` stay `null`. The
field is absent on a card stored before it existed, on a timed event, and on an
all-day busy time whose title reads back. The accept, reject, resolve and
correct replies never carry it.

`CalendarWatchController` (`POST /v1/calendar-watch`) exists in source but is not
in any module's `controllers` list, so it is not routed.

`BookPilotController` (`POST /v1/book-pilot/bookings`,
`POST /v1/book-pilot/bookings/:id/reschedule`,
`POST /v1/book-pilot/bookings/:id/delete`) is an early synthetic trial. Only
tests import its module, so none of the three is routed.

## Reserved booking contracts

The following `/v1/appointments` paths are reserved and **not routed**. Their
schemas exist in `@beauessence/contracts` and back the internal-test
`/v1/bookings` routes above. Staff state changes have no generic transitions
endpoint: `arrive`, `complete`, `complete-without-card` and `no-show` are
separate `/v1/bookings/:id/…` routes.

| Future endpoint | Request | Response | Guardrails |
| --- | --- | --- | --- |
| `POST /v1/appointments` | `CreateAppointmentRequestSchema` | `CreateAppointmentResponseSchema` | Verified patient identity from server context, transaction-based slot reservation, idempotency and audit. |
| `POST /v1/appointments/{id}/cancellations` | `CancelAppointmentRequestSchema` | `CancelAppointmentResponseSchema` | Cancellation rule must be resolved server-side; no free-text reason is collected. |
| `POST /v1/appointments/{id}/reschedules` | `RescheduleAppointmentRequestSchema` | `RescheduleAppointmentResponseSchema` | Server resolves capacity, cancellation window and role; the appointment stays confirmed and the server returns authoritative start/end. |
| `POST /v1/appointments/{id}/deletions` | `DeleteAppointmentRequestSchema` | `DeleteAppointmentResponseSchema` | Administrator-only record hygiene, not a lifecycle step: `planDeletion` releases the slot and patient booking guard and cancels the Calendar event. The reason comes from a closed list and is mandatory because the audit event outlives the record. Patient-initiated erasure is **not** this endpoint; it is a data-rights workflow gated on D-002. |
| `POST /v1/appointments/{id}/follow-up` | `RecordFollowUpRequestSchema` | `RecordFollowUpResponseSchema` | Historical reserved path; IP-001 internal-test follow-up is `POST /v1/bookings/{id}/follow-up`. `planFollowUpDecision` validates the target time against the published follow-up grid and plans a separate reminder projection. Browser follow-up categories/tags, clinical note, certificate count and case-manager assignment stay out of this command. |

`CreateAppointmentRequestSchema` carries `idempotencyKey`, `slotId`,
`serviceId`, `bookingKind` and these optional fields: `serviceIds`, `intake`
(the minimised patient details: name, phone, birth month and day, nationality),
`patientNote` (at most 120 characters, staff-only on read) and the staff-only
`onBehalfPatientId`, `consultantId`, `noticeChannel`, `preLaunchPatient`,
`calendarCandidateId`, `noteTags` and `noteText` (the counter note, at most 120
characters, stored in the same write as the booking). It omits email, actor, role, client `patientId`, client
timestamp, policy version, medical notes, diagnosis, uploaded images and
social-message transcripts. `onBehalfPatientId` is the staff-only opaque owner
for an IP-001 internal-test create; a verified patient identity always wins, and
a patient who names a different owner is denied.

The current browser-local synthetic prototype supports multiple selected
items as `itemIds`. The executable appointment contract keeps one primary
`serviceId`/`itemId` (slot, Calendar title and idempotency use it) and adds an
optional `serviceIds` list (2 to 5 items) that the appointment stores as
`itemIds` for display only: the staff list returns `serviceId`/`serviceIds`,
and the CSV export joins every label. It changes no occupancy or duration.
`GET /v1/bookings` also takes an optional `range=upcoming|past` (Taipei today
onward, or the week before it) so past rows cannot crowd out upcoming ones. On 2026-07-28 the owner confirmed that
the formal appointment model also allows multiple services, then clarified that
the actual duration of both 止鼾 and 醫美 is known only at the visit and must
not be hard-coded. Service selections therefore do not carry a fixed/range
duration and are not auto-summed. Before a booking route is registered, each
reservation must still reference a concrete operational slot interval from the
published schedule; the encounter later records separate
`actualStartedAt`／`actualEndedAt` facts. Slot-block/capacity, multi-service
occupancy, buffer and overrun behavior remain pending D-004. Contract, domain,
idempotency key, persistence and UI must move together after that decision.

Patient intake and verification remain a separate decision-gated boundary.
The application service accepts only a server-produced authentication context
and maps its verified opaque patient ID and actor ID, plus a server-generated
appointment ID and UTC timestamp, into the domain `BookingRequest`. D-001
through D-005 and D-011 remain pending before a real intake adapter or public
booking route is enabled. D-006/D-010 are approved policy targets but their
identity/cloud controls are not implemented and create no route authority.

The Stage 0 application service, authorization policy and repository port are
present under `apps/api/src/appointments`. IP-001 mounts them through
`InternalTestBookingModule` with fail-closed production default. Public
production `/v1/bookings` stays unauthorised. CAL-PILOT does not mount
`AppointmentController` directly.

The application service maps create and reschedule onto
`CreateAppointmentResponseSchema` / `RescheduleAppointmentResponseSchema`
(`appointmentId`, `status: 'confirmed'`, `startsAt`, `endsAt`). Idempotent
replay is an internal repository flag and is **not** returned on the wire. Both
answers name a time, so a replay is only given while the appointment still has
that time. If it was cancelled, marked as a no-show, deleted or moved since, the
retry is refused with a `CONFLICT` without a reason.

`GET /v1/bookings` (the list, `ListAppointmentsQuerySchema` /
`ListAppointmentsResponseSchema`) returns at most 50 rows per call (`limit`
1–50, default 50) from 7 days before now with no upper bound, ordered by
`startsAt` then ID, with archived-patient rows skipped. Scope is `mine` for a
patient and `clinic` for staff. The body is `{ appointments }`, plus `unreadableCount` on the
staff `clinic` scope when stored bookings within the page could not be read and
are left out: add the pages up, and read it as "at least", because a booking
without a start time is not found by the query at all. The work lists
(`range=overdue` and `undecided`) never carry it. On the staff `clinic` scope each
row also carries `patient: { name, phone }` (full name and phone digits; no
birth date), added only after the `read_appointment` check passes and never on
`mine` (STAFF-LIST-PATIENT-DISPLAY-2026-11-23). When rows remain after the page, the
response carries an `x-next-cursor` header; sending it back as `?cursor=`
continues after the last row returned, so rows that share a start time are
neither skipped nor repeated. `?range=upcoming` (Taipei today onward) has no
upper bound either; `?month=YYYY-MM` returns only rows that start inside that
Taipei month (never earlier than the 7-day lookback) and is refused together
with `range` (BOOKING-HORIZON-2026-12-17). Two more ranges list what staff never
finished on visits older than the 7-day lookback: `?range=overdue` (an open
status whose start has passed, oldest first) and `?range=undecided` (completed,
latest first, and either without the doctor's follow-up instruction, leaving
out visits whose instruction the decision transaction would refuse, or with one
that asks for a return visit nobody has booked). They are for the
`clinic` scope only (400 on `mine`), carry the same rows as the rest of the
list and need no new index: `undecided` walks back over start times and is
subject to the scan bound below. The cursor is only a position: scope and window
are applied on every page, and a malformed cursor is a 400. This is cursor
continuation, **not** numbered pagination: the API has no page number and no
total count. The staff workbench's "第 N 頁，共 M 頁" is client-side paging of
the rows it loaded; one load follows the cursor for at most five pages (250
rows), and if the server still has more it labels its count "至少 N 筆" rather
than showing the loaded count as the total. It also reads at most two pages of
each older range, reuses the `undecided` answer for up to five minutes in background refreshes
(a write, the refresh button or a row that left the lists reads it again), and
says so when either was cut or could not be read.
When a call hits its scan bound (1,000
rows) while skipping archived rows, the page may be short or empty but still
carries `x-next-cursor` while rows remain.

The patient booking page and staff workbench stay on the local synthetic
store unless the operator opts in with `?internalTestBooking=1` on a host
that is **not** `beauessence-clinic-staging.web.app`. That opt-in dynamically
loads a hybrid transport so the 92 KiB static graph does not include
`fetch`. Phone lookup remains synthetic. Patients present a Firebase ID
token (`sessionStorage.internalTestIdToken` or a future Auth adapter);
staff reuse the CAL-PILOT `__session` cookie plus CSRF and send opaque
`onBehalfPatientId` on create. Default production booking remains HTTP 503.

The application boundary also creates a server-owned audit context containing
the authenticated actor ID and opaque role, correlation ID and source. None is
accepted from the appointment command. Reason code and policy version remain
explicitly `null` until their decision owners approve real values.

## Completed Stage 0 command / response inventory

Inventory means the boundary, owner and decision dependency are explicit. It
does **not** mean every row has an executable schema or an enabled route.
Formal create/cancellation schemas remain reserved. CAL-PILOT does not
promote those rows to routed production booking.

| Capability / command | Executable contract | Domain / application mapping | Current state and decision gate |
| --- | --- | --- | --- |
| Health query | `HealthResponseSchema` | `HealthController` | Routed; no patient data |
| CAL-PILOT session / calendar | CAL-PILOT contracts in `@beauessence/contracts` | `CalendarPilotModule` | Routed synthetic-only exception; expiry and exclusions in the Decision Register; not production D-009/D-016 and not `/v1/appointments` |
| Patient intake / identity verification | None | Future protected patient application service | Boundary fixed by ADR-0005; patient fields, verification and matching remain TBD pending D-001～D-003/D-011; approved D-006 staff identity does not select patient identity |
| Create appointment | `CreateAppointmentRequestSchema` / `CreateAppointmentResponseSchema` | `AppointmentApplicationService.create` → `BookingRequest` | IP-001 fail-closed `POST /v1/bookings`. Patient identity is `verifiedPatientId`; staff may send opaque `onBehalfPatientId`. Staff only (OWNER-ANSWERS-2026-12-17): `preLaunchPatient: true` on a `follow_up` with `intake` registers a patient who came before the system existed. `create_pre_launch_follow_up` is `front_desk`, `manager` and `system_admin`; every other role, a verified patient and an anonymous caller get 403 before any read, an initial booking or a missing intake is 400. The intake is matched like an initial booking's (an existing patient is reused, an ambiguous match is refused as there); a patient who already arrived or completed a visit here is refused as not entitled. The booking stands in for the follow-up entitlement only when the patient has no recorded round (a recorded one, even "not required", is the doctor's and stays; an open follow-up is still 409). The follow-up state records `origin: 'pre_launch'` and no source appointment; the creation audit event carries `reasonCode: 'pre_launch_patient'` and nothing about the person. Slot, phone and unfinished-booking limits are unchanged. Default 503. Not public production; D-001～D-005 stay pending. |
| Request cancellation | Provisional `CancelAppointmentRequestSchema` / `CancelAppointmentResponseSchema` | `AppointmentApplicationService.cancel` → `TransitionRequest(cancel)` (owner Q5 immediate cancel; patient cutoff is day-10:00 Asia/Taipei) | IP-001 fail-closed `POST /v1/bookings/:id/cancel`. The body is `CancelAppointmentRouteRequestSchema`: the cancel route alone also takes the staff-only `changeRequestedBy` (`patient` or `clinic`; CONTACT-TASKS-2026-12-17), while arrive, complete and no-show keep `CancelAppointmentRequestSchema` and refuse it. A verified patient or anonymous caller who sends it gets 403 before any read; who asked is decided from the verified identity, never from the request, and a staff request without it counts as the clinic's. It enters the idempotency hash only when sent, so earlier hashes and replays are unchanged, and the audit `reasonCode` is `change_requested_by_patient` / `change_requested_by_clinic` only when sent, else null. A clinic cancel opens a contact in the same transaction; a patient's own cancel ends an open one. Default 503. Not public production; D-005 stays pending. |
| Confirm cancellation | None | None | No separate command or route: staff cancel through `POST /v1/bookings/:id/cancel`, which cancels at once (row above). The `confirm_cancellation` permission in `rbac.ts` has no caller; cancellation authority/rules remain D-005. |
| Complete / no-show | Path `POST /v1/bookings/:id/complete` and `/no-show` with `CancelAppointmentRequestSchema` / `TransitionAppointmentResponseSchema` | `AppointmentApplicationService.complete` / `markNoShow` → `TransitionRequest(complete/no_show)` | IP-001 fail-closed staff routes. `complete_visit` for front_desk/manager/system_admin; patient and physician denied. Default 503. Not public production; D-004/D-005 stay pending. `POST /v1/bookings/:id/complete-without-card` (STAFF-NO-CARD-2026-11-28) is the same `complete` transition and authority with `TransitionRequest.nhiCardMissing`; it stores `nhiCardMissing: true`, audits `appointment_completed_without_nhi_card`, and the staff clinic list returns `nhiCardMissing`. Ordinary completion never writes the flag. |
| Correct missing NHI card (NHI-CARD-CORRECTION-2026-12-27) | `SetNhiCardMissingRequestSchema` / `SetNhiCardMissingResponseSchema` | `AppointmentApplicationService.setNhiCardMissing` → `FirestoreBookingRepository.setNhiCardMissing` | IP-001 fail-closed `POST /v1/bookings/:id/nhi-card`, `complete_visit` authority. Body `{ idempotencyKey, nhiCardMissing }`. Completed appointments only (otherwise 409); `false` removes the stored field. Audits `appointment_nhi_card_missing_recorded` / `appointment_nhi_card_missing_cleared` only when the value changes; status, `completedAt` and slot unchanged; no outbox job, not exported. Default 503. Not public production. |
| Booking lead time (C-02) | n/a | `earliestBookingLeadMsFor(actorRole)` in `packages/domain` (`BOOKING_LEAD_EXEMPT_ROLES` in `roles.ts`) | Create, reschedule and `GET` slot grid take the lead from the verified `actorRole`: `manager`, `front_desk` and `system_admin` have no 2-hour lead (only started or past slots are refused); every other role, patients included, keeps `EARLIEST_BOOKING_LEAD_MS`. The role never comes from the request body. A slot taken by someone else is reported `SLOT_TAKEN`, not `SLOT_TOO_SOON`. |
| Booking horizon (BOOKING-HORIZON-2026-12-17) | n/a | `assertSlotWithinHorizonFor(…, actorRole)` in `packages/domain` (`BOOKING_HORIZON_EXEMPT_ROLES` in `roles.ts`, `PATIENT_BOOKING_HORIZON_MONTHS`) | Create and reschedule take the horizon from the verified `actorRole`: `manager`, `front_desk` and `system_admin` (including adopting a Google time in calendar review) may book any distance ahead; every other or unknown role may book up to the same day number three months ahead (clamped to a short month's end), by Taipei date. The role never comes from the request body. |
| Reschedule | `RescheduleAppointmentRequestSchema` / `RescheduleAppointmentResponseSchema` | `AppointmentApplicationService.reschedule` → `RescheduleRequest` | IP-001 fail-closed `POST /v1/bookings/:id/reschedule`. Patient cutoff is the same day-10:00 Asia/Taipei window as cancel. The staff-only `changeRequestedBy` follows the cancel route's rules above; a clinic reschedule (also one approved from Calendar, which takes the same path) opens a contact in the same transaction. Default 503. Not public production; D-004/D-005 stay pending. |
| Delete appointment record | `DeleteAppointmentRequestSchema` / `DeleteAppointmentResponseSchema` | `AppointmentApplicationService.delete` → `planDeletion` | IP-001 fail-closed `POST /v1/bookings/:id/delete`. Manager/system_admin only (`delete_appointment`). Closed `reasonCode` required. A patient under legal hold, on this record or on one merged into it, keeps every booking: 409 with reason `PATIENT_LEGAL_HOLD` for any role (OWNER-ANSWERS-2026-12-28), read in the same transaction. Default 503. Front-desk delegated authorization stays unrouted. Patient-initiated erasure remains D-002. Not public production. |
| Correct no-show (C-03) | `CorrectNoShowRequestSchema` / `CorrectNoShowResponseSchema` | `AppointmentApplicationService.correctNoShow` → `planNoShowCorrection` → `FirestoreBookingRepository.correctNoShow` (one transaction: slot, patient booking guard, follow-up pointer for a follow-up, appointment status, audit, calendar outbox, idempotency record) | IP-001 fail-closed `POST /v1/bookings/:id/correct-no-show` (`PHASE1-DECISIONS-2026-12-01` C-03). `correct_no_show` is `manager` and `system_admin` (MAINTAINER-ROLE-2026-12-15); front_desk and every other role get 403 before any read. Body `{ idempotencyKey, restoreTo: confirmed\|arrived, reasonCode: no_show_staff_error\|no_show_patient_arrived_late }`, no free text. Only a `no_show` whose start is today (Asia/Taipei). The slot is re-taken in the same transaction; 409 with reason `SLOT_TAKEN` when someone else holds it, `SLOT_NOT_ON_GRID` when it is off the published grid, `ACTIVE_BOOKING_LIMIT` when the patient already has 2 unfinished bookings, `NO_SHOW_CORRECTION_NOT_SAME_DAY` for another day; a non-no-show is 409 without a reason. Audit action `appointment_no_show_corrected` with `reasonCode` set to the closed code. Same-key replay returns the first result. Default 503. Not public production; D-005 stays pending. |
| Correct arrival (OWNER-ANSWERS-2026-12-17) | `CorrectArrivalRequestSchema` / `CorrectArrivalResponseSchema` | `AppointmentApplicationService.correctArrival` → `planArrivalCorrection` → `FirestoreBookingRepository.correctArrival` (one transaction: appointment status, audit, calendar outbox, idempotency record; the phone entry when the start is still ahead) | IP-001 fail-closed `POST /v1/bookings/:id/arrival-correction`. `correct_arrival` is `manager` and `system_admin`; front_desk and every other role get 403 before any read. Body `{ idempotencyKey, reasonCode: arrival_wrong_patient\|arrival_not_yet_here }`, no free text; response `{ appointmentId, status: 'confirmed', contactReopened? }`. Only an `arrived` appointment whose start is on today's Asia/Taipei date (`isArrivalCorrectionDue` in `packages/domain`, which the browser also uses); any other status or day is 409 `TRANSITION_NOT_ALLOWED`. The slot, the patient's booking-guard entry and the follow-up pointer are kept by an arrival, so nothing is re-taken; the arrival released the phone's entry, so it is taken again while the start is ahead and refused with `PHONE_ACTIVE_BOOKING_LIMIT` if someone else holds it. A `rescheduled` `contact` that this arrival closed (its `settledAt` equals the latest `appointment_arrived` audit event's `occurredAt`) is opened again in the same transaction, unless its end has passed; one ended any other way stays. `contactReopened` says whether the appointment's contact is open. Audit action `appointment_arrival_corrected` with `reasonCode` set to the closed code, no personal data. Same-key replay returns the first result. Default 503. Not public production; D-005 stays pending. |
| Appointment note update | `UpdateAppointmentNotesRequestSchema` / `UpdateAppointmentNotesResponseSchema` | `AppointmentApplicationService.updateNotes` → `FirestoreBookingRepository.updateNotes` (one transaction: appointment, audit, idempotency record; no outbox) | IP-001 fail-closed `POST /v1/bookings/:id/notes` (STAFF-NOTE-2026-11-28). `update_appointment_notes` for front_desk/manager/system_admin; patient and physician denied. Body: tags `same_day`/`overseas`/`long_distance` (unique, replace-all) and `noteText` ≤120. Optional `seenNotes { noteTags, noteText }` is the note the form was filled from: when the stored note is neither that nor the requested one, nothing is written and the answer is 409 `APPOINTMENT_NOTES_CHANGED`. Only the note is compared, so an arrival, reschedule or consultant change in between does not refuse it; without the field the save replaces as before. Rejected for cancelled / no_show. Audit `appointment_notes_updated` carries status and slot only, never the note. The staff clinic list returns `noteTags` / `noteText`. Default 503. Not public production; D-002 stays pending. |
| Consultant roster | `ListConsultantsResponseSchema`, `CreateConsultantRequestSchema`, `UpdateConsultantRequestSchema` / `ConsultantSchema` | `ConsultantApplicationService` → `FirestoreConsultantRepository` (one transaction per write: roster entry, audit, idempotency record; no outbox) | IP-001 fail-closed `GET /v1/consultants`, `POST /v1/consultants`, `PATCH /v1/consultants/:consultantId` (DEMO-FOLLOWUP-2026-12-15). `read_consultants` for front_desk/manager/system_admin; `manage_consultants` for manager/system_admin. Name is trimmed, 1 to 20 characters, no control characters. At most 100 entries (409 `CONSULTANT_LIST_FULL`); no delete, entries are made inactive and stay listed with `active: false`. Audit `consultant_created` / `consultant_updated` carry the active flag only, never the name. An unreadable entry is skipped and logged as `CONSULTANT_RECORD_UNREADABLE`; an assigned id with no entry is logged as `CONSULTANT_RECORD_MISSING`, and the staff list then carries `consultant: { consultantId }` without `displayName`. Default 503. Not public production; D-002 stays pending. |
| Consultant assignment | `AssignConsultantRequestSchema` / `AssignConsultantResponseSchema`; optional `consultantId` on `CreateAppointmentRequestSchema` | `AppointmentApplicationService.assignConsultant` → `FirestoreBookingRepository.assignConsultant` (one transaction: appointment, audit, idempotency record; no outbox) | IP-001 fail-closed `POST /v1/bookings/:id/consultant` (DEMO-FOLLOWUP-2026-12-15). `assign_consultant` for front_desk/manager/system_admin; every other role gets 403 before any read, and a patient create that sends `consultantId` is refused the same way. `null` clears. Only a `confirmed` or `arrived` appointment (409 otherwise; CONSULTANT-AFTER-ARRIVAL-2026-12-26). An inactive or unknown consultant is 409 `CONSULTANT_UNAVAILABLE`. Audit `appointment_consultant_assigned` carries status, slot and the opaque consultant id before and after. The staff clinic list returns `consultant { consultantId, displayName }`, also for an inactive one; patient responses, Calendar, outbox, export and usage events never carry it. Not the case manager. Default 503. Not public production; D-002 stays pending. |
| Patient flag | `SetPatientFlagRequestSchema` / `SetPatientFlagResponseSchema` | `AppointmentApplicationService.setPatientFlag` → `FirestoreBookingRepository.setPatientFlag` (one transaction: patient record, audit, idempotency record; no outbox) | IP-001 fail-closed `POST /v1/bookings/:id/patient-flag` (DEMO-REQUESTS-2026-12-14). `set_patient_flag` for manager/system_admin; every other role gets 403 before any read. Body `{ flagged: true, reason, idempotencyKey }` or `{ flagged: false, idempotencyKey }` (OWNER-ANSWERS-2026-12-17): marking needs a one-line `reason` of 1–40 characters as a person counts them (trimmed, no line break or control character), clearing must not carry one, otherwise 400; response `{ appointmentId, flagged }`, no patient id or reason. Any appointment status, because the mark is on the person and shows on their other and later bookings. 409 for an archived patient; 404 when the appointment or the patient record is missing. Setting again keeps the first time and replaces the reason; clearing deletes both. The reason is stored on the patient record as `patientFlagReason` beside `patientFlaggedAt`, so permanent deletion of the patient deletes it too. Audit `patient_flag_set` / `patient_flag_cleared` carries status, slot and the flag before and after, never the reason. The staff clinic list returns `patientFlagged: true` and, when one was written, `patientFlagReason`; both are absent when not marked or for an archived patient's hidden bookings. Patient responses, Calendar, outbox, export, usage events and logs never carry either, and no booking decision reads them. Default 503. Not public production; D-002 stays pending. |
| Identity review exits | `ResolveIdentityReviewRequestSchema` / `ResolveIdentityReviewResponseSchema` | `AppointmentApplicationService.resolveIdentityReview` → `FirestoreBookingRepository.resolveIdentityReview` (one transaction: patient record, every flagged appointment of that patient, audit, idempotency record; no outbox) | IP-001 fail-closed `POST /v1/bookings/:id/identity-review` (IDENTITY-REVIEW-EXITS-2026-12-23). `resolve_identity_review` for front_desk/manager/system_admin; every other role gets 403 before any read. Body `{ outcome: 'not_same_person', reasonCode: identity_never_visited\|identity_details_differ, idempotencyKey }` or `{ outcome: 'old_record_deleted', reasonCode: identity_deleted_on_request\|identity_deleted_by_clinic, idempotencyKey }`; the reason is required and closed, no free text. Response `{ appointmentId, outcome }`, never a patient id, an archived record or a count. Any appointment status, because the flag is on the person. `not_same_person` remembers the archived records it was about (at most 50, on the patient record only), so a later booking is not flagged for them again; another archived record still flags. `old_record_deleted` is 409 while one of them still exists. 409 also when nothing is flagged any more, for an archived patient, and when the transaction would write more than 400 documents; nothing is written then. 404 when the appointment or the patient record is missing. Audit `identity_review_not_same_person` / `identity_review_old_record_deleted` carries status, slot, the flag before and after, and the reason code. Same-key replay returns the first result. Joining the two records stays with `confirm-identity` (manager and maintainer). Default 503. Not public production; D-002 stays pending. |
| Customers to call | `ListContactsResponseSchema`, `RecordContactOutcomeRequestSchema`, `AssignContactOwnerRequestSchema` / `ContactChangeResponseSchema` | `ContactApplicationService` → `FirestoreContactRepository` (one transaction per write: the target document, audit, idempotency record; no outbox, no Calendar) | IP-001 fail-closed `GET /v1/contacts`, `POST /v1/contacts/outcome`, `POST /v1/contacts/owner` (CONTACT-TASKS-2026-12-17); the target is in the body, no URL carries a patient id. `manage_contacts` for front_desk/manager/system_admin; every other role gets 403 before storage is touched. State is the optional `contact` map on `appointments/{id}` and `patient_follow_up_states/{patientId}`: codes, UTC times, consultant id, revision, no name, phone or free text. No new collection or Rules change; one new composite index, `appointments (status, startsAt)`, which must be built before this API serves (`contact.openUntil` uses the automatic single-field index). Rows: `rescheduled` / `cancelled` (clinic change; open until the later of the time the patient last knew and the new time, then it ends by itself), `follow_up_unbooked` (required, no valid follow-up booking; cancelled and no-show bookings count as none), `overdue` (confirmed or cancellation_requested past its start, arrived before today's Taipei date; no age limit). One row per appointment (an open contact wins over overdue) and no `follow_up_unbooked` row for a patient with an open `cancelled` row. A row's `openedAt` says since when it waits; for `follow_up_unbooked` it is the last change of the follow-up state, so a person who was reached, booked and then cancelled is listed again from revision 0. An answer holds at most 600 rows, longest waiting first; over that (or over 1000 appointments read from one source, or 10000 follow-up entitlements, which are read in pages without the finished ones) it says `truncated: true` and keeps clinic changes and unbooked follow-ups before overdue visits; an unreadable document is skipped and logged as `CONTACT_RECORD_UNREADABLE` without personal data. Archived patients are not listed and cannot be written. A write needs the current `expectedRevision`, and a follow-up target also the row's `openedAt` (refused for an appointment target; 409 when either is stale, re-read); an exact replay answers even after the target left the list; `reached` and `do_not_contact` end the contact, `no_answer` and `call_later` keep it; `nextCallOn` is a Taipei date from today to one year ahead, required for `call_later`, optional for `no_answer`, refused otherwise; an `overdue` row takes no result. The owner must be an active roster consultant. Audit `contact_outcome_recorded` / `contact_owner_changed` carry code, revision, open flag and consultant id on the appointment (for a follow-up, the visit that produced it). Default 503. Not public production; D-002 stays pending. |
| Calendar delivery failures | `CalendarDeliveryFailuresResponseSchema` | `CalendarDeliveryApplicationService` → `FirestoreCalendarDeliveryRepository` (read only; no write, no outbox change, no Calendar call) | IP-001 fail-closed `GET /v1/appointments/calendar-delivery-failures` (OWNER-ANSWERS-2026-12-17). `read_calendar_delivery_failures` for manager/system_admin only; every other role gets 403 before storage is touched. Rows are the newest failing job per appointment (`dead_letter`, or a removal still `pending` with `needsOperator: true`) with no later `completed` job for the same event, as `{ appointmentId, patientName?, startsAt?, action: create/update/remove, lastAttemptAt }`, earliest appointment first, at most 50 (`truncated: true` beyond). `patientName` is omitted for an archived patient or a deleted appointment; `startsAt` is omitted for a deleted appointment. No error text, payload or job id. Reads per answer: at most 2 × 201 jobs + 400 lookups + 400 appointments + 50 patients = 1252 (none when nothing failed). One new composite index, `outbox_jobs (idempotencyKey, status, createdAt)`, which must be built before this route answers (it needs a deploy window). Closed while the booking page is paused. |
| Announcement | `AnnouncementPublicResponseSchema`, `AnnouncementDraftResponseSchema`, `SaveAnnouncementRequestSchema` | `AnnouncementApplicationService` → `FirestoreAnnouncementRepository` (one transaction: the single `announcements/current` document, audit, idempotency record; no outbox) | IP-001 fail-closed `GET /v1/announcement` (anonymous, rate limited), `GET /v1/announcement/draft` and `PUT /v1/announcement` (OWNER-ANSWERS-2026-12-17). `manage_announcement` for manager/system_admin; every other role gets 403 before any read. The public read returns only a published `{ title, body, updatedAt }` or `{ announcement: null }`; a draft, a missing, unreadable or failing read all answer `null` (logged as `ANNOUNCEMENT_RECORD_UNREADABLE` / `ANNOUNCEMENT_READ_FAILED`, never with the words). Not marked readable during a pause, so a paused booking page also hides it. Title 1 to 40 and body 1 to 200 characters, plain text (body may break lines with LF), control and invisible characters refused, never parsed as HTML. `PUT` body `{ idempotencyKey, expectedRevision, status: draft\|published, title, body }`; a stale revision is 409 `CONFLICT` (domain code `SCHEDULE_VERSION_CONFLICT`), the same key with other content is 409 `IDEMPOTENCY_MISMATCH`. An exact replay answers 200 with what is stored **now**, which may be somebody else's later save: a client compares it with what it sent before saying "saved". Audit `announcement_saved` carries status, revision and length only. Default 503. Not public production; D-002 stays pending. |
| Calendar event takeover (HANDMADE-TITLE-2026-12-14, OWNER-S1S4 O10-O12) | optional `calendarCandidateId` on `CreateAppointmentRequestSchema`; `CalendarTakeoverNoticesResponseSchema`, `AcknowledgeCalendarTakeoverRequestSchema` / `AcknowledgeCalendarTakeoverResponseSchema` | `AppointmentApplicationService.create` → `reserveBooking` (`readTakeover`, `writeTakeover`); `CalendarTakeoverNoticeApplicationService` → `FirestoreCalendarTakeoverNoticeRepository` | IP-001 fail-closed. `calendarCandidateId` is judged before any read for a signed-in manager, front_desk or system_admin (others: 403). The create transaction reads the candidate, its mirror, the live Calendar configuration and the one-takeover-per-event claim, then writes the booking, the `calendar_event_takeovers/{appointmentId}` link (`pending`), the `calendar_event_takeover_events/{sha256(source, event)}` claim (`create`), the candidate (`accepted`) and a `calendar_candidate_accepted` audit event, or nothing: the event must be exactly the slot (start and end), still at the etag the candidate saw, not deleted and not already a booking or a closed time. Refusals are 409 with `CALENDAR_TAKEOVER_TIME_DIFFERS`, `CALENDAR_TAKEOVER_EVENT_CHANGED`, `CALENDAR_TAKEOVER_EVENT_IN_USE` or `CALENDAR_TAKEOVER_NOT_AVAILABLE`; an expired or paused Calendar window is 503. No Calendar call in the transaction: the worker takes the event over when it runs the booking's job: it reads the event, recognises its own marker, and writes or deletes with `If-Match`; a 5xx or a dropped connection is retried by the outbox like any other failure, since a rerun is never a blind write. Deleting a booking whose link is still `pending` looks at the event too (a write may have landed unrecorded): our marker means it is deleted (unless staff made it recurring: the series is kept and listed as `delete_blocked`), no marker means it is left alone and listed as `never_taken_over`. `GET /v1/appointments/calendar-takeover-notices` lists links the worker could not take over or delete (`manual_required`; reason codes `recurring_or_all_day`, `event_gone`, `changed_since_approval`, `forbidden`, `not_ours`, `delete_blocked` and `never_taken_over`, the last meaning the booking was deleted before the worker ever wrote the original event, which is still on the calendar untouched; appointment time and patient name when known, and still listed with neither once the appointment or patient is permanently deleted; newest first, at most 50, `truncated` beyond) for manager, front_desk and system_admin; `POST /v1/appointments/calendar-takeover-notices/:appointmentId/acknowledge` (empty body, 200) records who pressed "知道了" and when on the link itself, once. One equality query on `state`, no composite index. Closed while the booking page is paused. The first acknowledgement writes, in the same transaction, one audit event `calendar_takeover_notice_acknowledged` (actor, time, appointment id, the link's `manualReason` as `reasonCode`, correlation id; `before` and `after` null); pressing again writes nothing (OWNER-ANSWERS-2026-12-27). |
| Follow-up decision | `RecordFollowUpRequestSchema` / `RecordFollowUpResponseSchema` | `AppointmentApplicationService.recordFollowUp` → `planFollowUpDecision` (validates the target against the published follow-up grid and plans a separate reminder projection) | IP-001 fail-closed `POST /v1/bookings/:id/follow-up`. `decide_follow_up` for front_desk/manager/system_admin; patient, consultant and physician denied. Default 503. Browser categories/tags, free-text note, certificate count and case-manager shortcut stay off the command (D-001～D-003/D-007/D-014). Not public production; D-004 stays pending. |
| Schedule publish | `PublishScheduleRequestSchema` / `PublishScheduleResponseSchema` | `ScheduleApplicationService.publish` → `planSchedulePublication` (optimistic version check + orphan-appointment guard; lazy slot docs) | IP-001 fail-closed `POST /v1/schedule/publish`, `GET /v1/schedule`, `GET /v1/slots`. Manager/system_admin publish; listing uses `create_appointment` scope `any`. Default 503. Not public production; D-004 stays pending. |
| Case assignment / reassignment | `AssignCaseManagerRequestSchema` / `AssignCaseManagerResponseSchema` | Future application mapping → `planCaseAssignment` (effective-dated; a reassignment closes the prior period and never overwrites it) | Unrouted Stage 0 schema; patient-merge review, effective dating and action roles remain D-007; use approved D-006 security baseline |
| Payroll close / adjustment | `ClosePayrollPeriodRequestSchema` / `RecordPayrollAdjustmentRequestSchema` / `PayrollPeriodSnapshotSchema` | Future application mapping → `planPayrollPeriodClose` + `planPayrollAdjustment` (lock the period; the snapshot is then frozen and reasoned adjustments accumulate in an append-only ledger) | Unrouted Stage 0 schema; finance rule version, lock owner and roles pending D-007/D-008; use approved D-006 security baseline |
| Surgery / encounter / clinical follow-up | None | Expansion S inventory only | No contract or route; fields, medical owner, correction and retention pending D-001～D-003/D-014; use approved D-006 identity/session baseline |
| Patient payment / refund / staff settlement | None | Expansion S ledger inventory only | No contract or route; accounting authority, money invariants and field scopes pending D-008/D-015; use approved D-006 identity/session baseline |
| Calendar inbound change candidate / review | None for production | Expansion S reconciliation inventory only | Production inbound remains unrouted; matching, reviewer identity, conflict, delete semantics and approval metadata remain pending production D-009/D-016. CAL-PILOT candidate review is the register's synthetic-only exception in the routed-surfaces table, not this production row. |

No controller may infer a missing schema from the browser implementation. A
row moves from “inventory only” to executable only when its decision
dependency is approved, strict request/response schemas exist, the domain
invariant and application mapping are tested, and its authorization,
idempotency, audit and error behavior are defined.

## Audit v2

`AuditEventV2Schema` is an internal persistence/evidence contract rather than
an exposed API response. It requires:

```text
eventId, occurredAt, actorId, actorRole, action,
resourceType, resourceId, before, after, reasonCode,
result, correlationId, source, policyVersion, schemaVersion
```

For appointment events, `before` and `after` contain only `status` and
`slotId`. The strict schema rejects patient/contact fields and free text.
Audit writes use Firestore transaction `create`, so an existing event cannot
be updated through the booking repository.

## Internal-test return lookup rate limits

The gated internal-test route applies the following existing fixed-window
policies from `packages/domain/src/rate-limit-parameters.ts`; these are not
production launch authority:

| Boundary | Limit | Window | Additional lock | First denial in a fresh bucket |
| --- | ---: | ---: | --- | --- |
| Every lookup request, per derived source IP | 60 | 1 minute | None | 61st request |
| Failed lookup, per opaque lookup identity and source IP | 5 | 15 minutes | 15 minutes from the fifth failure | 6th eligible failure |
| Lookup attempt, per opaque phone identity only (any birth date, any source IP) | 3 | 30 minutes | None beyond the window | 4th attempt that is not released by a successful lookup |

`ReturnLookupController` consumes its source quota before authentication,
parsing and lookup; presented credentials must pass authentication.
`AppointmentApplicationService.lookupReturn` checks the pair + IP failure lock
(row 2) and, before directory access, reserves one slot of the phone-only
bucket (row 3); the slot is released only after a successful lookup, so a
"not found" or a failed lookup stays counted (WP-B2B-2026-12-08;
`LOOKUP_IDENTITY_LIMIT` and `LOOKUP_IDENTITY_WINDOW_MS` in
`packages/domain/src/rate-limit-parameters.ts`;
`WpB2RateLimiter.assertLookupAllowed`). Row 2 is consumed only after a lookup
miss (`assertLookupFailure`). Row 3 is keyed by the phone alone, a Taiwan mobile
written with `09` or with its country code being one phone
(OWNER-ANSWERS-2026-12-28), so it holds
across source IPs, devices and birth-date guesses: from the 4th unreleased
attempt within 30 minutes the route answers 429 with `Retry-After`. A
successful lookup consumes only the source bucket; the row 3 slot is released.
`WpB2RateLimiter` combines a process-local burst limiter with durable state.
The routed controller
requires the limiter. Session and credential failures use the same approved
5/15-minute policy per opaque credential identity and source IP, with lock
checks before authentication and failed authentication contributing to the
source quota. Credential identity is a one-way digest; malformed or ambiguous
credentials use a shared opaque failure bucket rather than a caller's asserted
actor. Successful authentication does not spend a failure bucket, and successful
identified writes retain the separate actor quota. Verified staff reads use the separate `identified_read` actor quota (role
taken only from the authentication result); patient and anonymous reads still
spend the source-IP quota. Before verification the
source-IP quota is consulted even for a prospective identified write: a
saturated shared IP may therefore be denied before its actor can be verified.
Read-only checks do not increment counters, renew locks or move TTL. A check
consults committed counters (including a legacy lock), and does not reserve a
failure slot: concurrent requests already admitted before a failure is recorded
may still be in flight. Failure consumption remains transactional.

An exhausted quota returns `RATE_LIMITED` (429) with `Retry-After` in whole
seconds when available. After the Firestore SDK's transaction retries, exhausted transaction contention
or another durable store error fails closed as `SERVICE_UNAVAILABLE` (503)
without provider details or a limiter retry-duration header. The derived IP
depends on the configured trusted-proxy chain and is not a substitute for the
identity boundary or proof of an individual's identity.

Durable entries in `rate_limit_state` use `v2.` followed by SHA-256 of the
full policy-qualified bucket key. A first v2 write can carry forward a legacy
counter or lock. Full keys that shared a legacy alias can inherit the same active
legacy state, then advance independently. The legacy document stays untouched.

`purgeAt` is a Firestore Timestamp at the later of the fixed-window end and the lock end.
Logical expiry follows the window and lock timestamps even if the document is
still present. Physical deletion depends on a separately authorised Firestore TTL
policy and its asynchronous processing. Legacy rows without `purgeAt` remain
outside this TTL field contract.

The [2026-11-26 C1 readback](../reviews/2026-11-26-c1-freeze-window-readback.md)
recorded a 429 on the eighth consecutive failed lookup for one identity. The
table above defines the individual buckets. The existing opaque lookup key is
not a claim of keyed HMAC protection; D-08's keyed design and any migration of
that index remain separate work.

## Error envelope

All future errors use `ApiErrorResponseSchema`:

```json
{
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "A safe, user-facing explanation.",
    "correlationId": "opaque-request-id"
  }
}
```

A conflict may add an optional stable `reason` code (for example
`PATIENT_HAS_UPCOMING_APPOINTMENT`) next to `code`; the status is unchanged.
Reasons that reveal a patient's state (`ACTIVE_BOOKING_LIMIT`,
`PHONE_ACTIVE_BOOKING_LIMIT`,
`PATIENT_IDENTITY_AMBIGUOUS`, `FOLLOW_UP_ALREADY_SCHEDULED`,
`FOLLOW_UP_NOT_ENTITLED`, `FOLLOW_UP_NEEDS_PATIENT_LIST`,
`PATIENT_LEGAL_HOLD`, `PATIENT_NOT_ARCHIVED`,
`PATIENT_RETENTION_PERIOD_ACTIVE`, `PATIENT_ALREADY_ARCHIVED`, `PATIENT_ARCHIVED`,
`SYNTHETIC_PATIENT_ALREADY_BOOKED`, `CALENDAR_TAKEOVER_TIME_DIFFERS`,
`CALENDAR_TAKEOVER_EVENT_CHANGED`, `CALENDAR_TAKEOVER_EVENT_IN_USE`,
`CALENDAR_TAKEOVER_NOT_AVAILABLE`, `PATIENT_ACTIVE_RECORD_EXISTS`,
`PATIENT_MERGE_BOOKING_LIMIT`, `PATIENT_MERGE_FOLLOW_UPS_CONFLICT`,
`PATIENT_MERGE_OTHER_ACTIVE_RECORD`, `PATIENT_RECORD_MERGED`,
`PATIENT_RECORD_UNREADABLE`, `IDENTITY_REVIEW_OLD_RECORD_EXISTS`,
`IDENTITY_REVIEW_RECORD_LIMIT`, `FOLLOW_UP_NEWER_VISIT`, `FOLLOW_UP_CHANGED`, `CONSULTANT_CHANGED`,
`CALENDAR_TAKEOVER_NOTICE_CHANGED`) are sent only to a
signed-in manager, front-desk or system_admin caller; anonymous and patient callers keep the
generic message and status. No message carries an id, name or phone.

Two people change one booking (OWNER-ANSWERS-2026-12-28): the first one counts.
A request may say what its screen showed, and is refused with nothing written
when that is no longer so. The message says what the booking is now.

| Field | Routes | Compared with | Reason (409) |
| --- | --- | --- | --- |
| `seen: { slotId, status }` | cancel, arrive, complete, complete-without-card, no-show, reschedule, delete | the stored time and status, never the note or the consultant | `APPOINTMENT_CHANGED` |
| `seenFollowUp: { decision, dueAt } \| null` | follow-up | the stored instruction; asking for what is already stored passes | `FOLLOW_UP_CHANGED` |
| `seenConsultantId: id \| null` | consultant | the stored consultant; asking for the same one passes | `CONSULTANT_CHANGED` |

All three are optional and absent means not compared, so a page opened earlier
works as before. They are not part of the idempotency hash, and a recorded key
is answered with its first result before anything is compared: a retry of a
request that did go through is never taken for somebody else's change.
`APPOINTMENT_CHANGED` also reaches the patient who owns the booking, after the
ownership check; the other two only staff. Requests are strict, so deploy the API
before a page that sends these. To roll back, take the page back first and then
the API: an older API answers `seen` with a 400, which stops online cancelling and
moving, also for a page that was left open until it is loaded again. `seenRecordedAt` on the Calendar takeover
acknowledgement is accepted and not compared yet.

`PHONE_ACTIVE_BOOKING_LIMIT` (409, OR-22) means the phone already has one
unattended appointment ahead, however the same Taiwan mobile was written
(`phoneNumberForms`, OWNER-ANSWERS-2026-12-28). Booking creation refuses it for every caller,
staff included. Moving a past appointment to a future slot and restoring a
no-show that is still ahead are judged the same way. When the stored state
cannot prove that the phone is free, every caller gets the generic 409 without
a reason.

A schedule publication that adds a day off, extra hours or a closed time on a
date already over in Taipei is refused with `VALIDATION_FAILED` and a sentence of
its own, without a reason code. Today may be added. A past entry of the published
schedule may stay as it is; changing it, or adding another on that day, is
refused too. A busy time adopted through Calendar review is not judged.

`correlationId` is opaque and must never be a phone number, email address,
calendar event ID, access token or patient identifier.

### Reserved transport mapping

This is the complete v1 error-code inventory. The global `ApiExceptionFilter`
maps errors from every routed controller, appointment routes included, through
`mapErrorToApiResponse`; controllers must not add their own mapping or expose a
domain message, stack trace, SDK error or identifier in `message`.

| API code | HTTP | Source / domain mapping |
| --- | ---: | --- |
| `VALIDATION_FAILED` | 400 | Zod parse failure; `INVALID_TIMESTAMP`, `INVALID_VALUE` |
| `AUTHENTICATION_REQUIRED` | 401 | Missing or invalid server authentication context |
| `AUTHORIZATION_DENIED` | 403 | Policy denial; `COMPLETION_NOT_AUTHORIZED` |
| `STEP_UP_REQUIRED` | 403 | A sensitive operation needs a fresh staff step-up verification |
| `STEP_UP_NOT_ENROLLED` | 403 | The staff member has no authenticator set up |
| `STEP_UP_LOCKED` | 403 | Step-up verification is temporarily locked |
| `STEP_UP_INVALID` | 403 | Wrong or already used step-up code |
| `POLICY_ACCEPTANCE_REQUIRED` | 428 | Missing decision-approved privacy-notice / acceptance flow |
| `NOT_FOUND` | 404 | `APPOINTMENT_NOT_FOUND`, `SLOT_NOT_FOUND` after resource-scope policy |
| `CONFLICT` | 409 | State/capacity/guard/assignment/payroll conflicts, including `APPOINTMENT_NOT_CONFIRMABLE`, `APPOINTMENT_NOT_CANCELLABLE`, `BOOKING_KIND_MISMATCH`, `CANCELLATION_WINDOW_CLOSED`, `DUPLICATE_ACTIVE_BOOKING`, `INVALID_ASSIGNMENT`, `PATIENT_BOOKING_GUARD_MISMATCH`, `PAYROLL_DUPLICATE_CREDIT`, `PAYROLL_NOT_ELIGIBLE`, `PAYROLL_PERIOD_ALREADY_CLOSED`, `PAYROLL_PERIOD_NOT_CLOSED`, `SLOT_UNAVAILABLE`, `TRANSITION_NOT_ALLOWED` |
| `IDEMPOTENCY_MISMATCH` | 409 | `IDEMPOTENCY_KEY_REUSED` |
| `RATE_LIMITED` | 429 | API rate-limit / anti-automation boundary |
| `INTERNAL_ERROR` | 500 | Unexpected fault; generic safe message and server correlation only |
| `SERVICE_UNAVAILABLE` | 503 | Maintenance gate or temporarily unavailable required dependency |

A 4xx that the HTTP layer raises itself and that has no row of its own above,
such as an unsupported or oversized request body, answers 400
`VALIDATION_FAILED`.

Authentication and resource-scope checks happen before existence-sensitive
mapping so that `NOT_FOUND` cannot become a patient or appointment enumeration
oracle.


### WP-B2 / WP-B2A request and lookup quota parameters

The executable parameter authority is
`packages/domain/src/rate-limit-parameters.ts`; request enforcement is
`apps/api/src/platform/runtime/wp-b2-rate-limiter.ts`. These are independent
of D-006's authorization-code control and do not weaken it:

| Boundary | Limit and window | Extended lock |
| --- | --- | --- |
| Unauthenticated canonical source IP | 60 requests / 60 seconds | None |
| Verified account writes | 30 writes / 60 seconds | None |
| Verified staff reads (`manager`, `front_desk`, `system_admin`), per actor; no shared-IP quota (STAFF-READ-QUOTA-2026-11-30) | 60 reads / 60 seconds | None |
| Failed lookup/auth, canonical source IP | 5 failures / 15 minutes | 15 minutes |
| Failed lookup, opaque phone identity across source IPs | 3 failures / 30 minutes | None |

IP and lookup-identity controls are both applied. A client-claimed account,
phone, MonthDay or bearer string is not a verified account quota key. Phone,
MonthDay, raw tokens and cookie values must not appear in limiter document
IDs. Numeric IPv6 aliases identify the same full host address; distinct
hosts are not silently aggregated into an owner-unapproved subnet policy.
These source contracts do not prove applied ingress/proxy configuration.

The full-key limiter namespace preserves a legacy counter/lock only when its
legacy spelling matches. An IPv6 normalization cutover therefore requires an
approved quiesced deployment interval covering every active legacy window
and lock, or an approved alias/data transition. Do not overlap old and new
writers or claim that this local source change performs that transition.

## Paused booking page: what staff can still read (OWNER-ANSWERS-2026-12-17)

While `platform_controls/maintenance` says `underMaintenance: true` (a well-formed document), every route is 503 except `GET /v1/health*` and the handlers marked `@ReadableDuringMaintenance()`: `GET /v1/bookings`, `GET /v1/bookings/:id`, `GET /v1/contacts`, `GET /v1/consultants`, `GET /v1/schedule`, `GET /v1/announcement/draft` (managers and maintainers, as always), `GET /v1/calendar-session/me` and `GET /v1/calendar-session/client-config`. A marked read answers with `X-Clinic-Maintenance: on`; the page is same-origin, so the browser can read the header. So does the 503 of an explicit pause, whose request was stopped before its handler ran and changed nothing; its message is `目前暫停線上預約，請來電 02-2577-1314。` (OWNER-ANSWERS-2026-12-28). A 503 whose control is unreadable, missing or malformed carries neither, and a caller must not read a pause into it. A marked route that customers can also reach (`bookings`, `schedule`, `announcement/draft`) answers a patient, an anonymous caller or an unknown role with 503 right after authentication. HEAD, every write, login, code issue, slots and the customer lookup stay 503. Sign-out (`DELETE /v1/calendar-session`, the only handler marked `@SignOutDuringMaintenance()`) is admitted in the same states as the marked reads, so staff who can still read can always end that session; like them it is 503 when the control cannot be read. Sign-out revokes the account's sign-in on every device, and sign-in stays closed until the pause ends. An unreadable, missing or malformed control stays 503 for everything.
