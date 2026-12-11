import { DomainError } from '@beauessence/domain';
import {
  BusinessMilestoneIdSchema,
  OpaqueIdentifierSchema
} from '@beauessence/contracts';
import { describe, expect, it } from 'vitest';

import { pathParam } from './path-param.js';

function failure(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('pathParam', () => {
  it('returns a valid value unchanged', () => {
    expect(pathParam(OpaqueIdentifierSchema, 'appointment_001-A')).toBe(
      'appointment_001-A'
    );
    expect(pathParam(BusinessMilestoneIdSchema, 'formal_launch')).toBe(
      'formal_launch'
    );
  });

  it.each(['', 'a b', 'secret/value', 'x'.repeat(129), 'okvalue\n'])(
    'throws INVALID_VALUE for %j without echoing it',
    (value) => {
      const error = failure(() => pathParam(OpaqueIdentifierSchema, value));
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe('INVALID_VALUE');
      expect((error as Error).message).toBe('Invalid path parameter.');
      if (value.length > 3)
        expect(JSON.stringify(error) + String(error)).not.toContain(value);
    }
  );

  it('rejects an unknown milestone id', () => {
    const error = failure(() => pathParam(BusinessMilestoneIdSchema, 'nope'));
    expect((error as DomainError).code).toBe('INVALID_VALUE');
  });
});
