import { CalendarPilotAvailabilityOverlapRecordSchema } from '@beauessence/contracts';
import {
  calendarBlockTakesSlot,
  type CalendarWantedSlot
} from '@beauessence/domain';
import type { Transaction } from 'firebase-admin/firestore';

import { ConflictError } from '../../platform/errors/api-error.js';
import { CALENDAR_PILOT_COLLECTIONS } from './collections.js';
import type { CalendarPilotContext } from './pilot-context.js';
import { documentData } from './records.js';

/**
 * `ownId` is the record being moved: its own block never counts. `detail` says
 * why in the words of the caller, for whom another slot may be no choice.
 * `closedIds` are the busy times the published hours still hold, for a caller
 * that asks about those: one a manager took out closes nothing any more.
 */
export async function assertSlotFree(
  context: CalendarPilotContext,
  transaction: Transaction,
  slot: CalendarWantedSlot,
  ownId: string | undefined,
  detail?: string,
  closedIds?: ReadonlySet<string>
): Promise<void> {
  const blocks = await transaction.get(
    context.db
      .collection(CALENDAR_PILOT_COLLECTIONS.blocks)
      .where('startsAt', '<', slot.endsAt)
  );
  if (
    blocks.docs.some((document) => {
      const block = documentData(
        CalendarPilotAvailabilityOverlapRecordSchema,
        document
      );
      return (
        document.id !== ownId &&
        !(
          block.kind === 'busy' &&
          closedIds !== undefined &&
          !closedIds.has(document.id)
        ) &&
        calendarBlockTakesSlot(
          // The query returns only documents that have a startsAt.
          { ...block, startsAt: String(block['startsAt']) },
          slot
        )
      );
    })
  )
    throw new ConflictError(undefined, 'SLOT_TAKEN', detail);
}
