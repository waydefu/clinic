import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { COLLECTIONS } from '../../apps/api/src/firestore/booking.repository.js';
import { FirestoreAnnouncementRepository } from '../../apps/api/src/firestore/announcement.repository.js';
import { saveAnnouncementIdempotency } from '../../apps/api/src/idempotency/appointment-idempotency.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { AuditEventV2Schema } from '../../packages/contracts/src/audit.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

let app: App;
let db: Firestore;
let repository: FirestoreAnnouncementRepository;

const NOW = '2029-12-20T09:00:00.000Z';
const ACTOR = 'actor_manager_001';

const save = (key: string, expectedRevision: number, title = '休診通知') =>
  repository.save({
    expectedRevision,
    status: 'published',
    title,
    body: '下週一休診。',
    audit: {
      actorId: ACTOR,
      actorRole: 'manager',
      correlationId: 'corr_001',
      source: 'api',
      reasonCode: null,
      policyVersion: null
    },
    requestedAt: NOW,
    idempotency: saveAnnouncementIdempotency({
      key,
      actorId: ACTOR,
      expectedRevision,
      status: 'published',
      title,
      body: '下週一休診。'
    })
  });

const count = async (collection: string) =>
  (await db.collection(collection).get()).size;

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `announcement-${Date.now()}`
  );
  db = getFirestore(app);
  repository = new FirestoreAnnouncementRepository(db);
});

afterAll(async () => {
  await deleteApp(app);
});

beforeEach(async () => {
  for (const collection of Object.values(COLLECTIONS)) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
});

describe('announcement storage', () => {
  it('writes the document, its audit event and the replay record as one', async () => {
    await save('announcement_request_0001', 0);
    expect(await repository.read()).toMatchObject({ revision: 1 });
    const audits = await db.collection(COLLECTIONS.auditEvents).get();
    expect(
      audits.docs.map((doc) => AuditEventV2Schema.parse(doc.data()).action)
    ).toEqual(['announcement_saved']);
    expect(await count(COLLECTIONS.idempotencyKeys)).toBe(1);
  });

  it('lets only one of two saves at the same revision win', async () => {
    const results = await Promise.allSettled([
      save('announcement_request_0001', 0, '第一個人'),
      save('announcement_request_0002', 0, '第二個人')
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([
      'fulfilled',
      'rejected'
    ]);
    expect(await repository.read()).toMatchObject({ revision: 1 });
    expect(await count(COLLECTIONS.auditEvents)).toBe(1);
  });

  it('writes once for the same request sent twice at the same time', async () => {
    await Promise.allSettled([
      save('announcement_request_0001', 0),
      save('announcement_request_0001', 0)
    ]);
    expect(await repository.read()).toMatchObject({ revision: 1 });
    expect(await count(COLLECTIONS.auditEvents)).toBe(1);
  });
});
