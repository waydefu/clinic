import { createHash } from 'node:crypto';

import type { z } from 'zod';
import {
  CalendarPilotCandidateRecordSchema,
  CalendarPilotConfigurationRecordSchema,
  CalendarPilotIdempotencyRecordSchema,
  parseCalendarPilotRecord
} from '@beauessence/contracts';
import { SLOT_DURATION_MINUTES } from '@beauessence/domain';
import type { DocumentSnapshot, Transaction } from 'firebase-admin/firestore';

import {
  ConflictError,
  ServiceUnavailableError
} from '../../platform/errors/api-error.js';
import { CALENDAR_PILOT_COLLECTIONS } from './collections.js';
import type { CalendarPilotContext } from './pilot-context.js';

export type ConfigurationRecord = z.infer<
  typeof CalendarPilotConfigurationRecordSchema
>;

export type CandidateRecord = z.infer<
  typeof CalendarPilotCandidateRecordSchema
>;

interface IdempotencyRecord<T> {
  readonly fingerprint: string;
  readonly response: T;
}

export function parsePilotIdempotencyRecord<T>(
  data: unknown,
  responseSchema: z.ZodType<T>
): IdempotencyRecord<T> {
  if (data === null || typeof data !== 'object' || Array.isArray(data))
    throw new ConflictError();
  const record = data as {
    readonly fingerprint?: unknown;
    readonly response?: unknown;
  };
  if (
    typeof record.fingerprint !== 'string' ||
    record.fingerprint.length === 0 ||
    !('response' in record) ||
    record.response === undefined
  )
    throw new ConflictError();
  parseCalendarPilotRecord(CalendarPilotIdempotencyRecordSchema, data);
  return {
    fingerprint: record.fingerprint,
    response: parseCalendarPilotRecord(responseSchema, record.response)
  };
}

export function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function documentData<T>(
  schema: z.ZodType<T>,
  doc: DocumentSnapshot
): T {
  if (!doc.exists) throw new ConflictError();
  return parseCalendarPilotRecord(schema, doc.data());
}

/**
 * Why a card that was closed meanwhile is refused. Staff may still see it, and
 * no other card replaces the one of an event that is gone.
 */
export async function closedCandidateError(
  context: CalendarPilotContext,
  transaction: Transaction,
  candidate: CandidateRecord
): Promise<ConflictError> {
  if (candidate.status !== 'superseded') return new ConflictError();
  const mirror = await transaction.get(
    context.db
      .collection(CALENDAR_PILOT_COLLECTIONS.mirrors)
      .doc(candidate.mirrorId)
  );
  return mirror.data()?.['externalStatus'] === 'cancelled'
    ? new ConflictError(
        undefined,
        'CALENDAR_TAKEOVER_NOT_AVAILABLE',
        '這一格在 Google 日曆上已經刪掉了。'
      )
    : new ConflictError();
}

export function assertActive(
  configuration: ConfigurationRecord,
  now: string
): void {
  if (Date.parse(now) >= Date.parse(configuration.expiresAt))
    throw new ServiceUnavailableError();
}

export function assertPilotEnabled(configuration: ConfigurationRecord): void {
  if (!configuration.inboundEnabled || !configuration.outboundEnabled)
    throw new ServiceUnavailableError();
}

/** Every bookable slot has the same length. */
export function slotEndsAt(startsAt: string): string {
  return new Date(
    Date.parse(startsAt) + SLOT_DURATION_MINUTES * 60_000
  ).toISOString();
}
