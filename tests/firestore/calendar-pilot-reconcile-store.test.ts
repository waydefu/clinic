import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  hasOpenCandidate,
  markCalendarPilotReconciliationNeeded,
  settleReconciledCalendarPilotJob,
  verifyReconciliationDocuments
} from '../../apps/worker/src/calendar-sync/calendar-pilot-reconcile-store.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);
const NOW = '2026-09-01T00:00:00.000Z';
const lease = {
  owner: 'synthetic_reconcile_owner',
  generation: 1,
  now: () => NOW
};
let app: App;
let db: Firestore;
const configuration = () =>
  db.collection('calendar_pilot_configuration').doc('active');
const appointment = () =>
  db.collection('calendar_pilot_appointments').doc('synthetic_reconcile_link');
const mirror = () =>
  db.collection('calendar_pilot_mirrors').doc('synthetic_reconcile_mirror');
const job = () =>
  db.collection('calendar_pilot_outbox').doc('synthetic_reconcile_job');
const card = () =>
  db.collection('calendar_pilot_candidates').doc('synthetic_reconcile_card');
const otherJob = () =>
  db.collection('calendar_pilot_outbox').doc('synthetic_reconcile_other_job');

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `reconcile-store-${Date.now()}`
  );
  db = getFirestore(app);
});

beforeEach(async () => {
  await otherJob().delete();
  await mirror().delete();
  await card().delete();
  await configuration().set({
    activeSourceId: 'source_a',
    version: 1,
    expiresAt: '2026-09-02T00:00:00.000Z',
    inboundEnabled: true,
    outboundEnabled: true,
    workerLeaseOwner: lease.owner,
    workerLeaseExpiresAt: '2026-09-01T01:00:00.000Z'
  });
  await appointment().set({ version: 1 });
  await job().set({
    kind: 'calendar_projection_upsert',
    status: 'failed',
    lastErrorCode: 'needs_reconcile',
    localRecordId: 'synthetic_reconcile_link',
    generation: 1
  });
});

afterAll(async () => {
  await appointment().delete();
  await mirror().delete();
  await job().delete();
  await otherJob().delete();
  await card().delete();
  await configuration().delete();
  await deleteApp(app);
});

async function expected() {
  return {
    sourceId: 'source_a',
    appointment: await appointment().get(),
    mirrors: [],
    job: await job().get()
  };
}

describe('CAL-PILOT reconciled job settlement', () => {
  it('requires the appointment and mirror snapshot to remain current', async () => {
    const before = await expected();
    expect(await verifyReconciliationDocuments(db, lease, before)).toBe(true);
    await mirror().set({
      sourceId: 'source_a',
      linkId: 'synthetic_reconcile_link'
    });
    expect(await verifyReconciliationDocuments(db, lease, before)).toBe(false);
  });

  it('settles a matching failed job under the current lease', async () => {
    expect(
      await settleReconciledCalendarPilotJob(db, lease, await expected())
    ).toBe(true);
    expect((await job().get()).data()).toMatchObject({
      status: 'completed',
      lastErrorCode: null
    });
  });

  it('does not settle when the authoritative appointment changes', async () => {
    const before = await expected();
    await appointment().update({ version: 2 });
    expect(await settleReconciledCalendarPilotJob(db, lease, before)).toBe(
      false
    );
    expect((await job().get()).data()).toMatchObject({
      status: 'failed',
      lastErrorCode: 'needs_reconcile'
    });
  });

  it('does not settle when a mirror appears after the decision', async () => {
    const before = await expected();
    await mirror().set({
      sourceId: 'source_a',
      linkId: 'synthetic_reconcile_link'
    });
    expect(await settleReconciledCalendarPilotJob(db, lease, before)).toBe(
      false
    );
    expect((await job().get()).data()).toMatchObject({
      status: 'failed',
      lastErrorCode: 'needs_reconcile'
    });
  });

  it('does not settle after a different job acquires an owner', async () => {
    const before = { ...(await expected()), jobs: [await job().get()] };
    expect(await verifyReconciliationDocuments(db, lease, before)).toBe(true);
    await otherJob().set({
      kind: 'calendar_projection_upsert',
      status: 'processing',
      localRecordId: 'synthetic_reconcile_link',
      generation: 1,
      leaseOwner: 'synthetic_stuck_owner'
    });
    expect(await verifyReconciliationDocuments(db, lease, before)).toBe(false);
    expect(await settleReconciledCalendarPilotJob(db, lease, before)).toBe(
      false
    );
    expect((await job().get()).data()?.['status']).toBe('failed');
    expect((await otherJob().get()).data()?.['leaseOwner']).toBe(
      'synthetic_stuck_owner'
    );
  });

  it('does not clear a failed job that still has an owner', async () => {
    await job().update({ leaseOwner: 'another_owner' });
    expect(
      await settleReconciledCalendarPilotJob(db, lease, await expected())
    ).toBe(false);
    expect((await job().get()).data()).toMatchObject({
      status: 'failed',
      leaseOwner: 'another_owner'
    });
  });

  it('fails closed if the lease owner changes', async () => {
    const before = await expected();
    await configuration().update({ workerLeaseOwner: 'another_owner' });
    await expect(
      settleReconciledCalendarPilotJob(db, lease, before)
    ).rejects.toThrow();
    expect((await job().get()).data()).toMatchObject({
      status: 'failed',
      lastErrorCode: 'needs_reconcile'
    });
  });
});

describe('CAL-PILOT reconciliation and open cards', () => {
  const openCard = {
    candidateId: 'synthetic_reconcile_card',
    kind: 'update_appointment',
    status: 'pending',
    displayLabel: 'A17，初診，止鼾',
    startsAt: '2026-09-02T07:00:00.000Z',
    endsAt: '2026-09-02T07:30:00.000Z',
    sourceVersion: 1,
    expectedVersion: 1,
    validationErrors: [],
    createdAt: NOW,
    before: null,
    mirrorId: 'synthetic_reconcile_mirror',
    expectedEtag: '"v2"',
    sourceId: 'source_a',
    localRecordId: 'synthetic_reconcile_link',
    parsed: {
      ok: true,
      kind: 'appointment',
      patientCode: 'A17',
      bookingKind: 'initial',
      serviceId: 'service_snoring',
      displayLabel: 'A17，初診，止鼾',
      startsAt: '2026-09-02T07:00:00.000Z',
      endsAt: '2026-09-02T07:30:00.000Z'
    }
  };
  const waits = async () =>
    hasOpenCandidate(db, [await mirror().get()], lease.generation);

  beforeEach(() =>
    mirror().set({
      sourceId: 'source_a',
      linkId: 'synthetic_reconcile_link',
      etag: '"v2"'
    })
  );

  it('refuses the write when a card opens after the reconciliation read none', async () => {
    const before = {
      ...(await expected()),
      mirrors: [await mirror().get()]
    };
    expect(await waits()).toBe(false);
    expect(await verifyReconciliationDocuments(db, lease, before)).toBe(true);
    await card().set(openCard);
    expect(await verifyReconciliationDocuments(db, lease, before)).toBe(false);
    await card().update({ status: 'rejected' });
    expect(await verifyReconciliationDocuments(db, lease, before)).toBe(true);
  });

  it.each(['pending', 'conflict', 'unmatched'])(
    'waits for a card that is %s',
    async (status) => {
      await card().set({ ...openCard, status });
      expect(await waits()).toBe(true);
    }
  );

  it.each([
    ['was accepted', { status: 'accepted' }],
    ['was rejected', { status: 'rejected' }],
    ['was superseded', { status: 'superseded' }],
    ['is about an earlier revision', { expectedEtag: '"v1"' }],
    ['is of an earlier calendar source', { sourceVersion: 0 }],
    ['is about another event', { mirrorId: 'synthetic_other_mirror' }],
    ['cannot be read, so not decided either', { displayLabel: 7 }]
  ])('does not wait for a card that %s', async (_, change) => {
    await card().set({ ...openCard, ...change });
    expect(await waits()).toBe(false);
  });
});

describe('CAL-PILOT reconciliation failure marker', () => {
  const mark = (
    kind:
      | 'calendar_projection_upsert'
      | 'calendar_projection_delete' = 'calendar_projection_upsert'
  ) =>
    markCalendarPilotReconciliationNeeded(
      db,
      lease,
      'source_a',
      'synthetic_marked_link',
      kind
    );
  const linked = () =>
    db
      .collection('calendar_pilot_outbox')
      .where('localRecordId', '==', 'synthetic_marked_link');
  const clear = async () => {
    const jobs = await linked().get();
    await Promise.all(jobs.docs.map((document) => document.ref.delete()));
  };
  beforeEach(clear);
  afterAll(clear);

  it('keeps one job per link and kind however often the write fails', async () => {
    const first = await mark();
    expect(await mark()).toBe(first);
    expect(await mark('calendar_projection_delete')).not.toBe(first);
    const jobs = await linked().get();
    expect(jobs.size).toBe(2);
    expect(
      jobs.docs.every((document) => document.data()['status'] === 'failed')
    ).toBe(true);
  });

  it('opens a settled job again when the write fails later', async () => {
    const reference = db.collection('calendar_pilot_outbox').doc(await mark());
    const fresh = (await reference.get()).data();
    await reference.update({
      status: 'completed',
      completedAt: NOW,
      lastErrorCode: null
    });
    await mark();
    expect((await reference.get()).data()).toEqual(fresh);
    expect((await linked().get()).size).toBe(1);
  });

  it.each(['pending', 'processing', 'dead_letter', 'superseded'])(
    'leaves a %s job alone',
    async (status) => {
      const reference = db
        .collection('calendar_pilot_outbox')
        .doc(await mark());
      await reference.update({ status, leaseOwner: 'synthetic_other_owner' });
      const before = await reference.get();
      await mark();
      const after = await reference.get();
      expect(after.updateTime?.isEqual(before.updateTime as never)).toBe(true);
    }
  );
});
