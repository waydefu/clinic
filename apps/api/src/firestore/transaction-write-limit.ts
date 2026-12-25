import { ConflictError } from '../platform/errors/api-error.js';

/** Below Firestore's own limit, with room for the fixed writes to grow. */
const MAX_TRANSACTION_WRITES = 400;

/**
 * Call before the first write with the number of documents the transaction
 * will write. Over the limit nothing is written: half of a change that belongs
 * together is worse than none.
 */
export function assertWriteLimit(writeCount: number): void {
  if (writeCount > MAX_TRANSACTION_WRITES) throw new ConflictError();
}
