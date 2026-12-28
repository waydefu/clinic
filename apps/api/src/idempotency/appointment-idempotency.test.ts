import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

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
  /** What is asked for, and another value of every field that is part of it. */
  const REQUESTS: {
    readonly [Name in keyof typeof idempotency]: readonly [
      Omit<Parameters<(typeof idempotency)[Name]>[0], 'key' | 'actorId'>,
      Partial<Parameters<(typeof idempotency)[Name]>[0]>
    ];
  } = {
    createAppointmentIdempotency: [
      {
        patientId: 'patient_001',
        slotId: 'slot_001',
        bookingKind: 'initial',
        itemId: 'service_a',
        itemIds: ['service_a', 'service_b'],
        consultantId: 'consultant_a',
        noticeChannel: 'phone'
      },
      {
        patientId: 'patient_002',
        slotId: 'slot_002',
        bookingKind: 'follow_up',
        itemId: 'service_c',
        itemIds: ['service_a', 'service_c'],
        consultantId: 'consultant_b',
        noticeChannel: 'front_desk',
        preLaunchPatient: true,
        calendarCandidateId: 'candidate_001',
        staffNote: { noteTags: ['same_day'], noteText: '合成備註' }
      }
    ],
    transitionAppointmentIdempotency: [
      { appointmentId: 'appointment_001', transition: 'complete' },
      {
        transition: 'cancel',
        nhiCardMissing: true,
        changeRequestedBy: 'clinic'
      }
    ],
    followUpAppointmentIdempotency: [
      {
        appointmentId: 'appointment_001',
        decision: 'required',
        dueDate: '2030-01-02',
        dueTime: '12:15'
      },
      { decision: 'not_required', dueDate: '2030-01-03', dueTime: '12:45' }
    ],
    rescheduleAppointmentIdempotency: [
      { appointmentId: 'appointment_001', targetSlotId: 'slot_001' },
      { targetSlotId: 'slot_002', changeRequestedBy: 'patient' }
    ],
    deleteAppointmentIdempotency: [
      { appointmentId: 'appointment_001', reasonCode: 'duplicate' },
      { reasonCode: 'created_in_error' }
    ],
    correctNoShowIdempotency: [
      {
        appointmentId: 'appointment_001',
        restoreTo: 'arrived',
        reasonCode: 'marked_in_error'
      },
      { restoreTo: 'confirmed', reasonCode: 'arrived_late' }
    ],
    correctArrivalIdempotency: [
      { appointmentId: 'appointment_001', reasonCode: 'marked_in_error' },
      { reasonCode: 'other' }
    ],
    notesAppointmentIdempotency: [
      {
        appointmentId: 'appointment_001',
        noteTags: ['same_day'],
        noteText: '合成備註',
        seenNotes: { noteTags: [], noteText: '' }
      },
      {
        noteTags: ['overseas'],
        noteText: '另一段',
        seenNotes: { noteTags: [], noteText: '看到的不同' }
      }
    ],
    nhiCardAppointmentIdempotency: [
      { appointmentId: 'appointment_001', nhiCardMissing: true },
      { nhiCardMissing: false }
    ],
    assignConsultantIdempotency: [
      { appointmentId: 'appointment_001', consultantId: 'consultant_a' },
      { consultantId: null }
    ],
    patientFlagIdempotency: [
      { appointmentId: 'appointment_001', flagged: true, reason: 'other' },
      { flagged: false, reason: 'no_show_history' }
    ],
    identityReviewIdempotency: [
      {
        appointmentId: 'appointment_001',
        outcome: 'different_person',
        reasonCode: 'confirmed_by_phone'
      },
      { outcome: 'old_record_deleted', reasonCode: 'other' }
    ],
    createConsultantIdempotency: [
      { displayName: '林虛構' },
      { displayName: '陳範例' }
    ],
    updateConsultantIdempotency: [
      { consultantId: 'consultant_a', displayName: '林虛構', active: true },
      { displayName: '陳範例', active: false }
    ],
    recordContactOutcomeIdempotency: [
      {
        targetKind: 'appointment',
        targetId: 'appointment_001',
        expectedRevision: 1,
        openedAt: at,
        outcome: 'call_later',
        nextCallOn: '2030-01-03'
      },
      {
        targetKind: 'follow_up',
        targetId: 'appointment_002',
        expectedRevision: 2,
        openedAt: '2030-01-02T05:00:00.000Z',
        outcome: 'no_answer',
        nextCallOn: '2030-01-04'
      }
    ],
    assignContactOwnerIdempotency: [
      {
        targetKind: 'appointment',
        targetId: 'appointment_001',
        expectedRevision: 1,
        openedAt: at,
        consultantId: 'consultant_a'
      },
      {
        targetKind: 'follow_up',
        targetId: 'appointment_002',
        expectedRevision: 2,
        openedAt: '2030-01-02T05:00:00.000Z',
        consultantId: null
      }
    ],
    saveAnnouncementIdempotency: [
      { expectedRevision: 1, status: 'draft', title: '標題', body: '內容' },
      { expectedRevision: 2, status: 'published', title: '別的', body: '別的' }
    ]
  };

  it.each(
    Object.entries(REQUESTS).flatMap(([name, [request, others]]) =>
      Object.entries(others).map(([field, other]) => ({
        name,
        field,
        request,
        other: other as unknown
      }))
    )
  )('$name: $field', ({ name, field, request, other }) => {
    const hash = idempotency[name as keyof typeof idempotency] as (
      input: object
    ) => { readonly recordId: string; readonly requestHash: string };
    const base = { key: 'request_key_0001', actorId: 'actor_001', ...request };
    const first = hash(base);
    const second = hash({ ...base, [field]: other });
    expect(second.recordId).toBe(first.recordId);
    expect(second.requestHash).not.toBe(first.requestHash);
  });
});
