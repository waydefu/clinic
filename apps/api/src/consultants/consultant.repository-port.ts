import {
  ConsultantDisplayNameSchema,
  UtcIsoTimestampSchema,
  type Consultant
} from '@beauessence/contracts';
import type { AuditContext, IdempotencyContext } from '@beauessence/domain';
import { z } from 'zod';

/** Shape of `consultants/{consultantId}`; the id is the document key. */
const StoredConsultantSchema = z.object({
  schemaVersion: z.literal(1),
  displayName: ConsultantDisplayNameSchema,
  active: z.boolean(),
  createdAt: UtcIsoTimestampSchema,
  updatedAt: UtcIsoTimestampSchema
});

/** `undefined` for a missing or unreadable document; never a guess. */
export function parseStoredConsultant(
  consultantId: string,
  data: unknown
): Consultant | undefined {
  const parsed = StoredConsultantSchema.safeParse(data);
  return parsed.success
    ? {
        consultantId,
        displayName: parsed.data.displayName,
        active: parsed.data.active
      }
    : undefined;
}

interface ConsultantWrite {
  readonly consultantId: string;
  readonly audit: AuditContext;
  readonly requestedAt: string;
  readonly idempotency: IdempotencyContext;
}

export interface CreateConsultantCommand extends ConsultantWrite {
  readonly displayName: string;
}

export interface UpdateConsultantCommand extends ConsultantWrite {
  readonly changes: {
    readonly displayName?: string;
    readonly active?: boolean;
  };
}

/** The consultant roster. There is no delete: entries are made inactive. */
export interface ConsultantRepositoryPort {
  list(): Promise<readonly Consultant[]>;
  /** Names by id, inactive included; ids that cannot be read are omitted. */
  readNames(ids: readonly string[]): Promise<ReadonlyMap<string, string>>;
  create(command: CreateConsultantCommand): Promise<Consultant>;
  /** `undefined` when there is no such consultant. */
  update(command: UpdateConsultantCommand): Promise<Consultant | undefined>;
}
