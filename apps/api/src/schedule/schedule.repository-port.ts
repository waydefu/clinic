import type {
  PublishedScheduleSnapshot,
  SchedulePublicationRequest,
  SlotSnapshot
} from '@beauessence/domain';
import type { Transaction } from 'firebase-admin/firestore';

export interface PublishedScheduleResult {
  readonly publishedVersion: number;
  readonly publishedAt: string;
  readonly slotCount: number;
  readonly replayed: boolean;
}

export interface SlotQueryWindow {
  readonly startsAtFrom: string;
  readonly startsAtBefore: string;
}

export interface ScheduleRepositoryPort {
  readPublished(within?: Transaction): Promise<PublishedScheduleSnapshot>;
  listOccupiedSlots(window?: SlotQueryWindow): Promise<readonly SlotSnapshot[]>;
  /**
   * `within` publishes inside the caller's transaction instead of opening one.
   * It reads and then writes, so the caller must have finished its own reads.
   */
  publish(
    request: SchedulePublicationRequest,
    within?: Transaction
  ): Promise<PublishedScheduleResult>;
}
