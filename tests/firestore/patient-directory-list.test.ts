import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { AppointmentApplicationService } from '../../apps/api/src/appointments/appointment.application-service.js';
import { COLLECTIONS } from '../../apps/api/src/firestore/booking.repository.js';
import {
  FirestorePatientDirectory,
  type AppointmentListPosition,
  type AppointmentListResult
} from '../../apps/api/src/patients/patient-directory.js';
import { createRbacAppointmentPolicy } from '../../apps/api/src/platform/authorization/rbac-appointment-policy.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';

// AUD-07 (partial): the staff lists used to apply `.limit(limit)` and only then
// drop archived rows in memory, so archived rows that sort earlier consumed the
// page and a page could return fewer rows than `limit` (in the worst case no
// active row at all).
requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const PATIENT_ID = 'patient_list_active';
const ARCHIVED_PATIENT_ID = 'patient_list_archived';

let app: App;
let db: Firestore;
let directory: FirestorePatientDirectory;

function startsAtOf(index: number): string {
  return new Date(
    Date.parse('2030-03-01T01:00:00.000Z') + index * 30 * 60_000
  ).toISOString();
}

async function seedAppointment(
  id: string,
  index: number,
  options: {
    readonly archived?: boolean | 'false';
    readonly patientId?: string;
  }
): Promise<void> {
  await db
    .collection(COLLECTIONS.appointments)
    .doc(id)
    .set({
      patientId: options.patientId ?? PATIENT_ID,
      slotId: `slot_${id}`,
      bookingKind: 'initial',
      status: 'confirmed',
      startsAt: startsAtOf(index),
      ...(options.archived === true ? { patientArchived: true } : {}),
      ...(options.archived === 'false' ? { patientArchived: false } : {})
    });
}

/** `archivedCount` archived rows sort first, then `activeCount` active rows. */
async function seedArchivedThenActive(
  archivedCount: number,
  activeCount: number
): Promise<void> {
  for (let index = 0; index < archivedCount; index += 1) {
    await seedAppointment(`appt_arch_${index}`, index, {
      archived: true,
      patientId: PATIENT_ID
    });
  }
  for (let index = 0; index < activeCount; index += 1) {
    await seedAppointment(`appt_live_${index}`, archivedCount + index, {});
  }
}

async function wipe(): Promise<void> {
  const documents = await db
    .collection(COLLECTIONS.appointments)
    .listDocuments();
  await Promise.all(documents.map((document) => document.delete()));
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `patient-directory-list-${Date.now()}`
  );
  db = getFirestore(app);
  directory = new FirestorePatientDirectory(db);
});

afterAll(async () => {
  await wipe();
  await deleteApp(app);
});

beforeEach(wipe);

describe('staff appointment lists and archived rows (AUD-07, partial)', () => {
  it('listClinic still returns `limit` active rows when archived rows sort earlier', async () => {
    await seedArchivedThenActive(7, 5);

    const { records: rows } = await directory.listClinic(3);

    expect(rows.map((row) => row.appointmentId)).toEqual([
      'appt_live_0',
      'appt_live_1',
      'appt_live_2'
    ]);
  });

  it('listByPatient still returns `limit` active rows when archived rows sort earlier', async () => {
    await seedArchivedThenActive(7, 5);
    // Another patient's rows must not leak into this patient's list.
    await seedAppointment('appt_other_0', 20, {
      patientId: 'patient_list_other'
    });

    const { records: rows } = await directory.listByPatient(PATIENT_ID, 3);

    expect(rows.map((row) => row.appointmentId)).toEqual([
      'appt_live_0',
      'appt_live_1',
      'appt_live_2'
    ]);
  });

  it('returns every active row, in startsAt order, when fewer than `limit` exist', async () => {
    await seedArchivedThenActive(7, 5);

    const { records: clinic } = await directory.listClinic(50);
    const { records: mine } = await directory.listByPatient(PATIENT_ID, 50);

    const expected = [0, 1, 2, 3, 4].map((index) => `appt_live_${index}`);
    expect(clinic.map((row) => row.appointmentId)).toEqual(expected);
    expect(mine.map((row) => row.appointmentId)).toEqual(expected);
  });

  it('keeps order across archived rows interleaved with active ones', async () => {
    await seedAppointment('appt_a', 0, {});
    await seedAppointment('appt_b', 1, { archived: true });
    await seedAppointment('appt_c', 2, { archived: true });
    await seedAppointment('appt_d', 3, {});
    await seedAppointment('appt_e', 4, { archived: true });
    await seedAppointment('appt_f', 5, {});

    const { records: rows } = await directory.listClinic(2);

    expect(rows.map((row) => row.appointmentId)).toEqual(['appt_a', 'appt_d']);
  });

  it('treats a row without the flag, or with the flag false, as active', async () => {
    await seedAppointment('appt_missing', 0, {});
    await seedAppointment('appt_false', 1, { archived: 'false' });
    await seedAppointment('appt_hidden', 2, {
      archived: true,
      patientId: ARCHIVED_PATIENT_ID
    });

    const { records: rows } = await directory.listClinic(50);

    expect(rows.map((row) => row.appointmentId)).toEqual([
      'appt_missing',
      'appt_false'
    ]);
  });

  it('returns nothing, without looping, when every row is archived', async () => {
    await seedArchivedThenActive(9, 0);

    await expect(directory.listClinic(3)).resolves.toEqual({ records: [] });
    await expect(directory.listByPatient(PATIENT_ID, 3)).resolves.toEqual({
      records: []
    });
  });

  it('is unchanged when no row is archived and the page is exactly full', async () => {
    await seedArchivedThenActive(0, 3);

    const { records: rows } = await directory.listClinic(3);

    expect(rows.map((row) => row.appointmentId)).toEqual([
      'appt_live_0',
      'appt_live_1',
      'appt_live_2'
    ]);
  });
});

// The staff list used to read the OLDEST rows first with no lower time bound
// and let the caller drop the rows outside its window afterwards, so with
// enough old appointments the page held only rows that were then discarded.
describe('staff appointment lists bounded by the caller window', () => {
  const WINDOW = { from: startsAtOf(100), to: startsAtOf(110) };

  /** `before` rows sort ahead of the window, then rows at the given indexes. */
  async function seedAroundWindow(input: {
    readonly before: number;
    readonly inside: readonly number[];
    readonly after?: readonly number[];
    readonly archivedInside?: readonly number[];
  }): Promise<void> {
    for (let index = 0; index < input.before; index += 1)
      await seedAppointment(`appt_old_${index}`, index, {});
    for (const index of input.inside)
      await seedAppointment(`appt_in_${index}`, index, {});
    for (const index of input.archivedInside ?? [])
      await seedAppointment(`appt_in_arch_${index}`, index, {
        archived: true
      });
    for (const index of input.after ?? [])
      await seedAppointment(`appt_after_${index}`, index, {});
  }

  it('returns the in-window rows when more than `limit` older rows sort first', async () => {
    await seedAroundWindow({ before: 12, inside: [100, 103, 105] });

    const { records: rows } = await directory.listClinic(5, WINDOW);

    expect(rows.map((row) => row.appointmentId)).toEqual([
      'appt_in_100',
      'appt_in_103',
      'appt_in_105'
    ]);
  });

  it('does not return older rows to fill the page', async () => {
    await seedAroundWindow({ before: 12, inside: [100] });

    const { records: rows } = await directory.listClinic(5, WINDOW);

    expect(rows.map((row) => row.appointmentId)).toEqual(['appt_in_100']);
  });

  it('stops at the upper bound and keeps both bounds inclusive', async () => {
    await seedAroundWindow({
      before: 3,
      inside: [99, 100, 110, 111],
      after: [300, 301]
    });

    const { records: rows } = await directory.listClinic(50, WINDOW);

    expect(rows.map((row) => row.appointmentId)).toEqual([
      'appt_in_100',
      'appt_in_110'
    ]);
  });

  it('pages through the window and still skips archived rows inside it', async () => {
    await seedAroundWindow({
      before: 12,
      inside: [100, 104, 106, 108],
      archivedInside: [101, 102, 103]
    });

    const { records: rows } = await directory.listClinic(3, WINDOW);

    expect(rows.map((row) => row.appointmentId)).toEqual([
      'appt_in_100',
      'appt_in_104',
      'appt_in_106'
    ]);
  });

  it('bounds the patient list the same way', async () => {
    await seedAroundWindow({ before: 12, inside: [100, 103] });
    await seedAppointment('appt_other_101', 101, {
      patientId: 'patient_list_other'
    });

    const { records: rows } = await directory.listByPatient(
      PATIENT_ID,
      5,
      WINDOW
    );

    expect(rows.map((row) => row.appointmentId)).toEqual([
      'appt_in_100',
      'appt_in_103'
    ]);
  });

  it('is unchanged when no window is given', async () => {
    await seedAroundWindow({ before: 4, inside: [100] });

    const { records: rows } = await directory.listClinic(3);

    expect(rows.map((row) => row.appointmentId)).toEqual([
      'appt_old_0',
      'appt_old_1',
      'appt_old_2'
    ]);
  });
});

// K7 (SOL-LIST): a page now continues after the last row it returned, ordered
// by (startsAt, document ID), so rows that share a start time and archived rows
// in between neither drop out nor repeat.
describe('staff appointment lists continue after a position', () => {
  const WINDOW = { from: startsAtOf(0), to: startsAtOf(10) };

  /** Active rows: 0a 0b 0c | 1b 1c | 2a 2b, with 1a archived. */
  async function seedTies(): Promise<void> {
    for (const id of ['0a', '0b', '0c'])
      await seedAppointment(`appt_t_${id}`, 0, {});
    await seedAppointment('appt_t_1a', 1, { archived: true });
    for (const id of ['1b', '1c']) await seedAppointment(`appt_t_${id}`, 1, {});
    for (const id of ['2a', '2b']) await seedAppointment(`appt_t_${id}`, 2, {});
    await seedAppointment('appt_t_other', 1, {
      patientId: 'patient_list_other'
    });
  }

  async function pageThrough(
    read: (after?: AppointmentListPosition) => Promise<AppointmentListResult>,
    pageSize: number
  ): Promise<string[][]> {
    const pages: string[][] = [];
    let after: AppointmentListPosition | undefined;
    for (let guard = 0; guard < 10; guard += 1) {
      const { records: rows } = await read(after);
      if (rows.length > 0) pages.push(rows.map((row) => row.appointmentId));
      const last = rows.at(-1);
      if (rows.length < pageSize || last?.startsAt === undefined) break;
      after = { startsAt: last.startsAt, appointmentId: last.appointmentId };
    }
    return pages;
  }

  it('listClinic pages across equal start times and archived rows without omissions or repeats', async () => {
    await seedTies();

    const pages = await pageThrough(
      (after) => directory.listClinic(3, WINDOW, after),
      3
    );

    // 'appt_t_other' belongs to another patient, so the clinic list has it.
    expect(pages).toEqual([
      ['appt_t_0a', 'appt_t_0b', 'appt_t_0c'],
      ['appt_t_1b', 'appt_t_1c', 'appt_t_other'],
      ['appt_t_2a', 'appt_t_2b']
    ]);
  });

  it('listByPatient pages the same way and never returns another patient', async () => {
    await seedTies();

    const pages = await pageThrough(
      (after) => directory.listByPatient(PATIENT_ID, 3, WINDOW, after),
      3
    );

    expect(pages).toEqual([
      ['appt_t_0a', 'appt_t_0b', 'appt_t_0c'],
      ['appt_t_1b', 'appt_t_1c', 'appt_t_2a'],
      ['appt_t_2b']
    ]);
  });

  it('a position outside the window cannot widen the window', async () => {
    await seedTies();
    await seedAppointment('appt_t_late', 50, {});

    const { records: rows } = await directory.listByPatient(
      PATIENT_ID,
      50,
      WINDOW,
      {
        startsAt: startsAtOf(-5),
        appointmentId: 'appt_nothing'
      }
    );

    expect(rows.map((row) => row.appointmentId)).not.toContain('appt_t_late');
    expect(rows).toHaveLength(7);
  });
});

// Work order W-20261223-cloud-booking-contact, item 1: visits older than the
// list window that staff never finished. The two queries must run on indexes
// that already exist; the plan is pinned by scripts/firestore-index-plan.
describe('unfinished visits before the list window', () => {
  const BEFORE = startsAtOf(100);
  const ids = (result: AppointmentListResult) =>
    result.records.map((row) => row.appointmentId);

  async function seedVisit(
    id: string,
    index: number,
    fields: Record<string, unknown>
  ): Promise<void> {
    await db
      .collection(COLLECTIONS.appointments)
      .doc(id)
      .set({
        patientId: `patient_of_${id}`,
        slotId: `slot_${id}`,
        bookingKind: 'initial',
        status: 'confirmed',
        startsAt: startsAtOf(index),
        ...fields
      });
  }

  const followUpStates = [
    'patient_moved_on',
    'patient_same_source',
    'patient_waiting',
    'patient_booked',
    'patient_settled'
  ];
  const wipeStates = () =>
    Promise.all(
      followUpStates.map((id) =>
        db.collection(COLLECTIONS.followUpState).doc(id).delete()
      )
    );
  beforeEach(wipeStates);
  afterAll(wipeStates);

  it('lists every open status, oldest first, and nothing at or after the bound', async () => {
    await seedVisit('visit_confirmed', 5, { noteText: 'synthetic note' });
    await seedVisit('visit_arrived', 3, { status: 'arrived' });
    await seedVisit('visit_requested', 4, { status: 'cancellation_requested' });
    await seedVisit('visit_done', 6, { status: 'completed' });
    await seedVisit('visit_missed', 7, { status: 'no_show' });
    await seedVisit('visit_cancelled', 8, { status: 'cancelled' });
    await seedVisit('visit_archived', 2, { patientArchived: true });
    await seedVisit('visit_at_bound', 100, {});

    const all = await directory.listBacklog('overdue', BEFORE, 50);
    expect(ids(all)).toEqual([
      'visit_arrived',
      'visit_requested',
      'visit_confirmed'
    ]);
    expect(all.records[2]?.noteText).toBe('synthetic note');

    const first = await directory.listBacklog('overdue', BEFORE, 2);
    expect(ids(first)).toEqual(['visit_arrived', 'visit_requested']);
    expect(
      ids(
        await directory.listBacklog('overdue', BEFORE, 2, {
          startsAt: startsAtOf(4),
          appointmentId: 'visit_requested'
        })
      )
    ).toEqual(['visit_confirmed']);
  });

  it('lists completed visits without an instruction, latest first, across equal start times', async () => {
    for (const id of ['visit_a', 'visit_b', 'visit_c'])
      await seedVisit(id, 10, { status: 'completed' });
    await seedVisit('visit_older', 1, { status: 'completed' });
    await seedVisit('visit_decided', 11, {
      status: 'completed',
      followUpDecision: 'not_required',
      followUpDueAt: null
    });
    await seedVisit('visit_open', 12, {});
    await seedVisit('visit_archived', 13, {
      status: 'completed',
      patientArchived: true
    });
    await seedVisit('visit_at_bound', 100, { status: 'completed' });

    const first = await directory.listBacklog('undecided', BEFORE, 2);
    expect(ids(first)).toEqual(['visit_c', 'visit_b']);
    const rest = await directory.listBacklog('undecided', BEFORE, 50, {
      startsAt: startsAtOf(10),
      appointmentId: 'visit_b'
    });
    expect(ids(rest)).toEqual(['visit_a', 'visit_older']);
    expect(rest.resumeAfter).toBeUndefined();
  });

  it('leaves out a visit whose round has moved on, and keeps the current source', async () => {
    await seedVisit('visit_first', 1, {
      status: 'completed',
      patientId: 'patient_moved_on'
    });
    await seedVisit('visit_second', 5, {
      status: 'completed',
      patientId: 'patient_moved_on',
      followUpDecision: 'not_required',
      followUpDueAt: null
    });
    await db
      .collection(COLLECTIONS.followUpState)
      .doc('patient_moved_on')
      .set({ required: false, sourceAppointmentId: 'visit_second' });
    await seedVisit('visit_later', 9, {
      status: 'completed',
      patientId: 'patient_same_source'
    });
    await seedVisit('visit_before', 2, {
      status: 'completed',
      patientId: 'patient_same_source',
      followUpDecision: 'required',
      followUpDueAt: null
    });
    await db
      .collection(COLLECTIONS.followUpState)
      .doc('patient_same_source')
      .set({ required: true, sourceAppointmentId: 'visit_before' });

    expect(ids(await directory.listBacklog('undecided', BEFORE, 50))).toEqual([
      'visit_later',
      // Its return visit is still wanted and nobody has booked it.
      'visit_before'
    ]);
  });

  it('keeps a visit whose wanted return visit is not booked, until it is', async () => {
    const required = {
      status: 'completed',
      followUpDecision: 'required',
      followUpDueAt: null
    };
    const seedState = (id: string, state: Record<string, unknown>) =>
      db.collection(COLLECTIONS.followUpState).doc(id).set(state);
    await seedVisit('visit_waiting', 3, {
      ...required,
      patientId: 'patient_waiting'
    });
    await seedState('patient_waiting', {
      required: true,
      sourceAppointmentId: 'visit_waiting'
    });
    await seedVisit('visit_booked', 4, {
      ...required,
      patientId: 'patient_booked'
    });
    await seedVisit('visit_return', 200, {
      patientId: 'patient_booked',
      bookingKind: 'follow_up'
    });
    await seedState('patient_booked', {
      required: true,
      sourceAppointmentId: 'visit_booked',
      activeFollowUpAppointmentId: 'visit_return'
    });
    // An earlier round: the patient's state is about a later visit now.
    await seedVisit('visit_superseded', 5, {
      ...required,
      patientId: 'patient_settled'
    });
    await seedVisit('visit_latest', 6, {
      status: 'completed',
      patientId: 'patient_settled',
      followUpDecision: 'not_required',
      followUpDueAt: null
    });
    await seedState('patient_settled', {
      required: false,
      sourceAppointmentId: 'visit_latest'
    });

    expect(ids(await directory.listBacklog('undecided', BEFORE, 50))).toEqual([
      'visit_waiting'
    ]);
  });

  it('stops at the scan bound and says where to continue', async () => {
    // 1,000 finished visits sit between the bound and the one still open.
    for (let start = 0; start < 1000; start += 250) {
      const batch = db.batch();
      for (let index = start; index < start + 250; index += 1)
        batch.set(
          db
            .collection(COLLECTIONS.appointments)
            .doc(`visit_filler_${String(index).padStart(4, '0')}`),
          {
            patientId: 'patient_filler',
            slotId: `slot_filler_${index}`,
            bookingKind: 'initial',
            status: 'cancelled',
            startsAt: startsAtOf(50)
          }
        );
      await batch.commit();
    }
    await seedVisit('visit_behind', 1, { status: 'completed' });

    const first = await directory.listBacklog('undecided', BEFORE, 50);
    expect(first.records).toEqual([]);
    expect(first.resumeAfter).toEqual({
      startsAt: startsAtOf(50),
      appointmentId: 'visit_filler_0000'
    });
    const next = await directory.listBacklog(
      'undecided',
      BEFORE,
      50,
      first.resumeAfter
    );
    expect(ids(next)).toEqual(['visit_behind']);
  }, 60_000);
});

// OWNER-ANSWERS-2026-12-28：「有 N 筆預約讀不懂」。頁和頁之間不能漏算，也不能算兩次。
describe('how many bookings a staff list had to leave out', () => {
  it('counts each one once, however the pages are cut', async () => {
    const unreadable = new Set([0, 3, 4, 7, 9]);
    for (let index = 0; index < 10; index += 1) {
      await seedAppointment(`appt_${index}`, index, {});
      if (unreadable.has(index))
        await db
          .collection(COLLECTIONS.appointments)
          .doc(`appt_${index}`)
          .update({ status: 'moved' });
    }
    const service = new AppointmentApplicationService(
      {} as never,
      createRbacAppointmentPolicy((context) => context.actorRole as never),
      { next: () => 'id_list' },
      { nowUtc: () => '2030-02-28T01:00:00.000Z' },
      { next: () => 'corr_list' },
      directory
    );
    const staff = { actorId: 'staff_list', actorRole: 'manager' };
    for (const limit of [1, 2, 3, 4, 5, 10]) {
      let listed = 0;
      let left = 0;
      let cursor: string | undefined;
      // Ten rows never take more than eleven pages.
      for (let page = 0; page < 11; page += 1) {
        const { response, nextCursor } = await service.listPage(
          'clinic',
          staff,
          { range: 'upcoming', limit, cursor }
        );
        listed += response.appointments.length;
        left += response.unreadableCount ?? 0;
        cursor = nextCursor;
        if (cursor === undefined) break;
      }
      expect({ limit, cursor, listed, left }).toEqual({
        limit,
        cursor: undefined,
        listed: 5,
        left: 5
      });
    }
    // The work lists walk the same rows again and must not add to it.
    const { response } = await service.listPage('clinic', staff, {
      range: 'overdue'
    });
    expect(response).not.toHaveProperty('unreadableCount');
  });
});
