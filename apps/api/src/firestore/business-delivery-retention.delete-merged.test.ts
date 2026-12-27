import { resolveApprovedBusinessDeliveryPolicy } from '@beauessence/domain';
import { FieldValue } from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';

import { FirestoreBusinessRetentionRepository } from './business-delivery-retention.repository.js';
import { PASSED_CHECK } from '../../../../tests/helpers/passed-check.js';

// 永久刪除的範圍：併入這筆的退役紀錄一起刪，其他紀錄清單裡的編號一起移除。
type Data = Record<string, unknown>;

const ID = 'patient_survivor';
const RETIRED = 'patient_retired';
const NOW = '2030-10-20T00:00:00.000Z';
const ARCHIVED: Data = {
  archivedAt: '2030-09-01T00:00:00.000Z',
  restorableUntil: '2030-10-01T00:00:00.000Z'
};
const retiredRecord = (into: string, extra: Data = {}): Data => ({
  archivedAt: NOW,
  restorableUntil: '2030-11-19T00:00:00.000Z',
  retiredIntoPatientId: into,
  ...extra
});

/** In-memory stand-in for the calls permanentlyDelete makes. */
function fakeDb(seed: Record<string, Data>) {
  const store = new Map(Object.entries(seed));
  const writes: string[] = [];
  const snapshot = (path: string) => ({
    id: path.split('/')[1]!,
    ref: { path },
    exists: store.has(path),
    data: () => store.get(path)
  });
  const db = {
    collection: (name: string) => ({
      doc: (id: string) => ({ path: `${name}/${id}` }),
      where: (field: string, op: string, value: string) => ({
        query: { name, field, op, value }
      })
    }),
    runTransaction: (run: (tx: unknown) => Promise<unknown>) =>
      run({
        get: (target: {
          path?: string;
          query?: { name: string; field: string; op: string; value: string };
        }) => {
          if (target.path !== undefined) return snapshot(target.path);
          const { name, field, op, value } = target.query!;
          const docs = [...store]
            .filter(([path, data]) => {
              const stored = data[field];
              return (
                path.startsWith(`${name}/`) &&
                (op === '=='
                  ? stored === value
                  : Array.isArray(stored) && stored.includes(value))
              );
            })
            .map(([path]) => snapshot(path));
          return { docs, size: docs.length };
        },
        delete: (ref: { path: string }) => {
          writes.push(ref.path);
          store.delete(ref.path);
        },
        update: (ref: { path: string }, changes: Data) => {
          writes.push(ref.path);
          const next = { ...store.get(ref.path) };
          for (const [key, value] of Object.entries(changes)) {
            if (
              value instanceof FieldValue &&
              value.isEqual(FieldValue.delete())
            )
              delete next[key];
            else next[key] = value;
          }
          store.set(ref.path, next);
        },
        create: (ref: { path: string }, data: Data) => {
          writes.push(ref.path);
          store.set(ref.path, data);
        }
      })
  };
  return { db, store, writes };
}

function remove(db: unknown) {
  return new FirestoreBusinessRetentionRepository(
    db as never
  ).permanentlyDelete({
    check: PASSED_CHECK,
    idempotencyKey: 'key_delete_merged',
    patientId: ID,
    actorRef: 'a'.repeat(64),
    now: NOW,
    scope: 'internal_synthetic',
    policy: resolveApprovedBusinessDeliveryPolicy(
      'BD-POLICY-2026-09-29',
      'internal_synthetic'
    ),
    reasonCode: 'patient_request'
  });
}

describe('permanent deletion scope', () => {
  it('removes the id from other records and keeps everything else', async () => {
    const { db, store, writes } = fakeDb({
      [`patients/${ID}`]: { ...ARCHIVED },
      'patients/patient_both': {
        name: '合成甲',
        identityReviewRequired: true,
        pendingArchivedPatientIds: [ID, 'patient_other'],
        rejectedArchivedPatientIds: [ID, 'patient_another']
      },
      'patients/patient_emptied': {
        identityReviewRequired: true,
        pendingArchivedPatientIds: [ID]
      }
    });

    const result = await remove(db);

    expect(store.get('patients/patient_both')).toEqual({
      name: '合成甲',
      identityReviewRequired: true,
      pendingArchivedPatientIds: ['patient_other'],
      rejectedArchivedPatientIds: ['patient_another'],
      updatedAt: NOW
    });
    expect(store.get('patients/patient_emptied')).toEqual({
      identityReviewRequired: true,
      updatedAt: NOW
    });
    expect(
      writes.filter((path) => path === 'patients/patient_both')
    ).toHaveLength(1);
    expect(result.layers.patients).toBe(1);
  });

  it('deletes records retired into this one, through earlier merges', async () => {
    const { db, store } = fakeDb({
      [`patients/${ID}`]: { ...ARCHIVED, rejectedArchivedPatientIds: ['x'] },
      [`patients/${RETIRED}`]: retiredRecord(ID),
      'patients/patient_earlier': retiredRecord(RETIRED, { legalHold: false }),
      'patients/patient_third': {
        pendingArchivedPatientIds: [RETIRED],
        rejectedArchivedPatientIds: ['patient_earlier', 'patient_other']
      },
      'return_sessions/session_retired': { patientId: RETIRED }
    });

    const result = await remove(db);

    expect([...store.keys()].sort()).toEqual([
      expect.stringMatching(/^bd_retention_log\//),
      'patients/patient_third'
    ]);
    expect(store.get('patients/patient_third')).toEqual({
      rejectedArchivedPatientIds: ['patient_other'],
      updatedAt: NOW
    });
    expect(result.layers.patients).toBe(3);
    expect(result.layers.return_sessions).toBe(1);
  });

  it.each([true, 'true', null])(
    'refuses when a retired record has legalHold %s, writing nothing',
    async (legalHold) => {
      const { db, writes } = fakeDb({
        [`patients/${ID}`]: { ...ARCHIVED },
        [`patients/${RETIRED}`]: retiredRecord(ID, { legalHold }),
        'patients/patient_third': { pendingArchivedPatientIds: [ID] }
      });

      await expect(remove(db)).rejects.toMatchObject({
        reason: 'PATIENT_LEGAL_HOLD'
      });
      expect(writes).toEqual([]);
    }
  );

  it('refuses when only a record from an earlier merge is held', async () => {
    const { db, writes } = fakeDb({
      [`patients/${ID}`]: { ...ARCHIVED },
      [`patients/${RETIRED}`]: retiredRecord(ID),
      'patients/patient_earlier': retiredRecord(RETIRED, { legalHold: true })
    });

    await expect(remove(db)).rejects.toMatchObject({
      reason: 'PATIENT_LEGAL_HOLD'
    });
    expect(writes).toEqual([]);
  });

  it.each([
    ['patient_kept', { legalHold: true }, {}],
    [
      'patient_last',
      { retiredIntoPatientId: 'patient_last' },
      { legalHold: true }
    ]
  ])(
    'refuses a retired record while %s, which replaced it, is held',
    async (_held, kept, last) => {
      const { db, writes } = fakeDb({
        [`patients/${ID}`]: {
          ...ARCHIVED,
          retiredIntoPatientId: 'patient_kept'
        },
        'patients/patient_kept': kept,
        'patients/patient_last': last
      });

      await expect(remove(db)).rejects.toMatchObject({
        reason: 'PATIENT_LEGAL_HOLD'
      });
      expect(writes).toEqual([]);
    }
  );

  it.each([
    ['patient_sibling', { legalHold: true }, {}],
    ['patient_below', {}, { legalHold: true }]
  ])(
    'refuses a retired record while %s, joined through the same survivor, is held',
    async (_held, sibling, below) => {
      const { db, writes } = fakeDb({
        [`patients/${ID}`]: {
          ...ARCHIVED,
          retiredIntoPatientId: 'patient_kept'
        },
        'patients/patient_kept': {},
        'patients/patient_sibling': retiredRecord('patient_kept', sibling),
        'patients/patient_below': retiredRecord('patient_sibling', below)
      });

      await expect(remove(db)).rejects.toMatchObject({
        reason: 'PATIENT_LEGAL_HOLD'
      });
      expect(writes).toEqual([]);
    }
  );

  it('ends when retired records point at each other', async () => {
    const { db, store } = fakeDb({
      [`patients/${ID}`]: { ...ARCHIVED, retiredIntoPatientId: RETIRED },
      [`patients/${RETIRED}`]: retiredRecord(ID)
    });

    expect((await remove(db)).layers.patients).toBe(2);
    expect(store.has(`patients/${RETIRED}`)).toBe(false);
  });

  it('deletes a retired record when the one that replaced it is not held', async () => {
    const { db, store } = fakeDb({
      [`patients/${ID}`]: { ...ARCHIVED, retiredIntoPatientId: 'patient_kept' },
      'patients/patient_kept': { name: '合成乙' },
      'patients/patient_sibling': retiredRecord('patient_kept')
    });

    const result = await remove(db);

    expect(store.has(`patients/${ID}`)).toBe(false);
    expect(store.get('patients/patient_kept')).toEqual({ name: '合成乙' });
    expect(store.has('patients/patient_sibling')).toBe(true);
    expect(result.layers.patients).toBe(1);
  });

  it('refuses when the hold on the patient cannot be read', async () => {
    const { db, writes } = fakeDb({
      [`patients/${ID}`]: { ...ARCHIVED, legalHold: 'true' }
    });

    await expect(remove(db)).rejects.toMatchObject({
      reason: 'PATIENT_LEGAL_HOLD'
    });
    expect(writes).toEqual([]);
  });

  // Patient + retired record + referencing records + the phone guard and log.
  it.each([
    [396, true],
    [397, false]
  ])(
    'counts the added writes: %i referencing records',
    async (count, allowed) => {
      const seed: Record<string, Data> = {
        [`patients/${ID}`]: { ...ARCHIVED },
        [`patients/${RETIRED}`]: retiredRecord(ID)
      };
      for (let index = 0; index < count; index += 1)
        seed[`patients/patient_ref_${index}`] = {
          rejectedArchivedPatientIds: [ID]
        };
      const { db, writes } = fakeDb(seed);

      if (allowed) {
        await expect(remove(db)).resolves.toMatchObject({ state: 'deleted' });
      } else {
        await expect(remove(db)).rejects.toThrow();
        expect(writes).toEqual([]);
      }
    }
  );
});
