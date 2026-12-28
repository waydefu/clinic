import { createHash } from 'node:crypto';

import type {
  DocumentSnapshot,
  Firestore,
  Query,
  QuerySnapshot,
  Transaction
} from 'firebase-admin/firestore';
import {
  CalendarPilotCandidateRecordSchema,
  CalendarPilotLeaseConfigurationRecordSchema,
  CalendarPilotRuntimeJobRecordSchema,
  OpaqueIdentifierSchema,
  parseCalendarPilotRecord
} from '@beauessence/contracts';

import { CALENDAR_PILOT_COLLECTIONS } from '../collections.js';
import {
  assertCalendarPilotWorkerLease,
  type CalendarPilotWorkerLease
} from './calendar-pilot-worker-lease.js';

function unchanged(before: DocumentSnapshot, after: DocumentSnapshot): boolean {
  if (before.ref.path !== after.ref.path || before.exists !== after.exists)
    return false;
  if (!before.exists) return true;
  return (
    before.updateTime !== undefined &&
    after.updateTime !== undefined &&
    before.updateTime.isEqual(after.updateTime)
  );
}

/**
 * The mirrors of one event, first the one with what a sync read last. A new
 * pseudonym key gives an event one more when it changes.
 */
export function newestFirst(
  mirrors: readonly DocumentSnapshot[]
): readonly DocumentSnapshot[] {
  const updatedAt = (mirror: DocumentSnapshot) => {
    const at: unknown = mirror.get('updatedAt');
    return typeof at === 'string' ? at : '';
  };
  return [...mirrors].sort((one, other) =>
    updatedAt(other).localeCompare(updatedAt(one))
  );
}

const OPEN_CANDIDATE_STATUSES: readonly string[] = [
  'pending',
  'conflict',
  'unmatched'
];

/** The readable cards about what these events say now, as a sync last read it. */
export async function currentCandidates(
  db: Firestore,
  mirrors: readonly DocumentSnapshot[],
  get: (query: Query) => Promise<QuerySnapshot> = (query) => query.get()
) {
  const found = await Promise.all(
    mirrors.map(async (mirror) => {
      const etag: unknown = mirror.data()?.['etag'];
      if (typeof etag !== 'string' || etag === '') return [];
      const cards = await get(
        db
          .collection(CALENDAR_PILOT_COLLECTIONS.candidates)
          .where('expectedEtag', '==', etag)
      );
      return cards.docs.flatMap((card: DocumentSnapshot) => {
        const { data } = CalendarPilotCandidateRecordSchema.safeParse(
          card.data()
        );
        return data?.mirrorId === mirror.id ? [data] : [];
      });
    })
  );
  return found.flat();
}

/** A card of an earlier source cannot be decided any more. */
export const isOpenCandidate = (
  card: { readonly status: string; readonly sourceVersion: number },
  generation: number
): boolean =>
  card.sourceVersion === generation &&
  OPEN_CANDIDATE_STATUSES.includes(card.status);

/**
 * Whether staff still have to decide about what one of these events says now.
 * Writing the clinic's version first would answer for them. A card of an
 * earlier revision or source cannot be decided any more and holds nothing back.
 */
export async function hasOpenCandidate(
  db: Firestore,
  mirrors: readonly DocumentSnapshot[],
  generation: number,
  get?: (query: Query) => Promise<QuerySnapshot>
): Promise<boolean> {
  const cards = await currentCandidates(db, mirrors, get);
  return cards.some((card) => isOpenCandidate(card, generation));
}

export interface ReconciliationDocuments {
  readonly sourceId: string;
  readonly appointment: DocumentSnapshot;
  readonly mirrors: readonly DocumentSnapshot[];
  readonly jobs?: readonly DocumentSnapshot[];
}

export async function verifyReconciliationDocuments(
  db: Firestore,
  lease: CalendarPilotWorkerLease,
  expected: ReconciliationDocuments
): Promise<boolean> {
  if (
    !expected.appointment.exists ||
    expected.appointment.ref.parent.path !==
      CALENDAR_PILOT_COLLECTIONS.appointments ||
    expected.mirrors.some(
      (mirror) => mirror.ref.parent.path !== CALENDAR_PILOT_COLLECTIONS.mirrors
    ) ||
    expected.mirrors.length > 1 ||
    (expected.jobs !== undefined &&
      (expected.jobs.length >= 100 ||
        expected.jobs.some(
          (job) => job.ref.parent.path !== CALENDAR_PILOT_COLLECTIONS.outbox
        )))
  )
    return false;
  const mirrors = db
    .collection(CALENDAR_PILOT_COLLECTIONS.mirrors)
    .where('sourceId', '==', expected.sourceId)
    .where('linkId', '==', expected.appointment.id)
    .limit(2);
  return db.runTransaction(async (transaction) => {
    const configuration = await transaction.get(
      db.collection(CALENDAR_PILOT_COLLECTIONS.configuration).doc('active')
    );
    const appointment = await transaction.get(expected.appointment.ref);
    const currentMirrors = await transaction.get(mirrors);
    const currentJobs =
      expected.jobs === undefined
        ? undefined
        : await transaction.get(
            db
              .collection(CALENDAR_PILOT_COLLECTIONS.outbox)
              .where('localRecordId', '==', expected.appointment.id)
              .limit(100)
          );
    const openCandidate = await hasOpenCandidate(
      db,
      currentMirrors.docs,
      lease.generation,
      (query) => transaction.get(query)
    );
    const record = parseCalendarPilotRecord(
      CalendarPilotLeaseConfigurationRecordSchema,
      configuration.data()
    );
    assertCalendarPilotWorkerLease(record, lease);
    return (
      !openCandidate &&
      record['activeSourceId'] === expected.sourceId &&
      unchanged(expected.appointment, appointment) &&
      currentMirrors.size === expected.mirrors.length &&
      expected.mirrors.every((mirror) =>
        currentMirrors.docs.some((current: DocumentSnapshot) =>
          unchanged(mirror, current)
        )
      ) &&
      (expected.jobs === undefined ||
        (currentJobs !== undefined &&
          currentJobs.size < 100 &&
          currentJobs.size === expected.jobs.length &&
          expected.jobs.every((job) =>
            currentJobs.docs.some((current: DocumentSnapshot) =>
              unchanged(job, current)
            )
          )))
    );
  });
}

/**
 * Keeps one failed job per link, source generation and kind, so a write that
 * fails on every scan does not add a job each time. A job already settled by a
 * later scan is opened again; any other state is another worker's or a
 * person's to finish and is left as it is.
 */
export async function markCalendarPilotReconciliationNeeded(
  db: Firestore,
  lease: CalendarPilotWorkerLease,
  sourceId: string,
  linkId: string,
  kind: 'calendar_projection_upsert' | 'calendar_projection_delete'
): Promise<string> {
  if (
    !OpaqueIdentifierSchema.safeParse(sourceId).success ||
    !OpaqueIdentifierSchema.safeParse(linkId).success
  )
    throw new Error('Invalid calendar reconciliation failure target.');
  const job = db.collection(CALENDAR_PILOT_COLLECTIONS.outbox).doc(
    createHash('sha256')
      .update([linkId, String(lease.generation), kind, 'reconcile'].join(':'))
      .digest('hex')
      .slice(0, 32)
  );
  await db.runTransaction(async (transaction: Transaction) => {
    const configuration = await transaction.get(
      db.collection(CALENDAR_PILOT_COLLECTIONS.configuration).doc('active')
    );
    const existing = await transaction.get(job);
    const record = parseCalendarPilotRecord(
      CalendarPilotLeaseConfigurationRecordSchema,
      configuration.data()
    );
    const now = assertCalendarPilotWorkerLease(record, lease);
    if (record['activeSourceId'] !== sourceId)
      throw new Error('Calendar reconciliation source changed.');
    if (existing.exists && existing.data()?.['status'] !== 'completed') return;
    transaction.set(job, {
      kind,
      localRecordId: linkId,
      generation: lease.generation,
      status: 'failed',
      lastErrorCode: 'needs_reconcile',
      createdAt: now,
      attemptCount: 0,
      leaseOwner: null,
      leaseExpiresAt: null
    });
  });
  return job.id;
}

export async function settleReconciledCalendarPilotJob(
  db: Firestore,
  lease: CalendarPilotWorkerLease,
  expected: {
    readonly sourceId: string;
    readonly appointment: DocumentSnapshot;
    readonly mirrors: readonly DocumentSnapshot[];
    readonly job: DocumentSnapshot;
  }
): Promise<boolean> {
  if (
    !expected.appointment.exists ||
    expected.appointment.ref.parent.path !==
      CALENDAR_PILOT_COLLECTIONS.appointments ||
    expected.job.ref.parent.path !== CALENDAR_PILOT_COLLECTIONS.outbox ||
    expected.mirrors.some(
      (mirror) => mirror.ref.parent.path !== CALENDAR_PILOT_COLLECTIONS.mirrors
    ) ||
    expected.mirrors.length > 1
  )
    throw new Error('Invalid calendar reconciliation snapshot.');
  const linkId = expected.appointment.id;
  const mirrors = db
    .collection(CALENDAR_PILOT_COLLECTIONS.mirrors)
    .where('sourceId', '==', expected.sourceId)
    .where('linkId', '==', linkId)
    .limit(2);
  const jobs = db
    .collection(CALENDAR_PILOT_COLLECTIONS.outbox)
    .where('localRecordId', '==', linkId)
    .limit(100);
  return db.runTransaction(async (transaction) => {
    const configuration = await transaction.get(
      db.collection(CALENDAR_PILOT_COLLECTIONS.configuration).doc('active')
    );
    const appointment = await transaction.get(expected.appointment.ref);
    const mirrorDocuments = await transaction.get(mirrors);
    const job = await transaction.get(expected.job.ref);
    const linkedJobs = await transaction.get(jobs);
    const record = parseCalendarPilotRecord(
      CalendarPilotLeaseConfigurationRecordSchema,
      configuration.data()
    );
    const now = assertCalendarPilotWorkerLease(record, lease);
    if (
      record['activeSourceId'] !== expected.sourceId ||
      !unchanged(expected.appointment, appointment) ||
      !unchanged(expected.job, job) ||
      mirrorDocuments.size !== expected.mirrors.length ||
      linkedJobs.size >= 100 ||
      linkedJobs.docs.some((document: DocumentSnapshot) => {
        const linked = CalendarPilotRuntimeJobRecordSchema.safeParse(
          document.data()
        );
        return (
          !linked.success ||
          linked.data.status === 'pending' ||
          linked.data.status === 'processing' ||
          (linked.data.leaseOwner !== undefined &&
            linked.data.leaseOwner !== null)
        );
      }) ||
      expected.mirrors.some(
        (mirror) =>
          !mirrorDocuments.docs.some((current) => unchanged(mirror, current))
      )
    )
      return false;
    const data = job.data();
    const parsed = CalendarPilotRuntimeJobRecordSchema.safeParse(data);
    if (
      !parsed.success ||
      parsed.data.status !== 'failed' ||
      (parsed.data.leaseOwner !== undefined &&
        parsed.data.leaseOwner !== null) ||
      parsed.data.localRecordId !== linkId ||
      parsed.data.generation !== lease.generation ||
      (parsed.data.mirrorId !== undefined &&
        !expected.mirrors.some(
          (mirror) => mirror.id === parsed.data.mirrorId
        )) ||
      data?.['lastErrorCode'] !== 'needs_reconcile' ||
      ![
        'calendar_projection_upsert',
        'calendar_projection_delete',
        'calendar_projection_restore'
      ].includes(parsed.data.kind)
    )
      return false;
    transaction.update(job.ref, {
      status: 'completed',
      completedAt: now,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastErrorCode: null
    });
    return true;
  });
}
