import {
  AnnouncementBodySchema,
  AnnouncementStatusSchema,
  AnnouncementTitleSchema,
  UtcIsoTimestampSchema,
  type AnnouncementDraftResponse
} from '@beauessence/contracts';
import type { AuditContext, IdempotencyContext } from '@beauessence/domain';
import { z } from 'zod';

/** Shape of `announcements/current`: the clinic has exactly one. */
const StoredAnnouncementSchema = z.object({
  schemaVersion: z.literal(1),
  status: AnnouncementStatusSchema,
  title: AnnouncementTitleSchema,
  body: AnnouncementBodySchema,
  revision: z.number().int().min(1),
  updatedAt: UtcIsoTimestampSchema,
  updatedByActorId: z.string().min(1)
});

export type StoredAnnouncement = Omit<
  AnnouncementDraftResponse,
  'updatedAt'
> & {
  readonly updatedAt: string;
};

/** `undefined` for a record that cannot be read; never a guess. */
export function parseStoredAnnouncement(
  data: unknown
): StoredAnnouncement | undefined {
  const parsed = StoredAnnouncementSchema.safeParse(data);
  return parsed.success
    ? {
        status: parsed.data.status,
        title: parsed.data.title,
        body: parsed.data.body,
        revision: parsed.data.revision,
        updatedAt: parsed.data.updatedAt
      }
    : undefined;
}

export interface SaveAnnouncementCommand {
  readonly expectedRevision: number;
  readonly status: 'draft' | 'published';
  readonly title: string;
  readonly body: string;
  readonly audit: AuditContext;
  readonly requestedAt: string;
  readonly idempotency: IdempotencyContext;
}

export interface AnnouncementRepositoryPort {
  /** `undefined` when nothing was saved or the record cannot be read. */
  read(): Promise<StoredAnnouncement | undefined>;
  /** One transaction: the announcement, its audit event and the replay record. */
  save(command: SaveAnnouncementCommand): Promise<StoredAnnouncement>;
}
