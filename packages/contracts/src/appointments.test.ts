import { describe, expect, it } from 'vitest';

import {
  ApiErrorCodeSchema,
  CancelAppointmentRequestSchema,
  CancelAppointmentRouteRequestSchema,
  ApiErrorResponseSchema,
  CorrectArrivalRequestSchema,
  CorrectArrivalResponseSchema,
  CorrectNoShowRequestSchema,
  CreateAppointmentRequestSchema,
  DeleteAppointmentReasonSchema,
  DeleteAppointmentRequestSchema,
  DeleteAppointmentResponseSchema,
  HealthResponseSchema,
  GetAppointmentResponseSchema,
  ListAppointmentsQuerySchema,
  ListAppointmentsResponseSchema,
  PrivacyNoticeRecordSchema,
  RescheduleAppointmentRequestSchema,
  RescheduleAppointmentResponseSchema,
  ResolveIdentityReviewRequestSchema,
  ResolveIdentityReviewResponseSchema,
  ReturnLookupRequestSchema,
  ReturnLookupResponseSchema,
  SetPatientFlagRequestSchema,
  SetPatientFlagResponseSchema,
  TransitionAppointmentResponseSchema,
  UpdateAppointmentNotesRequestSchema,
  SetNhiCardMissingRequestSchema,
  SetNhiCardMissingResponseSchema
} from './index.js';

const unapprovedFields: ReadonlyArray<[string, Record<string, unknown>]> = [
  ['unapproved email', { email: 'patient@example.test' }],
  ['patient profile', { patient: { fullName: 'Example Patient' } }],
  ['client actor', { actorId: 'front_desk_001' }],
  ['client role', { role: 'admin' }],
  ['client patient id', { patientId: 'patient_001' }],
  ['client time', { requestedAt: '2026-07-20T09:00:00.000Z' }],
  ['free text', { notes: 'This field must not be collected.' }]
];

describe('v1 API contracts', () => {
  it('accepts a multi-item list and a list range, and bounds both', () => {
    const base = {
      idempotencyKey: 'booking_request_0001',
      slotId: 'slot-001',
      serviceId: 'service-001',
      bookingKind: 'initial'
    };
    expect(
      CreateAppointmentRequestSchema.parse({
        ...base,
        serviceIds: ['service-001', 'service-002']
      }).serviceIds
    ).toEqual(['service-001', 'service-002']);
    for (const serviceIds of [
      [],
      ['a', 'b', 'c', 'd', 'e', 'f'],
      ['a', 'b', 'c', 'd', 'e'],
      ['bad id']
    ])
      expect(
        CreateAppointmentRequestSchema.safeParse({ ...base, serviceIds })
          .success
      ).toBe(false);
    for (const range of ['upcoming', 'past', 'overdue', 'undecided'] as const)
      expect(ListAppointmentsQuerySchema.parse({ range }).range).toBe(range);
    expect(
      ListAppointmentsQuerySchema.safeParse({ range: 'all' }).success
    ).toBe(false);
  });

  it('accepts only the appointment command fields', () => {
    expect(
      CreateAppointmentRequestSchema.parse({
        idempotencyKey: 'booking_request_0001',
        slotId: 'slot-001',
        serviceId: 'service-001',
        bookingKind: 'initial'
      })
    ).toEqual({
      idempotencyKey: 'booking_request_0001',
      slotId: 'slot-001',
      serviceId: 'service-001',
      bookingKind: 'initial'
    });
  });

  it('accepts an optional staff on-behalf opaque patient id', () => {
    expect(
      CreateAppointmentRequestSchema.parse({
        idempotencyKey: 'booking_request_0001',
        slotId: 'slot-001',
        serviceId: 'service-001',
        bookingKind: 'initial',
        onBehalfPatientId: 'patient_opaque_002'
      })
    ).toEqual({
      idempotencyKey: 'booking_request_0001',
      slotId: 'slot-001',
      serviceId: 'service-001',
      bookingKind: 'initial',
      onBehalfPatientId: 'patient_opaque_002'
    });
  });

  const minimalIntake = {
    name: '合成患者甲',
    phone: '0912000001',
    birthDate: '--01-15',
    nationality: 'domestic',
    privacyConsent: true
  } as const;

  const withIntake = (intake: Record<string, unknown>) => ({
    idempotencyKey: 'booking_request_0001',
    slotId: 'slot-001',
    serviceId: 'service-001',
    bookingKind: 'initial',
    intake
  });

  it('accepts the minimised accountless intake without a client patient id', () => {
    expect(
      CreateAppointmentRequestSchema.parse(withIntake(minimalIntake)).intake
    ).toEqual(minimalIntake);
  });

  it.each([
    ['national id', { nationalId: 'A123456789' }],
    ['passport', { passportNumber: 'SYNTH0001' }],
    ['NHI card intention', { hasNhiCard: true }],
    ['source channel', { sourceTags: ['search'] }],
    ['referrer', { referrerName: 'referrer' }]
  ])('rejects the removed %s field instead of storing it', (_label, extra) => {
    expect(
      CreateAppointmentRequestSchema.safeParse(
        withIntake({ ...minimalIntake, ...extra })
      ).success
    ).toBe(false);
  });

  it.each(['1990-01-15', '01-15', '--1-15', '--01-5'])(
    'rejects a birth date that is not --MM-DD (%s)',
    (birthDate) => {
      expect(
        CreateAppointmentRequestSchema.safeParse(
          withIntake({ ...minimalIntake, birthDate })
        ).success
      ).toBe(false);
    }
  );

  it('accepts only domestic or foreign nationality', () => {
    expect(
      CreateAppointmentRequestSchema.safeParse(
        withIntake({ ...minimalIntake, nationality: 'foreign' })
      ).success
    ).toBe(true);
    expect(
      CreateAppointmentRequestSchema.safeParse(
        withIntake({ ...minimalIntake, nationality: 'foreign_national' })
      ).success
    ).toBe(false);
  });

  it('rejects a phone the domain would refuse, before the service sees it', () => {
    for (const phone of ['abcdefghij', '(((())))----', '0912 000 00x'])
      expect(
        ReturnLookupRequestSchema.safeParse({ phone, birthDate: '--01-15' })
          .success
      ).toBe(false);
    expect(
      ReturnLookupRequestSchema.safeParse({
        phone: '+886 912-000-001',
        birthDate: '--01-15'
      }).success
    ).toBe(true);
  });

  it('return lookup takes phone and --MM-DD only', () => {
    expect(
      ReturnLookupRequestSchema.safeParse({
        phone: '0912000001',
        birthDate: '--01-15'
      }).success
    ).toBe(true);
    expect(
      ReturnLookupRequestSchema.safeParse({
        phone: '0912000001',
        birthDate: '1990-01-15'
      }).success
    ).toBe(false);
    expect(
      ReturnLookupRequestSchema.safeParse({
        phone: '0912000001',
        birthDate: '--01-15',
        name: '合成患者甲'
      }).success
    ).toBe(false);
  });

  it.each([
    ['unapproved email', { email: 'patient@example.test' }],
    ['patient profile', { patient: { fullName: 'Example Patient' } }],
    ['client actor', { actorId: 'front_desk_001' }],
    ['client role', { role: 'admin' }],
    ['client patient id', { patientId: 'patient_001' }],
    ['client time', { requestedAt: '2026-07-20T09:00:00.000Z' }],
    [
      'unapproved privacy decision',
      {
        privacyAcceptance: {
          policyVersion: 'privacy-v1',
          acceptedAt: '2026-07-20T09:00:00.000Z'
        }
      }
    ],
    ['free text', { notes: 'This field must not be collected.' }]
  ])('rejects %s in a booking command', (_caseName, extraField) => {
    const result = CreateAppointmentRequestSchema.safeParse({
      idempotencyKey: 'booking_request_0001',
      slotId: 'slot-001',
      serviceId: 'service-001',
      bookingKind: 'initial',
      ...extraField
    });

    expect(result.success).toBe(false);
  });

  it('keeps health and errors in stable structured envelopes', () => {
    expect(
      HealthResponseSchema.parse({ service: 'api', status: 'ok' })
    ).toEqual({
      service: 'api',
      status: 'ok'
    });
    expect(
      ApiErrorResponseSchema.parse({
        error: {
          code: 'VALIDATION_FAILED',
          message: 'The request cannot be processed.',
          correlationId: 'corr-001'
        }
      }).error.code
    ).toBe('VALIDATION_FAILED');
  });

  it('inventories every reserved v1 error code', () => {
    expect(ApiErrorCodeSchema.options).toEqual([
      'AUTHENTICATION_REQUIRED',
      'AUTHORIZATION_DENIED',
      'CONFLICT',
      'IDEMPOTENCY_MISMATCH',
      'INTERNAL_ERROR',
      'NOT_FOUND',
      'POLICY_ACCEPTANCE_REQUIRED',
      'RATE_LIMITED',
      'SERVICE_UNAVAILABLE',
      'STEP_UP_INVALID',
      'STEP_UP_LOCKED',
      'STEP_UP_NOT_ENROLLED',
      'STEP_UP_REQUIRED',
      'VALIDATION_FAILED'
    ]);
  });
});

describe('staff appointment transition', () => {
  // Arrive, complete, complete-without-card and no-show take this body.
  it.each(unapprovedFields)(
    'rejects %s in a transition command',
    (_caseName, extraField) => {
      expect(
        CancelAppointmentRequestSchema.safeParse({
          idempotencyKey: 'transition_request_0001',
          ...extraField
        }).success
      ).toBe(false);
    }
  );

  it('returns the resulting staff-transition status', () => {
    expect(
      TransitionAppointmentResponseSchema.parse({
        appointmentId: 'appointment_001',
        status: 'completed'
      })
    ).toEqual({ appointmentId: 'appointment_001', status: 'completed' });
    expect(
      TransitionAppointmentResponseSchema.parse({
        appointmentId: 'appointment_001',
        status: 'arrived'
      })
    ).toEqual({ appointmentId: 'appointment_001', status: 'arrived' });
    expect(
      TransitionAppointmentResponseSchema.safeParse({
        appointmentId: 'appointment_001',
        status: 'confirmed'
      }).success
    ).toBe(false);
  });
});

describe('delete command', () => {
  const validKey = 'delete_request_0001';

  it('accepts only the idempotency key and a listed reason', () => {
    expect(
      DeleteAppointmentRequestSchema.parse({
        idempotencyKey: validKey,
        reasonCode: 'duplicate_record'
      })
    ).toEqual({ idempotencyKey: validKey, reasonCode: 'duplicate_record' });
  });

  // 理由會寫進比預約活得更久的稽核事件。自由文字既無法複核，也是病患資料
  // 最容易滲進去的地方，因此是封閉清單。
  it('refuses free text or an unlisted reason, and requires one at all', () => {
    for (const reasonCode of [
      'patient asked me to remove 王小明 booking',
      'other',
      'patient_request',
      ''
    ])
      expect(
        DeleteAppointmentRequestSchema.safeParse({
          idempotencyKey: validKey,
          reasonCode
        }).success
      ).toBe(false);
    expect(
      DeleteAppointmentRequestSchema.safeParse({ idempotencyKey: validKey })
        .success
    ).toBe(false);
  });

  // 患者主動要求刪除是 D-002 的資料權利流程，不是櫃台按鈕上的一個選項。
  it('inventories the operator reasons and excludes data-rights erasure', () => {
    expect(DeleteAppointmentReasonSchema.options).toEqual([
      'duplicate_record',
      'wrong_patient',
      'created_in_error'
    ]);
  });

  it.each(unapprovedFields)(
    'rejects %s in a delete command',
    (_caseName, extraField) => {
      expect(
        DeleteAppointmentRequestSchema.safeParse({
          idempotencyKey: validKey,
          reasonCode: 'duplicate_record',
          ...extraField
        }).success
      ).toBe(false);
    }
  );

  // 資源已經不存在，沒有狀態可回報；回應只確認刪除並指向取代它的稽核事件。
  it('returns no status, only the audit event that replaced the record', () => {
    expect(
      DeleteAppointmentResponseSchema.parse({
        appointmentId: 'appointment_001',
        deleted: true,
        auditEventId: 'audit_appointment_001_deleted'
      }).deleted
    ).toBe(true);
    expect(
      DeleteAppointmentResponseSchema.safeParse({
        appointmentId: 'appointment_001',
        deleted: true,
        auditEventId: 'audit_appointment_001_deleted',
        status: 'cancelled'
      }).success
    ).toBe(false);
  });
});

describe('reschedule command', () => {
  const validKey = 'reschedule_request_0001';

  it('accepts only the idempotency key and the target slot', () => {
    expect(
      RescheduleAppointmentRequestSchema.parse({
        idempotencyKey: validKey,
        targetSlotId: 'slot-002'
      })
    ).toEqual({ idempotencyKey: validKey, targetSlotId: 'slot-002' });
  });

  it.each(unapprovedFields)(
    'rejects %s in a reschedule command',
    (_caseName, extraField) => {
      expect(
        RescheduleAppointmentRequestSchema.safeParse({
          idempotencyKey: validKey,
          targetSlotId: 'slot-002',
          ...extraField
        }).success
      ).toBe(false);
    }
  );

  it('keeps the appointment confirmed and returns authoritative times', () => {
    expect(
      RescheduleAppointmentResponseSchema.parse({
        appointmentId: 'appointment_001',
        status: 'confirmed',
        startsAt: '2030-01-02T04:00:00.000Z',
        endsAt: '2030-01-02T05:00:00.000Z'
      }).status
    ).toBe('confirmed');
    expect(
      RescheduleAppointmentResponseSchema.safeParse({
        appointmentId: 'appointment_001',
        status: 'confirmed',
        startsAt: '2030-01-02T04:00:00.000Z'
      }).success
    ).toBe(false);
  });
});

describe('appointment query response', () => {
  it('returns opaque identifiers, status and authoritative times', () => {
    expect(
      GetAppointmentResponseSchema.parse({
        appointmentId: 'appointment_001',
        status: 'confirmed',
        startsAt: '2030-01-02T04:00:00.000Z',
        endsAt: '2030-01-02T04:30:00.000Z'
      })
    ).toEqual({
      appointmentId: 'appointment_001',
      status: 'confirmed',
      startsAt: '2030-01-02T04:00:00.000Z',
      endsAt: '2030-01-02T04:30:00.000Z'
    });
  });

  it('accepts an optional opaque patient id and slot id', () => {
    expect(
      GetAppointmentResponseSchema.parse({
        appointmentId: 'appointment_001',
        status: 'confirmed',
        startsAt: '2030-01-02T04:00:00.000Z',
        endsAt: '2030-01-02T04:30:00.000Z',
        bookingKind: 'initial',
        slotId: 'slot_001',
        patientId: 'patient_001'
      })
    ).toMatchObject({
      slotId: 'slot_001',
      patientId: 'patient_001'
    });
  });

  it('rejects a patient profile on the query response', () => {
    expect(
      GetAppointmentResponseSchema.safeParse({
        appointmentId: 'appointment_001',
        status: 'confirmed',
        startsAt: '2030-01-02T04:00:00.000Z',
        endsAt: '2030-01-02T04:30:00.000Z',
        phone: '0912000001'
      }).success
    ).toBe(false);
  });

  it('bounds the staff-only booking note at 120 characters', () => {
    const base = {
      appointmentId: 'appointment_001',
      status: 'confirmed',
      startsAt: '2030-01-02T04:00:00.000Z',
      endsAt: '2030-01-02T04:30:00.000Z'
    };
    expect(
      GetAppointmentResponseSchema.parse({
        ...base,
        patientNote: '甲'.repeat(120)
      }).patientNote
    ).toHaveLength(120);
    expect(
      GetAppointmentResponseSchema.safeParse({
        ...base,
        patientNote: '甲'.repeat(121)
      }).success
    ).toBe(false);
  });

  it('accepts only the two approved intake nationality values', () => {
    const base = {
      appointmentId: 'appointment_001',
      status: 'confirmed',
      startsAt: '2030-01-02T04:00:00.000Z',
      endsAt: '2030-01-02T04:30:00.000Z'
    };
    expect(
      GetAppointmentResponseSchema.parse({
        ...base,
        patient: { name: '測試甲', phone: '0900000001' }
      }).patient
    ).toEqual({ name: '測試甲', phone: '0900000001' });
    expect(() =>
      GetAppointmentResponseSchema.parse({
        ...base,
        patient: { name: '測試甲', birthDate: '--05-20' }
      })
    ).toThrow();
    for (const intakeNationality of ['domestic', 'foreign'])
      expect(
        GetAppointmentResponseSchema.parse({ ...base, intakeNationality })
      ).toMatchObject({ intakeNationality });
    for (const intakeNationality of ['', 'other', 'TW'])
      expect(
        GetAppointmentResponseSchema.safeParse({ ...base, intakeNationality })
          .success
      ).toBe(false);
  });
});

describe('appointment list query and response', () => {
  it('accepts scope, a 1-50 limit and an opaque cursor', () => {
    expect(
      ListAppointmentsQuerySchema.parse({
        scope: 'clinic',
        limit: '50',
        cursor: 'WyIyMDI2LTA3LTI0VDA0OjAwOjAwLjAwMFoiLCJhXzEiXQ'
      })
    ).toMatchObject({ scope: 'clinic', limit: 50 });
    expect(ListAppointmentsQuerySchema.parse({})).toEqual({});
  });

  it('accepts a month alone and refuses it with a range or a bad month', () => {
    expect(ListAppointmentsQuerySchema.parse({ month: '2027-03' })).toEqual({
      month: '2027-03'
    });
    for (const query of [
      { month: '2027-03', range: 'upcoming' },
      { month: '2027-03', range: 'past' },
      { month: '2027-13' },
      { month: '2027-3' },
      { month: '2027-03-01' }
    ])
      expect(ListAppointmentsQuerySchema.safeParse(query).success).toBe(false);
  });

  it.each([
    ['limit above the page size', { limit: '51' }],
    ['limit zero', { limit: '0' }],
    ['cursor with a path character', { cursor: 'a/b' }],
    ['cursor too long', { cursor: 'a'.repeat(257) }],
    ['the old startAfter field', { startAfter: '2026-07-24T04:00:00.000Z' }],
    ['an unknown field', { patientId: 'patient_001' }]
  ])('rejects %s', (_label, query) => {
    expect(ListAppointmentsQuerySchema.safeParse(query).success).toBe(false);
  });

  it('keeps the response body strict so continuation travels in a header', () => {
    expect(
      ListAppointmentsResponseSchema.safeParse({
        appointments: [],
        nextCursor: 'abc'
      }).success
    ).toBe(false);
    expect(
      ListAppointmentsResponseSchema.safeParse({ appointments: [] }).success
    ).toBe(true);
  });
});

// 新網頁配舊伺服器：沒有這一欄照樣讀得懂；有的時候只收這兩樣。
describe('contactMissed on the staff list (OWNER-ANSWERS-2026-12-28)', () => {
  const row = {
    appointmentId: 'appointment_001',
    status: 'cancelled',
    startsAt: '2030-01-02T04:00:00.000Z',
    endsAt: '2030-01-02T04:30:00.000Z',
    bookingKind: 'initial',
    slotId: 'slot_001'
  };
  const at = '2029-12-15T09:00:00.000Z';
  it.each([
    ['an older server', undefined, true],
    ['nobody called', {}, true],
    ['no answer', { lastOutcome: 'no_answer', lastOutcomeAt: at }, true],
    ['call later', { lastOutcome: 'call_later', lastOutcomeAt: at }, true],
    ['reached', { lastOutcome: 'reached', lastOutcomeAt: at }, false],
    ['anything else', { nextCallOn: '2030-01-05' }, false]
  ])('%s', (_name, contactMissed, ok) => {
    expect(
      ListAppointmentsResponseSchema.safeParse({
        appointments: [
          contactMissed === undefined ? row : { ...row, contactMissed }
        ]
      }).success
    ).toBe(ok);
  });
});

describe('consultant on an appointment (DEMO-FOLLOWUP-2026-12-15)', () => {
  const row = {
    appointmentId: 'appointment_001',
    status: 'confirmed',
    startsAt: '2030-01-02T04:00:00.000Z',
    endsAt: '2030-01-02T04:30:00.000Z'
  };
  const consultant = {
    consultantId: 'consultant_001',
    displayName: '林虛構'
  };

  it('carries only the id and the name, and stays optional', () => {
    expect(GetAppointmentResponseSchema.parse({ ...row, consultant })).toEqual({
      ...row,
      consultant
    });
    expect(GetAppointmentResponseSchema.safeParse(row).success).toBe(true);
    expect(
      GetAppointmentResponseSchema.safeParse({
        ...row,
        consultant: { ...consultant, active: false }
      }).success
    ).toBe(false);
  });

  it('accepts an assigned consultant whose name could not be read', () => {
    expect(
      GetAppointmentResponseSchema.parse({
        ...row,
        consultant: { consultantId: 'consultant_001' }
      }).consultant
    ).toEqual({ consultantId: 'consultant_001' });
    expect(
      GetAppointmentResponseSchema.safeParse({ ...row, consultant: {} }).success
    ).toBe(false);
  });

  it('accepts an opaque consultantId on create, never a name', () => {
    const create = {
      idempotencyKey: 'booking_request_0001',
      slotId: 'slot_001',
      serviceId: 'service_consult',
      bookingKind: 'initial'
    };
    expect(
      CreateAppointmentRequestSchema.safeParse({
        ...create,
        consultantId: 'consultant_001'
      }).success
    ).toBe(true);
    expect(
      CreateAppointmentRequestSchema.safeParse({
        ...create,
        consultantId: '林虛構'
      }).success
    ).toBe(false);
  });
});

describe('patient flag (DEMO-REQUESTS-2026-12-14)', () => {
  const row = {
    appointmentId: 'appointment_001',
    status: 'confirmed',
    startsAt: '2030-01-02T04:00:00.000Z',
    endsAt: '2030-01-02T04:30:00.000Z'
  };

  it('needs a one-line reason to mark and takes none to clear', () => {
    const mark = {
      flagged: true,
      idempotencyKey: 'flag_request_0001',
      reason: '  常遲到  '
    };
    // The reason is trimmed on the way in.
    expect(SetPatientFlagRequestSchema.parse(mark)).toEqual({
      ...mark,
      reason: '常遲到'
    });
    const clear = { flagged: false, idempotencyKey: mark.idempotencyKey };
    expect(SetPatientFlagRequestSchema.parse(clear)).toEqual(clear);
    for (const broken of [
      { idempotencyKey: mark.idempotencyKey },
      { flagged: true, idempotencyKey: mark.idempotencyKey },
      { ...mark, reason: '' },
      { ...mark, reason: '   ' },
      { ...mark, reason: '第一行\n第二行' },
      { ...mark, reason: '一行\u2028二行' },
      { ...mark, reason: 'tab\there' },
      { ...mark, reason: 12 },
      { ...mark, flagged: null },
      { ...mark, patientId: 'patient_001' },
      { ...clear, reason: '常遲到' },
      { ...clear, reason: '' }
    ])
      expect(SetPatientFlagRequestSchema.safeParse(broken).success).toBe(false);
  });

  it('counts the characters a person sees, not bytes or code units', () => {
    const mark = (reason: string) =>
      SetPatientFlagRequestSchema.safeParse({
        flagged: true,
        idempotencyKey: 'flag_request_0001',
        reason
      }).success;
    expect(mark('字'.repeat(40))).toBe(true);
    expect(mark('字'.repeat(41))).toBe(false);
    // 40 emoji are 80 UTF-16 code units and 160 bytes, but 40 characters.
    expect(mark('😀'.repeat(40))).toBe(true);
    expect(mark('😀'.repeat(41))).toBe(false);
    // One visible character can carry any number of marks: the length is capped.
    expect(mark(`a${'\u0301'.repeat(199)}`)).toBe(true);
    expect(mark(`a${'\u0301'.repeat(200)}`)).toBe(false);
    // Nothing to read, or text that rewrites the direction of the line.
    expect(mark('\u200B')).toBe(false);
    expect(mark('\u0301')).toBe(false);
    expect(mark('\u3164\u2800')).toBe(false);
    expect(mark('先打電話\u202E')).toBe(false);
    expect(mark('先打電話\u2066')).toBe(false);
    // Padding does not count against the limit.
    expect(mark(` ${'字'.repeat(40)} `)).toBe(true);
  });

  it('answers with the appointment, never with a patient id', () => {
    const response = { appointmentId: 'appointment_001', flagged: false };
    expect(SetPatientFlagResponseSchema.parse(response)).toEqual(response);
    expect(
      SetPatientFlagResponseSchema.safeParse({
        ...response,
        patientId: 'patient_001'
      }).success
    ).toBe(false);
  });

  it('lists the mark as true or leaves it out', () => {
    const flagged = { ...row, patientFlagged: true };
    expect(GetAppointmentResponseSchema.parse(flagged)).toEqual(flagged);
    const reasoned = { ...flagged, patientFlagReason: '常遲到' };
    expect(GetAppointmentResponseSchema.parse(reasoned)).toEqual(reasoned);
    expect(
      GetAppointmentResponseSchema.safeParse({
        ...flagged,
        patientFlagReason: '第一行\n第二行'
      }).success
    ).toBe(false);
    expect(GetAppointmentResponseSchema.safeParse(row).success).toBe(true);
    expect(
      GetAppointmentResponseSchema.safeParse({ ...row, patientFlagged: false })
        .success
    ).toBe(false);
  });
});

describe('identity review command (IDENTITY-REVIEW-EXITS-2026-12-23)', () => {
  const key = { idempotencyKey: 'identity_review_0001' };

  it.each([
    ['not_same_person', 'identity_never_visited'],
    ['not_same_person', 'identity_details_differ'],
    ['old_record_deleted', 'identity_deleted_on_request'],
    ['old_record_deleted', 'identity_deleted_by_clinic']
  ])('accepts %s with %s', (outcome, reasonCode) => {
    const command = { ...key, outcome, reasonCode };
    expect(ResolveIdentityReviewRequestSchema.parse(command)).toEqual(command);
  });

  it('refuses a missing or mismatched reason, free text, another outcome or an extra key', () => {
    const command = {
      ...key,
      outcome: 'not_same_person',
      reasonCode: 'identity_never_visited'
    };
    for (const broken of [
      { ...key, outcome: 'not_same_person' },
      { ...key, outcome: 'old_record_deleted' },
      { ...command, reasonCode: 'identity_deleted_on_request' },
      { ...command, outcome: 'old_record_deleted' },
      { ...command, reasonCode: '合成原因甲' },
      { ...command, outcome: 'same_person' },
      { ...command, patientId: 'patient_001' }
    ])
      expect(ResolveIdentityReviewRequestSchema.safeParse(broken).success).toBe(
        false
      );
  });

  it('answers with the appointment and outcome only', () => {
    const response = {
      appointmentId: 'appointment_001',
      outcome: 'old_record_deleted'
    };
    expect(ResolveIdentityReviewResponseSchema.parse(response)).toEqual(
      response
    );
    expect(
      ResolveIdentityReviewResponseSchema.safeParse({
        ...response,
        patientId: 'patient_001'
      }).success
    ).toBe(false);
  });
});

describe('counter note command', () => {
  const valid = {
    idempotencyKey: 'notes_request_0001',
    noteTags: ['same_day', 'overseas'],
    noteText: '請提早到'
  };

  it('accepts the closed tag set and up to 120 characters', () => {
    expect(UpdateAppointmentNotesRequestSchema.parse(valid)).toEqual(valid);
    expect(
      UpdateAppointmentNotesRequestSchema.safeParse({
        ...valid,
        noteText: '備'.repeat(120)
      }).success
    ).toBe(true);
  });

  it.each([
    ['unknown tag', { noteTags: ['vip'] }],
    ['duplicate tag', { noteTags: ['same_day', 'same_day'] }],
    ['over-long text', { noteText: '備'.repeat(121) }],
    ['extra field', { patientId: 'patient_001' }]
  ])('rejects %s', (_label, override) => {
    expect(
      UpdateAppointmentNotesRequestSchema.safeParse({ ...valid, ...override })
        .success
    ).toBe(false);
  });

  it('accepts the note the form was filled from, or none', () => {
    const seen = {
      ...valid,
      seenNotes: { noteTags: ['same_day'], noteText: '' }
    };
    expect(UpdateAppointmentNotesRequestSchema.parse(seen)).toEqual(seen);
    expect(UpdateAppointmentNotesRequestSchema.parse(valid)).not.toHaveProperty(
      'seenNotes'
    );
  });

  it.each([
    ['unknown tag', { noteTags: ['vip'], noteText: '' }],
    ['duplicate tag', { noteTags: ['same_day', 'same_day'], noteText: '' }],
    ['over-long text', { noteTags: [], noteText: '備'.repeat(121) }],
    ['missing text', { noteTags: [] }],
    ['extra field', { noteTags: [], noteText: '', patientId: 'patient_001' }]
  ])('rejects seenNotes with %s', (_label, seenNotes) => {
    expect(
      UpdateAppointmentNotesRequestSchema.safeParse({ ...valid, seenNotes })
        .success
    ).toBe(false);
  });

  it('still rejects an extra top-level field next to seenNotes', () => {
    expect(
      UpdateAppointmentNotesRequestSchema.safeParse({
        ...valid,
        seenNotes: { noteTags: [], noteText: '' },
        patientId: 'patient_001'
      }).success
    ).toBe(false);
  });
});

describe('correct no-show command (C-03)', () => {
  const valid = {
    idempotencyKey: 'correct_no_show_0001',
    restoreTo: 'confirmed',
    reasonCode: 'no_show_patient_arrived_late'
  };

  it('accepts only the closed reasons and the two target statuses', () => {
    expect(CorrectNoShowRequestSchema.parse(valid)).toEqual(valid);
    expect(
      CorrectNoShowRequestSchema.parse({ ...valid, restoreTo: 'arrived' })
        .restoreTo
    ).toBe('arrived');
    for (const patch of [
      { reasonCode: 'patient said sorry 王小明' },
      { reasonCode: 'other' },
      { reasonCode: undefined },
      { restoreTo: 'completed' },
      { restoreTo: 'cancelled' },
      { origin: 'manager' }
    ])
      expect(
        CorrectNoShowRequestSchema.safeParse({ ...valid, ...patch }).success
      ).toBe(false);
  });
});

describe('correct arrival command (OWNER-ANSWERS-2026-12-17)', () => {
  const valid = {
    idempotencyKey: 'correct_arrival_request',
    reasonCode: 'arrival_wrong_patient'
  };

  it('accepts only the two closed reasons and nothing else', () => {
    expect(CorrectArrivalRequestSchema.parse(valid)).toEqual(valid);
    expect(
      CorrectArrivalRequestSchema.parse({
        ...valid,
        reasonCode: 'arrival_not_yet_here'
      }).reasonCode
    ).toBe('arrival_not_yet_here');
    for (const patch of [
      { reasonCode: 'no_show_staff_error' },
      { reasonCode: 'wrong person 王小明' },
      { reasonCode: undefined },
      { restoreTo: 'confirmed' },
      { patientId: 'patient_001' }
    ])
      expect(
        CorrectArrivalRequestSchema.safeParse({ ...valid, ...patch }).success
      ).toBe(false);
  });

  it('answers with the appointment and confirmed only', () => {
    const response = { appointmentId: 'appointment_001', status: 'confirmed' };
    expect(CorrectArrivalResponseSchema.parse(response)).toEqual(response);
    for (const broken of [
      { ...response, status: 'arrived' },
      { ...response, patientId: 'patient_001' }
    ])
      expect(CorrectArrivalResponseSchema.safeParse(broken).success).toBe(
        false
      );
  });
});

describe('pre-launch patient on a staff create (OWNER-ANSWERS-2026-12-17)', () => {
  const intake = {
    name: '測試客人',
    phone: '0912345678',
    birthDate: '--01-02',
    nationality: 'domestic'
  };
  const base = {
    idempotencyKey: 'pre_launch_request_a',
    slotId: 'slot_001',
    serviceId: 'service_001',
    bookingKind: 'follow_up',
    intake,
    preLaunchPatient: true
  };

  it('is a follow-up registered from intake', () => {
    expect(CreateAppointmentRequestSchema.parse(base).preLaunchPatient).toBe(
      true
    );
  });

  it.each([
    ['an initial booking', { bookingKind: 'initial' }],
    ['no intake', { intake: undefined }],
    ['an existing patient id', { onBehalfPatientId: 'patient_001' }],
    ['false', { preLaunchPatient: false }]
  ])('rejects %s', (_name, patch) => {
    expect(
      CreateAppointmentRequestSchema.safeParse({ ...base, ...patch }).success
    ).toBe(false);
  });
});

describe('return lookup response masking', () => {
  const base = {
    sessionId: 'rs_session_001',
    expiresAt: '2030-01-02T04:15:00.000Z',
    outcome: 'schedule' as const
  };

  it('accepts a masked name and a UTC follow-up date', () => {
    expect(
      ReturnLookupResponseSchema.parse({
        ...base,
        maskedName: '王○傑',
        followUpDueAt: '2030-01-09T04:00:00.000Z'
      })
    ).toMatchObject({ maskedName: '王○傑' });
  });

  it('rejects a name that was not masked', () => {
    expect(
      ReturnLookupResponseSchema.safeParse({ ...base, maskedName: '王小傑' })
        .success
    ).toBe(false);
  });

  it('rejects a non-UTC follow-up date', () => {
    expect(
      ReturnLookupResponseSchema.safeParse({
        ...base,
        followUpDueAt: '2030-01-09'
      }).success
    ).toBe(false);
  });
});

describe('patientCancelledAt on the staff list item', () => {
  const item = {
    appointmentId: 'appointment_001',
    status: 'cancelled',
    startsAt: '2030-01-02T04:00:00.000Z',
    endsAt: '2030-01-02T04:30:00.000Z'
  };

  it('accepts a UTC time and rejects anything else', () => {
    expect(
      GetAppointmentResponseSchema.safeParse({
        ...item,
        patientCancelledAt: '2030-01-01T04:00:00.000Z'
      }).success
    ).toBe(true);
    expect(
      GetAppointmentResponseSchema.safeParse({
        ...item,
        patientCancelledAt: '2030-01-01 04:00'
      }).success
    ).toBe(false);
  });
});

describe('privacy notice record (C-05)', () => {
  const base = {
    idempotencyKey: 'booking_request_0001',
    slotId: 'slot-001',
    serviceId: 'service-001',
    bookingKind: 'initial' as const
  };
  const intake = {
    name: '合成患者甲',
    phone: '0912000001',
    birthDate: '--01-15',
    nationality: 'domestic' as const
  };

  it('parses an intake with or without privacyConsent', () => {
    for (const extra of [{}, { privacyConsent: true }])
      expect(
        CreateAppointmentRequestSchema.safeParse({
          ...base,
          intake: { ...intake, ...extra }
        }).success
      ).toBe(true);
  });

  it('rejects privacyConsent false', () => {
    expect(
      CreateAppointmentRequestSchema.safeParse({
        ...base,
        intake: { ...intake, privacyConsent: false }
      }).success
    ).toBe(false);
  });

  it.each(['front_desk', 'phone', 'direct_message'])(
    'accepts the staff noticeChannel %s',
    (noticeChannel) => {
      expect(
        CreateAppointmentRequestSchema.safeParse({ ...base, noticeChannel })
          .success
      ).toBe(true);
    }
  );

  it.each(['online', 'staff_unspecified', 'LINE', ''])(
    'rejects noticeChannel %j',
    (noticeChannel) => {
      expect(
        CreateAppointmentRequestSchema.safeParse({ ...base, noticeChannel })
          .success
      ).toBe(false);
    }
  );

  it('keeps the stored record strict and allows the legacy staff value', () => {
    const record = {
      version: 'privacy-v1',
      channel: 'staff_unspecified',
      presentedAt: '2026-12-17T01:00:00.000Z'
    };
    expect(PrivacyNoticeRecordSchema.safeParse(record).success).toBe(true);
    expect(
      PrivacyNoticeRecordSchema.safeParse({
        ...record,
        channel: 'online',
        recordedBy: { actorId: 'staff_001', role: 'consultant' }
      }).success
    ).toBe(true);
    expect(
      PrivacyNoticeRecordSchema.safeParse({ ...record, extra: 1 }).success
    ).toBe(false);
    expect(
      PrivacyNoticeRecordSchema.safeParse({ ...record, channel: 'LINE' })
        .success
    ).toBe(false);
  });
});

describe('changeRequestedBy (CONTACT-TASKS-2026-12-17)', () => {
  const key = { idempotencyKey: 'change_request_0001' };

  it('is accepted on reschedule and on the cancel route only', () => {
    for (const changeRequestedBy of ['patient', 'clinic']) {
      expect(
        RescheduleAppointmentRequestSchema.safeParse({
          ...key,
          targetSlotId: 'slot_001',
          changeRequestedBy
        }).success
      ).toBe(true);
      expect(
        CancelAppointmentRouteRequestSchema.safeParse({
          ...key,
          changeRequestedBy
        }).success
      ).toBe(true);
      // arrive, complete and no-show share CancelAppointmentRequestSchema.
      expect(
        CancelAppointmentRequestSchema.safeParse({ ...key, changeRequestedBy })
          .success
      ).toBe(false);
    }
    expect(CancelAppointmentRouteRequestSchema.safeParse(key).success).toBe(
      true
    );
    expect(CancelAppointmentRequestSchema.safeParse(key).success).toBe(true);
  });

  it('refuses any other value or extra field', () => {
    for (const changeRequestedBy of ['staff', '', null, 1])
      expect(
        CancelAppointmentRouteRequestSchema.safeParse({
          ...key,
          changeRequestedBy
        }).success
      ).toBe(false);
    expect(
      RescheduleAppointmentRequestSchema.safeParse({
        ...key,
        targetSlotId: 'slot_001',
        changeRequestedBy: 'clinic',
        reason: 'free text'
      }).success
    ).toBe(false);
  });

  it('lets the staff list carry patientRescheduledAt', () => {
    const row = {
      appointmentId: 'appointment_001',
      status: 'confirmed',
      startsAt: '2026-12-21T02:00:00.000Z',
      endsAt: '2026-12-21T02:30:00.000Z',
      patientRescheduledAt: '2026-12-19T02:00:00.000Z'
    };
    expect(GetAppointmentResponseSchema.safeParse(row).success).toBe(true);
    expect(
      GetAppointmentResponseSchema.safeParse({
        ...row,
        patientRescheduledAt: 'x'
      }).success
    ).toBe(false);
  });
});

describe('no-card correction command (NHI-CARD-CORRECTION-2026-12-27)', () => {
  const valid = {
    idempotencyKey: 'nhi_card_request_0001',
    nhiCardMissing: true
  };

  it('accepts recording and clearing', () => {
    expect(SetNhiCardMissingRequestSchema.parse(valid)).toEqual(valid);
    expect(
      SetNhiCardMissingRequestSchema.safeParse({
        ...valid,
        nhiCardMissing: false
      }).success
    ).toBe(true);
  });

  it.each([
    ['missing value', { nhiCardMissing: undefined }],
    ['non-boolean', { nhiCardMissing: 'true' }],
    ['missing key', { idempotencyKey: undefined }],
    ['extra field', { patientId: 'patient_001' }]
  ])('rejects %s', (_label, override) => {
    expect(
      SetNhiCardMissingRequestSchema.safeParse({ ...valid, ...override })
        .success
    ).toBe(false);
  });

  it('answers with the appointment and the value only', () => {
    const answer = { appointmentId: 'appointment_001', nhiCardMissing: false };
    expect(SetNhiCardMissingResponseSchema.parse(answer)).toEqual(answer);
    expect(
      SetNhiCardMissingResponseSchema.safeParse({ ...answer, status: 'x' })
        .success
    ).toBe(false);
  });
});
