import type { PendingDeletionPosition } from '../firestore/business-delivery-retention.repository.js';
import { decodeListCursor, encodeListCursor } from './list-cursor.js';

/**
 * Response header carrying the cursor of the next page of the pending-deletion
 * list, present only when more records follow. The body stays `{ patients }`.
 */
export const PENDING_DELETION_NEXT_CURSOR_HEADER = 'x-next-cursor';

/**
 * Continuation token for the pending-deletion list: the
 * `(restorableUntil, patientId)` of the last position scanned by a page. It is only
 * a position. The list's own condition (archived and past `restorableUntil`)
 * and the manager-only access check run on every page, so a forged cursor can
 * move the start point but never widen what is listed.
 */
export function encodePendingDeletionCursor(
  position: PendingDeletionPosition
): string {
  return encodeListCursor({
    at: position.restorableUntil,
    id: position.patientId
  });
}

export function decodePendingDeletionCursor(
  cursor: string
): PendingDeletionPosition {
  const { at, id } = decodeListCursor(cursor);
  return { restorableUntil: at, patientId: id };
}
