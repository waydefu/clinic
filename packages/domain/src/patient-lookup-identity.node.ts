import { createHash, createHmac } from 'node:crypto';

import { DomainError } from './errors.js';
import { patientPhoneDigits } from './patient-identity.js';

/**
 * A Taiwan mobile with its country code is the same number as the one that
 * starts with 09 (OWNER-ANSWERS-2026-12-28). Nine digits without either could
 * be another country's number and stay as they are.
 */
const TAIWAN_MOBILE = /^(?:0|(?:00)?8860?)(9\d{8})$/;

/**
 * Every way one phone number may have been stored, the one to compare by first.
 * Stored records keep what was typed, so a search looks for all of them.
 */
export function phoneNumberForms(phone: string): readonly string[] {
  const digits = patientPhoneDigits(phone);
  const mobile = TAIWAN_MOBILE.exec(digits)?.[1];
  return mobile === undefined
    ? [digits]
    : ['0', '886', '8860', '00886', '008860'].map((prefix) => prefix + mobile);
}

/** The same number, whichever way each side was written. */
export function isSamePhoneNumber(left: string, right: string): boolean {
  return phoneNumberForms(left)[0] === phoneNumberForms(right)[0];
}

/**
 * Lookup keys of every way the phone may have been stored; the one for the
 * number as typed comes first. New records are indexed under that one.
 */
export function opaqueLookupIdentities(
  phone: string,
  birthDate: string
): readonly string[] {
  return [
    ...new Set([
      opaqueLookupIdentity(phone, birthDate),
      ...phoneNumberForms(phone).map((form) =>
        opaqueLookupIdentity(form, birthDate)
      )
    ])
  ];
}

/** Server-only lookup key. Keep the v2 namespace stable for existing indexes. */
export function opaqueLookupIdentity(phone: string, birthDate: string): string {
  return `rlk2_${createHash('sha256')
    .update(`return-v2:${patientPhoneDigits(phone)}|${birthDate}`)
    .digest('hex')
    .slice(0, 32)}`;
}

/**
 * Server-only phone-only rate-limit key (WP-B2B-2026-12-08); not a lookup index.
 * Another way of writing the same number is not another set of attempts.
 */
export function opaqueLookupPhoneIdentity(phone: string): string {
  return `rlp1_${createHash('sha256')
    .update(`return-phone-v1:${phoneNumberForms(phone)[0]}`)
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
