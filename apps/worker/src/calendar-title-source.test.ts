import { describe, expect, it } from 'vitest';

import { FirestoreCalendarTitleSource } from './calendar-title-source.js';

describe('calendar title and staff-only fields', () => {
  const titleWith = (
    extra: Record<string, unknown>,
    patient: Record<string, unknown> = {}
  ) => {
    const documents: Record<string, Record<string, unknown>> = {
      'appointments/appointment_001': {
        patientId: 'patient_001',
        bookingKind: 'initial',
        itemId: 'service_snoring',
        patientNote: '流程詢問',
        ...extra
      },
      'patients/patient_001': {
        name: '合成患者甲',
        phoneDigits: '99999999',
        birthMonthDay: '--05-20',
        ...patient
      },
      'consultants/consultant_001': { displayName: '林虛構', active: true }
    };
    const db = {
      collection: (name: string) => ({
        doc: (id: string) => ({
          get: () =>
            Promise.resolve({
              exists: `${name}/${id}` in documents,
              data: () => documents[`${name}/${id}`]
            })
        })
      })
    };
    return new FirestoreCalendarTitleSource(db as never).titleFor(
      'appointment_001'
    );
  };

  it('is the same with and without an assigned consultant', async () => {
    const plain = await titleWith({});
    expect(plain).toBe('止鼾初診/合成患者甲99999999 0520/流程詢問');
    await expect(titleWith({ consultantId: 'consultant_001' })).resolves.toBe(
      plain
    );
  });

  it('is the same with and without a patient flag', async () => {
    await expect(
      titleWith({}, { patientFlaggedAt: '2029-12-20T09:00:00.000Z' })
    ).resolves.toBe(await titleWith({}));
  });
});
