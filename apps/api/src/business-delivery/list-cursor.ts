import { DomainError, isUtcIsoTimestamp } from '@beauessence/domain';

const OPAQUE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Where a list page stopped: a stored UTC time, then the document id. */
export interface ListPosition {
  readonly at: string;
  readonly id: string;
}

/**
 * Continuation token of a list ordered by a stored time and the document id.
 * It is only a position: the list's own condition and access check run on every
 * page, so a forged cursor can move the start point but never widen the list.
 */
export function encodeListCursor(position: ListPosition): string {
  return Buffer.from(JSON.stringify([position.at, position.id])).toString(
    'base64url'
  );
}

export function decodeListCursor(cursor: string): ListPosition {
  try {
    const decoded: unknown = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8')
    );
    if (Array.isArray(decoded) && decoded.length === 2) {
      const [at, id] = decoded as unknown[];
      if (
        typeof at === 'string' &&
        isUtcIsoTimestamp(at) &&
        typeof id === 'string' &&
        OPAQUE_ID.test(id)
      ) {
        const position = { at, id };
        // One spelling per position: refuses padded or re-encoded variants.
        if (encodeListCursor(position) === cursor) return position;
      }
    }
  } catch {
    // Not JSON: falls through to the same refusal as any other bad cursor.
  }
  throw new DomainError('INVALID_VALUE', 'The list cursor is not valid.');
}
