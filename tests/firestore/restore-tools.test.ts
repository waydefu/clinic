import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it
} from 'vitest';

import { createFirestoreMaintenanceControl } from '@beauessence/domain/maintenance-control.node';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { runMaintenanceControl } from '../../scripts/maintenance-control.mjs';
import {
  RECOVERY_COLLECTIONS,
  verifyRecoveryClone
} from '../../scripts/recovery-clone-verify.mjs';
import { buildRecoveryManifest } from '../../scripts/recovery-manifest.mjs';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const DATABASE = 'restore-tools';
// The names of the synthetic customer, which must never reach the manifest.
const PRIVATE = { patientNote: '合成備註', noteText: '合成櫃台備註' };

let app: App;
let db: Firestore;

async function wipe() {
  for (const name of [
    ...RECOVERY_COLLECTIONS,
    'platform_controls',
    'calendar_pilot_configuration'
  ])
    for (const document of await db.collection(name).listDocuments())
      await document.delete();
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `restore-tools-${Date.now()}`
  );
  db = getFirestore(app, DATABASE);
});
beforeEach(wipe);
afterEach(wipe);
afterAll(() => deleteApp(app));

const id = (kind: string, index: number) =>
  `${kind}_restore_${String(index).padStart(2, '0')}`;

async function seed() {
  const batch = db.batch();
  for (let index = 0; index < 12; index += 1) {
    const at = `2030-01-02T04:${String(index).padStart(2, '0')}:00.000Z`;
    batch.set(db.collection('appointments').doc(id('appointment', index)), {
      patientId: id('patient', index),
      slotId: id('slot', index),
      itemId: 'service_restore',
      bookingKind: 'initial',
      status: 'confirmed',
      startsAt: at,
      createdAt: '2029-12-15T09:00:00.000Z',
      ...PRIVATE
    });
    batch.set(db.collection('patients').doc(id('patient', index)), {
      displayName: '合成客人',
      phoneDigits: '0900000001'
    });
    batch.set(db.collection('audit_events').doc(id('audit', index)), {
      occurredAt: at
    });
  }
  await batch.commit();
}

/** A moment that has passed and that no later write shares. */
async function moment() {
  const pause = () => new Promise((resolve) => setTimeout(resolve, 50));
  await pause();
  const at = new Date().toISOString();
  await pause();
  return at;
}

const verify = (manifest: unknown) =>
  verifyRecoveryClone({
    project: 'beauessence-clinic-stg-a',
    database: DATABASE,
    manifest,
    db
  });

describe('recovery manifest', () => {
  it('passes the check on the same data, and is the same file each time', async () => {
    await seed();
    const at = await moment();
    const manifest = await buildRecoveryManifest(db, at);
    const text = JSON.stringify(manifest);
    expect(JSON.stringify(await buildRecoveryManifest(db, at))).toBe(text);
    // What is compared is the file, after it was read back.
    expect((await verify(JSON.parse(text))).overall).toBe('PASS');
    expect(manifest.expectedCounts).toMatchObject({
      appointments: 12,
      patients: 12,
      audit_events: 12
    });
    for (const secret of [...Object.values(PRIVATE), '合成客人', '0900000001'])
      expect(text).not.toContain(secret);
  });

  it('shows the database as it was before the incident', async () => {
    await seed();
    const at = await moment();
    const before = await buildRecoveryManifest(db, at);
    const [sample] = before.sampleAppointments;
    await db
      .collection('appointments')
      .doc(sample!.id)
      .update({ status: 'cancelled' });
    await db.collection('patients').doc(id('patient', 0)).delete();
    await db
      .collection('audit_events')
      .doc(id('audit', 99))
      .set({ occurredAt: '2030-01-03T04:00:00.000Z' });
    expect(await buildRecoveryManifest(db, at)).toEqual(before);
  });

  it.each([
    [
      'a changed appointment',
      'V2',
      (sample: string) =>
        db.collection('appointments').doc(sample).update({ status: 'arrived' })
    ],
    [
      'a missing appointment',
      'V1',
      (sample: string) => db.collection('appointments').doc(sample).delete()
    ],
    [
      'one more audit event',
      'V3',
      () =>
        db
          .collection('audit_events')
          .doc(id('audit', 99))
          .set({ occurredAt: '2030-01-03T04:00:00.000Z' })
    ],
    [
      'a missing audit event',
      'V3',
      () => db.collection('audit_events').doc(id('audit', 3)).delete()
    ]
  ] as const)('fails the check on %s', async (_, check, change) => {
    await seed();
    const manifest = await buildRecoveryManifest(db, await moment());
    await change(manifest.sampleAppointments[0]!.id);
    const report = await verify(manifest);
    expect(report.overall).toBe('FAIL');
    expect(report.checks[check].status).toBe('FAIL');
  });
});

describe('maintenance control', () => {
  const clock = () => new Date().toISOString();
  const services = () => createFirestoreMaintenanceControl(db).readState();

  it('closes and opens what the services read', async () => {
    // A database without the document refuses everything, staff reads included.
    await expect(services()).rejects.toThrow();
    const closed = await runMaintenanceControl(
      db,
      { command: 'close', apply: true },
      clock
    );
    expect(closed).toMatchObject({ state: 'paused', verified: true });
    await expect(services()).resolves.toBe('paused');

    const until = new Date(Date.now() + 3_600_000).toISOString();
    await runMaintenanceControl(
      db,
      { command: 'open', apply: false, until },
      clock
    );
    await expect(services()).resolves.toBe('paused');
    await expect(
      runMaintenanceControl(db, { command: 'open', apply: true, until }, clock)
    ).resolves.toMatchObject({
      state: 'open',
      expiresAtUtc: until,
      verified: true
    });
    await expect(services()).resolves.toBe('open');
    await runMaintenanceControl(db, { command: 'close', apply: true }, clock);
    await expect(services()).resolves.toBe('paused');
  });

  it('shows what is still running', async () => {
    const activity = async () =>
      (await runMaintenanceControl(db, { command: 'status' }, clock)).activity;
    const jobs = db.collection('outbox_jobs');
    const lease = db.collection('calendar_pilot_configuration').doc('active');
    expect(await activity()).toEqual({
      outboxSending: 0,
      calendarSyncHeld: false
    });

    const soon = new Date(Date.now() + 60_000).toISOString();
    await jobs
      .doc('job_1')
      .set({ status: 'in_progress', leaseExpiresAt: soon });
    await jobs.doc('job_2').set({ status: 'in_progress' });
    // Nobody is sending these two: the first gave up, the second waits.
    await jobs.doc('job_3').set({
      status: 'in_progress',
      leaseExpiresAt: '2020-01-01T00:00:00.000Z'
    });
    await jobs.doc('job_4').set({ status: 'pending' });
    await lease.set({ workerLeaseOwner: null, workerLeaseExpiresAt: soon });
    expect(await activity()).toEqual({
      outboxSending: 2,
      calendarSyncHeld: true
    });
    await lease.set({ workerLeaseOwner: null, workerLeaseExpiresAt: null });
    expect((await activity()).calendarSyncHeld).toBe(false);
  });
});
