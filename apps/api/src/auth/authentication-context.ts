/**
 * Identity established by an authentication adapter. None of these values may
 * be copied from a request body. D-006 approved the provider and role policy;
 * the Stage 2 C2/C3 adapter and server session that establish these values are
 * still unimplemented.
 */
export interface AuthenticationContext {
  readonly actorId: string;
  /** Opaque role identifier from the future Stage 2 C2 identity adapter. */
  readonly actorRole: string;
  readonly verifiedPatientId?: string;
  /**
   * Staff session only: the usage class decided server-side when the session
   * was created (MAINTAINER-USAGE-2026-12-15). Absent for patients, anonymous
   * callers and sessions created before the field existed. Never returned to
   * the browser.
   */
  readonly usageClass?: 'maintenance' | 'runtime';
  /**
   * Staff session only: the hash of the session cookie, set by the session
   * guard or the booking authenticator and used to find the session's
   * step-up record. Never returned to the browser.
   */
  readonly sessionId?: string;
}
