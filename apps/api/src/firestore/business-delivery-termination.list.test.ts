import type { StructuredLog } from '@beauessence/domain';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ConflictError,
  ServiceUnavailableError
} from '../platform/errors/api-error.js';
import {
  FirestoreBusinessTerminationRepository,
  TERMINATION_LIST_SCAN_CAPPED_CODE,
  TERMINATION_LIST_UNREADABLE_CODE
} from './business-delivery-termination.repository.js';

type Scope = 'internal_synthetic' | 'production';
interface Row {
  readonly id: string;
  readonly createdAt: string;
  readonly scope: Scope;
  readonly damaged?: boolean;
}

function row(index: number, scope: Scope): Row {
  return { id: `t${index}`, createdAt: String(index).padStart(4, '0'), scope };
}

/** Fake database: newest-first, with limit and startAfter(document). */
function fakeDatabase(rows: readonly Row[]) {
  const sorted = [...rows].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  const query = (after?: string, max = Infinity): unknown => ({
    orderBy: () => query(after, max),
    startAfter: (document: { id: string }) => query(document.id, max),
    limit: (n: number) => query(after, n),
    get: () => {
      const start =
        after === undefined
          ? 0
          : sorted.findIndex((item) => item.id === after) + 1;
      const docs = sorted.slice(start, start + max).map((item) => ({
        id: item.id,
        data: () => ({
          // A whole stored case: the repository reads it through its schema.
          schemaVersion: 1,
          terminationId: item.id,
          state: 'termination_pending',
          noticeDate: '2026-12-01',
          noticeStartedAt: '2026-12-01T00:00:00.000Z',
          noticeDueAt: '2027-01-01T00:00:00.000Z',
          noticeExceptionReference: null,
          returnManifestReference: null,
          recipientConfirmationReference: null,
          returnCompletedAt: null,
          controlledRetentionUntil: null,
          receipts: [],
          version: 1,
          createdAt: '2026-12-01T00:00:00.000Z',
          createdByRef: 'a'.repeat(64),
          updatedAt: '2026-12-01T00:00:00.000Z',
          closeReviewRequestedAt: null,
          policyVersion: 'BD-POLICY-2026-09-29',
          scope: item.scope,
          ...(item.damaged === true ? { noticeDueAt: 42 } : {})
        })
      }));
      return Promise.resolve({ docs });
    }
  });
  return { collection: () => query() } as never;
}

describe('termination list scope filtering', () => {
  it('finds production cases behind newer cases of another scope', async () => {
    const rows = [
      row(1, 'production'),
      ...Array.from({ length: 60 }, (_, i) => row(i + 2, 'internal_synthetic'))
    ];
    const listed = await new FirestoreBusinessTerminationRepository(
      fakeDatabase(rows)
    ).list('production', 20);
    expect(listed.map((item) => item.terminationId)).toEqual(['t1']);
  });

  const otherScope = (count: number) =>
    Array.from({ length: count }, (_, i) => row(i + 2, 'internal_synthetic'));
  const emit = vi.fn<(entry: StructuredLog) => void>();
  afterEach(() => emit.mockReset());
  const list = (rows: readonly Row[]) =>
    new FirestoreBusinessTerminationRepository(fakeDatabase(rows), {
      emit
    }).list('production', 20);

  it('fails when the scan cap is reached with no case found', async () => {
    await expect(
      list([row(1, 'production'), ...otherScope(500)])
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(emit).not.toHaveBeenCalled();
  });

  it('returns the cases found before the scan cap and logs one code-only warning', async () => {
    const rows = [...otherScope(600), row(999, 'production')];
    const listed = await list(rows);
    expect(listed.map((item) => item.terminationId)).toEqual(['t999']);
    expect(emit).toHaveBeenCalledTimes(1);
    const entry = emit.mock.calls[0]?.[0];
    expect(entry).toMatchObject({
      operation: 'business_termination_list',
      errorCode: TERMINATION_LIST_SCAN_CAPPED_CODE
    });
    expect(JSON.stringify(entry)).not.toContain('t999');

    // A logging failure must not turn the list into an error.
    emit.mockImplementation(() => {
      throw new Error('log sink down');
    });
    await expect(list(rows)).resolves.toHaveLength(1);
  });

  it('leaves out one damaged case, keeps the others and logs one code-only warning', async () => {
    const damaged = { ...row(2, 'production'), damaged: true };
    const listed = await list([
      row(1, 'production'),
      damaged,
      row(3, 'production')
    ]);
    expect(listed.map((item) => item.terminationId)).toEqual(['t3', 't1']);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0]?.[0]).toMatchObject({
      errorCode: TERMINATION_LIST_UNREADABLE_CODE
    });
    expect(JSON.stringify(emit.mock.calls)).not.toContain('t2');
  });

  it('fails instead of showing an empty list when only damaged cases remain', async () => {
    await expect(
      list([{ ...row(1, 'production'), damaged: true }])
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('returns an honest empty or short list when the collection ends at the cap', async () => {
    await expect(list(otherScope(500))).resolves.toEqual([]);
    await expect(
      list([row(1, 'production'), ...otherScope(499)])
    ).resolves.toHaveLength(1);
    expect(emit).not.toHaveBeenCalled();
  });

  it('returns the newest limit cases of the scope, not the newest limit documents', async () => {
    const rows = Array.from({ length: 70 }, (_, i) =>
      row(i + 1, i % 2 === 0 ? 'production' : 'internal_synthetic')
    );
    const listed = await new FirestoreBusinessTerminationRepository(
      fakeDatabase(rows)
    ).list('production', 20);
    expect(listed).toHaveLength(20);
    expect(listed[0]?.terminationId).toBe('t69');
    expect(listed[19]?.terminationId).toBe('t31');
  });
});
