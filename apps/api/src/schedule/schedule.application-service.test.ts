import type {
  ListSlotsResponse,
  PublishScheduleRequest
} from '@beauessence/contracts';
import {
  isUtcIsoTimestamp,
  SLOT_DURATION_MINUTES,
  type PublishedScheduleSnapshot,
  type SchedulePublicationRequest,
  type SlotSnapshot
} from '@beauessence/domain';
import { describe, expect, it, vi } from 'vitest';

import type { AuthenticationContext } from '../auth/authentication-context.js';
import { ScheduleApplicationService } from './schedule.application-service.js';
import type { ScheduleAuthorizationPolicy } from './schedule.policy.js';
import type {
  PublishedScheduleResult,
  ScheduleRepositoryPort
} from './schedule.repository-port.js';

const SCHEDULE = {
  timeZone: 'Asia/Taipei' as const,
  weeklyAvailability: [
    {
      weekday: 3,
      intervals: [{ startLocalTime: '12:00', endLocalTime: '20:30' }]
    }
  ],
  dateExceptions: [],
  blockedTimes: { initial: ['13:00'], follow_up: ['13:15'] }
};

const COMMAND: PublishScheduleRequest = {
  idempotencyKey: 'schedule_publish_0001',
  expectedVersion: 0,
  schedule: SCHEDULE
};

const AUTH: AuthenticationContext = {
  actorId: 'actor_manager_001',
  actorRole: 'manager'
};

function createBoundary(
  published: PublishedScheduleSnapshot = {
    publishedVersion: 0,
    publishedAt: null,
    schedule: null
  },
  occupied: readonly SlotSnapshot[] = [],
  nowUtc = '2029-12-15T09:00:00.000Z'
) {
  const publish = vi.fn<
    (request: SchedulePublicationRequest) => Promise<PublishedScheduleResult>
  >(() =>
    Promise.resolve({
      publishedVersion: 1,
      publishedAt: '2029-12-15T09:00:00.000Z',
      slotCount: 12,
      replayed: false
    })
  );
  const readPublished = vi.fn(() => Promise.resolve(published));
  const listOccupiedSlots = vi.fn(() => Promise.resolve(occupied));
  const assertCanPublish = vi.fn(() => Promise.resolve());
  const assertCanReadGrid = vi.fn(() => Promise.resolve());
  const repository: ScheduleRepositoryPort = {
    publish,
    readPublished,
    listOccupiedSlots
  };
  const authorization: ScheduleAuthorizationPolicy = {
    assertCanPublish,
    assertCanReadGrid
  };
  const service = new ScheduleApplicationService(
    repository,
    authorization,
    { nowUtc: () => nowUtc },
    { next: () => 'corr_schedule_001' }
  );
  return {
    service,
    publish,
    assertCanPublish,
    assertCanReadGrid,
    readPublished,
    listOccupiedSlots
  };
}

describe('ScheduleApplicationService', () => {
  // 2030-01-02 是週三。舊資料裡一天的重疊加開，不能讓整份清單讀不到。
  it('lists slots from a stored schedule whose extra opening overlaps', async () => {
    const { service } = createBoundary({
      publishedVersion: 1,
      publishedAt: '2029-12-01T00:00:00.000Z',
      schedule: {
        ...SCHEDULE,
        dateExceptions: [
          {
            date: '2030-01-02',
            kind: 'extra_open',
            intervals: [{ startLocalTime: '11:00', endLocalTime: '13:00' }]
          }
        ]
      }
    });
    const { slots } = await service.listSlots(AUTH, { kind: 'initial' });
    const startsAt = slots.map((slot) => slot.startsAt);
    expect(startsAt).toContain('2030-01-02T03:00:00.000Z');
    expect(startsAt).toContain('2029-12-19T04:00:00.000Z');
    expect(new Set(startsAt).size).toBe(startsAt.length);
  });

  describe('UTC caller admission', () => {
    const published: PublishedScheduleSnapshot = {
      publishedVersion: 1,
      publishedAt: '2026-01-01T00:00:00Z',
      schedule: SCHEDULE
    };

    it.each([
      '2026-02-30T00:00:00Z',
      '2026-01-01T24:00:00Z',
      '2026-01-01T00:00:00',
      '2026-01-01T08:00:00+08:00',
      'Jan 1 2026 GMT'
    ])(
      'rejects clock %s through both callers without publishing',
      async (nowUtc) => {
        const { service, publish } = createBoundary(published, [], nowUtc);
        await expect(service.publish(COMMAND, AUTH)).rejects.toMatchObject({
          code: 'INVALID_VALUE'
        });
        expect(publish).not.toHaveBeenCalled();
        await expect(
          service.listSlots(AUTH, { kind: 'initial' })
        ).rejects.toMatchObject({
          code: 'INVALID_VALUE'
        });
        expect(publish).not.toHaveBeenCalled();
      }
    );

    it.each(['2028-02-29T00:00:00Z', '2028-02-29T00:00:00.123456789Z'])(
      'accepts clock %s and returns canonical slot intervals',
      async (nowUtc) => {
        const { service, publish } = createBoundary(published, [], nowUtc);
        await service.publish(COMMAND, AUTH);
        expect(publish).toHaveBeenCalledWith(
          expect.objectContaining({ requestedAt: nowUtc })
        );
        const listed = await service.listSlots(AUTH, { kind: 'initial' });
        expect(listed.slots.length).toBeGreaterThan(0);
        for (const slot of listed.slots) {
          expect(isUtcIsoTimestamp(slot.startsAt)).toBe(true);
          expect(isUtcIsoTimestamp(slot.endsAt)).toBe(true);
          expect(Date.parse(slot.endsAt) - Date.parse(slot.startsAt)).toBe(
            SLOT_DURATION_MINUTES * 60_000
          );
        }
      }
    );
  });

  it('publishes with server-owned audit and the IP-001 horizon window', async () => {
    const { service, publish, assertCanPublish } = createBoundary();
    await expect(service.publish(COMMAND, AUTH)).resolves.toEqual({
      publishedVersion: 1,
      publishedAt: '2029-12-15T09:00:00.000Z',
      slotCount: 12
    });
    expect(assertCanPublish).toHaveBeenCalledWith(AUTH);
    const request = publish.mock.calls[0]?.[0];
    expect(request?.expectedVersion).toBe(0);
    expect(request?.draft).toEqual(SCHEDULE);
    expect(request?.slotGeneration.startDate).toBe('2029-12-15');
    expect(request?.slotGeneration.dayCount).toBe(91);
    expect(request?.audit.actorId).toBe(AUTH.actorId);
    expect(request?.audit.policyVersion).toBeNull();
  });

  it('returns an empty slot list before anything is published', async () => {
    const { service, assertCanReadGrid } = createBoundary();
    const listed: ListSlotsResponse = await service.listSlots(AUTH, {
      kind: 'initial'
    });
    expect(listed).toEqual({
      slots: [],
      months: ['2029-12', '2030-01'],
      lastMonth: null
    });
    expect(assertCanReadGrid).toHaveBeenCalledWith(AUTH);
  });

  it('lists occupancy without reservation identifiers', async () => {
    const { service } = createBoundary(
      {
        publishedVersion: 1,
        publishedAt: '2029-12-15T09:00:00.000Z',
        schedule: SCHEDULE
      },
      [
        {
          id: 'slot_20300102_1230',
          kind: 'initial',
          startsAt: '2030-01-02T04:30:00.000Z',
          reservationId: 'appointment_001'
        }
      ]
    );
    const listed = await service.listSlots(AUTH, { kind: 'initial' });
    const occupied = listed.slots.find(
      (slot) => slot.slotId === 'slot_20300102_1230'
    );
    expect(occupied?.available).toBe(false);
    expect(occupied).not.toHaveProperty('reservationId');
    expect(listed.slots.every((slot) => slot.kind === 'initial')).toBe(true);
  });

  it('shows the verified staff role slots inside 2 hours, not a patient', async () => {
    const published = {
      publishedVersion: 1,
      publishedAt: '2029-12-15T09:00:00.000Z',
      schedule: SCHEDULE
    };
    const nowUtc = '2030-01-02T03:00:00.000Z';
    const { service } = createBoundary(published, [], nowUtc);
    const ids = async (auth: AuthenticationContext) =>
      (await service.listSlots(auth, { kind: 'initial' })).slots.map(
        (slot) => slot.slotId
      );
    expect(await ids(AUTH)).toContain('slot_20300102_1200');
    expect(await ids({ ...AUTH, actorRole: 'patient' })).not.toContain(
      'slot_20300102_1200'
    );
  });

  // BOOKING-HORIZON-2026-12-17
  describe('slot listing by month', () => {
    const published = {
      publishedVersion: 1,
      publishedAt: '2029-12-15T09:00:00.000Z',
      schedule: SCHEDULE
    };
    const customer: AuthenticationContext = {
      actorId: 'anonymous',
      actorRole: 'patient'
    };
    // 2029-12-15 Taipei: a customer may book through 2030-03-15.
    const days = (listed: ListSlotsResponse) => [
      ...new Set(listed.slots.map((slot) => slot.startsAt.slice(0, 7)))
    ];

    it('gives a customer every bookable month, staff two months', async () => {
      const { service } = createBoundary(published);
      const listed = await service.listSlots(customer);
      const months = ['2029-12', '2030-01', '2030-02', '2030-03'];
      expect(days(listed)).toEqual(months);
      expect(listed.months).toEqual(months);
      expect(listed.lastMonth).toBe('2030-03');
      // Wednesdays only: 03-13 is the last one before the 03-15 limit.
      expect(
        listed.slots
          .map((slot) => slot.startsAt)
          .sort()
          .at(-1)
      ).toMatch(/^2030-03-13/);
      const staff = await service.listSlots(AUTH);
      expect(days(staff)).toEqual(['2029-12', '2030-01']);
      expect(staff.lastMonth).toBeNull();
    });

    it('reads occupancy for the requested month only', async () => {
      const { service, listOccupiedSlots } = createBoundary(published);
      await service.listSlots(AUTH, { month: '2030-06' });
      expect(listOccupiedSlots).toHaveBeenCalledWith({
        startsAtFrom: '2030-05-31T16:00:00.000Z',
        startsAtBefore: '2030-06-30T16:00:00.000Z'
      });
    });

    it('lets staff open a month far ahead, not a customer', async () => {
      const { service } = createBoundary(published);
      const staff = await service.listSlots(AUTH, { month: '2030-06' });
      expect(days(staff)).toEqual(['2030-06']);
      expect(staff.months).toEqual(['2030-06']);
      const refused = await service.listSlots(customer, { month: '2030-06' });
      expect(refused).toEqual({
        slots: [],
        months: ['2030-06'],
        lastMonth: '2030-03'
      });
    });

    it('stops a customer on the last bookable day of the horizon month', async () => {
      const { service } = createBoundary(published);
      const march = await service.listSlots(customer, { month: '2030-03' });
      const last = march.slots
        .map((slot) => slot.startsAt)
        .sort()
        .at(-1);
      // The schedule opens Wednesdays only: 03-13 is the last one before 03-15.
      expect(last?.slice(0, 10)).toBe('2030-03-13');
      const staffMarch = await service.listSlots(AUTH, { month: '2030-03' });
      expect(
        staffMarch.slots.some((slot) => slot.startsAt.startsWith('2030-03-27'))
      ).toBe(true);
    });

    it('answers a past month without reading occupancy', async () => {
      const { service, listOccupiedSlots } = createBoundary(published);
      expect(await service.listSlots(AUTH, { month: '2029-11' })).toEqual({
        slots: [],
        months: ['2029-11'],
        lastMonth: null
      });
      await service.listSlots(customer, { month: '2030-07' });
      expect(listOccupiedSlots).not.toHaveBeenCalled();
    });

    it('still answers months and lastMonth when nothing is published', async () => {
      const { service } = createBoundary();
      expect(await service.listSlots(customer, { month: '2030-02' })).toEqual({
        slots: [],
        months: ['2030-02'],
        lastMonth: '2030-03'
      });
    });
  });

  // SCHEDULE-CLOSURE-2026-12-17
  describe('closures visibility', () => {
    const CLOSURE = {
      date: '2030-01-02',
      startLocalTime: '14:00',
      endLocalTime: '15:00',
      reason: 'meeting' as const
    };
    const withClosures = {
      publishedVersion: 1,
      publishedAt: '2029-12-15T09:00:00.000Z',
      schedule: { ...SCHEDULE, closures: [CLOSURE] }
    };
    const guests: AuthenticationContext[] = [
      { actorId: 'anonymous', actorRole: 'patient' },
      {
        actorId: 'patient_001',
        actorRole: 'patient',
        verifiedPatientId: 'patient_001'
      }
    ];

    it('gives staff the closures and the reason', async () => {
      const { service } = createBoundary(withClosures);
      const response = await service.read(AUTH);
      expect(response.schedule?.closures).toEqual([CLOSURE]);
    });

    it('gives staff [] when there are none, and an unpublished schedule stays null', async () => {
      const { service } = createBoundary({
        ...withClosures,
        schedule: SCHEDULE
      });
      expect((await service.read(AUTH)).schedule?.closures).toEqual([]);
      expect((await createBoundary().service.read(AUTH)).schedule).toBeNull();
    });

    it.each(guests)('never shows closures to $actorId', async (guest) => {
      const { service } = createBoundary(withClosures);
      const response = await service.read(guest);
      expect(response.schedule).not.toHaveProperty('closures');
      expect(JSON.stringify(response)).not.toContain('meeting');
    });

    it('does not treat an unknown role as staff', async () => {
      const { service } = createBoundary(withClosures);
      const response = await service.read({ ...AUTH, actorRole: 'mystery' });
      expect(response.schedule).not.toHaveProperty('closures');
    });

    it('carries closures through publish unchanged, and leaves a missing field missing', async () => {
      const { service, publish } = createBoundary();
      await service.publish(
        { ...COMMAND, schedule: { ...SCHEDULE, closures: [CLOSURE] } },
        AUTH
      );
      expect(publish.mock.calls[0]?.[0].draft.closures).toEqual([CLOSURE]);
      await service.publish(COMMAND, AUTH);
      expect(publish.mock.calls[1]?.[0].draft).not.toHaveProperty('closures');
    });
  });
});
