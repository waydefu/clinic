import { SensitiveOperationGate } from '../../apps/api/src/auth/step-up/sensitive-operation-gate.js';

/**
 * The shared sensitive-operation check in the default `firebase` mode, for
 * tests that are not about step-up: it never asks for a code and gives no
 * receipt, and a re-login check it was not set up for fails loudly.
 */
export const firebaseModeGate = (): SensitiveOperationGate =>
  new SensitiveOperationGate(
    'firebase',
    {
      assertFresh: () =>
        Promise.reject(new Error('This test did not set up a re-login check.'))
    },
    {} as never
  );
