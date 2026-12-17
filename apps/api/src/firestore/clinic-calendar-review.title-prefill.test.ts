import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';

import type { FirestoreBookingRepository } from './booking.repository.js';
import { FirestoreClinicCalendarCandidateStore } from './clinic-calendar-review.repository.js';

// A decided candidate no longer needs the name, phone and birth month-day read
// from a hand-made event's title: the decision write removes them.
const NOW = '2028-02-29T00:00:00.000Z';
const prefill = {
  bookingKind: 'initial',
  name: '合成患者甲',
  phoneDigits: '0900000000',
  birthMonthDay: '--05-20'
};
const candidate = {
  candidateId: 'candidate_alpha',
  mirrorId: 'mirror_alpha',
  kind: 'unmatched',
  status: 'unmatched',
  displayLabel: '未對應事件',
  startsAt: '2030-01-02T04:00:00.000Z',
  endsAt: '2030-01-02T04:30:00.000Z',
  sourceId: 'source_alpha',
  sourceVersion: 1,
  expectedVersion: 0,
  expectedEtag: '"v1"',
  validationErrors: [],
  createdAt: NOW,
  before: null,
  parsed: { ok: false, errors: ['title_format_invalid'] },
  titlePrefill: prefill
};
const documents: Record<string, Record<string, unknown>> = {
  'calendar_pilot_candidates/candidate_alpha': candidate,
  'calendar_pilot_configuration/active': {
    activeSourceId: 'source_alpha',
    version: 1,
    expiresAt: '2030-12-31T00:00:00.000Z',
    inboundEnabled: true,
    outboundEnabled: true
  },
  'calendar_pilot_mirrors/mirror_alpha': {
    mirrorId: 'mirror_alpha',
    sourceId: 'source_alpha',
    externalEventId: 'handmadeevent01',
    etag: '"v1"',
    externalStatus: 'confirmed',
    sourceVersion: 1,
    parsed: { ok: false, errors: ['title_format_invalid'] },
    localDirty: false,
    updatedAt: NOW
  }
};

async function decide(
  status: 'accepted' | 'rejected' | 'superseded' | 'conflict'
) {
  const updates: Record<string, unknown>[] = [];
  const db = {
    collection: (name: string) => ({
      doc: (id: string) => ({ id, path: `${name}/${id}` })
    }),
    runTransaction: <T>(work: (transaction: unknown) => Promise<T>) =>
      work({
        get: (ref: { id: string; path: string }) => {
          const data = documents[ref.path];
          return Promise.resolve({
            id: ref.id,
            exists: data !== undefined,
            data: () => data
          });
        },
        update: (_ref: unknown, data: Record<string, unknown>) =>
          updates.push(data),
        create: () => undefined
      })
  } as unknown as Firestore;
  await new FirestoreClinicCalendarCandidateStore(
    db,
    {} as FirestoreBookingRepository
  ).review(
    {
      candidateId: 'candidate_alpha',
      action: 'reject',
      expectedVersion: 0,
      idempotencyKey: 'review_key_0001',
      actorId: 'staff_alpha',
      actorRole: 'front_desk',
      occurredAt: NOW
    },
    () =>
      Promise.resolve({
        kind: 'decide' as const,
        status,
        auditAction: 'calendar_candidate_rejected',
        restoreCalendar: false
      })
  );
  return updates[0];
}

describe('review decision and titlePrefill', () => {
  it.each(['accepted', 'rejected', 'superseded'] as const)(
    'removes it when the candidate is %s',
    async (status) => {
      const update = await decide(status);
      expect(update?.['status']).toBe(status);
      expect(
        (update?.['titlePrefill'] as { isEqual(o: unknown): boolean }).isEqual(
          FieldValue.delete()
        )
      ).toBe(true);
    }
  );

  it('keeps it while the candidate stays open as a conflict', async () => {
    const update = await decide('conflict');
    expect(update?.['status']).toBe('conflict');
    expect(update).not.toHaveProperty('titlePrefill');
  });
});
