import { takeoverClaimId } from '@beauessence/domain/calendar-takeover.node';
import type { Firestore } from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';

import { FirestoreCalendarSyncRepository } from './firestore-calendar-sync.repository.js';

const AT = '2030-01-02T04:00:00.000Z';
const SOURCE = 'source_alpha';
const EVENT = 'handmadeevent01';
const KEY = 'synthetic-pseudonym-key-0123456789abcdef';

const claim = {
  appointmentId: 'appointment_alpha',
  candidateId: 'candidate_alpha',
  sourceId: SOURCE,
  externalEventId: EVENT,
  claimedAt: AT
};
const { claimedAt: _claimedAt, ...claimed } = claim;
const link = {
  ...claimed,
  etagAtLink: '"v1"',
  state: 'taken_over',
  lastEtag: '"v2"',
  linkedBy: 'staff_alpha',
  linkedAt: AT,
  updatedAt: AT
};

function repositoryWith(documents: Record<string, Record<string, unknown>>) {
  const reads: string[] = [];
  const db = {
    collection: (collection: string) => ({
      doc: (id: string) => ({
        get: () => {
          reads.push(`${collection}/${id}`);
          const data = documents[`${collection}/${id}`];
          return Promise.resolve({
            exists: data !== undefined,
            data: () => data
          });
        }
      })
    })
  } as unknown as Firestore;
  return { repository: new FirestoreCalendarSyncRepository(db, KEY), reads };
}

const claimPath = `calendar_event_takeover_events/${takeoverClaimId(SOURCE, EVENT)}`;
const linkPath = 'calendar_event_takeovers/appointment_alpha';

describe('FirestoreCalendarSyncRepository.loadTakeover', () => {
  it.each(['pending', 'taken_over'])(
    'names the booking of a %s link',
    async (state) => {
      const { repository } = repositoryWith({
        [claimPath]: claim,
        [linkPath]: {
          ...link,
          state,
          ...(state === 'pending' ? { lastEtag: undefined } : {})
        }
      });
      await expect(repository.loadTakeover(SOURCE, EVENT)).resolves.toEqual({
        appointmentId: 'appointment_alpha'
      });
    }
  );

  it('reads the claim by event, never by query', async () => {
    const { repository, reads } = repositoryWith({
      [claimPath]: claim,
      [linkPath]: link
    });
    await repository.loadTakeover(SOURCE, EVENT);
    expect(reads).toEqual([claimPath, linkPath]);
  });

  it('knows nothing of an event nobody took over', async () => {
    const { repository } = repositoryWith({});
    await expect(
      repository.loadTakeover(SOURCE, EVENT)
    ).resolves.toBeUndefined();
  });

  it.each([
    [
      'a link that left the event to a person',
      { ...link, state: 'manual_required', manualReason: 'forbidden' }
    ],
    ['a released link', { ...link, state: 'released', lastEtag: undefined }],
    ['a link of another event', { ...link, externalEventId: 'otherevent01' }],
    ['an unreadable link', { state: 'taken_over' }]
  ])('does not own the event for %s', async (_name, stored) => {
    const { repository } = repositoryWith({
      [claimPath]: claim,
      [linkPath]: stored
    });
    await expect(
      repository.loadTakeover(SOURCE, EVENT)
    ).resolves.toBeUndefined();
  });

  it('ignores a claim for another source or event, or one it cannot read', async () => {
    for (const stored of [
      { ...claim, sourceId: 'source_beta' },
      { ...claim, externalEventId: 'otherevent01' },
      { appointmentId: 'appointment_alpha' }
    ]) {
      const { repository } = repositoryWith({
        [claimPath]: stored,
        [linkPath]: link
      });
      await expect(
        repository.loadTakeover(SOURCE, EVENT)
      ).resolves.toBeUndefined();
    }
  });
});
