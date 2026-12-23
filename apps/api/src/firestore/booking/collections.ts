import { BUSINESS_DELIVERY_COLLECTIONS } from '../../business-delivery/usage-events.js';

export const COLLECTIONS = {
  slots: 'slots',
  appointments: 'appointments',
  patientBookingGuards: 'patient_booking_guards',
  /**
   * `phone_booking_guards/{key}` (OR-22): the appointments a phone still has
   * ahead. The key is an unkeyed hash of the phone digits (O6), so it must stay
   * inside the database: never in a log, URL, response or error. The document
   * holds appointment ids and a time only.
   */
  phoneBookingGuards: 'phone_booking_guards',
  auditEvents: 'audit_events',
  outboxJobs: 'outbox_jobs',
  idempotencyKeys: 'idempotency_keys',
  schedules: 'schedules',
  followUps: 'follow_ups',
  followUpState: 'patient_follow_up_states',
  consultants: 'consultants',
  announcements: 'announcements',
  // Written in the reserve transaction for CP-03 (ADR-0008); listed here so
  // every suite that wipes or snapshots booking state covers it too.
  businessDeliveryUsageEvents: BUSINESS_DELIVERY_COLLECTIONS.usageEvents
} as const;
