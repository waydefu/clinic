import { DomainError } from '@beauessence/domain';
import type { ZodType } from 'zod';

/**
 * Validate a route path parameter against a contracts schema. A failure maps
 * to HTTP 400 through `DomainError('INVALID_VALUE')`; neither the Zod issues
 * nor the rejected input are retained on the error.
 */
export function pathParam<T>(schema: ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new DomainError('INVALID_VALUE', 'Invalid path parameter.');
  }
  return result.data;
}
