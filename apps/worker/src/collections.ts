// Firestore collection names the worker reads or writes in more than one place.
// Keep them literal in these objects and use them as `OBJECT.name` in a query:
// scripts/firestore-index-plan.mjs resolves that form, not a second alias.

export const CLINIC_COLLECTIONS = {
  appointments: 'appointments',
  patients: 'patients',
  outboxJobs: 'outbox_jobs',
  followUps: 'follow_ups',
  followUpState: 'patient_follow_up_states',
  calendarTakeovers: 'calendar_event_takeovers',
  calendarTakeoverClaims: 'calendar_event_takeover_events'
} as const;

export const CALENDAR_PILOT_COLLECTIONS = {
  configuration: 'calendar_pilot_configuration',
  sources: 'calendar_pilot_sources',
  patients: 'calendar_pilot_patients',
  mirrors: 'calendar_pilot_mirrors',
  candidates: 'calendar_pilot_candidates',
  preflights: 'calendar_pilot_preflights',
  appointments: 'calendar_pilot_appointments',
  projections: 'calendar_pilot_projections',
  outbox: 'calendar_pilot_outbox',
  auditEvents: 'calendar_pilot_audit_events',
  leaseRecovery: 'calendar_pilot_lease_recovery'
} as const;
