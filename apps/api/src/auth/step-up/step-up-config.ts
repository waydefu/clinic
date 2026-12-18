/** How sensitive operations are verified (STAFF-STEP-UP-2026-12-17). */
export type StepUpMode = 'firebase' | 'server';

/**
 * `STAFF_STEP_UP_MODE`. Unset means `firebase`, the behaviour from before the
 * step-up module existed. Anything else is a startup error rather than a
 * silent fall back, so a typo cannot pick a mode by accident.
 */
export function readStepUpMode(
  environment: NodeJS.ProcessEnv = process.env
): StepUpMode {
  const value = environment['STAFF_STEP_UP_MODE'];
  if (value === undefined || value === 'firebase') return 'firebase';
  if (value === 'server') return 'server';
  throw new Error('STAFF_STEP_UP_MODE must be "firebase" or "server".');
}

/** `STAFF_STEP_UP_ENROLLMENT=true` opens enrollment; unset means closed. */
export function stepUpEnrollmentOpen(
  environment: NodeJS.ProcessEnv = process.env
): boolean {
  return environment['STAFF_STEP_UP_ENROLLMENT'] === 'true';
}

/** `STAFF_STEP_UP_KMS_KEY`: full cryptoKeys resource name; unset means none. */
export function stepUpKmsKeyName(
  environment: NodeJS.ProcessEnv = process.env
): string | undefined {
  const value = (environment['STAFF_STEP_UP_KMS_KEY'] ?? '').trim();
  return value === '' ? undefined : value;
}
