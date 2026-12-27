import { AuthenticationRequiredError } from '../../apps/api/src/platform/errors/api-error.js';
import { SensitiveOperationGate } from '../../apps/api/src/auth/step-up/sensitive-operation-gate.js';

/**
 * The shared sensitive-operation check in the default `firebase` mode, for
 * tests that are not about step-up: it never asks for a code and gives no
 * receipt. A re-login check it was not set up for fails loudly; with
 * `acceptedToken`, that one re-login token passes and any other is refused.
 */
export const firebaseModeGate = (
  acceptedToken?: string
): SensitiveOperationGate =>
  new SensitiveOperationGate(
    'firebase',
    {
      assertFresh: ({ idToken }) => {
        if (acceptedToken === undefined)
          return Promise.reject(
            new Error('This test did not set up a re-login check.')
          );
        return idToken === acceptedToken
          ? Promise.resolve()
          : Promise.reject(new AuthenticationRequiredError());
      }
    },
    {} as never
  );
