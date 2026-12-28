import { createHash } from 'node:crypto';

import {
  AssignConsultantRequestSchema,
  AssignContactOwnerRequestSchema,
  CancelAppointmentRouteRequestSchema,
  CorrectArrivalRequestSchema,
  CorrectNoShowRequestSchema,
  CreateAppointmentRequestSchema,
  CreateConsultantRequestSchema,
  DeleteAppointmentRequestSchema,
  RecordContactOutcomeRequestSchema,
  RecordFollowUpRequestSchema,
  RescheduleAppointmentRequestSchema,
  ResolveIdentityReviewRequestSchema,
  SaveAnnouncementRequestSchema,
  SetNhiCardMissingRequestSchema,
  SetPatientFlagRequestSchema,
  UpdateAppointmentNotesRequestSchema,
  UpdateConsultantRequestSchema
} from '@beauessence/contracts';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import * as idempotency from './appointment-idempotency.js';
import {
  createAppointmentIdempotency,
  followUpAppointmentIdempotency,
  rescheduleAppointmentIdempotency,
  transitionAppointmentIdempotency
} from './appointment-idempotency.js';

const createInput = {
  key: 'booking_request_0001',
  actorId: 'actor_front_desk_001',
  patientId: 'patient_001',
  slotId: 'slot_001',
  bookingKind: 'initial' as const,
  itemId: 'service_consult'
};

describe('appointment idempotency hashing', () => {
  it('is stable for the same semantic create request', () => {
    expect(createAppointmentIdempotency(createInput)).toEqual(
      createAppointmentIdempotency(createInput)
    );
  });

  it('changes the request hash but not record ID when content changes', () => {
    const first = createAppointmentIdempotency(createInput);
    const changed = createAppointmentIdempotency({
      ...createInput,
      slotId: 'slot_002'
    });

    expect(changed.recordId).toBe(first.recordId);
    expect(changed.requestHash).not.toBe(first.requestHash);
  });

  it('separates the same raw key by actor and operation scope', () => {
    const create = createAppointmentIdempotency(createInput);
    const otherActor = createAppointmentIdempotency({
      ...createInput,
      actorId: 'actor_front_desk_002'
    });
    const transition = transitionAppointmentIdempotency({
      key: createInput.key,
      actorId: createInput.actorId,
      appointmentId: 'appointment_001',
      transition: 'cancel'
    });
    const reschedule = rescheduleAppointmentIdempotency({
      key: createInput.key,
      actorId: createInput.actorId,
      appointmentId: 'appointment_001',
      targetSlotId: 'slot_002'
    });
    const followUp = followUpAppointmentIdempotency({
      key: createInput.key,
      actorId: createInput.actorId,
      appointmentId: 'appointment_001',
      decision: 'required',
      dueDate: '2030-01-02',
      dueTime: '12:15'
    });

    expect(
      new Set([
        create.recordId,
        otherActor.recordId,
        transition.recordId,
        reschedule.recordId,
        followUp.recordId
      ]).size
    ).toBe(5);
  });
});

describe('multi-item create fingerprint', () => {
  it('keeps the single-item hash unchanged and tells item sets apart', () => {
    const single = createAppointmentIdempotency(createInput);
    expect(createAppointmentIdempotency({ ...createInput })).toEqual(single);
    const two = createAppointmentIdempotency({
      ...createInput,
      itemIds: ['service_consult', 'procedure_septum']
    });
    const other = createAppointmentIdempotency({
      ...createInput,
      itemIds: ['service_consult', 'procedure_soft_palate']
    });
    expect(two.requestHash).not.toBe(single.requestHash);
    expect(other.requestHash).not.toBe(two.requestHash);
    expect(two.recordId).toBe(single.recordId);
  });
});

describe('create fingerprint with a notice channel', () => {
  const base = {
    key: 'booking_request_0001',
    actorId: 'actor_staff_001',
    patientId: 'patient_001',
    slotId: 'slot_001',
    bookingKind: 'initial' as const,
    itemId: 'service_001'
  };

  it('keeps the old hash when absent and changes it per channel', () => {
    const none = createAppointmentIdempotency(base);
    const phone = createAppointmentIdempotency({
      ...base,
      noticeChannel: 'phone'
    });
    const front = createAppointmentIdempotency({
      ...base,
      noticeChannel: 'front_desk'
    });
    expect(phone.recordId).toBe(none.recordId);
    expect(phone.requestHash).not.toBe(none.requestHash);
    expect(phone.requestHash).not.toBe(front.requestHash);
  });
});

describe('changeRequestedBy in the idempotency hash (CONTACT-TASKS-2026-12-17)', () => {
  const sha = (parts: readonly string[]) =>
    createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  const base = {
    key: 'change_request_0001',
    actorId: 'actor_front_desk_001',
    appointmentId: 'appointment_001'
  };

  it('keeps the hash of a request without it exactly as before', () => {
    expect(
      transitionAppointmentIdempotency({ ...base, transition: 'cancel' })
        .requestHash
    ).toBe(
      sha([
        'appointment-request-v1',
        'appointment:appointment_001:transition',
        'appointment_001',
        'cancel'
      ])
    );
    expect(
      rescheduleAppointmentIdempotency({ ...base, targetSlotId: 'slot_002' })
        .requestHash
    ).toBe(
      sha([
        'appointment-request-v1',
        'appointment:appointment_001:reschedule',
        'appointment_001',
        'slot_002'
      ])
    );
  });

  it('changes the hash, not the record id, when it is sent', () => {
    const plain = transitionAppointmentIdempotency({
      ...base,
      transition: 'cancel'
    });
    const clinic = transitionAppointmentIdempotency({
      ...base,
      transition: 'cancel',
      changeRequestedBy: 'clinic'
    });
    expect(clinic.recordId).toBe(plain.recordId);
    expect(clinic.requestHash).not.toBe(plain.requestHash);
    const moved = rescheduleAppointmentIdempotency({
      ...base,
      targetSlotId: 'slot_002'
    });
    expect(
      rescheduleAppointmentIdempotency({
        ...base,
        targetSlotId: 'slot_002',
        changeRequestedBy: 'patient'
      }).requestHash
    ).not.toBe(moved.requestHash);
  });
});

// 同一個送出編號、內容不同要被拒絕：少算一個欄位，第二次送的內容就不會存，畫面卻說成功。
describe('every field of a request counts', () => {
  const at = '2030-01-02T04:00:00.000Z';
  type Name = keyof typeof idempotency;
  type Input<Of extends Name> = Omit<
    Parameters<(typeof idempotency)[Of]>[0],
    'key' | 'actorId'
  >;
  interface Row<Of extends Name> {
    readonly request: Input<Of>;
    /** Another value of every field; an object is changed one part at a time. */
    readonly others: Required<Input<Of>>;
    /**
     * In the record id: the same key for another booking is a new record, not
     * the answer that somebody got for the first one.
     */
    readonly inRecordId?: keyof Input<Of>;
    /** What the API is sent for it. */
    readonly body: z.ZodType;
    /**
     * Sent, and left out on purpose. What the screen showed is only compared
     * before anything is written: when an answer gets lost, sending the same
     * request again has to bring it back, whatever the screen shows by then.
     */
    readonly leftOut?: readonly string[];
  }

  const REQUESTS: { readonly [Of in Name]: Row<Of> } = {
    createAppointmentIdempotency: {
      request: {
        patientId: 'patient_001',
        slotId: 'slot_001',
        bookingKind: 'initial',
        itemId: 'service_a',
        itemIds: ['service_a', 'service_b'],
        consultantId: 'consultant_a',
        noticeChannel: 'phone',
        staffNote: { noteTags: ['same_day'], noteText: '合成備註' }
      },
      others: {
        patientId: 'patient_002',
        slotId: 'slot_002',
        bookingKind: 'follow_up',
        itemId: 'service_c',
        itemIds: ['service_a', 'service_c'],
        consultantId: 'consultant_b',
        noticeChannel: 'front_desk',
        preLaunchPatient: true,
        calendarCandidateId: 'candidate_001',
        staffNote: { noteTags: ['overseas'], noteText: '另一段' }
      },
      body: CreateAppointmentRequestSchema,
      // 客人自己寫的備註也不算：重送時回第一次那一筆，不會因為改了備註被拒絕。
      leftOut: ['patientNote']
    },
    transitionAppointmentIdempotency: {
      request: { appointmentId: 'appointment_001', transition: 'complete' },
      others: {
        appointmentId: 'appointment_002',
        transition: 'cancel',
        nhiCardMissing: true,
        changeRequestedBy: 'clinic'
      },
      inRecordId: 'appointmentId',
      body: CancelAppointmentRouteRequestSchema,
      leftOut: ['seen']
    },
    followUpAppointmentIdempotency: {
      request: {
        appointmentId: 'appointment_001',
        decision: 'required',
        dueDate: '2030-01-02',
        dueTime: '12:15'
      },
      others: {
        appointmentId: 'appointment_002',
        decision: 'not_required',
        dueDate: '2030-01-03',
        dueTime: '12:45'
      },
      inRecordId: 'appointmentId',
      body: RecordFollowUpRequestSchema,
      leftOut: ['seenFollowUp']
    },
    rescheduleAppointmentIdempotency: {
      request: { appointmentId: 'appointment_001', targetSlotId: 'slot_001' },
      others: {
        appointmentId: 'appointment_002',
        targetSlotId: 'slot_002',
        changeRequestedBy: 'patient'
      },
      inRecordId: 'appointmentId',
      body: RescheduleAppointmentRequestSchema,
      leftOut: ['seen']
    },
    deleteAppointmentIdempotency: {
      request: { appointmentId: 'appointment_001', reasonCode: 'duplicate' },
      others: {
        appointmentId: 'appointment_002',
        reasonCode: 'created_in_error'
      },
      inRecordId: 'appointmentId',
      body: DeleteAppointmentRequestSchema,
      leftOut: ['seen']
    },
    correctNoShowIdempotency: {
      request: {
        appointmentId: 'appointment_001',
        restoreTo: 'arrived',
        reasonCode: 'marked_in_error'
      },
      others: {
        appointmentId: 'appointment_002',
        restoreTo: 'confirmed',
        reasonCode: 'arrived_late'
      },
      inRecordId: 'appointmentId',
      body: CorrectNoShowRequestSchema
    },
    correctArrivalIdempotency: {
      request: {
        appointmentId: 'appointment_001',
        reasonCode: 'marked_in_error'
      },
      others: { appointmentId: 'appointment_002', reasonCode: 'other' },
      inRecordId: 'appointmentId',
      body: CorrectArrivalRequestSchema
    },
    notesAppointmentIdempotency: {
      request: {
        appointmentId: 'appointment_001',
        noteTags: ['same_day'],
        noteText: '合成備註',
        seenNotes: { noteTags: [], noteText: '' }
      },
      others: {
        appointmentId: 'appointment_002',
        noteTags: ['overseas'],
        noteText: '另一段',
        seenNotes: { noteTags: ['overseas'], noteText: '看到的不同' }
      },
      inRecordId: 'appointmentId',
      body: UpdateAppointmentNotesRequestSchema
    },
    nhiCardAppointmentIdempotency: {
      request: { appointmentId: 'appointment_001', nhiCardMissing: true },
      others: { appointmentId: 'appointment_002', nhiCardMissing: false },
      inRecordId: 'appointmentId',
      body: SetNhiCardMissingRequestSchema
    },
    assignConsultantIdempotency: {
      request: {
        appointmentId: 'appointment_001',
        consultantId: 'consultant_a'
      },
      others: { appointmentId: 'appointment_002', consultantId: null },
      inRecordId: 'appointmentId',
      body: AssignConsultantRequestSchema,
      leftOut: ['seenConsultantId']
    },
    patientFlagIdempotency: {
      request: {
        appointmentId: 'appointment_001',
        flagged: true,
        reason: 'other'
      },
      others: {
        appointmentId: 'appointment_002',
        flagged: false,
        reason: 'no_show_history'
      },
      inRecordId: 'appointmentId',
      body: SetPatientFlagRequestSchema
    },
    identityReviewIdempotency: {
      request: {
        appointmentId: 'appointment_001',
        outcome: 'different_person',
        reasonCode: 'confirmed_by_phone'
      },
      others: {
        appointmentId: 'appointment_002',
        outcome: 'old_record_deleted',
        reasonCode: 'other'
      },
      inRecordId: 'appointmentId',
      body: ResolveIdentityReviewRequestSchema
    },
    createConsultantIdempotency: {
      request: { displayName: '林虛構' },
      others: { displayName: '陳範例' },
      body: CreateConsultantRequestSchema
    },
    updateConsultantIdempotency: {
      request: {
        consultantId: 'consultant_a',
        displayName: '林虛構',
        active: true
      },
      others: {
        consultantId: 'consultant_b',
        displayName: '陳範例',
        active: false
      },
      inRecordId: 'consultantId',
      body: UpdateConsultantRequestSchema
    },
    recordContactOutcomeIdempotency: {
      request: {
        targetKind: 'appointment',
        targetId: 'appointment_001',
        expectedRevision: 1,
        openedAt: at,
        outcome: 'call_later',
        nextCallOn: '2030-01-03'
      },
      others: {
        targetKind: 'follow_up',
        targetId: 'appointment_002',
        expectedRevision: 2,
        openedAt: '2030-01-02T05:00:00.000Z',
        outcome: 'no_answer',
        nextCallOn: '2030-01-04'
      },
      body: RecordContactOutcomeRequestSchema
    },
    assignContactOwnerIdempotency: {
      request: {
        targetKind: 'appointment',
        targetId: 'appointment_001',
        expectedRevision: 1,
        openedAt: at,
        consultantId: 'consultant_a'
      },
      others: {
        targetKind: 'follow_up',
        targetId: 'appointment_002',
        expectedRevision: 2,
        openedAt: '2030-01-02T05:00:00.000Z',
        consultantId: null
      },
      body: AssignContactOwnerRequestSchema
    },
    saveAnnouncementIdempotency: {
      request: {
        expectedRevision: 1,
        status: 'draft',
        title: '標題',
        body: '內容'
      },
      others: {
        expectedRevision: 2,
        status: 'published',
        title: '別的',
        body: '別的'
      },
      body: SaveAnnouncementRequestSchema
    }
  };

  const ROWS = Object.entries(REQUESTS).map(([name, row]) => ({
    ...(row as Omit<Row<Name>, 'inRecordId'>),
    name,
    inRecordId: row.inRecordId,
    hash: idempotency[name as Name] as (input: object) => {
      readonly recordId: string;
      readonly requestHash: string;
    }
  }));
  const isObject = (value: unknown): value is object =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

  it.each(
    ROWS.flatMap(({ name, request, others, inRecordId, hash }) =>
      Object.entries(others).flatMap(([field, other]: [string, unknown]) => {
        const before = (request as Record<string, unknown>)[field];
        const changes = isObject(other)
          ? Object.entries(other).map(([part, value]: [string, unknown]) => ({
              what: `${field}.${part}`,
              // 基準值沒有放一整組的話，算到一半就會出錯，不會悄悄過。
              value: { ...(before as object), [part]: value }
            }))
          : [{ what: field, value: other }];
        return changes.map(({ what, value }) => ({
          name,
          what,
          first: { ...request },
          second: { ...request, [field]: value },
          ownRecord: field === inRecordId,
          hash
        }));
      })
    )
  )('$name: $what', ({ first, second, ownRecord, hash }) => {
    const key = { key: 'request_key_0001', actorId: 'actor_001' };
    const one = hash({ ...key, ...first });
    const two = hash({ ...key, ...second });
    expect(two.requestHash).not.toBe(one.requestHash);
    if (ownRecord) expect(two.recordId).not.toBe(one.recordId);
    else expect(two.recordId).toBe(one.recordId);
  });

  // 測試檔沒有人檢查型別，上面漏列一個欄位不會紅；所以另外拿契約的欄位來對。
  it.each(ROWS)('$name: nothing in the body is forgotten', (row) => {
    /** Fields that the fingerprint knows under another name. */
    const known: Record<string, string> = {
      serviceId: 'itemId',
      serviceIds: 'itemIds',
      onBehalfPatientId: 'patientId',
      intake: 'patientId',
      target: 'targetId',
      ...(row.name === 'createAppointmentIdempotency'
        ? { noteTags: 'staffNote', noteText: 'staffNote' }
        : {})
    };
    const shapes = (
      row.body instanceof z.ZodDiscriminatedUnion
        ? row.body.options
        : [row.body]
    ) as z.ZodObject[];
    const sent = new Set(shapes.flatMap(({ shape }) => Object.keys(shape)));
    expect(sent.delete('idempotencyKey')).toBe(true);
    const missing = (fields: Iterable<string>) =>
      [...fields].filter((field) => !((known[field] ?? field) in row.others));
    expect(missing(sent)).toEqual(row.leftOut ?? []);
    expect(missing(Object.keys(row.request))).toEqual([]);
  });
});
