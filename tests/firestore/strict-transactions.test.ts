import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import {
  getFirestore,
  type Firestore,
  type Transaction
} from 'firebase-admin/firestore';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FirestoreConsultantRepository } from '../../apps/api/src/firestore/consultant.repository.js';
import { createConsultantIdempotency } from '../../apps/api/src/idempotency/appointment-idempotency.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { asSomeoneElse, takeRefused } from '../helpers/strict-transactions.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

// 這個保護壞掉時，其他測試只會更容易過，所以它自己要有測試。
let app: App;
let db: Firestore;
const COLLECTION = 'strict_transactions_probe';

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `strict-${Date.now()}`
  );
  db = getFirestore(app);
});
afterAll(async () => {
  for (const name of [COLLECTION, 'consultants'])
    await Promise.all(
      (await db.collection(name).listDocuments()).map((item) => item.delete())
    );
  await deleteApp(app);
});

const probe = () => db.collection(COLLECTION).doc('one');

/** As if somebody had taken the transaction out of the repository. */
const createWithout = () => {
  const loose = new Proxy(db, {
    get(target, name) {
      if (name === 'runTransaction')
        return (work: (transaction: unknown) => Promise<unknown>) =>
          work({
            get: (from: { get(): unknown }) => from.get(),
            create: (to: { create(data: unknown): unknown }, data: unknown) =>
              to.create(data)
          });
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === 'function'
        ? (value.bind(target) as unknown)
        : value;
    }
  });
  const audit = {
    actorId: 'actor_manager_001',
    actorRole: 'manager',
    correlationId: 'corr_strict',
    source: 'api' as const,
    reasonCode: null,
    policyVersion: null
  };
  return new FirestoreConsultantRepository(loose).create({
    consultantId: 'consultant_strict',
    displayName: '林虛構',
    requestedAt: '2030-01-02T04:00:00.000Z',
    audit,
    idempotency: createConsultantIdempotency({
      key: 'strict-create-0001',
      actorId: audit.actorId,
      displayName: '林虛構'
    })
  });
};

describe('what goes around a running transaction', () => {
  it.each<[string, (transaction: Transaction) => Promise<unknown>]>([
    ['a document read', () => probe().get()],
    ['a query', () => db.collection(COLLECTION).get()],
    ['a count', () => db.collection(COLLECTION).count().get()],
    ['several documents', () => db.getAll(probe())],
    ['a write', () => probe().set({ stored: true })],
    ['a batch', () => db.batch().set(probe(), { stored: true }).commit()],
    ['a second transaction', () => db.runTransaction(() => Promise.resolve())]
  ])('throws for %s', async (_name, around) => {
    await expect(
      db.runTransaction(async (transaction) => {
        await transaction.get(probe());
        await around(transaction);
      })
    ).rejects.toThrow('inside a transaction');
    expect(takeRefused()).toEqual([
      expect.stringContaining('inside a transaction')
    ]);
    expect((await probe().get()).exists).toBe(false);
  });

  it('lets a test act for somebody else on purpose', async () => {
    await db.runTransaction(async (transaction) => {
      await transaction.get(probe());
      await asSomeoneElse(() => db.collection(COLLECTION).get());
    });
  });
});

describe('what the API writes outside any transaction', () => {
  it('is nobody’s business when a test writes', async () => {
    await probe().set({ stored: true });
    await probe().update({ stored: false });
    await probe().delete();
  });

  it('throws', async () => {
    await expect(createWithout()).rejects.toThrow('outside any transaction');
    expect(takeRefused()).toEqual([
      expect.stringContaining('outside any transaction')
    ]);
  });
});

// 本體把錯都接住了，自己不會失敗；只有每個測試跑完後的檢查，能讓它照 it.fails 說的失敗。
describe('an error the API catches and goes on from', () => {
  it.fails.each<[string, () => Promise<unknown>]>([
    ['a read', () => db.runTransaction(() => probe().get())],
    [
      'a second transaction',
      () => db.runTransaction(() => db.runTransaction(() => probe().get()))
    ],
    ['a write outside any transaction', createWithout]
  ])('fails the test all the same: %s', async (_name, call) => {
    try {
      await call();
    } catch {
      // Logged, or answered with something else.
    }
  });
});
