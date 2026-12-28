import { describe, expect, it, vi } from 'vitest';

import {
  isFinished,
  peopleToDelete,
  readFromFile,
  redoBookingDeletions,
  redoDeletions
} from './redo-permanent-deletions.mjs';

const AT = '2030-01-05T00:00:00.000Z';
const LATER = '2030-01-06T00:00:00.000Z';
const deleted = (patientId, at = AT) => ({
  logId: `log_${patientId}`,
  action: 'permanent_delete',
  patientId,
  at
});
const joined = (patientId, joinedPatientId) => ({
  logId: `log_join_${joinedPatientId}`,
  action: 'confirm_identity',
  patientId,
  joinedPatientId,
  at: AT
});
const booking = (appointmentId, at = AT) => ({
  logId: `log_${appointmentId}`,
  action: 'appointment_deleted',
  appointmentId,
  reasonCode: 'created_in_error',
  at
});
const file = (records, schemaVersion = 1) =>
  JSON.stringify({ schemaVersion, records });

describe('who has to be deleted again', () => {
  it('is everybody a deletion names, once', () => {
    expect(
      peopleToDelete([deleted('a'), deleted('b'), deleted('a', LATER)])
    ).toEqual([
      { redoOf: 'log_a', deletedAt: LATER, ids: ['a'] },
      { redoOf: 'log_b', deletedAt: AT, ids: ['b'] }
    ]);
  });

  it('is also every record joined into a deleted one, through earlier joins', () => {
    expect(
      peopleToDelete([
        joined('b', 'c'),
        joined('a', 'b'),
        joined('a', 'd'),
        deleted('a'),
        // Joined, and never deleted.
        joined('x', 'y')
      ])
    ).toEqual([{ redoOf: 'log_a', deletedAt: AT, ids: ['a', 'b', 'd', 'c'] }]);
  });

  it('is not the one a deleted record had been joined into', () => {
    expect(peopleToDelete([joined('a', 'b'), deleted('b')])).toEqual([
      { redoOf: 'log_b', deletedAt: AT, ids: ['b'] }
    ]);
  });
});

describe('the file kept outside the database', () => {
  it('gives the same records as the database', () => {
    const records = [joined('a', 'b'), deleted('a'), booking('visit')];
    expect(readFromFile(file(records))).toEqual(records);
  });

  it.each([
    ['cut off', file([deleted('a')]).slice(0, -4)],
    ['another version', file([deleted('a')], 2)],
    ['without the list', '{"schemaVersion":1}'],
    [
      'with more than ids, actions and times',
      file([{ ...deleted('a'), name: 'x' }])
    ],
    [
      'with an action it does not know',
      file([{ ...deleted('a'), action: 'archive' }])
    ],
    ['without a patient', file([{ ...deleted('a'), patientId: undefined }])],
    [
      'with a join that names one record only',
      file([{ ...joined('a', 'b'), joinedPatientId: undefined }])
    ],
    [
      'with a booking and no reason',
      file([{ ...booking('visit'), reasonCode: undefined }])
    ],
    [
      'with a patient on a booking',
      file([{ ...booking('visit'), patientId: 'a' }])
    ],
    ['without a time', file([{ ...deleted('a'), at: 'soon' }])]
  ])('is refused as a whole when it is %s', (_name, text) => {
    // One lost entry may be somebody who asked to be deleted.
    expect(() => readFromFile(text)).toThrow(/^Refusing to run/);
  });
});

describe('a run', () => {
  const input = {
    operator: 'operator_synthetic',
    authorizedBy: 'owner_synthetic',
    now: AT,
    apply: true
  };
  const removed = (id, ...more) => ({
    deletedIds: [id, ...more],
    layers: { patients: 1 + more.length, appointments: 2 }
  });

  it('goes on past a held and a failing one, and is not finished', async () => {
    const redoPermanentDeletion = vi.fn(({ patientId }) => {
      if (patientId === 'held')
        return Promise.reject(
          Object.assign(new Error('x'), { reason: 'PATIENT_LEGAL_HOLD' })
        );
      if (patientId === 'back')
        return Promise.reject(
          Object.assign(new Error('x'), { code: 'CHANGED_SINCE_DELETION' })
        );
      if (patientId === 'broken') return Promise.reject(new Error('x'));
      return Promise.resolve(
        patientId === 'gone' ? undefined : removed(patientId)
      );
    });
    const result = await redoDeletions(
      { redoPermanentDeletion },
      ['held', 'back', 'broken', 'gone', 'a', 'b'].map((id) => deleted(id)),
      input
    );
    expect(result).toEqual({
      applied: true,
      recorded: 6,
      latestRecordAt: AT,
      patients: 2,
      alreadyGone: 1,
      layers: { patients: 2, appointments: 4 },
      held: ['held'],
      changed: ['back'],
      failed: ['broken']
    });
    expect(isFinished(result)).toBe(false);
    expect(redoPermanentDeletion).toHaveBeenCalledWith({
      patientId: 'a',
      redoOf: 'log_a',
      deletedAt: AT,
      actorRef: 'operator_synthetic',
      authorizedByRef: 'owner_synthetic',
      now: AT,
      apply: true
    });
  });

  it('deletes nothing of a person while one of their records is held', async () => {
    const redoPermanentDeletion = vi.fn(({ patientId }) =>
      patientId === 'b'
        ? Promise.reject(
            Object.assign(new Error('x'), { reason: 'PATIENT_LEGAL_HOLD' })
          )
        : Promise.resolve(removed(patientId))
    );
    const result = await redoDeletions(
      { redoPermanentDeletion },
      [joined('a', 'b'), deleted('a')],
      input
    );
    expect(result).toMatchObject({ patients: 0, layers: {}, held: ['a', 'b'] });
    expect(
      redoPermanentDeletion.mock.calls.filter(([{ apply }]) => apply)
    ).toEqual([]);
  });

  it('does not count a joined record twice', async () => {
    const redoPermanentDeletion = vi.fn(() =>
      Promise.resolve(removed('a', 'b'))
    );
    const result = await redoDeletions(
      { redoPermanentDeletion },
      [joined('a', 'b'), deleted('a')],
      { ...input, apply: false }
    );
    expect(redoPermanentDeletion).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ applied: false, patients: 1 });
    expect(isFinished(result)).toBe(false);
  });

  it('is finished when nobody is left', async () => {
    const nobody = { redoPermanentDeletion: () => Promise.resolve(undefined) };
    for (const apply of [true, false])
      expect(
        isFinished(
          await redoDeletions(nobody, [deleted('a')], { ...input, apply })
        )
      ).toBe(true);
  });

  it.each(['operator', 'authorizedBy'])(
    'needs %s, before anything is read',
    async (name) => {
      const redoPermanentDeletion = vi.fn();
      for (const value of [undefined, 'a@example.com'])
        await expect(
          redoDeletions({ redoPermanentDeletion }, [deleted('a')], {
            ...input,
            [name]: value
          })
        ).rejects.toThrow('is required');
      expect(redoPermanentDeletion).not.toHaveBeenCalled();
    }
  );

  it('takes the bookings deleted one at a time by themselves', async () => {
    const redoAppointmentDeletion = vi.fn(({ appointmentId }) =>
      appointmentId === 'held'
        ? Promise.reject(
            Object.assign(new Error('x'), { reason: 'PATIENT_LEGAL_HOLD' })
          )
        : appointmentId === 'back'
          ? Promise.reject(
              Object.assign(new Error('x'), { code: 'CHANGED_SINCE_DELETION' })
            )
          : Promise.resolve(appointmentId !== 'gone')
    );
    const result = await redoBookingDeletions(
      { redoAppointmentDeletion },
      [
        deleted('a'),
        ...['held', 'back', 'gone', 'visit'].map((id) => booking(id))
      ],
      input
    );
    expect(result).toEqual({
      applied: true,
      recorded: 4,
      bookings: 1,
      alreadyGone: 1,
      held: ['held'],
      changed: ['back'],
      failed: []
    });
    expect(isFinished(result)).toBe(false);
    expect(redoAppointmentDeletion).toHaveBeenLastCalledWith({
      appointmentId: 'visit',
      redoOf: 'log_visit',
      deletedAt: AT,
      reasonCode: 'created_in_error',
      actorRef: 'operator_synthetic',
      authorizedByRef: 'owner_synthetic',
      now: AT,
      apply: true
    });
    const only = async (id, apply) =>
      isFinished(
        await redoBookingDeletions({ redoAppointmentDeletion }, [booking(id)], {
          ...input,
          apply
        })
      );
    expect(await only('visit', true)).toBe(true);
    expect(await only('visit', false)).toBe(false);
    expect(await only('gone', false)).toBe(true);
  });
});
