import {
  calendarTransparencyForStatus,
  formatSyntheticAppointmentTitle,
  withCalendarStatusPrefix,
  type CalendarBookingKind,
  type CalendarServiceId
} from '@beauessence/domain';

import type { CalendarWriteEvent } from './google-sync-client.js';

export interface StoredAppointment {
  readonly patientCode: string;
  readonly bookingKind: CalendarBookingKind;
  readonly serviceId: CalendarServiceId;
  readonly startsAt: string;
  readonly endsAt: string;
}

/**
 * The event an appointment projects as: the booking title, or for a cancelled
 * booking the same title behind `取消｜`, free instead of busy
 * (CALENDAR-KEEP-EVENTS-2026-12-15). One place for the runtime job, the
 * reconciler and the activation copy, so they cannot drift apart.
 */
export function appointmentWriteEvent(
  eventId: string,
  linkId: string,
  status: 'confirmed' | 'cancelled',
  appointment: StoredAppointment
): CalendarWriteEvent {
  return {
    eventId,
    title: withCalendarStatusPrefix(
      status,
      formatSyntheticAppointmentTitle({
        patientCode: appointment.patientCode,
        bookingKind: appointment.bookingKind,
        serviceId: appointment.serviceId
      })
    ),
    transparency: calendarTransparencyForStatus(status),
    startsAt: appointment.startsAt,
    endsAt: appointment.endsAt,
    linkId
  };
}
