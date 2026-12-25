import { randomUUID } from 'node:crypto';

import {
  CalendarPilotConfigurationRecordSchema,
  CalendarPilotEnabledRecordSchema,
  CalendarPilotSourceSummaryRecordSchema,
  CalendarSourceCommandResponseSchema,
  CalendarSourcePreflightResponseSchema,
  hasCalendarPilotWorkerLease
} from '@beauessence/contracts';
import type {
  CalendarSourceCommandResponse,
  CalendarSourcePreflightResponse,
  CalendarSourceSummary,
  CalendarSyncStatus
} from '@beauessence/contracts';
import type { DocumentSnapshot } from 'firebase-admin/firestore';

import type { CalendarSourceCommand } from '../../calendar/calendar-pilot.repository-port.js';
import { ConflictError } from '../../platform/errors/api-error.js';
import { CALENDAR_PILOT_COLLECTIONS } from './collections.js';
import {
  type CalendarPilotContext,
  configurationRef,
  readConfiguration
} from './pilot-context.js';
import {
  type ConfigurationRecord,
  assertActive,
  assertPilotEnabled,
  documentData,
  hash,
  parsePilotIdempotencyRecord
} from './records.js';

function sourceSummary(
  document: DocumentSnapshot,
  configuration: ConfigurationRecord
): CalendarSourceSummary {
  const data = documentData(CalendarPilotSourceSummaryRecordSchema, document);
  return {
    sourceId: document.id,
    displayName: String(data['displayName']),
    state:
      document.id === configuration.activeSourceId
        ? 'active'
        : data['state'] === 'error'
          ? 'error'
          : 'standby',
    active: document.id === configuration.activeSourceId,
    previous: document.id === configuration.previousSourceId,
    version: configuration.version,
    lastSyncedAt:
      typeof data['lastSyncedAt'] === 'string' ? data['lastSyncedAt'] : null,
    lastErrorCode:
      typeof data['lastErrorCode'] === 'string' ? data['lastErrorCode'] : null
  };
}

export async function getStatus(
  context: CalendarPilotContext,
  now: string
): Promise<CalendarSyncStatus> {
  const configuration = await readConfiguration(context);
  const [sourceDocument, pending, conflicts] = await Promise.all([
    context.db
      .collection(CALENDAR_PILOT_COLLECTIONS.sources)
      .doc(configuration.activeSourceId)
      .get(),
    context.db
      .collection(CALENDAR_PILOT_COLLECTIONS.candidates)
      .where('status', '==', 'pending')
      .where('sourceVersion', '==', configuration.version)
      .count()
      .get(),
    context.db
      .collection(CALENDAR_PILOT_COLLECTIONS.candidates)
      .where('status', '==', 'conflict')
      .where('sourceVersion', '==', configuration.version)
      .count()
      .get()
  ]);
  const expired = Date.parse(now) >= Date.parse(configuration.expiresAt);
  return {
    health: expired ? 'expired' : configuration.health,
    activeSource: sourceDocument.exists
      ? sourceSummary(sourceDocument, configuration)
      : null,
    lastSuccessfulSyncAt: configuration.lastSuccessfulSyncAt ?? null,
    nextScheduledSyncAt: expired
      ? null
      : (configuration.nextScheduledSyncAt ?? null),
    pendingCandidateCount: pending.data().count,
    conflictCount: conflicts.data().count,
    expiresAt: configuration.expiresAt
  };
}

export async function listSources(
  context: CalendarPilotContext
): Promise<readonly CalendarSourceSummary[]> {
  const [configuration, sources] = await Promise.all([
    readConfiguration(context),
    context.db
      .collection(CALENDAR_PILOT_COLLECTIONS.sources)
      .where('enabled', '==', true)
      .get()
  ]);
  return sources.docs.map((document) => sourceSummary(document, configuration));
}

export async function getSourcePreflight(
  context: CalendarPilotContext,
  preflightId: string
): Promise<CalendarSourcePreflightResponse> {
  return documentData(
    CalendarSourcePreflightResponseSchema,
    await context.db
      .collection(CALENDAR_PILOT_COLLECTIONS.preflights)
      .doc(preflightId)
      .get()
  );
}

export function requestSourcePreflight(
  context: CalendarPilotContext,
  command: CalendarSourceCommand
): Promise<CalendarSourcePreflightResponse> {
  return context.db.runTransaction(async (transaction) => {
    const configuration = documentData(
      CalendarPilotConfigurationRecordSchema,
      await transaction.get(configurationRef(context))
    );
    assertActive(configuration, command.occurredAt);
    assertPilotEnabled(configuration);
    const idempotencyRef = context.db
      .collection(CALENDAR_PILOT_COLLECTIONS.idempotency)
      .doc(hash(`${command.actorId}:${command.idempotencyKey}`).slice(0, 40));
    const replay = await transaction.get(idempotencyRef);
    const fingerprint = hash(
      JSON.stringify({
        action: 'source_preflight',
        sourceId: command.sourceId,
        expectedVersion: command.expectedVersion
      })
    );
    if (replay.exists) {
      const record = parsePilotIdempotencyRecord(
        replay.data(),
        CalendarSourcePreflightResponseSchema
      );
      if (record.fingerprint !== fingerprint) throw new ConflictError();
      return record.response;
    }
    if (configuration.version !== command.expectedVersion)
      throw new ConflictError();
    const sourceRef = context.db
      .collection(CALENDAR_PILOT_COLLECTIONS.sources)
      .doc(command.sourceId);
    const source = await transaction.get(sourceRef);
    if (
      !source.exists ||
      documentData(CalendarPilotEnabledRecordSchema, source).enabled !== true
    )
      throw new ConflictError();
    const preflightId = hash(
      `${command.actorId}:${command.idempotencyKey}:preflight`
    ).slice(0, 32);
    const completedAt = command.occurredAt;
    const response: CalendarSourcePreflightResponse = {
      preflightId,
      sourceId: command.sourceId,
      expectedVersion: command.expectedVersion,
      status: 'queued',
      readable: false,
      writable: false,
      scannedEvents: 0,
      validEvents: 0,
      invalidEvents: 0,
      completedAt,
      expiresAt: new Date(Date.parse(completedAt) + 15 * 60_000).toISOString()
    };
    transaction.set(
      context.db
        .collection(CALENDAR_PILOT_COLLECTIONS.preflights)
        .doc(preflightId),
      response
    );
    transaction.set(
      context.db.collection(CALENDAR_PILOT_COLLECTIONS.outbox).doc(preflightId),
      {
        kind: 'calendar_source_preflight',
        sourceId: command.sourceId,
        status: 'pending',
        createdAt: command.occurredAt,
        attemptCount: 0
      }
    );
    transaction.create(
      context.db
        .collection(CALENDAR_PILOT_COLLECTIONS.audits)
        .doc(randomUUID()),
      {
        action: 'calendar_source_preflight_requested',
        actorId: command.actorId,
        sourceId: command.sourceId,
        occurredAt: command.occurredAt
      }
    );
    transaction.create(idempotencyRef, { fingerprint, response });
    return response;
  });
}

export function switchSource(
  context: CalendarPilotContext,
  command: Omit<CalendarSourceCommand, 'sourceId'> & {
    readonly sourceId?: string;
    readonly preflightId: string;
  },
  requestedSourceId: string | undefined
): Promise<CalendarSourceCommandResponse> {
  return context.db.runTransaction(async (transaction) => {
    const configuration = documentData(
      CalendarPilotConfigurationRecordSchema,
      await transaction.get(configurationRef(context))
    );
    assertActive(configuration, command.occurredAt);
    assertPilotEnabled(configuration);
    const idempotencyRef = context.db
      .collection(CALENDAR_PILOT_COLLECTIONS.idempotency)
      .doc(hash(`${command.actorId}:${command.idempotencyKey}`).slice(0, 40));
    const replay = await transaction.get(idempotencyRef);
    const fingerprint = hash(
      JSON.stringify({
        action:
          requestedSourceId === undefined
            ? 'source_rollback'
            : 'source_activate',
        requestedSourceId: requestedSourceId ?? null,
        expectedVersion: command.expectedVersion,
        preflightId: command.preflightId
      })
    );
    if (replay.exists) {
      const record = parsePilotIdempotencyRecord(
        replay.data(),
        CalendarSourceCommandResponseSchema
      );
      if (record.fingerprint !== fingerprint) throw new ConflictError();
      return record.response;
    }
    if (configuration.version !== command.expectedVersion)
      throw new ConflictError();
    if (hasCalendarPilotWorkerLease(configuration)) throw new ConflictError();
    const sourceId = requestedSourceId ?? configuration.previousSourceId;
    if (sourceId === undefined || sourceId === null) throw new ConflictError();
    const [source, preflight] = await Promise.all([
      transaction.get(
        context.db.collection(CALENDAR_PILOT_COLLECTIONS.sources).doc(sourceId)
      ),
      transaction.get(
        context.db
          .collection(CALENDAR_PILOT_COLLECTIONS.preflights)
          .doc(command.preflightId)
      )
    ]);
    const preflightData = documentData(
      CalendarSourcePreflightResponseSchema,
      preflight
    );
    if (
      !source.exists ||
      documentData(CalendarPilotEnabledRecordSchema, source).enabled !== true ||
      preflightData.sourceId !== sourceId ||
      preflightData.expectedVersion !== command.expectedVersion ||
      preflightData.status !== 'passed' ||
      !preflightData.readable ||
      !preflightData.writable ||
      Date.parse(command.occurredAt) >= Date.parse(preflightData.expiresAt)
    )
      throw new ConflictError();
    const next: ConfigurationRecord = {
      ...configuration,
      activeSourceId: sourceId,
      previousSourceId: configuration.activeSourceId,
      version: configuration.version + 1,
      health: 'syncing',
      lastSuccessfulSyncAt: null
    };
    const previousSource = await transaction.get(
      context.db
        .collection(CALENDAR_PILOT_COLLECTIONS.sources)
        .doc(configuration.activeSourceId)
    );
    transaction.set(configurationRef(context), next);
    const outboxId = hash(
      `${command.actorId}:${command.idempotencyKey}:activate`
    ).slice(0, 32);
    transaction.set(
      context.db.collection(CALENDAR_PILOT_COLLECTIONS.outbox).doc(outboxId),
      {
        kind: 'calendar_source_activated',
        sourceId,
        previousSourceId: configuration.activeSourceId,
        generation: next.version,
        status: 'pending',
        createdAt: command.occurredAt,
        attemptCount: 0
      }
    );
    transaction.create(
      context.db
        .collection(CALENDAR_PILOT_COLLECTIONS.audits)
        .doc(randomUUID()),
      {
        action: 'calendar_source_activated',
        actorId: command.actorId,
        sourceId,
        previousSourceId: configuration.activeSourceId,
        generation: next.version,
        occurredAt: command.occurredAt
      }
    );
    const response = {
      activeSource: sourceSummary(source, next),
      previousSource: previousSource.exists
        ? sourceSummary(previousSource, next)
        : null,
      version: next.version
    };
    transaction.create(idempotencyRef, { fingerprint, response });
    return response;
  });
}
