import { resolveApprovedBusinessDeliveryPolicy } from '@beauessence/domain';
import { describe, expect, it } from 'vitest';

import { FirestoreBusinessRetentionRepository } from './business-delivery-retention.repository.js';
import { PASSED_CHECK } from '../../../../tests/helpers/passed-check.js';

// 規則層拒絕時，倉庫層要依資料狀態帶出明確 reason（HTTP 狀態不變）。
const NOW = '2030-10-20T00:00:00.000Z';
const POLICY = resolveApprovedBusinessDeliveryPolicy(
  'BD-POLICY-2026-09-29',
  'internal_synthetic'
);

function repositoryWith(patient: Record<string, unknown>) {
  const ref = (name: string) => ({
    where: () => ({ name }),
    doc: () => ({ name })
  });
  const db = {
    collection: (name: string) => ref(name),
    runTransaction: (run: (tx: unknown) => Promise<unknown>) =>
      run({
        get: (target: { name: string }) =>
          target.name === 'patients'
            ? { exists: true, data: () => patient }
            : { exists: false, docs: [], size: 0 }
      })
  };
  return new FirestoreBusinessRetentionRepository(db as never);
}

const base = {
  idempotencyKey: 'key_refusal_1',
  patientId: 'patient_synthetic_1',
  actorRef: 'a'.repeat(64),
  now: NOW,
  scope: 'internal_synthetic' as const,
  policy: POLICY,
  check: PASSED_CHECK
};
const del = (patient: Record<string, unknown>) =>
  repositoryWith(patient).permanentlyDelete({
    ...base,
    reasonCode: 'retention_expired'
  } as never);

const ARCHIVED = {
  archivedAt: '2030-09-01T00:00:00.000Z',
  restorableUntil: '2030-10-01T00:00:00.000Z'
};

describe('retention refusals carry a stable reason', () => {
  it('delete under legal hold', async () => {
    await expect(del({ ...ARCHIVED, legalHold: true })).rejects.toMatchObject({
      reason: 'PATIENT_LEGAL_HOLD'
    });
  });
  it('delete under legal hold, before archiving or within the retention period', async () => {
    await expect(del({ legalHold: true })).rejects.toMatchObject({
      reason: 'PATIENT_LEGAL_HOLD'
    });
    await expect(
      del({
        ...ARCHIVED,
        restorableUntil: '2030-11-01T00:00:00.000Z',
        legalHold: true
      })
    ).rejects.toMatchObject({ reason: 'PATIENT_LEGAL_HOLD' });
  });
  it('delete while still within the retention period', async () => {
    await expect(
      del({ ...ARCHIVED, restorableUntil: '2030-11-01T00:00:00.000Z' })
    ).rejects.toMatchObject({ reason: 'PATIENT_RETENTION_PERIOD_ACTIVE' });
  });
  it('delete of a patient that is not archived', async () => {
    await expect(del({})).rejects.toMatchObject({
      reason: 'PATIENT_NOT_ARCHIVED'
    });
  });
  it('restore of a patient that is not archived', async () => {
    await expect(repositoryWith({}).restore(base)).rejects.toMatchObject({
      reason: 'PATIENT_NOT_ARCHIVED'
    });
  });
  it('archive of an already archived patient', async () => {
    await expect(repositoryWith(ARCHIVED).archive(base)).rejects.toMatchObject({
      reason: 'PATIENT_ALREADY_ARCHIVED'
    });
  });
});
