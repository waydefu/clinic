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

/**
 * The booking whose event this is, when staff typed the event by hand and the
 * booking took it over. The sync asks staff about such an event, and the outbox
 * leaves a change to the sync, only while both find the booking here.
 */
export async function findTakeover(
  db: Firestore,
  sourceId: string,
  externalEventId: string,
  get: (reference: DocumentReference) => Promise<DocumentSnapshot> = (
    reference
  ) => reference.get()
): Promise<{ readonly appointmentId: string } | undefined> {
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
    return undefined;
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
  return parsedLink.success &&
    parsedLink.data.externalEventId === externalEventId &&
    (parsedLink.data.state === 'pending' ||
      parsedLink.data.state === 'taken_over')
    ? { appointmentId: parsedClaim.data.appointmentId }
    : undefined;
}
