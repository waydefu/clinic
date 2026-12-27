import { describe, expect, it } from 'vitest';
import type { z } from 'zod';

import {
  ActivateCalendarSourceRequestSchema,
  CalendarChangeCandidateSchema,
  AvailabilityBlockSchema,
  CalendarSourceSummarySchema,
  CalendarSyncStatusSchema,
  CalendarAvailabilityResponseSchema,
  CalendarCandidateListResponseSchema,
  CalendarSourceCommandResponseSchema,
  CalendarSourceListResponseSchema,
  CalendarSourcePreflightResponseSchema,
  CorrectCalendarCandidateRequestSchema,
  ReviewCalendarCandidateResponseSchema,
  SyntheticAppointmentCommandResponseSchema,
  SyntheticAppointmentListResponseSchema,
  SyntheticPatientListResponseSchema,
  CreateSyntheticAppointmentRequestSchema
} from './index.js';

const source = {
  sourceId: 'calendar_source_a',
  displayName: 'CAL-PILOT 假來源',
  state: 'active',
  active: true,
  previous: false,
  version: 2,
  lastSyncedAt: '2026-08-28T08:00:00.000Z',
  lastErrorCode: null
};

describe('calendar sync contracts', () => {
  it('exposes only an opaque source summary', () => {
    expect(CalendarSourceSummarySchema.parse(source)).toEqual(source);
    expect(
      CalendarSourceSummarySchema.safeParse({
        ...source,
        calendarId: 'sensitive-calendar-id'
      }).success
    ).toBe(false);
  });

  it('requires optimistic concurrency and idempotency for source changes', () => {
    expect(
      ActivateCalendarSourceRequestSchema.parse({
        idempotencyKey: 'calendar_switch_0001',
        expectedVersion: 2,
        sourceId: 'calendar_source_b'
      }).expectedVersion
    ).toBe(2);
    expect(
      ActivateCalendarSourceRequestSchema.safeParse({
        sourceId: 'calendar_source_b'
      }).success
    ).toBe(false);
  });

  it('keeps raw Google identifiers out of change candidates', () => {
    const candidate = {
      candidateId: 'candidate_001',
      kind: 'create_appointment',
      status: 'pending',
      displayLabel: 'A17，初診，止鼾',
      startsAt: '2026-09-02T06:00:00.000Z',
      endsAt: '2026-09-02T06:30:00.000Z',
      sourceVersion: 2,
      expectedVersion: 0,
      validationErrors: [],
      createdAt: '2026-08-28T08:00:00.000Z',
      before: null
    };
    expect(CalendarChangeCandidateSchema.parse(candidate)).toEqual(candidate);
    expect(
      CalendarChangeCandidateSchema.parse({
        ...candidate,
        status: 'unmatched',
        kind: 'unmatched',
        appointmentId: null
      }).status
    ).toBe('unmatched');
    expect(
      CalendarChangeCandidateSchema.safeParse({
        ...candidate,
        googleEventId: 'raw-event-id'
      }).success
    ).toBe(false);
  });

  it('allows only the staff patient suggestion fields on an unmatched candidate', () => {
    const suggested = {
      candidateId: 'candidate_002',
      kind: 'unmatched',
      status: 'unmatched',
      displayLabel: '未對應事件',
      startsAt: '2026-09-02T06:00:00.000Z',
      endsAt: '2026-09-02T06:30:00.000Z',
      sourceVersion: 2,
      expectedVersion: 0,
      validationErrors: ['title_format_invalid'],
      createdAt: '2026-08-28T08:00:00.000Z',
      appointmentId: null,
      before: null,
      suggestedPatientId: 'patient_opaque_001',
      suggestedPatientName: '合成患者甲',
      suggestionMethod: 'phone_month_day'
    };
    expect(CalendarChangeCandidateSchema.parse(suggested)).toEqual(suggested);
    for (const forbidden of [
      { phoneDigits: '0900000001' },
      { birthMonthDay: '--05-20' },
      { lookupHash: 'rlk2_opaque_hash' }
    ]) {
      expect(
        CalendarChangeCandidateSchema.safeParse({ ...suggested, ...forbidden })
          .success
      ).toBe(false);
    }
    expect(
      CalendarChangeCandidateSchema.safeParse({
        ...suggested,
        suggestionMethod: 'name'
      }).success
    ).toBe(false);
    expect(
      CalendarChangeCandidateSchema.safeParse({
        ...suggested,
        kind: 'create_appointment'
      }).success
    ).toBe(false);
    expect(
      CalendarChangeCandidateSchema.safeParse({
        ...suggested,
        suggestionMethod: undefined
      }).success
    ).toBe(false);
  });

  it('allows the linked patient name only on a linked clinic appointment candidate', () => {
    const named = {
      candidateId: 'candidate_003',
      kind: 'cancel_appointment',
      status: 'pending',
      displayLabel: '診所預約',
      startsAt: null,
      endsAt: null,
      sourceVersion: 2,
      expectedVersion: 0,
      validationErrors: [],
      createdAt: '2026-08-28T08:00:00.000Z',
      appointmentId: 'appointment_opaque_001',
      appointmentPatientName: '合成患者甲',
      before: null
    };
    expect(CalendarChangeCandidateSchema.parse(named)).toEqual(named);
    for (const invalid of [
      { appointmentId: null },
      { appointmentId: undefined },
      { kind: 'create_appointment' },
      { kind: 'unmatched', status: 'unmatched' },
      { appointmentPatientName: '' },
      { appointmentPatientName: '名'.repeat(31) }
    ])
      expect(
        CalendarChangeCandidateSchema.safeParse({ ...named, ...invalid })
          .success
      ).toBe(false);
  });

  it('adds the days of an all-day event as optional dates', () => {
    const candidate = {
      candidateId: 'candidate_004',
      kind: 'unmatched',
      status: 'unmatched',
      displayLabel: '未對應事件',
      startsAt: null,
      endsAt: null,
      sourceVersion: 2,
      expectedVersion: 0,
      validationErrors: [],
      createdAt: '2026-08-28T08:00:00.000Z',
      appointmentId: null,
      before: null
    };
    // Without it: what an earlier worker stored, and what it still means.
    expect(CalendarChangeCandidateSchema.parse(candidate)).toEqual(candidate);
    for (const allDay of [
      { startDate: '2026-12-27' },
      { startDate: '2026-12-30', endDate: '2027-01-03' }
    ])
      expect(
        CalendarChangeCandidateSchema.parse({ ...candidate, allDay })
      ).toEqual({ ...candidate, allDay });
    for (const allDay of [
      null,
      {},
      { endDate: '2026-12-28' },
      { startDate: '2026-02-30' },
      { startDate: '2026-12-26T16:00:00.000Z' },
      { startDate: '2026-12-27', endDate: '2026-12-27' },
      { startDate: '2026-12-27', endDate: '2026-12-26' },
      { startDate: '2026-12-27', summary: '合成標題' }
    ])
      expect(
        CalendarChangeCandidateSchema.safeParse({ ...candidate, allDay })
          .success
      ).toBe(false);
  });

  it('describes expiry and pending work without leaking connector state', () => {
    expect(
      CalendarSyncStatusSchema.parse({
        health: 'healthy',
        activeSource: source,
        lastSuccessfulSyncAt: '2026-08-28T08:00:00.000Z',
        nextScheduledSyncAt: '2026-08-28T08:05:00.000Z',
        pendingCandidateCount: 2,
        conflictCount: 1,
        expiresAt: '2026-09-27T08:00:00.000Z'
      }).health
    ).toBe('healthy');
  });

  it('accepts only closed synthetic patient and service values', () => {
    const base = {
      idempotencyKey: 'req_calendar_test_001',
      expectedVersion: 0,
      bookingKind: 'initial',
      serviceId: 'service_snoring',
      startsAt: '2026-08-28T04:00:00.000Z'
    };
    expect(
      CreateSyntheticAppointmentRequestSchema.safeParse({
        ...base,
        patientCode: 'A17'
      }).success
    ).toBe(true);
    expect(
      CreateSyntheticAppointmentRequestSchema.safeParse({
        ...base,
        patientCode: 'A31'
      }).success
    ).toBe(false);
  });

  it('accepts only controlled candidate corrections and rejects clinical text', () => {
    const common = {
      idempotencyKey: 'candidate_correct_0001',
      expectedVersion: 0
    };
    expect(
      CorrectCalendarCandidateRequestSchema.safeParse({
        ...common,
        kind: 'appointment',
        patientCode: 'A30',
        bookingKind: 'follow_up',
        serviceId: 'service_aesthetic',
        startsAt: '2026-09-02T06:15:00.000Z'
      }).success
    ).toBe(true);
    expect(
      CorrectCalendarCandidateRequestSchema.safeParse({
        ...common,
        kind: 'busy',
        busyReason: 'leave',
        timeRange: {
          kind: 'all_day',
          startDate: '2026-09-02',
          endDate: '2026-09-04'
        }
      }).success
    ).toBe(true);
    for (const forbidden of [
      'name',
      'phone',
      'editor',
      'source',
      'anesthesia'
    ]) {
      expect(
        CorrectCalendarCandidateRequestSchema.safeParse({
          ...common,
          kind: 'appointment',
          patientCode: 'A17',
          bookingKind: 'initial',
          serviceId: 'service_snoring',
          startsAt: '2026-09-02T06:00:00.000Z',
          [forbidden]: '不得接受'
        }).success
      ).toBe(false);
    }
  });

  it('marks the capacity line on every public availability block', () => {
    expect(
      AvailabilityBlockSchema.parse({
        blockId: 'block_001',
        kind: 'appointment',
        bookingKind: 'initial',
        startsAt: '2026-09-02T06:00:00.000Z',
        endsAt: '2026-09-02T06:30:00.000Z',
        displayLabel: 'A17，合成預約'
      }).bookingKind
    ).toBe('initial');
  });
});

describe('review response refusalReason', () => {
  const candidate = {
    candidateId: 'candidate_001',
    kind: 'update_appointment',
    status: 'conflict',
    displayLabel: '回診改期',
    startsAt: '2030-01-02T06:45:00.000Z',
    endsAt: '2030-01-02T07:15:00.000Z',
    sourceVersion: 1,
    expectedVersion: 2,
    validationErrors: [],
    createdAt: '2030-01-02T00:00:00.000Z',
    before: null
  };

  it('accepts the four refusal reasons and rejects anything else', () => {
    for (const refusalReason of [
      'wrong_minute',
      'slot_closed',
      'slot_occupied',
      'appointment_changed'
    ])
      expect(
        ReviewCalendarCandidateResponseSchema.safeParse({
          candidate,
          projection: null,
          refusalReason
        }).success
      ).toBe(true);
    expect(
      ReviewCalendarCandidateResponseSchema.safeParse({
        candidate,
        projection: null,
        refusalReason: 'off_grid'
      }).success
    ).toBe(false);
    expect(
      ReviewCalendarCandidateResponseSchema.safeParse({
        candidate,
        projection: null
      }).success
    ).toBe(true);
  });
});

describe('calendar pilot response contracts', () => {
  const at = '2026-08-28T08:00:00.000Z';
  const status = {
    health: 'healthy',
    activeSource: source,
    lastSuccessfulSyncAt: at,
    nextScheduledSyncAt: null,
    pendingCandidateCount: 1,
    conflictCount: 0,
    expiresAt: at
  };
  const candidate = {
    candidateId: 'candidate_001',
    kind: 'create_appointment',
    status: 'pending',
    displayLabel: '合成預約',
    startsAt: at,
    endsAt: '2026-08-28T08:30:00.000Z',
    sourceVersion: 2,
    expectedVersion: 1,
    validationErrors: [],
    createdAt: at,
    before: null
  };
  const appointment = {
    appointmentId: 'appointment_001',
    patientCode: 'A01',
    bookingKind: 'initial',
    serviceId: 'service_snoring',
    startsAt: at,
    endsAt: '2026-08-28T08:30:00.000Z',
    status: 'confirmed',
    version: 1
  };
  const preflight = {
    preflightId: 'preflight_001',
    sourceId: 'calendar_source_b',
    expectedVersion: 2,
    status: 'passed',
    readable: true,
    writable: true,
    scannedEvents: 3,
    validEvents: 3,
    invalidEvents: 0,
    completedAt: at,
    expiresAt: at
  };

  const cases: readonly [string, z.ZodType, unknown][] = [
    ['status', CalendarSyncStatusSchema, status],
    ['sources (bare array)', CalendarSourceListResponseSchema, [source]],
    [
      'candidates (bare array)',
      CalendarCandidateListResponseSchema,
      [candidate]
    ],
    [
      'synthetic-patients (bare array)',
      SyntheticPatientListResponseSchema,
      [{ patientCode: 'A01' }]
    ],
    [
      'synthetic-appointments (bare array)',
      SyntheticAppointmentListResponseSchema,
      [appointment]
    ],
    ['preflight', CalendarSourcePreflightResponseSchema, preflight],
    [
      'source command',
      CalendarSourceCommandResponseSchema,
      { activeSource: source, previousSource: null, version: 1 }
    ],
    [
      'candidate review',
      ReviewCalendarCandidateResponseSchema,
      { candidate, projection: null }
    ],
    [
      'availability',
      CalendarAvailabilityResponseSchema,
      { generatedAt: at, sourceVersion: 2, blocks: [] }
    ],
    [
      'appointment command',
      SyntheticAppointmentCommandResponseSchema,
      { appointment, replayed: false }
    ]
  ];

  it.each(cases)('%s accepts a synthetic sample', (_name, schema, sample) => {
    expect(schema.safeParse(sample).success).toBe(true);
  });

  it.each(cases)('%s rejects an extra field', (_name, schema, sample) => {
    const extra = Array.isArray(sample)
      ? [{ ...(sample[0] as object), leaked: 'x' }]
      : { ...(sample as object), leaked: 'x' };
    expect(schema.safeParse(extra).success).toBe(false);
  });

  it('keeps the stored updatedAt on appointment responses', () => {
    const withUpdatedAt = { ...appointment, updatedAt: at };
    expect(
      SyntheticAppointmentListResponseSchema.safeParse([withUpdatedAt]).success
    ).toBe(true);
    expect(
      SyntheticAppointmentCommandResponseSchema.safeParse({
        appointment: withUpdatedAt,
        replayed: true
      }).success
    ).toBe(true);
    expect(
      SyntheticAppointmentListResponseSchema.safeParse([
        { ...withUpdatedAt, leaked: 'x' }
      ]).success
    ).toBe(false);
  });

  it('rejects the old object envelope for the appointment list', () => {
    expect(
      SyntheticAppointmentListResponseSchema.safeParse({
        appointments: [appointment]
      }).success
    ).toBe(false);
  });
});
