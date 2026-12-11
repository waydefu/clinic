import { describe, expect, it } from 'vitest';

import { FirestoreBusinessTerminationRepository } from './business-delivery-termination.repository.js';

type Scope = 'internal_synthetic' | 'production';
interface Row {
  readonly id: string;
  readonly createdAt: string;
  readonly scope: Scope;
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
          terminationId: item.id,
          state: 'termination_pending',
          noticeDate: '2026-12-01',
          noticeDueAt: '2027-01-01T00:00:00.000Z',
          scope: item.scope,
          createdAt: item.createdAt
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
