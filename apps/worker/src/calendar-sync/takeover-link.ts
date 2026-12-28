import {
  CalendarTakeoverClaimRecordSchema,
  CalendarTakeoverLinkRecordSchema
} from '@beauessence/contracts';
import { takeoverClaimId } from '@beauessence/domain/calendar-takeover.node';
import type {
  DocumentReference,
  DocumentSnapshot,
  Firestore
} from 'firebase-admin/firestore';

import { CLINIC_COLLECTIONS } from '../collections.js';
import { warnUnreadableRecord } from './sync-engine.js';

type Get = (reference: DocumentReference) => Promise<DocumentSnapshot>;

/**
 * The booking whose event this is, when staff typed the event by hand and the
 * booking took it over. The sync asks staff about such an event, and the outbox
 * leaves a change to the sync, only while both find the booking here.
 */
export async function findTakeover(
  db: Firestore,
  sourceId: string,
  externalEventId: string,
  get?: Get
): Promise<{ readonly appointmentId: string } | undefined> {
  const found = await readTakeover(db, sourceId, externalEventId, get);
  return found === 'unreadable' || found?.isReleased === true
    ? undefined
    : found && { appointmentId: found.appointmentId };
}

/** The booking that had the event and gave it up, or took it away itself. */
export async function findReleasedTakeover(
  db: Firestore,
  sourceId: string,
  externalEventId: string,
  get?: Get
): Promise<string | undefined> {
  const found = await readTakeover(db, sourceId, externalEventId, get);
  return found !== 'unreadable' && found?.isReleased === true
    ? found.appointmentId
    : undefined;
}

/** A booking has the event, or a record that cannot be read may say so. */
export async function mayBeTakenOver(
  db: Firestore,
  sourceId: string,
  externalEventId: string,
  get?: Get
): Promise<boolean> {
  const found = await readTakeover(db, sourceId, externalEventId, get);
  return found === 'unreadable' || found?.isReleased === false;
}

async function readTakeover(
  db: Firestore,
  sourceId: string,
  externalEventId: string,
  get: Get = (reference) => reference.get()
): Promise<
  | { readonly appointmentId: string; readonly isReleased: boolean }
  | 'unreadable'
  | undefined
> {
  const claim = await get(
    db
      .collection(CLINIC_COLLECTIONS.calendarTakeoverClaims)
      .doc(takeoverClaimId(sourceId, externalEventId))
  );
  if (!claim.exists) return undefined;
  const parsedClaim = CalendarTakeoverClaimRecordSchema.safeParse(claim.data());
  if (
    !parsedClaim.success ||
    parsedClaim.data.sourceId !== sourceId ||
    parsedClaim.data.externalEventId !== externalEventId
  ) {
    warnUnreadableRecord('calendar_sync_takeover_unreadable');
    return 'unreadable';
  }
  // Only a link that still owns the event makes it the booking's own. One
  // that gave it up (manual_required, released) leaves a stale hand-made
  // event that staff were told to delete: that deletion is not a cancel.
  const link = await get(
    db
      .collection(CLINIC_COLLECTIONS.calendarTakeovers)
      .doc(parsedClaim.data.appointmentId)
  );
  const parsedLink = CalendarTakeoverLinkRecordSchema.safeParse(link.data());
  if (!parsedLink.success) return 'unreadable';
  const { state } = parsedLink.data;
  return parsedLink.data.externalEventId === externalEventId &&
    state !== 'manual_required'
    ? {
        appointmentId: parsedClaim.data.appointmentId,
        isReleased: state === 'released'
      }
    : undefined;
}
