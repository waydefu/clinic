import type { Firestore } from 'firebase-admin/firestore';

import type { StructuredLogger } from '../../platform/runtime/structured-logger.js';

/** What every booking operation needs from the repository that owns it. */
export interface BookingContext {
  readonly db: Firestore;
  readonly options: { readonly syntheticUnpublishedSlots?: true };
  readonly logger: StructuredLogger;
}
