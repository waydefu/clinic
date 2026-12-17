import type { z } from 'zod';

import { ConflictError } from '../platform/errors/api-error.js';

/**
 * Reads a stored document through its contract schema. The thrown error
 * carries no field value, document id or Zod issue.
 */
export function parseStoredRecord<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) throw new ConflictError();
  return result.data;
}
