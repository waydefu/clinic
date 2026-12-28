import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import {
  getFirestore,
  Timestamp,
  type Firestore
} from 'firebase-admin/firestore';
import {
  DomainError,
  resolveApprovedBusinessDeliveryPolicy
} from '@beauessence/domain';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { COLLECTIONS } from '../../apps/api/src/firestore/booking.repository.js';
import {
  EXPORT_COLLECTIONS,
  FirestoreBusinessExportRepository,
  type BusinessExportPosition,
  type CreateExportCommand
} from '../../apps/api/src/firestore/business-delivery-export.repository.js';
import { PATIENT_COLLECTIONS } from '../../apps/api/src/patients/patient-directory.js';
import { ConflictError } from '../../apps/api/src/platform/errors/api-error.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { PASSED_CHECK } from '../helpers/passed-check.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const POLICY = resolveApprovedBusinessDeliveryPolicy(
  'BD-POLICY-2026-09-29',
  'internal_synthetic'
);
const NOW = '2030-10-20T00:00:00.000Z';
const ACTOR = 'a'.repeat(64);
const HOUR = 3_600_000;
const at = (offsetMs: number) =>
  new Date(Date.parse(NOW) + offsetMs).toISOString();

let app: App;
let db: Firestore;
let repository: FirestoreBusinessExportRepository;

function command(
  overrides: Partial<CreateExportCommand> = {}
): CreateExportCommand {
  return {
    idempotencyKey: 'export-key-00000001',
    from: '2030-10-01',
    to: '2030-10-31',
    startAt: '2030-09-30T16:00:00.000Z',
    endAt: '2030-10-31T16:00:00.000Z',
    actorRef: ACTOR,
    now: NOW,
    policy: POLICY,
    check: PASSED_CHECK,
    ...overrides
  };
}

async function wipe(): Promise<void> {
  for (const collection of [
    COLLECTIONS.appointments,
    PATIENT_COLLECTIONS.patients,
    ...Object.values(EXPORT_COLLECTIONS)
  ]) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

async function seed(): Promise<void> {
  await db.collection(PATIENT_COLLECTIONS.patients).doc('patient_exp_1').set({
    patientId: 'patient_exp_1',
    name: '合成患者甲',
    phoneDigits: '0912000001',
    birthMonthDay: '--05-20'
  });
  // A record from before contact storage: only the name is known.
  await db.collection(PATIENT_COLLECTIONS.patients).doc('patient_exp_2').set({
    patientId: 'patient_exp_2',
    name: '合成患者乙'
  });
  const appointments = db.collection(COLLECTIONS.appointments);
  await appointments.doc('appointment_exp_in_1').set({
    patientId: 'patient_exp_1',
    slotId: 'slot_1',
    startsAt: '2030-10-02T04:00:00.000Z',
    bookingKind: 'initial',
    itemId: 'service_snoring',
    status: 'confirmed',
    intakeNationality: 'domestic',
    patientNote: '合成備註',
    noteTags: ['same_day'],
    noteText: '合成櫃台註記'
  });
  await appointments.doc('appointment_exp_in_2').set({
    patientId: 'patient_exp_2',
    slotId: 'slot_2',
    startsAt: '2030-10-31T15:59:00.000Z',
    bookingKind: 'follow_up',
    itemId: 'service_aesthetic',
    status: 'completed'
  });
  // 2030-11-01 00:00 Taipei: just outside the inclusive range.
  await appointments.doc('appointment_exp_out').set({
    patientId: 'patient_exp_1',
    slotId: 'slot_3',
    startsAt: '2030-10-31T16:00:00.000Z',
    bookingKind: 'initial',
    itemId: 'service_snoring',
    status: 'confirmed'
  });
}

async function chunkCount(): Promise<number> {
  return (await db.collection(EXPORT_COLLECTIONS.chunks).get()).size;
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `business-export-${Date.now()}`
  );
  db = getFirestore(app);
  repository = new FirestoreBusinessExportRepository(db);
});

afterAll(async () => {
  // Suites share one emulator database; leave no appointments or patients
  // behind for the next suite.
  await wipe();
  await deleteApp(app);
});

beforeEach(async () => {
  await wipe();
  await seed();
});

describe('export creation', () => {
  it('round-trips a supplementary character across a stored chunk boundary', async () => {
    const baseline = await repository.create(command());
    const baselineFile = await repository.download(
      baseline.exportId,
      ACTOR,
      NOW,
      PASSED_CHECK
    );
    const noteOffset = baselineFile!.content.indexOf('合成備註');
    expect(noteOffset).toBeGreaterThan(0);
    const note = `${'a'.repeat(199_999 - noteOffset)}😀tail`;
    await db
      .collection(COLLECTIONS.appointments)
      .doc('appointment_exp_in_1')
      .update({ patientNote: note });

    const job = await repository.create(
      command({ idempotencyKey: 'export-key-utf8-boundary' })
    );
    const file = await repository.download(
      job.exportId,
      ACTOR,
      NOW,
      PASSED_CHECK
    );
    expect(file!.content.includes(note)).toBe(true);
    const chunks = await db
      .collection(EXPORT_COLLECTIONS.chunks)
      .where('exportId', '==', job.exportId)
      .get();
    expect(chunks.size).toBe(2);
  });

  it('writes the approved columns for the Taipei range only', async () => {
    const job = await repository.create(command());
    expect(job).toMatchObject({
      status: 'ready',
      format: 'csv',
      rowCount: 2,
      downloadsRemaining: 3,
      downloadExpiresAt: at(24 * HOUR),
      purgeAt: at(7 * 24 * HOUR),
      replayed: false
    });
    const file = await repository.download(
      job.exportId,
      ACTOR,
      NOW,
      PASSED_CHECK
    );
    const lines = file!.content.split('\r\n');
    expect(lines[0]).toBe(
      '﻿姓名,電話,生日（月-日）,國籍,預約時間（台北）,初診／回診,服務,狀態,患者備註,櫃台備註'
    );
    expect(lines[1]).toBe(
      '合成患者甲,0912-000-001,05-20,本國,2030-10-02 12:00,初診,止鼾,已約,合成備註,當天到；合成櫃台註記'
    );
    expect(lines[2]).toBe('合成患者乙,,,,2030-10-31 23:59,回診,醫美,已完成,,');
    expect(lines).toHaveLength(4);
  });

  it('replays the same request and rejects the same key with other dates', async () => {
    const first = await repository.create(command());
    const replay = await repository.create(command({ now: at(HOUR) }));
    expect(replay).toMatchObject({ exportId: first.exportId, replayed: true });
    expect(await chunkCount()).toBe(1);
    await expect(
      repository.create(command({ to: '2030-10-30' }))
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('keeps no patient value in the export log', async () => {
    const job = await repository.create(command());
    await repository.download(job.exportId, ACTOR, NOW, PASSED_CHECK);
    const log = await db.collection(EXPORT_COLLECTIONS.log).get();
    expect(log.size).toBe(2);
    for (const document of log.docs) {
      expect(Object.keys(document.data()).sort()).toEqual(
        ['schemaVersion', 'exportId', 'action', 'actorRef', 'at'].sort()
      );
    }
    const serialized = JSON.stringify(
      log.docs.map((document) => document.data())
    );
    expect(serialized).not.toContain('合成患者');
    expect(serialized).not.toContain('0912');
  });

  it('exports a few hundred rows in one transaction', async () => {
    const batch = db.batch();
    for (let index = 0; index < 400; index += 1) {
      batch.set(
        db.collection(COLLECTIONS.appointments).doc(`appointment_big_${index}`),
        {
          patientId: 'patient_exp_1',
          slotId: `slot_big_${index}`,
          startsAt: '2030-10-05T04:00:00.000Z',
          bookingKind: 'initial',
          itemId: 'service_snoring',
          status: 'confirmed',
          patientNote: '甲'.repeat(120)
        }
      );
    }
    await batch.commit();
    const job = await repository.create(
      command({ idempotencyKey: 'export-key-00000002' })
    );
    expect(job.rowCount).toBe(402);
    expect(
      await db
        .collection(EXPORT_COLLECTIONS.jobs)
        .count()
        .get()
        .then((r) => r.data().count)
    ).toBe(1);
  });
});

describe('stored job version admission', () => {
  it('rejects an unknown version across reads without changing stored state', async () => {
    const job = await repository.create(command());
    const record = db.collection(EXPORT_COLLECTIONS.jobs).doc(job.exportId);
    await record.update({ schemaVersion: 2 });
    const before = (await record.get()).data();
    const logsBefore = (await db.collection(EXPORT_COLLECTIONS.log).get()).size;
    const chunksBefore = await chunkCount();

    await expect(repository.create(command())).rejects.toBeInstanceOf(
      ConflictError
    );
    await expect(repository.get(job.exportId, NOW)).rejects.toBeInstanceOf(
      ConflictError
    );
    await expect(
      repository.download(job.exportId, ACTOR, NOW, PASSED_CHECK)
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      repository.revoke(job.exportId, 'revoke-version-0001', ACTOR, NOW)
    ).rejects.toBeInstanceOf(ConflictError);

    expect((await record.get()).data()).toEqual(before);
    expect((await db.collection(EXPORT_COLLECTIONS.log).get()).size).toBe(
      logsBefore
    );
    expect(await chunkCount()).toBe(chunksBefore);
  });
});

describe('stored export data corruption', () => {
  it.each([
    { downloadCount: NaN },
    { downloadCount: -1 },
    { maxDownloads: 99 },
    { chunkCount: 21 },
    { exportId: 'exp_' + 'c'.repeat(40) },
    { downloadExpiresAt: '2031-10-21T00:00:00Z' }
  ])(
    'refuses a corrupt version-one record without changing live synthetic data (%j)',
    async (patch) => {
      const job = await repository.create(command());
      const record = db.collection(EXPORT_COLLECTIONS.jobs).doc(job.exportId);
      await record.update(patch);
      const before = (await record.get()).data();
      const logsBefore = (await db.collection(EXPORT_COLLECTIONS.log).get())
        .size;
      const chunksBefore = await chunkCount();
      await expect(repository.get(job.exportId, NOW)).rejects.toThrow();
      await expect(repository.list(NOW, 20)).rejects.toThrow();
      await expect(repository.create(command())).rejects.toThrow();
      await expect(
        repository.download(job.exportId, ACTOR, NOW, PASSED_CHECK)
      ).rejects.toThrow();
      await expect(
        repository.revoke(job.exportId, 'revoke-corrupt-0001', ACTOR, NOW)
      ).rejects.toThrow();
      expect((await record.get()).data()).toEqual(before);
      expect((await db.collection(EXPORT_COLLECTIONS.log).get()).size).toBe(
        logsBefore
      );
      expect(await chunkCount()).toBe(chunksBefore);
    }
  );
  it.each(['BD-POLICY-2026-09-29', 'BD-POLICY-2026-11-24'])(
    'reads and downloads a valid persisted %s export',
    async (version) => {
      const job = await repository.create(
        command({
          policy: resolveApprovedBusinessDeliveryPolicy(
            version,
            'internal_synthetic'
          )
        })
      );
      await expect(
        repository.download(job.exportId, ACTOR, NOW, PASSED_CHECK)
      ).resolves.toMatchObject({ job: { downloadsRemaining: 2 } });
    }
  );
});

describe('export list pages (OWNER-ANSWERS-2026-12-27)', () => {
  it('lists the newest first and continues after the last one, also at the same time', async () => {
    const template = (
      await db
        .collection(EXPORT_COLLECTIONS.jobs)
        .doc((await repository.create(command())).exportId)
        .get()
    ).data();
    const downloadExpiresAt = (createdAt: string) =>
      new Date(
        Date.parse(createdAt) +
          Date.parse(template?.['downloadExpiresAt'] as string) -
          Date.parse(template?.['createdAt'] as string)
      ).toISOString();
    await wipe();
    // Three share one time, across the page boundary.
    const times = [5, 4, 3, 3, 3, 2, 1].map((minutes) => at(minutes * 60_000));
    const idOf = (index: number) => `exp_${String(9 - index).repeat(40)}`;
    for (const [index, createdAt] of times.entries())
      await db
        .collection(EXPORT_COLLECTIONS.jobs)
        .doc(idOf(index))
        .set({
          ...template,
          exportId: idOf(index),
          createdAt,
          downloadExpiresAt: downloadExpiresAt(createdAt),
          purgeAt: Timestamp.fromMillis(
            (template?.['purgeAt'] as Timestamp).toMillis() +
              Date.parse(createdAt) -
              Date.parse(template?.['createdAt'] as string)
          )
        });

    const pages: string[][] = [];
    let after: BusinessExportPosition | undefined;
    do {
      const page = await repository.list(NOW, 3, after);
      pages.push(page.jobs.map((job) => job.exportId));
      after = page.next;
    } while (after !== undefined && pages.length < 10);
    expect(pages).toEqual([
      [idOf(0), idOf(1), idOf(2)],
      [idOf(3), idOf(4), idOf(5)],
      [idOf(6)]
    ]);
    // Exactly one full page: nothing follows.
    await expect(repository.list(NOW, 7)).resolves.not.toHaveProperty('next');
  });
});

describe('download limits', () => {
  it('allows three downloads and then refuses', async () => {
    const job = await repository.create(command());
    for (let index = 0; index < 3; index += 1) {
      expect(
        (await repository.download(job.exportId, ACTOR, NOW, PASSED_CHECK))?.job
          .downloadsRemaining
      ).toBe(2 - index);
    }
    await expect(
      repository.download(job.exportId, ACTOR, NOW, PASSED_CHECK)
    ).rejects.toBeInstanceOf(ConflictError);
    expect((await repository.get(job.exportId, NOW))?.status).toBe('exhausted');
  });

  it('hands out no file that differs from the recorded hash, and counts nothing', async () => {
    const job = await repository.create(command());
    const chunk = (await db.collection(EXPORT_COLLECTIONS.chunks).get())
      .docs[0]!;
    const content = chunk.data()['content'] as string;
    // As long as before: only the hash can tell.
    await chunk.ref.update({ content: content.replace('甲', '乙') });
    await expect(
      repository.download(job.exportId, ACTOR, NOW, PASSED_CHECK)
    ).rejects.toThrow();
    expect(await repository.get(job.exportId, NOW)).toMatchObject({
      downloadsRemaining: 3
    });
  });

  it('lets only one of two parallel requests take the last download', async () => {
    const job = await repository.create(command());
    await repository.download(job.exportId, ACTOR, NOW, PASSED_CHECK);
    await repository.download(job.exportId, ACTOR, NOW, PASSED_CHECK);
    const settled = await Promise.allSettled([
      repository.download(job.exportId, ACTOR, NOW, PASSED_CHECK),
      repository.download(job.exportId, ACTOR, NOW, PASSED_CHECK)
    ]);
    expect(
      settled.filter((result) => result.status === 'fulfilled')
    ).toHaveLength(1);
  });

  it.each([
    'not-a-timestamp',
    '2030-10-21T00:00:00',
    '2030-10-21T08:00:00+08:00',
    '2030-02-30T00:00:00.000Z'
  ])(
    'refuses malformed stored expiry %s without consuming a download',
    async (downloadExpiresAt) => {
      const job = await repository.create(command());
      const record = db.collection(EXPORT_COLLECTIONS.jobs).doc(job.exportId);
      await record.update({ downloadExpiresAt });
      const before = (await record.get()).data();
      const logsBefore = (await db.collection(EXPORT_COLLECTIONS.log).get())
        .size;
      const chunksBefore = await chunkCount();

      await expect(repository.get(job.exportId, NOW)).rejects.toBeInstanceOf(
        DomainError
      );
      await expect(
        repository.download(job.exportId, ACTOR, NOW, PASSED_CHECK)
      ).rejects.toBeInstanceOf(DomainError);
      expect((await record.get()).data()).toEqual(before);
      expect((await db.collection(EXPORT_COLLECTIONS.log).get()).size).toBe(
        logsBefore
      );
      expect(await chunkCount()).toBe(chunksBefore);
    }
  );

  it('refuses after the 24-hour window and after purgeAt even before TTL runs', async () => {
    const job = await repository.create(command());
    await expect(
      repository.download(job.exportId, ACTOR, at(24 * HOUR), PASSED_CHECK)
    ).rejects.toBeInstanceOf(ConflictError);
    expect((await repository.get(job.exportId, at(24 * HOUR)))?.status).toBe(
      'expired'
    );
    expect(
      (await repository.get(job.exportId, at(7 * 24 * HOUR)))?.status
    ).toBe('purge_pending');
    await expect(
      repository.download(job.exportId, ACTOR, at(7 * 24 * HOUR), PASSED_CHECK)
    ).rejects.toBeInstanceOf(ConflictError);
    const chunks = await db
      .collection(EXPORT_COLLECTIONS.chunks)
      .where('exportId', '==', job.exportId)
      .get();
    expect(chunks.size).toBeGreaterThan(0);
    await Promise.all(chunks.docs.map((chunk) => chunk.ref.delete()));
    expect(
      (await repository.get(job.exportId, at(7 * 24 * HOUR)))?.status
    ).toBe('purged');
  });

  it('does not treat a surviving deterministic chunk with damaged export metadata as purged', async () => {
    const job = await repository.create(command());
    const chunk = db
      .collection(EXPORT_COLLECTIONS.chunks)
      .doc(job.exportId + '_0');
    await chunk.update({ exportId: 'exp_' + 'd'.repeat(40) });
    const jobRef = db.collection(EXPORT_COLLECTIONS.jobs).doc(job.exportId);
    const before = (await jobRef.get()).data();
    const logsBefore = (await db.collection(EXPORT_COLLECTIONS.log).get()).size;
    await expect(
      repository.download(job.exportId, ACTOR, NOW, PASSED_CHECK)
    ).rejects.toBeInstanceOf(ConflictError);
    expect((await jobRef.get()).data()).toEqual(before);
    expect((await db.collection(EXPORT_COLLECTIONS.log).get()).size).toBe(
      logsBefore
    );
    const overdue = at(7 * 24 * HOUR);
    expect((await repository.get(job.exportId, overdue))?.status).toBe(
      'purge_pending'
    );
    await chunk.delete();
    // Even a non-deterministic extra document linked to this export is proof
    // that purge is not complete; check metadata only.
    const orphan = db
      .collection(EXPORT_COLLECTIONS.chunks)
      .doc('opaque_extra_chunk');
    await orphan.set({ exportId: job.exportId, content: 'synthetic' });
    expect((await repository.get(job.exportId, overdue))?.status).toBe(
      'purge_pending'
    );
    await orphan.delete();
    expect((await repository.get(job.exportId, overdue))?.status).toBe(
      'purged'
    );
  });

  it('answers undefined for an unknown export', async () => {
    expect(
      await repository.download(
        `exp_${'d'.repeat(40)}`,
        ACTOR,
        NOW,
        PASSED_CHECK
      )
    ).toBeUndefined();
  });
});

describe('revoke', () => {
  it('deletes the stored file at once and blocks downloads', async () => {
    const job = await repository.create(command());
    const revoked = await repository.revoke(
      job.exportId,
      'revoke-key-000001',
      ACTOR,
      NOW
    );
    expect(revoked).toMatchObject({ status: 'revoked', replayed: false });
    expect(await chunkCount()).toBe(0);
    await expect(
      repository.download(job.exportId, ACTOR, NOW, PASSED_CHECK)
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('replays the same revoke key and rejects a different one', async () => {
    const job = await repository.create(command());
    await repository.revoke(job.exportId, 'revoke-key-000001', ACTOR, NOW);
    expect(
      await repository.revoke(job.exportId, 'revoke-key-000001', ACTOR, NOW)
    ).toMatchObject({ replayed: true });
    await expect(
      repository.revoke(job.exportId, 'revoke-key-000002', ACTOR, NOW)
    ).rejects.toBeInstanceOf(ConflictError);
  });
});

describe('empty range', () => {
  it('writes a header-only file', async () => {
    const job = await repository.create(
      command({
        idempotencyKey: 'export-key-00000003',
        from: '2031-01-01',
        to: '2031-01-01',
        startAt: '2030-12-31T16:00:00.000Z',
        endAt: '2031-01-01T16:00:00.000Z'
      })
    );
    expect(job.rowCount).toBe(0);
    const file = await repository.download(
      job.exportId,
      ACTOR,
      NOW,
      PASSED_CHECK
    );
    expect(file?.content.split('\r\n')).toHaveLength(2);
  });
});
