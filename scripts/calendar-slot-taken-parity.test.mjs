import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FirestoreCalendarPilotRepository } from '../apps/api/src/firestore/calendar-pilot.repository.ts';
import { createTools } from '../apps/web/public/modules/calendar-pilot-tools.js';
import { calendarBlockTakesSlot } from '../apps/web/public/vendor/domain/calendar-slot-occupancy.js';
import { takeoverBlock } from '../apps/web/src/calendar-pilot-review.js';
import { MemoryFirestore } from '../tests/helpers/memory-firestore.ts';

// 「這個時段有沒有被占用」問四個地方：審核採用、合成預約（建立與改期）、
// 可約時段清單、手打事件能不能接手。同一張表，四個答案要一致。

const NOW = '2029-12-15T09:00:00.000Z';
const EXPIRES = '2030-01-31T00:00:00.000Z';
const OWN = 'own_appointment_001';
// 2030-01-02 是星期三；05:00Z 是台北 13:00，在營業時間內。
const at = (clock) => `2030-01-02T${clock}:00.000Z`;
const INITIAL = { bookingKind: 'initial', from: at('05:00'), to: at('05:30') };
const FOLLOW_UP = {
  bookingKind: 'follow_up',
  from: at('05:15'),
  to: at('05:45')
};

const appointment = (from, to, bookingKind) => ({
  kind: 'appointment',
  ...(bookingKind === undefined ? {} : { bookingKind }),
  startsAt: at(from),
  endsAt: at(to),
  displayLabel: '合成預約'
});
const busy = (from, to, over = {}) => ({
  kind: 'busy',
  bookingKind: null,
  startsAt: at(from),
  endsAt: at(to),
  displayLabel: '忙碌：會議',
  ...over
});
const without = (block, field) =>
  Object.fromEntries(Object.entries(block).filter(([key]) => key !== field));

function store(block, blockId, extra = {}) {
  return new MemoryFirestore({
    calendar_pilot_configuration: {
      active: {
        activeSourceId: 'calendar_source_001',
        version: 1,
        expiresAt: EXPIRES,
        health: 'healthy',
        inboundEnabled: true,
        outboundEnabled: true
      }
    },
    schedules: {
      current: {
        schemaVersion: 1,
        publishedVersion: 1,
        publishedAt: NOW,
        schedule: {
          timeZone: 'Asia/Taipei',
          weeklyAvailability: [],
          dateExceptions: []
        }
      }
    },
    calendar_pilot_availability_blocks: { [blockId]: block },
    ...extra
  });
}

async function answer(write) {
  try {
    await write();
    return 'free';
  } catch (error) {
    if (error.reason === 'SLOT_TAKEN') return 'taken';
    if (error.message === 'Unreadable CAL-PILOT record.') return 'refused';
    throw error;
  }
}

const command = {
  actorId: 'actor_slot_probe',
  actorRole: 'manager',
  idempotencyKey: 'slot_probe_0001',
  occurredAt: NOW
};
const ownRecord = (slot) => ({
  calendar_pilot_appointments: {
    [OWN]: {
      appointmentId: OWN,
      patientCode: 'A17',
      bookingKind: slot.bookingKind,
      serviceId: 'service_snoring',
      startsAt: slot.from,
      endsAt: slot.to,
      status: 'confirmed',
      version: 1
    }
  },
  calendar_pilot_patient_guards: { A17: { recordId: OWN } }
});

function adopt(parsed, block, own = false) {
  const kind = own
    ? 'update_appointment'
    : parsed.kind === 'busy'
      ? 'create_block'
      : 'create_appointment';
  const db = store(block, own ? OWN : 'block_001', {
    ...(own
      ? ownRecord({
          bookingKind: parsed.bookingKind,
          from: parsed.startsAt,
          to: parsed.endsAt
        })
      : {}),
    calendar_pilot_mirrors: { mirror_001: { etag: 'etag_synthetic_001' } },
    calendar_pilot_candidates: {
      candidate_001: {
        candidateId: 'candidate_001',
        kind,
        status: 'pending',
        displayLabel: parsed.displayLabel,
        startsAt: parsed.startsAt,
        endsAt: parsed.endsAt,
        sourceVersion: 1,
        expectedVersion: 0,
        validationErrors: [],
        createdAt: NOW,
        before: null,
        mirrorId: 'mirror_001',
        expectedEtag: 'etag_synthetic_001',
        sourceId: 'calendar_source_001',
        parsed: { ok: true, ...parsed },
        ...(own ? { localRecordId: OWN } : {})
      }
    }
  });
  return answer(() =>
    new FirestoreCalendarPilotRepository(db.asFirestore()).reviewCandidate({
      ...command,
      candidateId: 'candidate_001',
      action: 'accept',
      expectedVersion: 0
    })
  );
}

const askAdoption = (slot, block, own) =>
  adopt(
    {
      kind: 'appointment',
      patientCode: 'A17',
      bookingKind: slot.bookingKind,
      serviceId: 'service_snoring',
      displayLabel: 'A17，合成預約',
      startsAt: slot.from,
      endsAt: slot.to
    },
    block,
    own
  );

function askBooking(slot, block, own = false) {
  const db = store(block, own ? OWN : 'block_001', own ? ownRecord(slot) : {});
  const repository = new FirestoreCalendarPilotRepository(db.asFirestore());
  return answer(() =>
    own
      ? repository.rescheduleSyntheticAppointment(OWN, {
          ...command,
          expectedVersion: 1,
          startsAt: slot.from
        })
      : repository.createSyntheticAppointment({
          ...command,
          expectedVersion: 0,
          patientCode: 'A17',
          bookingKind: slot.bookingKind,
          serviceId: 'service_snoring',
          startsAt: slot.from
        })
  );
}

/** 維護者頁的「可用時段」：不開瀏覽器，直接接住交給選單的時段。 */
function askSlotList(slot, block) {
  const node = {
    value: slot.bookingKind,
    dataset: {},
    append: () => undefined,
    replaceChildren: () => undefined,
    insertAdjacentHTML: () => undefined,
    addEventListener: () => undefined,
    querySelector: () => node
  };
  vi.stubGlobal('document', { createElement: () => node });
  // 每一格要交給選單的時段都會問一次台北日期。
  const offered = [];
  createTools({
    activateFormPlaceholders: () => undefined,
    assertRenderable: (html) => html,
    takesSlot: calendarBlockTakesSlot,
    empty: () => undefined,
    taipeiClock: () => '09:00',
    taipeiDay(startsAt) {
      offered.push(startsAt);
      return { key: '', month: '', label: '' };
    },
    rangeParts: () => [],
    readableLabel: String,
    whenSpans: () => []
  }).mountMaintainer(node, {
    sources: [],
    appointments: [],
    availability: { blocks: [block] },
    patients: [],
    sync: { expiresAt: EXPIRES }
  });
  return offered.includes(slot.from) ? 'free' : 'taken';
}

const askTakeover = (slot, block) =>
  takeoverBlock(
    { startsAt: slot.from, endsAt: slot.to },
    { blocks: [block] }
  ) === undefined
    ? 'free'
    : 'taken';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('whether a calendar slot is taken', () => {
  // [情形, 占用, 審核採用, 合成預約, 可約清單, 接手, 問的時段（預設初診 13:00）]
  const same = appointment('05:00', '05:30', 'initial');
  const cases = [
    ['same line, same time', same, 'taken', 'taken', 'taken', 'taken'],
    [
      'same line, ends when the slot starts',
      appointment('04:30', '05:00', 'initial'),
      ...['free', 'free', 'free', 'free']
    ],
    [
      'same line, starts when the slot ends',
      appointment('05:30', '06:00', 'initial'),
      ...['free', 'free', 'free', 'free']
    ],
    [
      'other line, half overlapping',
      appointment('05:15', '05:45', 'follow_up'),
      ...['free', 'free', 'free', 'free']
    ],
    [
      'other line, seen from a follow-up slot',
      same,
      ...['free', 'free', 'free', 'free'],
      FOLLOW_UP
    ],
    [
      'other line, same start',
      appointment('05:00', '05:30', 'follow_up'),
      ...['taken', 'taken', 'taken', 'taken']
    ],
    [
      'same line, 60 minutes, started before the slot',
      appointment('04:30', '05:30', 'initial'),
      ...['taken', 'taken', 'taken', 'taken']
    ],
    [
      'same line, 60 minutes, same start',
      appointment('05:00', '06:00', 'initial'),
      ...['taken', 'taken', 'taken', 'taken']
    ],
    [
      'same line, starts inside the slot',
      appointment('05:10', '05:40', 'initial'),
      ...['taken', 'taken', 'taken', 'taken']
    ],
    [
      'line stored as null, same start',
      appointment('05:00', '05:30', null),
      ...['taken', 'taken', 'taken', 'taken']
    ],
    [
      'line stored as null, half overlapping',
      appointment('05:15', '05:45', null),
      ...['taken', 'taken', 'taken', 'taken']
    ],
    [
      'line not stored, half overlapping',
      appointment('05:15', '05:45'),
      ...['taken', 'taken', 'taken', 'taken']
    ],
    [
      'line stored as null, only touching',
      appointment('05:30', '06:00', null),
      ...['free', 'free', 'free', 'free']
    ],
    [
      'kind and line not stored, half overlapping',
      without(appointment('05:15', '05:45'), 'kind'),
      ...['taken', 'taken', 'taken', 'taken']
    ],
    [
      'busy, 30 minutes, half overlapping',
      busy('04:45', '05:15'),
      ...['taken', 'taken', 'taken', 'taken']
    ],
    [
      'busy, 60 minutes, covers the slot',
      busy('04:45', '05:45'),
      ...['taken', 'taken', 'taken', 'taken']
    ],
    [
      'busy, ends when the slot starts',
      busy('04:00', '05:00'),
      ...['free', 'free', 'free', 'free']
    ],
    [
      'busy, starts when the slot ends',
      busy('05:30', '06:30'),
      ...['free', 'free', 'free', 'free']
    ],
    [
      'busy, seen from a follow-up slot',
      busy('05:30', '06:30'),
      ...['taken', 'taken', 'taken', 'taken'],
      FOLLOW_UP
    ],
    // 釋出的時段會刪掉占用紀錄；紀錄還在就算占用，不看別的欄位。
    [
      'busy, still stored but marked cancelled',
      busy('05:00', '05:30', { status: 'cancelled' }),
      ...['taken', 'taken', 'taken', 'taken']
    ],
    [
      'busy, still stored but marked superseded',
      busy('05:00', '05:30', { status: 'superseded' }),
      ...['taken', 'taken', 'taken', 'taken']
    ],
    [
      'busy, still stored but marked transparent',
      busy('05:00', '05:30', { transparency: 'transparent' }),
      ...['taken', 'taken', 'taken', 'taken']
    ],
    [
      'busy, no end',
      without(busy('05:00', '05:30'), 'endsAt'),
      ...['refused', 'refused', 'taken', 'taken']
    ],
    [
      'same line, no end',
      without(same, 'endsAt'),
      ...['refused', 'refused', 'taken', 'taken']
    ],
    [
      'same line, unreadable end, starts inside the slot',
      { ...appointment('05:15', '05:45', 'initial'), endsAt: 'not-a-time' },
      ...['refused', 'refused', 'taken', 'taken']
    ],
    // 伺服器用 startsAt 查詢，沒有這個欄位的紀錄查不到；清單整份拒讀。
    [
      'busy, no start',
      without(busy('05:00', '05:30'), 'startsAt'),
      ...['free', 'free', 'taken', 'taken']
    ]
  ];

  it.each(cases)(
    '%s',
    async (_name, block, adoption, booking, list, takeover, slot = INITIAL) => {
      expect({
        adoption: await askAdoption(slot, block),
        booking: await askBooking(slot, block),
        list: askSlotList(slot, block),
        takeover: askTakeover(slot, block)
      }).toEqual({ adoption, booking, list, takeover });
    }
  );

  it('lets a booking keep its own time, but does not offer it as another time', async () => {
    expect(await askAdoption(INITIAL, same, true)).toBe('free');
    expect(await askBooking(INITIAL, same, true)).toBe('free');
    expect(askSlotList(INITIAL, same)).toBe('taken');
  });

  it('refuses to adopt a busy time over a booking of either line', async () => {
    const parsed = {
      kind: 'busy',
      busyReason: 'meeting',
      displayLabel: '忙碌：會議',
      startsAt: at('05:00'),
      endsAt: at('06:00')
    };
    for (const line of ['initial', 'follow_up', null])
      expect(await adopt(parsed, appointment('05:15', '05:45', line))).toBe(
        'taken'
      );
    expect(await adopt(parsed, appointment('06:00', '06:30', 'initial'))).toBe(
      'free'
    );
  });
});
