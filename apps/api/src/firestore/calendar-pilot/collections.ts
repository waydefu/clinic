// Collection names of the Calendar pilot, for the API. Use them as
// `CALENDAR_PILOT_COLLECTIONS.name` in a query: scripts/firestore-index-plan.mjs
// resolves that form, not a second alias.
export const CALENDAR_PILOT_COLLECTIONS = {
  configuration: 'calendar_pilot_configuration',
  sources: 'calendar_pilot_sources',
  preflights: 'calendar_pilot_preflights',
  candidates: 'calendar_pilot_candidates',
  mirrors: 'calendar_pilot_mirrors',
  projections: 'calendar_pilot_projections',
  blocks: 'calendar_pilot_availability_blocks',
  appointments: 'calendar_pilot_appointments',
  patientGuards: 'calendar_pilot_patient_guards',
  patients: 'calendar_pilot_patients',
  idempotency: 'calendar_pilot_idempotency',
  audits: 'calendar_pilot_audit_events',
  outbox: 'calendar_pilot_outbox'
} as const;
