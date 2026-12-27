import { createHash } from 'node:crypto';

import {
  assertUtcTimestamp,
  parseAppointmentSnapshot,
  DomainError,
  renderBusinessExportCsvFile,
  resolveApprovedBusinessDeliveryPolicy,
  taipeiDateRange,
  toBusinessExportRow,
  type ApprovedBusinessDeliveryPolicy
} from '@beauessence/domain';
import {
  BusinessExportChunkRecordSchema,
  IdempotencyKeySchema,
  LocalDateSchema,
  type BusinessExportJob
} from '@beauessence/contracts';
import { z } from 'zod';
import {
  Timestamp,
  type Firestore,
  type Transaction
} from 'firebase-admin/firestore';

import { ConflictError } from '../platform/errors/api-error.js';
import {
  businessExportChunkCount,
  splitBusinessExportChunks
} from './business-export-chunks.js';
import { COLLECTIONS } from './booking/collections.js';
import { parseStoredRecord } from './stored-record.js';
import { PATIENT_COLLECTIONS } from '../patients/patient-directory.js';

export const EXPORT_COLLECTIONS = {
  jobs: 'bd_export_jobs',
  chunks: 'bd_export_chunks',
  log: 'bd_export_log'
} as const;

import {
  stepUpRecordFields,
  type PassedSensitiveCheck,
  type StepUpReceipt
} from '../auth/step-up/sensitive-operation-gate.js';
const MAX_CHUNKS = 20;
// The range is read inside one transaction, so the read itself must be bounded.
const MAX_EXPORT_APPOINTMENTS = 5000;
const HOUR_MS = 3_600_000;

// Decode only the existing version-one writer's fields; unknown historical
// fields are not used and do not change admission. Never allocate chunks or
// spend a download from unvalidated persisted metadata.
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const storedExportJobSchema = z.object({
  schemaVersion: z.literal(1),
  exportId: z.string().regex(/^exp_[a-f0-9]{40}$/),
  format: z.literal('csv'),
  from: LocalDateSchema,
  to: LocalDateSchema,
  rowCount: z.number().int().min(0).max(MAX_EXPORT_APPOINTMENTS),
  byteLength: z.number().int().min(0),
  sha256: sha256Schema,
  chunkCount: z.number().int().min(1).max(MAX_CHUNKS),
  createdAt: z.string(),
  createdByRef: sha256Schema,
  downloadExpiresAt: z.string(),
  maxDownloads: z.number().int().min(1),
  downloadCount: z.number().int().min(0),
  purgeAt: z.instanceof(Timestamp),
  revokedAt: z.string().nullable(),
  idempotencyKey: IdempotencyKeySchema,
  requestHash: sha256Schema,
  revokeIdempotencyKey: IdempotencyKeySchema.optional(),
  policyVersion: z.string()
});
type StoredExportJob = z.infer<typeof storedExportJobSchema>;

export function decodeStoredExportJob(
  data: unknown,
  documentId: string
): StoredExportJob {
  const parsed = storedExportJobSchema.safeParse(data);
  if (!parsed.success) throw new ConflictError();
  const job = parsed.data;
  if (job.exportId !== documentId) throw new ConflictError();

  // The recorded policy, not today's configuration, defines this export.
  const policy = resolveApprovedBusinessDeliveryPolicy(
    job.policyVersion,
    'internal_synthetic'
  ).export;
  taipeiDateRange({ from: job.from, to: job.to, maxDays: policy.maxRangeDays });
  assertUtcTimestamp(job.createdAt, 'createdAt');
  assertUtcTimestamp(job.downloadExpiresAt, 'downloadExpiresAt');
  if (job.revokedAt !== null) assertUtcTimestamp(job.revokedAt, 'revokedAt');
  const createdAt = Date.parse(job.createdAt);
  if (
    job.maxDownloads !== policy.maxDownloads ||
    job.downloadCount > job.maxDownloads ||
    Date.parse(job.downloadExpiresAt) !==
      createdAt + policy.downloadWindowHours * HOUR_MS ||
    job.purgeAt.toMillis() !==
      createdAt + policy.fileRetentionDays * 24 * HOUR_MS
  )
    throw new ConflictError();
  return job;
}

export interface CreateExportCommand {
  /** Confirmed again as the first read of the transaction. */
  readonly check: PassedSensitiveCheck;
  readonly idempotencyKey: string;
  readonly from: string;
  readonly to: string;
  readonly startAt: string;
  readonly endAt: string;
  /** sha256 of the server-verified staff UID. */
  readonly actorRef: string;
  readonly now: string;
  readonly policy: ApprovedBusinessDeliveryPolicy;
}

export interface ExportDownload {
  readonly job: BusinessExportJob;
  readonly content: string;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function exportIdFor(idempotencyKey: string): string {
  return `exp_${sha256(`bd-export:${idempotencyKey}`).slice(0, 40)}`;
}

function chunkIds(exportId: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${exportId}_${index}`);
}

function stringField(
  data: Record<string, unknown> | undefined,
  key: string
): string | undefined {
  const value = data?.[key];
  return typeof value === 'string' ? value : undefined;
}

export function exportStatus(
  job: StoredExportJob,
  now: string,
  chunksVerifiedAbsent = false
): BusinessExportJob['status'] {
  if (job.revokedAt !== null) return 'revoked';
  assertUtcTimestamp(now, 'now');
  const nowMs = Date.parse(now);
  if (nowMs >= job.purgeAt.toMillis())
    return chunksVerifiedAbsent ? 'purged' : 'purge_pending';
  assertUtcTimestamp(job.downloadExpiresAt, 'downloadExpiresAt');
  if (nowMs >= Date.parse(job.downloadExpiresAt)) return 'expired';
  if (job.downloadCount >= job.maxDownloads) return 'exhausted';
  return 'ready';
}

function view(
  job: StoredExportJob,
  now: string,
  replayed?: boolean,
  chunksVerifiedAbsent = false
): BusinessExportJob {
  return {
    exportId: job.exportId,
    status: exportStatus(job, now, chunksVerifiedAbsent),
    format: job.format,
    from: job.from,
    to: job.to,
    rowCount: job.rowCount,
    byteLength: job.byteLength,
    sha256: job.sha256,
    createdAt: job.createdAt,
    downloadExpiresAt: job.downloadExpiresAt,
    downloadsRemaining: Math.max(0, job.maxDownloads - job.downloadCount),
    purgeAt: job.purgeAt.toDate().toISOString(),
    ...(replayed === undefined ? {} : { replayed })
  };
}

/** Where a page of the export list stopped: the last export on it. */
export interface BusinessExportPosition {
  readonly createdAt: string;
  readonly exportId: string;
}

export interface BusinessExportPage {
  readonly jobs: readonly BusinessExportJob[];
  /** Present only when earlier exports follow this page. */
  readonly next?: BusinessExportPosition;
}

/**
 * CP-04 export store (OWNER-BATCH-2026-09-29B item 2). The file is generated
 * and stored in one transaction, so a failed export leaves nothing behind.
 * Chunks carry `purgeAt` for the Firestore TTL policy and are also refused
 * after it, because TTL deletion is not instantaneous. The log holds no
 * patient value, only who did what to which export and when.
 */
export class FirestoreBusinessExportRepository {
  public constructor(private readonly db: Firestore) {}

  public async create(
    command: CreateExportCommand
  ): Promise<BusinessExportJob> {
    const exportId = exportIdFor(command.idempotencyKey);
    const requestHash = sha256(
      JSON.stringify(['csv', command.from, command.to])
    );
    const jobRef = this.db.collection(EXPORT_COLLECTIONS.jobs).doc(exportId);
    const appointmentsQuery = this.db
      .collection(COLLECTIONS.appointments)
      .where('startsAt', '>=', command.startAt)
      .where('startsAt', '<', command.endAt)
      .orderBy('startsAt')
      .limit(MAX_EXPORT_APPOINTMENTS + 1);

    return this.db.runTransaction(async (transaction) => {
      const confirmed = await command.check.confirm(transaction);
      const existing = await transaction.get(jobRef);
      if (existing.exists) {
        const stored = decodeStoredExportJob(existing.data(), existing.id);
        if (stored.requestHash !== requestHash) throw new ConflictError();
        return this.verifiedView(stored, command.now, true, transaction);
      }

      const appointments = await transaction.get(appointmentsQuery);
      if (appointments.docs.length > MAX_EXPORT_APPOINTMENTS)
        throw new DomainError(
          'INVALID_VALUE',
          'the export is too large; choose a shorter date range.'
        );
      const unflaggedAppointments = appointments.docs.filter(
        (document) => document.data()['patientArchived'] !== true
      );
      const patientIds = [
        ...new Set(
          unflaggedAppointments
            .map((document) => stringField(document.data(), 'patientId'))
            .filter((id): id is string => id !== undefined && id !== '')
        )
      ];
      const patients =
        patientIds.length === 0
          ? []
          : await transaction.getAll(
              ...patientIds.map((id) =>
                this.db.collection(PATIENT_COLLECTIONS.patients).doc(id)
              )
            );
      const patientById = new Map(
        patients.map((snapshot) => [snapshot.id, snapshot.data()])
      );

      // The appointment flag is set with the archive, but the patient record is
      // the source of truth: an archived or retired patient is never exported,
      // whatever the appointment says.
      const exportableAppointments = unflaggedAppointments.filter(
        (document) => {
          const archivedAt: unknown = patientById.get(
            stringField(document.data(), 'patientId') ?? ''
          )?.['archivedAt'];
          return archivedAt === undefined || archivedAt === null;
        }
      );

      // An appointment that would be exported but does not decode refuses the
      // whole export; one that is excluded anyway does not block it.
      for (const document of exportableAppointments)
        parseAppointmentSnapshot(document.id, document.data());

      const rows = exportableAppointments.map((document) => {
        const data = document.data();
        const patient = patientById.get(stringField(data, 'patientId') ?? '');
        const name = stringField(patient, 'name');
        const phoneDigits = stringField(patient, 'phoneDigits');
        const birthMonthDay = stringField(patient, 'birthMonthDay');
        const nationality = stringField(data, 'intakeNationality');
        const startsAt = stringField(data, 'startsAt');
        const bookingKind = stringField(data, 'bookingKind');
        const itemId = stringField(data, 'itemId');
        const rawItemIds: unknown = data['itemIds'];
        const itemIds = Array.isArray(rawItemIds)
          ? rawItemIds.filter((v): v is string => typeof v === 'string')
          : [];
        const status = stringField(data, 'status');
        const patientNote = stringField(data, 'patientNote');
        const rawNoteTags: unknown = data['noteTags'];
        const noteTags = Array.isArray(rawNoteTags)
          ? rawNoteTags.filter((v): v is string => typeof v === 'string')
          : [];
        const noteText = stringField(data, 'noteText');
        return toBusinessExportRow({
          ...(name === undefined ? {} : { name }),
          ...(phoneDigits === undefined ? {} : { phoneDigits }),
          ...(birthMonthDay === undefined ? {} : { birthMonthDay }),
          ...(nationality === undefined ? {} : { nationality }),
          ...(startsAt === undefined ? {} : { startsAt }),
          ...(bookingKind === undefined ? {} : { bookingKind }),
          ...(itemId === undefined ? {} : { itemId }),
          ...(itemIds.length > 1 ? { itemIds } : {}),
          ...(status === undefined ? {} : { status }),
          ...(patientNote === undefined ? {} : { patientNote }),
          ...(noteTags.length > 0 ? { noteTags } : {}),
          ...(noteText === undefined ? {} : { noteText })
        });
      });

      const csv = renderBusinessExportCsvFile({ rows });
      const chunkCount = businessExportChunkCount(csv);
      if (chunkCount > MAX_CHUNKS) {
        throw new DomainError(
          'INVALID_VALUE',
          'the export is too large; choose a shorter date range.'
        );
      }
      const chunks = splitBusinessExportChunks(csv);

      const nowMs = Date.parse(command.now);
      const purgeAt = Timestamp.fromMillis(
        nowMs + command.policy.export.fileRetentionDays * 24 * HOUR_MS
      );
      const job: StoredExportJob = {
        schemaVersion: 1,
        exportId,
        format: 'csv',
        from: command.from,
        to: command.to,
        rowCount: rows.length,
        byteLength: Buffer.byteLength(csv, 'utf8'),
        sha256: sha256(csv),
        chunkCount,
        createdAt: command.now,
        createdByRef: command.actorRef,
        downloadExpiresAt: new Date(
          nowMs + command.policy.export.downloadWindowHours * HOUR_MS
        ).toISOString(),
        maxDownloads: command.policy.export.maxDownloads,
        downloadCount: 0,
        purgeAt,
        revokedAt: null,
        idempotencyKey: command.idempotencyKey,
        requestHash,
        policyVersion: command.policy.version
      };

      transaction.create(jobRef, job);
      chunkIds(exportId, chunkCount).forEach((chunkId, index) => {
        transaction.create(
          this.db.collection(EXPORT_COLLECTIONS.chunks).doc(chunkId),
          {
            exportId,
            index,
            content: chunks[index],
            purgeAt
          }
        );
      });
      this.appendLog(
        transaction,
        exportId,
        'created',
        command.actorRef,
        command.now,
        confirmed
      );
      return view(job, command.now, false);
    });
  }

  /** One page of exports, newest first; `after` is the last one already listed. */
  public async list(
    now: string,
    limit: number,
    after?: BusinessExportPosition
  ): Promise<BusinessExportPage> {
    const newestFirst =
      after === undefined
        ? this.db
            .collection(EXPORT_COLLECTIONS.jobs)
            .orderBy('createdAt', 'desc')
        : this.db
            .collection(EXPORT_COLLECTIONS.jobs)
            .where('createdAt', '<=', after.createdAt)
            .orderBy('createdAt', 'desc')
            .orderBy('__name__', 'desc')
            .startAfter(after.createdAt, after.exportId);
    // One more than the page tells whether earlier exports follow.
    const snapshot = await newestFirst.limit(limit + 1).get();
    const jobs = await Promise.all(
      snapshot.docs
        .slice(0, limit)
        .map((document) =>
          this.verifiedView(
            decodeStoredExportJob(document.data(), document.id),
            now
          )
        )
    );
    const last = jobs.at(-1);
    return {
      jobs,
      ...(last === undefined || snapshot.docs.length <= limit
        ? {}
        : { next: { createdAt: last.createdAt, exportId: last.exportId } })
    };
  }

  public async get(
    exportId: string,
    now: string
  ): Promise<BusinessExportJob | undefined> {
    const snapshot = await this.db
      .collection(EXPORT_COLLECTIONS.jobs)
      .doc(exportId)
      .get();
    return snapshot.exists
      ? this.verifiedView(
          decodeStoredExportJob(snapshot.data(), snapshot.id),
          now
        )
      : undefined;
  }

  /**
   * Reads every chunk and spends one download in the same transaction, so a
   * failed read never consumes an attempt and two parallel downloads cannot
   * both take the last one. The assembled file must match the stored hash.
   */
  public async download(
    exportId: string,
    actorRef: string,
    now: string,
    check: PassedSensitiveCheck
  ): Promise<ExportDownload | undefined> {
    const jobRef = this.db.collection(EXPORT_COLLECTIONS.jobs).doc(exportId);
    return this.db.runTransaction(async (transaction) => {
      const confirmed = await check.confirm(transaction);
      const snapshot = await transaction.get(jobRef);
      if (!snapshot.exists) return undefined;
      const job = decodeStoredExportJob(snapshot.data(), snapshot.id);
      if (exportStatus(job, now) !== 'ready') throw new ConflictError();
      const ids = chunkIds(exportId, job.chunkCount);
      const chunks = await transaction.getAll(
        ...ids.map((id) =>
          this.db.collection(EXPORT_COLLECTIONS.chunks).doc(id)
        )
      );
      if (chunks.length !== ids.length || chunks.some((chunk) => !chunk.exists))
        throw new ConflictError();
      const content = chunks
        .map((chunk, index) => {
          const data = parseStoredRecord(
            BusinessExportChunkRecordSchema,
            chunk.data()
          );
          if (
            chunk.id !== ids[index] ||
            data.exportId !== job.exportId ||
            data.index !== index
          )
            throw new ConflictError();
          return data.content;
        })
        .join('');
      if (
        Buffer.byteLength(content, 'utf8') !== job.byteLength ||
        sha256(content) !== job.sha256
      ) {
        throw new Error('Export content does not match its recorded hash.');
      }
      const next = { ...job, downloadCount: job.downloadCount + 1 };
      transaction.update(jobRef, { downloadCount: next.downloadCount });
      this.appendLog(
        transaction,
        exportId,
        'downloaded',
        actorRef,
        now,
        confirmed
      );
      return { job: view(next, now), content };
    });
  }

  /** Stops further downloads and deletes the stored file immediately. */
  public async revoke(
    exportId: string,
    idempotencyKey: string,
    actorRef: string,
    now: string
  ): Promise<BusinessExportJob | undefined> {
    const jobRef = this.db.collection(EXPORT_COLLECTIONS.jobs).doc(exportId);
    return this.db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(jobRef);
      if (!snapshot.exists) return undefined;
      const job = decodeStoredExportJob(snapshot.data(), snapshot.id);
      if (job.revokedAt !== null) {
        if (job.revokeIdempotencyKey !== idempotencyKey)
          throw new ConflictError();
        return view(job, now, true);
      }
      const next: StoredExportJob = {
        ...job,
        revokedAt: now,
        revokeIdempotencyKey: idempotencyKey
      };
      transaction.update(jobRef, {
        revokedAt: now,
        revokeIdempotencyKey: idempotencyKey
      });
      for (const chunkId of chunkIds(exportId, job.chunkCount)) {
        transaction.delete(
          this.db.collection(EXPORT_COLLECTIONS.chunks).doc(chunkId)
        );
      }
      this.appendLog(transaction, exportId, 'revoked', actorRef, now);
      return view(next, now, false);
    });
  }

  /** Elapsed time is not evidence of TTL completion. Check only document
   * existence in the live chunk collection, never load the expired CSV.
   * This does not prove deletion from backups or establish who deleted it.
   */
  private async verifiedView(
    job: StoredExportJob,
    now: string,
    replayed?: boolean,
    transaction?: Transaction
  ): Promise<BusinessExportJob> {
    if (exportStatus(job, now) !== 'purge_pending')
      return view(job, now, replayed);
    // A damaged exportId field must not hide a surviving chunk at a
    // deterministic writer path. Read only one metadata field, not content.
    const collection = this.db.collection(EXPORT_COLLECTIONS.chunks);
    const refs = chunkIds(job.exportId, job.chunkCount).map((id) =>
      collection.doc(id)
    );
    const options = { fieldMask: ['exportId'] };
    const expected =
      transaction === undefined
        ? await this.db.getAll(...refs, options)
        : await transaction.getAll(...refs, options);
    if (expected.length !== refs.length) throw new ConflictError();
    if (expected.some((chunk) => chunk.exists)) return view(job, now, replayed);

    // Also reject linked extras beyond the recorded deterministic paths.
    const query = collection
      .where('exportId', '==', job.exportId)
      .limit(1)
      .select();
    const snapshot =
      transaction === undefined
        ? await query.get()
        : await transaction.get(query);
    return view(job, now, replayed, snapshot.empty);
  }

  private appendLog(
    transaction: Transaction,
    exportId: string,
    action: 'created' | 'downloaded' | 'revoked',
    actorRef: string,
    at: string,
    receipt?: StepUpReceipt
  ): void {
    transaction.create(this.db.collection(EXPORT_COLLECTIONS.log).doc(), {
      schemaVersion: 1,
      exportId,
      action,
      actorRef,
      at,
      ...stepUpRecordFields(receipt)
    });
  }
}
