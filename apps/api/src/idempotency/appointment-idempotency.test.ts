import { describe, expect, it } from 'vitest';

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
