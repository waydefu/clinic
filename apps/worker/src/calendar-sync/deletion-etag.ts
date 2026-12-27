/**
 * Google guarantees only the id of a deleted event
 * (https://developers.google.com/workspace/calendar/api/v3/reference/events),
 * so a deletion listed without an etag gets this one until the sync has read
 * the event for its version. When Google has none there either, the version
 * stored before tells one deletion from the next.
 */
export function deletionEtag(eventId: string, previousEtag = ''): string {
  const first = `cancelled:${eventId}`;
  return previousEtag === '' ? first : `${first}:${previousEtag}`;
}

/** Whether a stored etag is ours for a deletion, with or without a version. */
export function isDeletionEtag(etag: string, eventId: string): boolean {
  const first = deletionEtag(eventId);
  return etag === first || etag.startsWith(`${first}:`);
}
