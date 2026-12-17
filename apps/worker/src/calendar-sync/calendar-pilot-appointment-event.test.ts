import { parseCalendarEntry } from '@beauessence/domain';
import { describe, expect, it } from 'vitest';

import { appointmentWriteEvent } from './calendar-pilot-appointment-event.js';

const appointment = {
  patientCode: 'A17',
  bookingKind: 'initial' as const,
  serviceId: 'service_snoring' as const,
  startsAt: '2030-01-02T04:00:00.000Z',
  endsAt: '2030-01-02T04:30:00.000Z'
};

describe('appointmentWriteEvent', () => {
  it('writes a confirmed appointment busy, with the plain title', () => {
    expect(
      appointmentWriteEvent(
        'event_alpha',
        'link_alpha',
        'confirmed',
        appointment
      )
    ).toMatchObject({
      title: '[預約] A17｜初診｜止鼾',
      transparency: 'opaque',
      linkId: 'link_alpha'
    });
  });

  it('writes a cancelled appointment free, behind the 取消 word, at the same time', () => {
    expect(
      appointmentWriteEvent(
        'event_alpha',
        'link_alpha',
        'cancelled',
        appointment
      )
    ).toMatchObject({
      title: '取消｜[預約] A17｜初診｜止鼾',
      transparency: 'transparent',
      startsAt: appointment.startsAt,
      endsAt: appointment.endsAt
    });
  });

  // The sync reads our own cancelled event back. An unreadable title of a
  // cancelled appointment is the existing "matches the record" case, so it
  // opens no candidate; it must never parse as a bookable appointment.
  it('leaves a title the inbound parser does not take as an appointment', () => {
    const { title } = appointmentWriteEvent(
      'event_alpha',
      'link_alpha',
      'cancelled',
      appointment
    );
    expect(parseCalendarEntry({ summary: title }, new Set(['A17'])).ok).toBe(
      false
    );
  });
});
