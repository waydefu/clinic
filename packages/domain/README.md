# Domain Package

Pure, deterministic clinic booking and payroll business rules. This package has
no database, HTTP, Firebase, Calendar, secret or framework dependency.

Current invariants include one-time slot reservation, the patient
self-cancellation cutoff (10:00 Asia/Taipei on the appointment day), completion
only from `arrived`, Asia/Taipei payroll periods and a deterministic
one-patient/one-manager/one-period credit key. The API layer must enforce the
resulting credit key inside a Firestore transaction, and its authorization layer
decides which role may complete a visit.

The booking planner also models the explicit active-booking guard written at
`patient_booking_guards/{patientId}`. The document is the patient-level
contention point and holds at most two unfinished appointment IDs. A third
booking is rejected; terminal transitions release exactly one matching ID, while
cancellation requests and reschedules retain the set. The package describes the
mutation but performs no database I/O.

Appointment planners emit privacy-minimised Audit v2 events containing the
server actor/role, action, resource, before/after state, reason/result,
correlation/source, policy version and `schemaVersion: 2`. The domain accepts
opaque role and policy identifiers but does not define clinic policy values.

`planBooking`, `planTransition` and `planReschedule` return the full set of
writes (appointment, slot, guard, audit, outbox, idempotency record) for the API
repository to apply in one Firestore transaction. The package keeps no state of
its own.
