import { createHash, createHmac } from 'node:crypto';

import { DomainError } from './errors.js';
import { patientPhoneDigits } from './patient-identity.js';

/** Server-only lookup key. Keep the v2 namespace stable for existing indexes. */
export function opaqueLookupIdentity(phone: string, birthDate: string): string {
  return `rlk2_${createHash('sha256')
    .update(`return-v2:${patientPhoneDigits(phone)}|${birthDate}`)
    .digest('hex')
    .slice(0, 32)}`;
}

/** Server-only phone-only rate-limit key (WP-B2B-2026-12-08); not a lookup index. */
export function opaqueLookupPhoneIdentity(phone: string): string {
  return `rlp1_${createHash('sha256')
    .update(`return-phone-v1:${patientPhoneDigits(phone)}`)
    .digest('hex')
    .slice(0, 32)}`;
}

/**
 * OR-22 phone booking guard key. Input must be already-normalised digits
 * (see patientPhoneDigits). Unkeyed by design per proposed owner decision O6:
 * the DB already stores `phoneDigits`; a keyed HMAC would need an approved secret.
 */
export function opaquePhoneBookingGuardKey(phoneDigits: string): string {
  if (typeof phoneDigits !== 'string' || !/^\d+$/.test(phoneDigits))
    throw new DomainError(
      'INVALID_VALUE',
      'Phone digits must be non-empty digits.'
    );
  return `pbg1_${createHash('sha256')
    .update(`phone-booking-guard-v1:${phoneDigits}`)
    .digest('hex')
    .slice(0, 32)}`;
}

/** Offline keyed successor candidate. No live caller or key provisioning here.
 * Approve key rotation and legacy-index transition before production wiring.
 */
export function keyedLookupIdentityCandidate(
  phone: string,
  birthDate: string,
  key: Uint8Array
): string {
  if (key.byteLength < 32)
    throw new Error('Lookup key material must contain at least 32 bytes.');
  const input = JSON.stringify([
    'beauessence.lookup-identity.v3',
    patientPhoneDigits(phone),
    birthDate
  ]);
  return `rlk3_${createHmac('sha256', key).update(input).digest('hex')}`;
}
