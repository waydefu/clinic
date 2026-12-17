import { takeoverClaimId } from '@beauessence/domain/calendar-takeover.node';
import {
  FieldValue,
  type Firestore,
  type Transaction
} from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';

import {
  ConflictError,
  ServiceUnavailableError
} from '../../platform/errors/api-error.js';
import type { BookingContext } from './booking-context.js';
import { readTakeover, writeTakeover } from './calendar-takeover.js';

const SLOT = '2030-01-02T04:00:00.000Z';
const SLOT_END = '2030-01-02T04:30:00.000Z';
const NOW = '2028-02-29T00:00:00.000Z';
const SOURCE = 'source_alpha';
const EVENT = 'handmadeevent01';
const CANDIDATE = 'candidate_alpha';
const MIRROR = 'mirror_alpha';

const candidate = {
  candidateId: CANDIDATE,
  mirrorId: MIRROR,
  kind: 'unmatched',
  status: 'unmatched',
  displayLabel: '未對應事件',
  startsAt: SLOT,
  endsAt: SLOT_END,
  sourceId: SOURCE,
  sourceVersion: 3,
  expectedVersion: 0,
  expectedEtag: '"v1"',
  validationErrors: [],
  createdAt: NOW,
  parsed: { ok: false, errors: ['title_format_invalid'] },
  before: null
};
const mirror = {
  mirrorId: MIRROR,
  sourceId: SOURCE,
  externalEventId: EVENT,
  etag: '"v1"',
  externalStatus: 'confirmed',
  sourceVersion: 3,
  parsed: { ok: false, errors: ['title_format_invalid'] },
  localDirty: false,
  updatedAt: NOW
};
const configuration = {
  activeSourceId: SOURCE,
  version: 3,
  expiresAt: '2030-12-31T00:00:00.000Z',
  inboundEnabled: true,
  outboundEnabled: true
};

type Stored = Record<string, Record<string, unknown> | undefined>;

function world(overrides: Stored = {}) {
  const documents: Stored = {
    [`calendar_pilot_candidates/${CANDIDATE}`]: candidate,
    [`calendar_pilot_mirrors/${MIRROR}`]: mirror,
    'calendar_pilot_configuration/active': configuration,
    ...overrides
  };
  const writes: { op: string; path: string; data: unknown }[] = [];
  const reference = (path: string) => ({ path });
  const db = {
    collection: (name: string) => ({
      doc: (id: string) => ({ id, ...reference(`${name}/${id}`) })
    })
  } as unknown as Firestore;
  const transaction = {
    get: (ref: { path: string; id: string }) => {
      const data = documents[ref.path];
      return Promise.resolve({
        id: ref.id,
        exists: data !== undefined,
        data: () => data
      });
    },
    create: (ref: { path: string }, data: unknown) =>
      writes.push({ op: 'create', path: ref.path, data }),
    update: (ref: { path: string }, data: unknown) =>
      writes.push({ op: 'update', path: ref.path, data })
  } as unknown as Transaction;
  const booking = { db } as unknown as BookingContext;
  return { booking, transaction, writes };
}

const read = (made: ReturnType<typeof world>, slot = SLOT, occurredAt = NOW) =>
  readTakeover(made.booking, made.transaction, CANDIDATE, slot, occurredAt);

async function reasonOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ConflictError)
      return (error as unknown as { reason?: string }).reason;
    return error;
  }
  return 'accepted';
}

describe('readTakeover', () => {
  it('accepts an open unmatched candidate that is the slot exactly', async () => {
    await expect(read(world())).resolves.toEqual({
      candidateId: CANDIDATE,
      sourceId: SOURCE,
      externalEventId: EVENT,
      etagAtLink: '"v1"',
      candidateVersion: 0
    });
  });

  it.each([
    [
      'a candidate that is gone',
      { [`calendar_pilot_candidates/${CANDIDATE}`]: undefined },
      'CALENDAR_TAKEOVER_NOT_AVAILABLE'
    ],
    [
      'a candidate already decided',
      {
        [`calendar_pilot_candidates/${CANDIDATE}`]: {
          ...candidate,
          status: 'accepted'
        }
      },
      'CALENDAR_TAKEOVER_NOT_AVAILABLE'
    ],
    [
      'a candidate that is not an unmatched event',
      {
        [`calendar_pilot_candidates/${CANDIDATE}`]: {
          ...candidate,
          kind: 'cancel_appointment'
        }
      },
      'CALENDAR_TAKEOVER_NOT_AVAILABLE'
    ],
    [
      'a mirror that is gone',
      { [`calendar_pilot_mirrors/${MIRROR}`]: undefined },
      'CALENDAR_TAKEOVER_EVENT_CHANGED'
    ],
    [
      'an event edited since the candidate',
      { [`calendar_pilot_mirrors/${MIRROR}`]: { ...mirror, etag: '"v2"' } },
      'CALENDAR_TAKEOVER_EVENT_CHANGED'
    ],
    [
      'an event deleted in Google',
      {
        [`calendar_pilot_mirrors/${MIRROR}`]: {
          ...mirror,
          externalStatus: 'cancelled'
        }
      },
      'CALENDAR_TAKEOVER_NOT_AVAILABLE'
    ],
    [
      'an event already tied to a booking or a closed time',
      {
        [`calendar_pilot_mirrors/${MIRROR}`]: {
          ...mirror,
          linkId: 'appointment_beta'
        }
      },
      'CALENDAR_TAKEOVER_EVENT_IN_USE'
    ],
    [
      'a source that was switched',
      {
        'calendar_pilot_configuration/active': { ...configuration, version: 4 }
      },
      'CALENDAR_TAKEOVER_EVENT_CHANGED'
    ],
    [
      'an event somebody already took over',
      {
        [`calendar_event_takeover_events/${takeoverClaimId(SOURCE, EVENT)}`]: {
          appointmentId: 'appointment_beta'
        }
      },
      'CALENDAR_TAKEOVER_NOT_AVAILABLE'
    ]
  ])('refuses %s', async (_name, overrides, reason) => {
    const made = world(overrides);
    await expect(reasonOf(read(made))).resolves.toBe(reason);
    expect(made.writes).toEqual([]);
  });

  it('refuses an event that is not the slot (O10)', async () => {
    const made = world();
    await expect(
      reasonOf(read(made, '2030-01-02T04:30:00.000Z'))
    ).resolves.toBe('CALENDAR_TAKEOVER_TIME_DIFFERS');
    const longer = world({
      [`calendar_pilot_candidates/${CANDIDATE}`]: {
        ...candidate,
        endsAt: '2030-01-02T05:00:00.000Z'
      }
    });
    await expect(reasonOf(read(longer))).resolves.toBe(
      'CALENDAR_TAKEOVER_TIME_DIFFERS'
    );
  });

  it.each([
    [
      'the Calendar window expired',
      { ...configuration, expiresAt: '2028-02-28T00:00:00.000Z' }
    ],
    ['inbound paused', { ...configuration, inboundEnabled: false }],
    ['outbound paused', { ...configuration, outboundEnabled: false }]
  ])('is unavailable when %s', async (_name, stored) => {
    const made = world({ 'calendar_pilot_configuration/active': stored });
    await expect(read(made)).rejects.toBeInstanceOf(ServiceUnavailableError);
  });
});

describe('writeTakeover', () => {
  it('writes the link, the claim, the candidate and the audit together', async () => {
    const made = world();
    const plan = await read(made);
    writeTakeover(made.booking, made.transaction, plan, {
      appointmentId: 'appointment_alpha',
      actorId: 'staff_alpha',
      actorRole: 'front_desk',
      occurredAt: NOW
    });
    const byPath = new Map(made.writes.map((write) => [write.path, write]));
    expect(
      byPath.get('calendar_event_takeovers/appointment_alpha')
    ).toMatchObject({
      op: 'create',
      data: {
        appointmentId: 'appointment_alpha',
        candidateId: CANDIDATE,
        sourceId: SOURCE,
        externalEventId: EVENT,
        etagAtLink: '"v1"',
        state: 'pending',
        linkedBy: 'staff_alpha'
      }
    });
    // `create` on the claim is what stops two bookings taking the same event.
    expect(
      byPath.get(
        `calendar_event_takeover_events/${takeoverClaimId(SOURCE, EVENT)}`
      )
    ).toMatchObject({
      op: 'create',
      data: { appointmentId: 'appointment_alpha', externalEventId: EVENT }
    });
    expect(byPath.get(`calendar_pilot_candidates/${CANDIDATE}`)).toMatchObject({
      op: 'update',
      data: {
        status: 'accepted',
        expectedVersion: 1,
        localRecordId: 'appointment_alpha',
        reviewedBy: 'staff_alpha'
      }
    });
    // The candidate is decided: its title pre-fill (name, phone, birthday) goes.
    const decided = byPath.get(`calendar_pilot_candidates/${CANDIDATE}`)
      ?.data as { titlePrefill: { isEqual(other: unknown): boolean } };
    expect(decided.titlePrefill.isEqual(FieldValue.delete())).toBe(true);
    const audit = made.writes.find((write) =>
      write.path.startsWith('calendar_pilot_audit_events/')
    );
    expect(audit?.data).toMatchObject({
      action: 'calendar_candidate_accepted',
      actorId: 'staff_alpha',
      candidateId: CANDIDATE,
      appointmentId: 'appointment_alpha'
    });
    expect(made.writes).toHaveLength(4);
  });
});
