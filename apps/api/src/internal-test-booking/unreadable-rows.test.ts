import { readFileSync } from 'node:fs';
import {
  ListAppointmentsResponseSchema,
  ListSlotsResponseSchema
} from '@beauessence/contracts';
import type { Firestore } from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';

// prettier-ignore
// @ts-expect-error — the gate's helpers are plain ESM without declarations.
import { matchesLoggingFilter } from '../../../../scripts/logging-filter.mjs';
// prettier-ignore
// @ts-expect-error — the gate's helpers are plain ESM without declarations.
import { parseTerraformLoggingMetricFilters } from '../../../../scripts/wp-b4-alert-definitions.mjs';
import { firebaseModeGate } from '../../../../tests/helpers/firebase-mode-gate.js';
import { MemoryFirestore } from '../../../../tests/helpers/memory-firestore.js';
import { AppointmentApplicationService } from '../appointments/appointment.application-service.js';
import { FirestoreConsultantRepository } from '../firestore/consultant.repository.js';
import { FirestoreScheduleRepository } from '../firestore/schedule.repository.js';
import { FirestorePatientDirectory } from '../patients/patient-directory.js';
import { createRbacAppointmentPolicy } from '../platform/authorization/rbac-appointment-policy.js';
import { admitResponse } from '../platform/contracts/response-contract.js';
import { mapErrorToApiResponse } from '../platform/errors/api-error.js';
import type { StructuredLogger } from '../platform/runtime/structured-logger.js';
import { ScheduleApplicationService } from '../schedule/schedule.application-service.js';

/** The condition of the alert that mails the owner, as Terraform declares it. */
const HTTP_5XX = (
  parseTerraformLoggingMetricFilters(
    readFileSync(
      new URL(
        '../../../../infra/terraform/wp-b4-alerting/main.tf',
        import.meta.url
      ),
      'utf8'
    )
  ) as Map<string, string>
).get('wp-b4-http-5xx');

const NOW = '2029-12-15T09:00:00.000Z';
const STAFF = { actorId: 'staff_1', actorRole: 'manager' };
const CUSTOMER = { actorId: 'anonymous', actorRole: 'patient' };
const visit = (id: string, startsAt: string) => ({
  patientId: `patient_${id}`,
  slotId: `slot_${startsAt.slice(0, 10).replaceAll('-', '')}_1200`,
  bookingKind: 'initial',
  status: 'confirmed',
  startsAt,
  schemaVersion: 1
});
const GOOD_AT = '2030-01-02T04:00:00.000Z';
const BAD_AT = '2030-01-09T04:00:00.000Z';
const BAD_SLOT = 'slot_20300109_1200';
type Row = Record<string, unknown>;

function clinic({
  appointment = {},
  patient = {},
  slot = {},
  schedule = {},
  later = {}
}: {
  readonly appointment?: Row;
  readonly patient?: Row;
  readonly slot?: Row;
  readonly schedule?: Row;
  /** More appointment rows, by id. */
  readonly later?: Record<string, Row>;
}) {
  // A key set to undefined is a field the stored row does not have.
  const row = (base: Row, change: Row) =>
    Object.fromEntries(
      Object.entries({ ...base, ...change }).filter(
        ([, value]) => value !== undefined
      )
    );
  const db = new MemoryFirestore({
    appointments: {
      appointment_good: visit('good', GOOD_AT),
      appointment_bad: row(visit('bad', BAD_AT), appointment),
      ...later
    },
    patients: {
      patient_good: { patientId: 'patient_good', name: '合成甲' },
      patient_bad: row(
        {
          patientId: 'patient_bad',
          name: '合成乙',
          phoneDigits: '0900000012'
        },
        patient
      )
    },
    slots: {
      slot_20300102_1200: {
        kind: 'initial',
        startsAt: GOOD_AT,
        reservationId: 'appointment_good'
      },
      [BAD_SLOT]: row(
        {
          kind: 'initial',
          startsAt: BAD_AT,
          reservationId: 'appointment_bad'
        },
        slot
      )
    },
    schedules: {
      current: row(
        {
          schemaVersion: 1,
          publishedVersion: 1,
          publishedAt: NOW,
          schedule: {
            timeZone: 'Asia/Taipei',
            weeklyAvailability: [
              {
                weekday: 3,
                intervals: [{ startLocalTime: '12:00', endLocalTime: '20:30' }]
              }
            ],
            dateExceptions: []
          }
        },
        schedule
      )
    }
  }) as unknown as Firestore;
  const lines: object[] = [];
  const logger: StructuredLogger = { emit: (line) => lines.push(line) };
  const clock = { nowUtc: () => NOW };
  const ids = { next: () => 'opaque_1' };
  const appointments = new AppointmentApplicationService(
    {} as never,
    createRbacAppointmentPolicy((context) => context.actorRole as never),
    ids,
    clock,
    ids,
    new FirestorePatientDirectory(db, logger),
    new FirestoreConsultantRepository(db),
    firebaseModeGate()
  );
  const schedules = new ScheduleApplicationService(
    new FirestoreScheduleRepository(db, logger),
    { assertCanReadGrid: () => Promise.resolve() } as never,
    clock,
    ids
  );
  return {
    alerted: () =>
      lines.filter(
        (jsonPayload) =>
          matchesLoggingFilter(HTTP_5XX, { jsonPayload }) as boolean
      ),
    page: async (
      scope: 'clinic' | 'mine',
      who: object,
      query: Parameters<AppointmentApplicationService['listPage']>[2]
    ) => {
      const { response, nextCursor } = await appointments.listPage(
        scope,
        who as never,
        query
      );
      return {
        ...admitResponse(ListAppointmentsResponseSchema, response as never),
        nextCursor
      };
    },
    list: async () =>
      admitResponse(
        ListAppointmentsResponseSchema,
        (await appointments.listPage('clinic', STAFF, { range: 'upcoming' }))
          .response as never
      ).appointments,
    slots: async (who = CUSTOMER) =>
      admitResponse(
        ListSlotsResponseSchema,
        (await schedules.listSlots(who)) as never
      ).slots
  };
}

describe('one stored booking nobody can read', () => {
  it.each<[string, Row]>([
    ['an unknown status', { status: 'moved' }],
    ['a start that is not UTC', { startsAt: '2030-01-09T12:00:00+08:00' }],
    ['no patient', { patientId: undefined }],
    [
      'no patient, on a visit with a return decision',
      { patientId: undefined, followUpDecision: 'required' }
    ],
    ['no slot', { slotId: undefined }]
  ])(
    'leaves out only that one, and says so, for %s',
    async (_name, appointment) => {
      const { alerted, list } = clinic({ appointment });
      expect((await list()).map((item) => item.appointmentId)).toEqual([
        'appointment_good'
      ]);
      expect(alerted()).toMatchObject([
        {
          operation: 'appointment_list_read',
          correlationId: 'appointment_bad'
        }
      ]);
    }
  );

  it.each<[string, { appointment?: Row; patient?: Row }, object]>([
    [
      'a follow-up date',
      {
        appointment: {
          status: 'completed',
          followUpDecision: 'required',
          followUpDueAt: '下個月'
        }
      },
      { followUp: { decision: 'required', dueAt: null } }
    ],
    [
      'a name that is too long',
      { patient: { name: '王'.repeat(31) } },
      { patient: { phone: '0900000012' } }
    ],
    [
      'an empty name',
      { patient: { name: '' } },
      { patient: { phone: '0900000012' } }
    ],
    [
      'a phone that is too long',
      { patient: { phoneDigits: '1'.repeat(21) } },
      { patient: { name: '合成乙' } }
    ]
  ])('keeps the booking and drops only %s', async (_name, stored, shown) => {
    const items = await clinic(stored).list();
    expect(items.map((item) => item.appointmentId)).toEqual([
      'appointment_good',
      'appointment_bad'
    ]);
    expect(items[1]).toMatchObject(shown);
  });

  it('reports a return date that was lost', async () => {
    const { alerted, list } = clinic({
      appointment: { followUpDecision: 'required', followUpDueAt: '下個月' }
    });
    await list();
    expect(alerted()).toMatchObject([{ correlationId: 'appointment_bad' }]);
  });

  it('is reported even when its own id is not a safe one', async () => {
    const { alerted, list } = clinic({
      later: { '壞 編號': visit('later', '2030-01-10T04:00:00.000Z') }
    });
    expect(await list()).toHaveLength(2);
    expect(alerted()).toHaveLength(1);
  });

  // 工作臺頂端那句「有 N 筆預約讀不懂，沒有列出來」用的數字；分頁見 patient-directory-list.test.ts。
  it('says so to staff only, and not when nothing is missing', async () => {
    const appointment = { status: 'moved' };
    expect(
      await clinic({ appointment }).page('clinic', STAFF, { range: 'upcoming' })
    ).toMatchObject({ unreadableCount: 1 });
    const patient = { ...CUSTOMER, verifiedPatientId: 'patient_bad' };
    expect(
      await clinic({ appointment }).page('mine', patient, {})
    ).not.toHaveProperty('unreadableCount');
    expect(
      await clinic({}).page('clinic', STAFF, { range: 'upcoming' })
    ).not.toHaveProperty('unreadableCount');
  });

  it('says how many there are, not only the first', async () => {
    const bad = (id: string) => ({
      ...visit(id, '2030-01-10T04:00:00.000Z'),
      status: 'moved'
    });
    const { alerted, list } = clinic({
      later: { a: bad('a'), b: bad('b'), c: bad('c') }
    });
    expect(await list()).toHaveLength(2);
    expect(alerted()).toMatchObject([{ correlationId: 'a', rowCount: 3 }]);
  });

  it('says nothing when every booking is readable', async () => {
    const { alerted, list } = clinic({});
    expect(await list()).toHaveLength(2);
    expect(alerted()).toEqual([]);
  });
});

describe('one stored time slot nobody can read', () => {
  it.each<[string, Row]>([
    ['kind', { kind: 'surgery' }],
    ['start', { startsAt: '2030-01-09T12:00:00+08:00' }],
    ['reservation', { reservationId: 5 }],
    // Read as free, two people would get the same time.
    [
      'schema version, with no reservation',
      { schemaVersion: 2, reservationId: undefined }
    ]
  ])('shows it as taken and the rest as usual: %s', async (_name, slot) => {
    const { alerted, slots } = clinic({ slot });
    const readable = await clinic({}).slots();
    for (const who of [CUSTOMER, STAFF]) {
      const listed = await slots(who);
      expect(listed.find((item) => item.slotId === BAD_SLOT)).toMatchObject({
        available: false
      });
      if (who === CUSTOMER) expect(listed).toEqual(readable);
    }
    expect(alerted()).toMatchObject([
      { operation: 'slot_list_read', correlationId: BAD_SLOT, rowCount: 1 },
      { operation: 'slot_list_read', correlationId: BAD_SLOT, rowCount: 1 }
    ]);
  });

  it('reports an unreadable timetable as a system failure, not as bad input', async () => {
    const error = await clinic({ schedule: { publishedVersion: 'x' } })
      .slots()
      .catch((reason: unknown) => reason);
    expect(mapErrorToApiResponse(error, 'corr_timetable')).toMatchObject({
      status: 500,
      body: { error: { code: 'INTERNAL_ERROR' } }
    });
  });
});
