import { afterEach, describe, expect, it } from 'vitest';

import {
  calendarEventIdForAppointment,
  calendarEventIdForFollowUp
} from './calendar-event-id.js';
import {
  assertClinicCalendarPayloadAllowlist,
  buildClinicCalendarEventBody,
  buildClinicRescheduledEventBody,
  calendarServiceWord,
  calendarPayloadForbiddenKeys,
  calendarPayloadUsesAllowlistedEventKeys,
  clinicProjectionVersion,
  extractCalendarAllDay,
  extractCalendarEventRange,
  formatClinicAppointmentTitle,
  formatClinicCalendarSummary,
  inboundFieldAllowlist,
  isOnBookingKindGrid,
  isSelfProjectedCalendarEcho,
  isCalendarLinkId,
  isSelfProjectedFollowUpReminder,
  resolveCalendarEventIdentity
} from './calendar-projection.js';
import { SERVICE_LABELS } from './business-delivery-export.js';
import { planCalendarInboundDetection } from './calendar-inbound-review.js';

const EVENT_ID = calendarEventIdForAppointment('appointment_001');

const body = () =>
  buildClinicCalendarEventBody({
    eventId: EVENT_ID,
    appointmentId: 'appointment_001',
    appointmentStatus: 'confirmed',
    bookingKind: 'initial',
    startsAt: '2030-01-02T04:00:00.000Z',
    endsAt: '2030-01-02T05:00:00.000Z',
    colorId: '10',
    clinicName: '一森渼診所',
    clinicAddress: '臺北市松山區光復北路112號2樓',
    correlationId: 'corr_calendar_001'
  });

describe('clinic Calendar projection allowlist', () => {
  it('formats approved appointment title fields and sanitizes note newlines', () => {
    expect(
      formatClinicAppointmentTitle({
        bookingKind: 'initial',
        itemId: 'service_snoring',
        name: '合成患者甲',
        phoneDigits: '99999999',
        birthMonthDay: '--05-20',
        patientNote: '流程詢問\r\n時段確認'
      })
    ).toBe('止鼾初診/合成患者甲99999999 0520/流程詢問 時段確認');
    expect(
      formatClinicAppointmentTitle({
        bookingKind: 'follow_up',
        itemId: 'unknown_service',
        name: '合成患者乙',
        phoneDigits: '99999999',
        birthMonthDay: '--02-29',
        patientNote: '  '
      })
    ).toBe('回診/合成患者乙99999999 0229');
    expect(
      formatClinicAppointmentTitle({
        bookingKind: 'initial',
        itemId: 'service_aesthetic',
        name: '合成患者丙',
        phoneDigits: '99999999',
        birthMonthDay: '--05-20'
      })
    ).toBe('醫美初診/合成患者丙99999999 0520');
    expect(
      formatClinicAppointmentTitle({
        bookingKind: 'initial',
        itemId: '__proto__',
        name: '合成患者丙',
        phoneDigits: '99999999',
        birthMonthDay: '--05-20'
      })
    ).toBe('初診/合成患者丙99999999 0520');
  });

  it('has a word for every item the clinic can book', () => {
    expect(
      Object.fromEntries(
        Object.keys(SERVICE_LABELS).map((itemId) => [
          itemId,
          calendarServiceWord([itemId])
        ])
      )
    ).toEqual({
      service_snoring: '止鼾',
      service_aesthetic: '醫美',
      procedure_septum: '止鼾',
      procedure_turbinate_rf: '止鼾',
      procedure_turbinate_cautery: '止鼾',
      procedure_posterior_nasal_nerve: '止鼾',
      procedure_soft_palate: '止鼾'
    });
  });

  it.each([
    [[], ''],
    [['procedure_unknown', '__proto__'], ''],
    [['procedure_unknown', 'procedure_septum'], '止鼾'],
    [['service_aesthetic', 'procedure_septum'], '醫美']
  ])('takes the word of the first item that has one: %j', (itemIds, word) => {
    expect(calendarServiceWord(itemIds)).toBe(word);
  });

  it('says 止鼾 for an operation in a reminder and in what a move leaves', () => {
    const title = formatClinicAppointmentTitle({
      bookingKind: 'follow_up',
      itemId: 'procedure_septum',
      name: '合成患者甲',
      phoneDigits: '99999999',
      birthMonthDay: '--05-20'
    })!;
    const event = { ...body(), clinicName: '', clinicAddress: '' };
    expect(
      buildClinicCalendarEventBody({
        eventId: event.id,
        appointmentId: 'appointment_001',
        appointmentStatus: 'follow_up_required',
        bookingKind: 'follow_up',
        startsAt: event.start.dateTime,
        endsAt: event.end.dateTime,
        colorId: event.colorId,
        clinicName: '',
        clinicAddress: '',
        correlationId: 'corr_calendar_001',
        title
      }).summary
    ).toBe('待約｜止鼾回診/合成患者甲99999999 0520');
    expect(
      buildClinicRescheduledEventBody({
        eventId: event.id,
        bookingKind: 'follow_up',
        startsAt: event.start.dateTime,
        endsAt: event.end.dateTime,
        colorId: event.colorId,
        clinicName: '',
        clinicAddress: '',
        correlationId: 'corr_calendar_001',
        title
      }).summary
    ).toBe('改期｜止鼾回診/合成患者甲99999999 0520');
  });

  it('omits an appointment title when required fields are missing or invalid', () => {
    const valid = {
      bookingKind: 'initial',
      name: '合成患者甲',
      phoneDigits: '99999999',
      birthMonthDay: '--05-20'
    };
    expect(
      formatClinicAppointmentTitle({
        bookingKind: valid.bookingKind,
        phoneDigits: valid.phoneDigits,
        birthMonthDay: valid.birthMonthDay
      })
    ).toBeUndefined();
    expect(
      formatClinicAppointmentTitle({
        bookingKind: valid.bookingKind,
        name: valid.name,
        birthMonthDay: valid.birthMonthDay
      })
    ).toBeUndefined();
    expect(
      formatClinicAppointmentTitle({
        bookingKind: valid.bookingKind,
        name: valid.name,
        phoneDigits: valid.phoneDigits
      })
    ).toBeUndefined();
    expect(
      formatClinicAppointmentTitle({ ...valid, phoneDigits: '1234' })
    ).toBeUndefined();
    expect(
      formatClinicAppointmentTitle({ ...valid, birthMonthDay: '--02-30' })
    ).toBeUndefined();
  });

  it('never includes full birth year, identity-document fields, or nationality in a title', () => {
    const title = formatClinicAppointmentTitle({
      bookingKind: 'initial',
      itemId: 'service_snoring',
      name: '合成患者甲',
      phoneDigits: '99999999',
      birthMonthDay: '--05-20',
      patientNote: '流程詢問'
    });
    expect(title).toBe('止鼾初診/合成患者甲99999999 0520/流程詢問');
    expect(title).not.toContain('1990');
    expect(title).not.toContain('合成證件字串');
    expect(title).not.toContain('synthetic-nationality');
  });

  it('uses an approved title with the existing operational status prefix', () => {
    const payload = buildClinicCalendarEventBody({
      eventId: EVENT_ID,
      appointmentId: 'appointment_001',
      appointmentStatus: 'arrived',
      bookingKind: 'initial',
      startsAt: '2030-01-02T04:00:00.000Z',
      endsAt: '2030-01-02T05:00:00.000Z',
      colorId: '10',
      clinicName: '一森渼診所',
      clinicAddress: '合成地址',
      correlationId: 'corr_calendar_001',
      title: '止鼾初診/合成患者甲99999999 0520'
    });
    expect(payload.summary).toBe('✅到診｜止鼾初診/合成患者甲99999999 0520');
    const completedPayload = buildClinicCalendarEventBody({
      eventId: EVENT_ID,
      appointmentId: 'appointment_001',
      appointmentStatus: 'completed',
      bookingKind: 'initial',
      startsAt: '2030-01-02T04:00:00.000Z',
      endsAt: '2030-01-02T05:00:00.000Z',
      colorId: '10',
      clinicName: '一森渼診所',
      clinicAddress: '合成地址',
      correlationId: 'corr_calendar_001',
      title: '止鼾初診/合成患者甲99999999 0520'
    });
    expect(completedPayload.summary).toBe(
      '已到診｜止鼾初診/合成患者甲99999999 0520'
    );
  });

  it('keeps confirmed titles on the existing clinic Canon', () => {
    expect(
      formatClinicCalendarSummary({
        clinicName: '一森渼診所',
        bookingKind: 'initial',
        appointmentStatus: 'confirmed'
      })
    ).toBe('一森渼診所 初診');
  });

  it('patches arrived and completed onto the same title family without deleting', () => {
    expect(
      formatClinicCalendarSummary({
        clinicName: '一森渼診所',
        bookingKind: 'follow_up',
        appointmentStatus: 'arrived'
      })
    ).toBe('✅到診｜一森渼診所｜回診');
    expect(
      formatClinicCalendarSummary({
        clinicName: '一森渼診所',
        bookingKind: 'follow_up',
        appointmentStatus: 'completed'
      })
    ).toBe('已到診｜一森渼診所｜回診');
  });

  it('emits only allowlisted event keys and source markers', () => {
    const payload = body();
    expect(calendarPayloadUsesAllowlistedEventKeys(payload)).toBe(true);
    expect(calendarPayloadForbiddenKeys(payload)).toEqual([]);
    expect(() => assertClinicCalendarPayloadAllowlist(payload)).not.toThrow();
    expect(payload.extendedProperties.private.beauessenceSource).toBe(
      'clinic_db'
    );
    expect(payload.extendedProperties.private.beauessenceLinkId).toBe(
      'appointment_001'
    );
    expect(payload.description).toBe('');
  });

  it('refuses forbidden clinical, identity-document and money fields', () => {
    const payload = body();
    const smuggled = {
      ...payload,
      extendedProperties: {
        private: {
          ...payload.extendedProperties.private,
          dateOfBirth: '1990-01-01',
          diagnosis: 'synthetic-diagnosis',
          anesthesia: { notes: 'blocked' },
          paymentAmount: 1,
          nationalId: 'A123456789'
        }
      }
    };
    expect(calendarPayloadForbiddenKeys(smuggled)).toEqual(
      expect.arrayContaining([
        'dateOfBirth',
        'diagnosis',
        'anesthesia',
        'paymentAmount',
        'nationalId'
      ])
    );
    expect(() => assertClinicCalendarPayloadAllowlist(smuggled)).toThrow(
      /forbidden fields/
    );
  });

  it('ignores Calendar free-text fields that must not overwrite the patient record', () => {
    expect(
      inboundFieldAllowlist(['startsAt', 'description', 'notes', 'title'])
    ).toEqual({
      allowed: ['startsAt'],
      ignored: ['description', 'notes', 'title']
    });
  });
});

describe('clinic Calendar identity and echo skip', () => {
  it('resolves the deterministic appointment mapping from the event id', () => {
    expect(
      resolveCalendarEventIdentity({
        id: EVENT_ID,
        extendedProperties: {
          private: { beauessenceLinkId: 'appointment_001' }
        }
      })
    ).toMatchObject({
      appointmentId: 'appointment_001',
      logicalKind: 'appointment',
      linkId: 'appointment_001'
    });
  });

  // worker-calendar-sync-1-1 / F-1201-04: Google keeps the last private
  // properties and times on a deleted event; that delete is not our write.
  it('never takes a deleted event for an echo, even with the projected body', () => {
    const payload = body();
    expect(
      isSelfProjectedCalendarEcho({
        event: {
          id: payload.id,
          status: 'cancelled',
          start: payload.start,
          end: payload.end,
          extendedProperties: payload.extendedProperties
        },
        appointmentId: 'appointment_001',
        appointmentStatus: 'confirmed',
        startsAt: '2030-01-02T04:00:00.000Z'
      })
    ).toBe(false);
  });

  // CALENDAR-REMINDER-TITLE-2026-12-27: not a booking yet, and staff can tell.
  it('writes a follow-up reminder as free and 待約, and still takes it for an echo', () => {
    for (const title of ['止鼾回診/合成患者', undefined]) {
      const reminder = buildClinicCalendarEventBody({
        eventId: calendarEventIdForFollowUp('appointment_001'),
        appointmentId: 'appointment_001',
        appointmentStatus: 'follow_up_required',
        bookingKind: 'follow_up',
        startsAt: '2030-02-02T04:00:00.000Z',
        endsAt: '2030-02-02T04:30:00.000Z',
        colorId: '10',
        clinicName: '一森渼診所',
        clinicAddress: 'synthetic-location',
        correlationId: 'corr_followup_001',
        ...(title === undefined ? {} : { title })
      });
      expect(reminder.summary).toBe(
        title === undefined
          ? '待約｜一森渼診所｜回診'
          : '待約｜止鼾回診/合成患者'
      );
      expect(reminder.transparency).toBe('transparent');
      const selfProjectedEcho = isSelfProjectedFollowUpReminder({
        event: reminder,
        sourceAppointmentId: 'appointment_001'
      });
      expect(selfProjectedEcho).toBe(true);
      expect(
        planCalendarInboundDetection({
          selfProjectedEcho,
          appointmentId: 'appointment_001',
          logicalKind: 'follow_up_reminder',
          eventCancelled: false
        })
      ).toEqual({ action: 'skip_echo' });
    }
  });

  // domain-calendar-auth-2: a reminder links to the finished source visit, so
  // it cannot be compared with a live appointment like a booking event.
  it('recognises the worker-written follow-up reminder by its private markers', () => {
    const reminder = buildClinicCalendarEventBody({
      eventId: calendarEventIdForFollowUp('appointment_001'),
      appointmentId: 'appointment_001',
      appointmentStatus: 'follow_up_required',
      bookingKind: 'follow_up',
      startsAt: '2030-02-02T04:00:00.000Z',
      endsAt: '2030-02-02T05:00:00.000Z',
      colorId: '10',
      clinicName: '一森渼診所',
      clinicAddress: 'synthetic-location',
      correlationId: 'corr_followup_001'
    });
    const event = {
      id: reminder.id,
      start: reminder.start,
      end: reminder.end,
      extendedProperties: reminder.extendedProperties
    };
    expect(
      isSelfProjectedFollowUpReminder({
        event,
        sourceAppointmentId: 'appointment_001'
      })
    ).toBe(true);
    expect(
      isSelfProjectedFollowUpReminder({
        event,
        sourceAppointmentId: 'appointment_002'
      })
    ).toBe(false);
    expect(
      isSelfProjectedFollowUpReminder({
        event: { id: reminder.id, start: reminder.start, end: reminder.end },
        sourceAppointmentId: 'appointment_001'
      })
    ).toBe(false);
  });

  it('skips a self-projected outbound patch replay', () => {
    const payload = body();
    expect(
      isSelfProjectedCalendarEcho({
        event: {
          id: payload.id,
          start: payload.start,
          end: payload.end,
          extendedProperties: payload.extendedProperties
        },
        appointmentId: 'appointment_001',
        appointmentStatus: 'confirmed',
        startsAt: '2030-01-02T04:00:00.000Z'
      })
    ).toBe(true);
    expect(
      isSelfProjectedCalendarEcho({
        event: {
          id: payload.id,
          start: { dateTime: '2030-01-02T06:15:00.000Z' },
          end: { dateTime: '2030-01-02T06:45:00.000Z' },
          extendedProperties: payload.extendedProperties
        },
        appointmentId: 'appointment_001',
        appointmentStatus: 'confirmed',
        startsAt: '2030-01-02T04:00:00.000Z'
      })
    ).toBe(false);
    expect(
      clinicProjectionVersion({
        appointmentId: 'appointment_001',
        appointmentStatus: 'arrived',
        startsAt: '2030-01-02T04:00:00.000Z'
      })
    ).not.toBe(
      clinicProjectionVersion({
        appointmentId: 'appointment_001',
        appointmentStatus: 'confirmed',
        startsAt: '2030-01-02T04:00:00.000Z'
      })
    );
  });

  it('keeps follow_up on :15/:45 and rejects :30', () => {
    expect(isOnBookingKindGrid('2030-01-02T06:15:00.000Z', 'follow_up')).toBe(
      true
    );
    expect(isOnBookingKindGrid('2030-01-02T06:30:00.000Z', 'follow_up')).toBe(
      false
    );
    expect(isOnBookingKindGrid('2030-01-02T06:00:00.000Z', 'initial')).toBe(
      true
    );
  });
});

describe('calendar link and appointment id validation', () => {
  it.each(['', 'a b', 'a/b', '__name__', '__x__', 'a'.repeat(129), 'a.b'])(
    'rejects %j as a link id',
    (value) => {
      expect(isCalendarLinkId(value)).toBe(false);
    }
  );

  it('accepts a plain opaque id', () => {
    expect(isCalendarLinkId('appointment_001-A')).toBe(true);
    expect(isCalendarLinkId('_x')).toBe(true);
  });

  it('drops an unreadable private link instead of using it as an appointment id', () => {
    expect(
      resolveCalendarEventIdentity({
        id: 'manual-event',
        extendedProperties: { private: { beauessenceLinkId: 'a/b' } }
      })
    ).toEqual({});
    expect(
      resolveCalendarEventIdentity({
        id: 'manual-event',
        extendedProperties: { private: { beauessenceLinkId: '__name__' } }
      })
    ).toEqual({});
  });

  it('keeps a valid private link on an event id that does not decode, without an appointment id', () => {
    expect(
      resolveCalendarEventIdentity({
        id: 'manual-event',
        extendedProperties: { private: { beauessenceLinkId: 'legacy_001' } }
      })
    ).toEqual({ linkId: 'legacy_001' });
  });

  it('ignores a private link that names another appointment than the event id', () => {
    expect(
      resolveCalendarEventIdentity({
        id: EVENT_ID,
        extendedProperties: {
          private: { beauessenceLinkId: 'appointment_002' }
        }
      })
    ).toEqual({ appointmentId: 'appointment_001', logicalKind: 'appointment' });
  });

  it('gives no appointment id when the decoded key carries an unreadable one', () => {
    expect(
      resolveCalendarEventIdentity({
        id: calendarEventIdForAppointment('__name__')
      })
    ).toEqual({ logicalKind: 'appointment' });
  });
});

// `start.date` is inclusive and `end.date` exclusive:
// https://developers.google.com/workspace/calendar/api/v3/reference/events
describe('the days of an all-day event', () => {
  const allDay = (start: unknown, end: unknown) =>
    extractCalendarAllDay({
      id: 'synthetic_event',
      start: { date: start },
      end: { date: end }
    });
  const timeZone = process.env['TZ'];
  afterEach(() => {
    if (timeZone === undefined) delete process.env['TZ'];
    else process.env['TZ'] = timeZone;
  });

  it('keeps only the start of a one-day event', () => {
    expect(allDay('2026-12-27', '2026-12-28')).toEqual({
      startDate: '2026-12-27'
    });
  });

  it.each([
    ['two days', '2026-12-27', '2026-12-29'],
    ['a new year', '2026-12-30', '2027-01-03'],
    ['a leap day', '2028-02-28', '2028-03-01']
  ])('keeps the exclusive end of an event over %s', (_name, start, end) => {
    expect(allDay(start, end)).toEqual({ startDate: start, endDate: end });
  });

  it.each([
    ['UTC', 0],
    ['Asia/Taipei', -480],
    ['America/Los_Angeles', 480],
    ['Pacific/Kiritimati', -840]
  ])('is the same day on a machine in %s', (zone, offset) => {
    process.env['TZ'] = zone;
    // Proves the zone took effect; otherwise the case would show nothing.
    expect(new Date('2026-12-27T00:00:00.000Z').getTimezoneOffset()).toBe(
      offset
    );
    expect(allDay('2026-12-27', '2026-12-28')).toEqual({
      startDate: '2026-12-27'
    });
    // The clocks go back inside this event in Los Angeles.
    expect(allDay('2026-10-31', '2026-11-02')).toEqual({
      startDate: '2026-10-31',
      endDate: '2026-11-02'
    });
  });

  it('never gives an all-day event a clock time, nor a timed one a day', () => {
    expect(
      extractCalendarEventRange({
        id: 'synthetic_event',
        start: { date: '2026-12-27' },
        end: { date: '2026-12-28' }
      })
    ).toBeUndefined();
    expect(
      extractCalendarAllDay({
        id: 'synthetic_event',
        start: { dateTime: '2026-12-27T14:00:00+08:00' },
        end: { dateTime: '2026-12-27T14:30:00+08:00' }
      })
    ).toBeUndefined();
  });

  it.each([
    ['no end', '2026-12-27', undefined],
    ['no start', undefined, '2026-12-28'],
    ['an end that is not after the start', '2026-12-27', '2026-12-27'],
    ['an end before the start', '2026-12-27', '2026-12-26'],
    ['a day that does not exist', '2026-02-30', '2026-03-02'],
    ['a timestamp', '2026-12-27T00:00:00Z', '2026-12-28T00:00:00Z'],
    ['a number', 20261227, 20261228]
  ])('reads no day from %s', (_name, start, end) => {
    expect(allDay(start, end)).toBeUndefined();
  });
});
