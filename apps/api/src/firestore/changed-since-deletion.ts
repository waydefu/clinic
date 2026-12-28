import { isUtcIsoTimestamp } from '@beauessence/domain';

/**
 * A booking was made or changed after the deletion that is being redone: the
 * record is in use again, so a person decides (OWNER-ANSWERS-2026-12-28).
 */
export class ChangedSinceDeletionError extends Error {
  public readonly code = 'CHANGED_SINCE_DELETION' as const;
  public constructor() {
    super('A booking was made or changed after the recorded deletion.');
    this.name = 'ChangedSinceDeletionError';
  }
}

/** A time that is there and cannot be read counts as later: never a guess. */
export function assertUnchangedSince(
  bookings: readonly (Readonly<Record<string, unknown>> | undefined)[],
  deletedAt: string
): void {
  const later = (value: unknown) =>
    value !== undefined &&
    (typeof value !== 'string' ||
      !isUtcIsoTimestamp(value) ||
      Date.parse(value) > Date.parse(deletedAt));
  if (
    bookings.some(
      (data) => later(data?.['createdAt']) || later(data?.['updatedAt'])
    )
  )
    throw new ChangedSinceDeletionError();
}
