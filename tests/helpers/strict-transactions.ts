import { AsyncLocalStorage } from 'node:async_hooks';

import {
  CollectionReference,
  DocumentReference,
  Firestore,
  Query,
  WriteBatch
} from 'firebase-admin/firestore';

/**
 * Loaded before every emulator test. Two things throw here that nothing in a
 * result shows:
 *
 * - While the body of a Firestore transaction runs, a read or a write that goes
 *   around that transaction, or a second transaction. Such a read is not
 *   checked again at the commit, so two people could both be told they have the
 *   same slot, and such a write stays when the rest is rolled back. Tests that
 *   send several requests at once rarely notice: the emulator usually runs the
 *   loser again, and by then it reads the winner.
 * - A write the API makes outside any transaction, unless it is one of the
 *   single documents below. A second write on its own is one a crash can lose
 *   while the first one stays.
 */
const body = new AsyncLocalStorage<true>();
/** Inside a direct write that was already allowed: the SDK commits a batch. */
const allowed = new AsyncLocalStorage<true>();

/** Single documents that nothing else has to agree with: file → collection. */
const ON_ITS_OWN: ReadonlySet<string> = new Set([
  'auth/calendar-pilot-session.ts calendar_pilot_sessions',
  'patients/patient-directory.ts return_sessions',
  'firestore/denied-access-audit.repository.ts authorization_denial_events',
  'firestore/business-delivery-retention.repository.ts bd_retention_log/patient_search'
]);

/** The API source file that makes this call, unless a test makes it. */
function apiCaller(): string | undefined {
  // A test may write from inside a call it made: the nearest file counts.
  const usual = Error.stackTraceLimit;
  Error.stackTraceLimit = 50;
  const { stack = '' } = new Error();
  Error.stackTraceLimit = usual;
  const caller = stack
    .split('\n')
    .slice(1)
    .find(
      (frame) =>
        /\/(?:apps|tests|packages|scripts)\//.test(frame) &&
        !/node_modules|strict-transactions/.test(frame)
    );
  const file = /\/apps\/api\/src\/([^:?)]+\.ts)/.exec(caller ?? '')?.[1];
  return file?.endsWith('.test.ts') === true ? undefined : file;
}

type Method = (this: unknown, ...args: unknown[]) => unknown;

function wrap(
  prototype: object,
  name: string,
  around: (original: Method) => Method
): void {
  const original = Reflect.get(prototype, name) as Method | undefined;
  if (typeof original !== 'function')
    throw new Error(`firebase-admin has no ${name} to watch any more.`);
  Object.defineProperty(prototype, name, {
    configurable: true,
    writable: true,
    value: around(original)
  });
}

// `count()` returns a class the package does not export for modules.
const counted = new Firestore({ projectId: 'demo-strict' })
  .collection('any')
  .count();

const READS: ReadonlyArray<readonly [object, string[]]> = [
  [DocumentReference.prototype, ['get']],
  [Query.prototype, ['get', 'stream']],
  [Object.getPrototypeOf(counted) as object, ['get']],
  [CollectionReference.prototype, ['listDocuments']],
  [Firestore.prototype, ['getAll']]
];
const WRITES: ReadonlyArray<readonly [object, string[]]> = [
  [DocumentReference.prototype, ['create', 'set', 'update', 'delete']],
  [CollectionReference.prototype, ['add']],
  [WriteBatch.prototype, ['commit']],
  [Firestore.prototype, ['recursiveDelete', 'bulkWriter']]
];

for (const [methods, writes] of [
  [READS, false],
  [WRITES, true]
] as const)
  for (const [prototype, names] of methods)
    for (const name of names)
      wrap(
        prototype,
        name,
        (original) =>
          function (...args) {
            const call = `${prototype.constructor.name}.${name}()`;
            if (body.getStore() === true)
              throw new Error(
                `${call} inside a transaction does not go through it.`
              );
            const caller =
              writes && allowed.getStore() !== true ? apiCaller() : undefined;
            if (caller !== undefined) {
              const collection = !(this instanceof DocumentReference)
                ? 'any'
                : this.id.startsWith('patient_search_')
                  ? `${this.parent.id}/patient_search`
                  : this.parent.id;
              if (!ON_ITS_OWN.has(`${caller} ${collection}`))
                throw new Error(
                  `${call} on ${collection} in ${caller} is outside any transaction.`
                );
            }
            return writes
              ? allowed.run(true, () => original.apply(this, args))
              : original.apply(this, args);
          }
      );

wrap(
  Firestore.prototype,
  'runTransaction',
  (original) =>
    function (work, ...rest) {
      if (body.getStore() === true)
        throw new Error(
          'Firestore.runTransaction() inside a transaction: pass that one on.'
        );
      return original.call(
        this,
        (...args: unknown[]) =>
          body.run(true, () =>
            (work as (...input: unknown[]) => unknown)(...args)
          ),
        ...rest
      );
    }
);

/** Another person's request, sent on purpose while a transaction body runs. */
export const asSomeoneElse = <T>(request: () => T): T => body.exit(request);
