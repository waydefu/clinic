/**
 * Google guarantees only the id of a deleted event
 * (https://developers.google.com/workspace/calendar/api/v3/reference/events),
 * so a deletion listed without an etag gets this one. An event can come back
 * and be deleted again: the version it had before tells the deletions apart.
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
