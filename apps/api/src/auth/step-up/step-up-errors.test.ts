import { describe, expect, it } from 'vitest';

import {
  StepUpError,
  mapErrorToApiResponse
} from '../../platform/errors/api-error.js';

describe('step-up error codes', () => {
  it.each([
    'STEP_UP_REQUIRED',
    'STEP_UP_NOT_ENROLLED',
    'STEP_UP_LOCKED',
    'STEP_UP_INVALID'
  ] as const)(
    '%s is a fixed 403 with a plain message, never a 401',
    (apiCode) => {
      const mapped = mapErrorToApiResponse(
        new StepUpError(apiCode),
        'corr_alpha'
      );
      expect(mapped.status).toBe(403);
      expect(mapped.body.error.code).toBe(apiCode);
      expect(mapped.body.error.message).toMatch(/[一-鿿]/);
      expect(mapped.body.error.message).not.toMatch(/[0-9]{6}|secret|key/i);
    }
  );
});
