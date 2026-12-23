# Contracts Package

Versioned Zod schemas and inferred TypeScript DTOs shared by API, worker and
web code. `docs/architecture/api-v1-contract.md` is the human-readable map.

Schemas must minimise patient data and reject unexpected free-text fields. They
are not an authorization mechanism: the API service still owns authentication,
role checks, idempotency and audit behavior.

`CreateAppointmentRequestSchema` is the body of `POST /v1/bookings`. Its optional
`intake` carries the minimised patient details (name, phone, birth month and day,
nationality) and `onBehalfPatientId` is staff only. Actor, role, verified patient
ID and timestamps are absent by design; the server supplies them.

`AuditEventV2Schema` is the executable append-only audit envelope. Its
`before`/`after` appointment state accepts only `status` and `slotId`; strict
parsing rejects patient identifiers, contact fields and arbitrary free text.
The real role identifiers, reason codes, policy versions, retention and read
permissions remain decision-gated.
