import {
  parsePublishedScheduleSnapshot,
  type PublishedScheduleSnapshot
} from '@beauessence/domain';
import type { DocumentSnapshot } from 'firebase-admin/firestore';

/**
 * The stored timetable; undefined before the first publication. One that
 * cannot be read is the store's fault, not the request's: as bad input (400)
 * nobody would be told that booking has stopped for everyone.
 */
export function publishedScheduleOf(
  document: DocumentSnapshot
): PublishedScheduleSnapshot | undefined {
  if (!document.exists) return undefined;
  try {
    return parsePublishedScheduleSnapshot(document.data());
  } catch {
    throw new Error('The published schedule is unreadable.');
  }
}
