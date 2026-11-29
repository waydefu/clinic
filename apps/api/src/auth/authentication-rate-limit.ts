import { createHash } from 'node:crypto';

import type { ClientIpRequest } from '../platform/runtime/client-ip.js';
import { deriveClientIp } from '../platform/runtime/client-ip.js';
import type { WpB2RateLimiter } from '../platform/runtime/wp-b2-rate-limiter.js';
import { readCalendarPilotSessionCookie } from './calendar-pilot-session.js';

/** Never persist raw credentials or caller-provided actor claims as limiter keys. */
export function opaqueAuthenticationIdentity(
  kind: string,
  value: string
): string {
  return createHash('sha256')
    .update(kind)
    .update('\0')
    .update(value)
    .digest('hex');
}

// Match the authenticator's accepted header forms. In particular a duplicate
// single-element representation must not evade an existing credential lock.
function credentialHeader(raw: unknown, cookie = false): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'string' && raw.length > 0) return raw;
  if (
    Array.isArray(raw) &&
    raw.length > 0 &&
    raw.every(
      (value): value is string => typeof value === 'string' && value.length > 0
    )
  ) {
    if (cookie) return raw.join('; ');
    if (raw.length === 1) return raw[0];
  }
  throw new Error('Invalid credential header.');
}

function requestIdentity(request: ClientIpRequest): string | undefined {
  // Canonicalize the credential, not unrelated cookies/CSRF/headers. Malformed
  // and mixed credential forms share a bounded failure identity for the IP.
  const malformed = opaqueAuthenticationIdentity('invalid', 'credential');
  try {
    const authorization = credentialHeader(request.headers['authorization']);
    const returnSession = credentialHeader(request.headers['x-return-session']);
    const cookie = readCalendarPilotSessionCookie(
      credentialHeader(request.headers['cookie'], true)
    );
    if (
      [authorization, returnSession, cookie].filter(
        (value) => value !== undefined
      ).length > 1
    )
      return malformed;
    if (authorization !== undefined) {
      if (!/^Bearer +\S+\s*$/i.test(authorization)) return malformed;
      return opaqueAuthenticationIdentity(
        'bearer',
        authorization.slice(7).trim()
      );
    }
    if (returnSession !== undefined) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(returnSession)) return malformed;
      return opaqueAuthenticationIdentity('return', returnSession);
    }
    return cookie === undefined
      ? undefined
      : opaqueAuthenticationIdentity('cookie', cookie);
  } catch {
    return malformed;
  }
}

export function authenticateRequest<T>(
  limiter: WpB2RateLimiter,
  request: ClientIpRequest,
  verify: () => Promise<T>,
  options: {
    readonly requiresCredential?: boolean;
    readonly ipAlreadyCounted?: boolean;
  } = {}
): Promise<T> {
  const identity =
    requestIdentity(request) ??
    (options.requiresCredential ? 'missing' : undefined);
  return limiter.authenticateAttempt(
    {
      ip: deriveClientIp(request),
      ipAlreadyCounted: options.ipAlreadyCounted ?? false,
      ...(identity === undefined ? {} : { identity })
    },
    verify
  );
}
