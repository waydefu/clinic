import { BUSINESS_DELIVERY_COLLECTIONS } from '../../business-delivery/usage-events.js';
import { PHONE_BOOKING_GUARDS } from '../phone-booking-guards.js';

export const COLLECTIONS = {
  slots: 'slots',
  appointments: 'appointments',
  patientBookingGuards: 'patient_booking_guards',
  phoneBookingGuards: PHONE_BOOKING_GUARDS,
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
