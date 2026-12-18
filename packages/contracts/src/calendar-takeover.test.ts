import { describe, expect, it } from 'vitest';

import {
  AcknowledgeCalendarTakeoverRequestSchema,
  CalendarChangeCandidateSchema,
  CalendarTakeoverClaimRecordSchema,
  CalendarTakeoverLinkRecordSchema,
  CalendarTakeoverNoticesResponseSchema,
  CreateAppointmentRequestSchema,
  MAX_CALENDAR_TAKEOVER_NOTICES
} from './index.js';

const AT = '2030-01-02T04:00:00.000Z';

const link = {
  appointmentId: 'appointment_alpha',
  candidateId: 'candidate_alpha',
  sourceId: 'source_alpha',
  externalEventId: 'abcdefghij0123456789',
  etagAtLink: '"1234567890"',
  state: 'pending',
  linkedBy: 'staff_alpha',
  linkedAt: AT,
  updatedAt: AT
};

describe('CalendarTakeoverLinkRecordSchema', () => {
  it('accepts a pending link and each later state', () => {
    expect(CalendarTakeoverLinkRecordSchema.safeParse(link).success).toBe(true);
    expect(
      CalendarTakeoverLinkRecordSchema.safeParse({
        ...link,
        state: 'taken_over',
        lastEtag: '"22"'
      }).success
    ).toBe(true);
    expect(
      CalendarTakeoverLinkRecordSchema.safeParse({
        ...link,
        state: 'manual_required',
        manualReason: 'forbidden',
        acknowledgedBy: 'staff_beta',
        acknowledgedAt: AT
      }).success
    ).toBe(true);
    expect(
      CalendarTakeoverLinkRecordSchema.safeParse({ ...link, state: 'released' })
        .success
    ).toBe(true);
  });

  it.each([
    ['an unknown state', { state: 'done' }],
    ['an unknown field', { title: 'synthetic' }],
    ['an unquoted etag', { etagAtLink: '1234567890' }],
    ['an etag over the limit', { etagAtLink: `"${'a'.repeat(300)}"` }],
    ['an event id with a slash', { externalEventId: 'a/b' }],
    ['an event id over the limit', { externalEventId: 'a'.repeat(1025) }],
    ['an empty event id', { externalEventId: '' }],
    ['a reason on a pending link', { manualReason: 'forbidden' }],
    ['manual_required without a reason', { state: 'manual_required' }],
    ['taken_over without our etag', { state: 'taken_over' }],
    ['an acknowledgement by nobody', { acknowledgedAt: AT }],
    [
      'an acknowledged pending link',
      { acknowledgedAt: AT, acknowledgedBy: 'staff_beta' }
    ],
    ['a non-UTC time', { linkedAt: '2030-01-02T12:00:00+08:00' }]
  ])('refuses %s', (_name, overrides) => {
    expect(
      CalendarTakeoverLinkRecordSchema.safeParse({ ...link, ...overrides })
        .success
    ).toBe(false);
  });

  it('refuses an unknown reason', () => {
    expect(
      CalendarTakeoverLinkRecordSchema.safeParse({
        ...link,
        state: 'manual_required',
        manualReason: 'because'
      }).success
    ).toBe(false);
  });
});

describe('CalendarTakeoverClaimRecordSchema', () => {
  const claim = {
    appointmentId: 'appointment_alpha',
    candidateId: 'candidate_alpha',
    sourceId: 'source_alpha',
    externalEventId: 'abcdefghij0123456789',
    claimedAt: AT
  };
  it('is strict', () => {
    expect(CalendarTakeoverClaimRecordSchema.safeParse(claim).success).toBe(
      true
    );
    expect(
      CalendarTakeoverClaimRecordSchema.safeParse({ ...claim, extra: 1 })
        .success
    ).toBe(false);
  });
});

describe('manual_required answer', () => {
  const notice = {
    appointmentId: 'appointment_alpha',
    reason: 'forbidden',
    recordedAt: AT
  };
  it('has a bounded list and strict rows', () => {
    expect(
      CalendarTakeoverNoticesResponseSchema.safeParse({
        items: [{ ...notice, patientName: '合成患者甲', startsAt: AT }],
        truncated: false
      }).success
    ).toBe(true);
    expect(
      CalendarTakeoverNoticesResponseSchema.safeParse({
        items: Array.from(
          { length: MAX_CALENDAR_TAKEOVER_NOTICES + 1 },
          () => notice
        ),
        truncated: true
      }).success
    ).toBe(false);
    expect(
      CalendarTakeoverNoticesResponseSchema.safeParse({
        items: [{ ...notice, externalEventId: 'abcdefghij' }],
        truncated: false
      }).success
    ).toBe(false);
  });
  it('the acknowledgement carries nothing from the browser', () => {
    expect(AcknowledgeCalendarTakeoverRequestSchema.safeParse({}).success).toBe(
      true
    );
    expect(
      AcknowledgeCalendarTakeoverRequestSchema.safeParse({ appointmentId: 'x' })
        .success
    ).toBe(false);
  });
});

describe('calendarCandidateId on the create request', () => {
  const create = {
    idempotencyKey: 'idempotency_key_alpha',
    slotId: 'slot_alpha',
    serviceId: 'service_snoring',
    bookingKind: 'initial',
    onBehalfPatientId: 'patient_alpha'
  };
  it('is optional and an opaque id', () => {
    expect(CreateAppointmentRequestSchema.safeParse(create).success).toBe(true);
    expect(
      CreateAppointmentRequestSchema.safeParse({
        ...create,
        calendarCandidateId: 'candidate_alpha'
      }).success
    ).toBe(true);
    for (const bad of ['', 'a/b', 42, null])
      expect(
        CreateAppointmentRequestSchema.safeParse({
          ...create,
          calendarCandidateId: bad
        }).success
      ).toBe(false);
  });
  it('does not accept an event id or etag from the browser', () => {
    for (const key of ['externalEventId', 'etag', 'calendarEventId'])
      expect(
        CreateAppointmentRequestSchema.safeParse({ ...create, [key]: 'x1' })
          .success
      ).toBe(false);
  });
});

describe('titlePrefill on a candidate', () => {
  const candidate = {
    candidateId: 'candidate_alpha',
    kind: 'unmatched',
    status: 'unmatched',
    displayLabel: '未對應事件',
    startsAt: AT,
    endsAt: '2030-01-02T04:30:00.000Z',
    sourceVersion: 1,
    expectedVersion: 0,
    validationErrors: [],
    createdAt: AT,
    before: null
  };
  const titlePrefill = {
    bookingKind: 'initial',
    serviceId: 'service_snoring',
    name: '合成患者甲',
    phoneDigits: '0900000000',
    birthMonthDay: '--05-20'
  };
  it('is accepted on an unmatched candidate only', () => {
    expect(
      CalendarChangeCandidateSchema.safeParse({ ...candidate, titlePrefill })
        .success
    ).toBe(true);
    expect(
      CalendarChangeCandidateSchema.safeParse({
        ...candidate,
        kind: 'update_appointment',
        status: 'pending',
        titlePrefill
      }).success
    ).toBe(false);
  });
  it.each([
    ['an impossible month', { birthMonthDay: '--13-01' }],
    ['a short phone', { phoneDigits: '123' }],
    ['a long name', { name: 'a'.repeat(31) }],
    ['a note', { note: 'x' }]
  ])('refuses %s', (_name, overrides) => {
    expect(
      CalendarChangeCandidateSchema.safeParse({
        ...candidate,
        titlePrefill: { ...titlePrefill, ...overrides }
      }).success
    ).toBe(false);
  });
});
