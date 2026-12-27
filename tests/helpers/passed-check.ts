import type { PassedSensitiveCheck } from '../../apps/api/src/auth/step-up/sensitive-operation-gate.js';

/**
 * What the shared sensitive-operation check hands a repository in `firebase`
 * mode after a fresh re-login, for tests that are not about the check itself:
 * confirming it reads nothing and adds nothing to the stored records.
 */
export const PASSED_CHECK: PassedSensitiveCheck = {
  reauthenticated: true,
  confirm: () => Promise.resolve({ reauthenticated: true })
};
