import { assertUtcTimestamp } from '@beauessence/domain';

import { ServiceUnavailableError } from '../platform/errors/api-error.js';

/**
 * IP-001 fail-closed internal-test booking gate. Public production stays
 * off: missing flag, missing/unparsable expiry, forbidden project, or a
 * project outside the isolated allowlist (unless the Firestore emulator is
 * bound) all refuse the write.
 */
const AUTHORIZED_PROJECTS = Object.freeze([
  'beauessence-clinic-stg-c1a01'
] as const);
const FORBIDDEN_PROJECTS = Object.freeze([
  'beauessence-clinic-staging'
] as const);

// Compatibility snapshots, not writable handles to the authoritative policy.
export const INTERNAL_TEST_BOOKING_PROJECT_ALLOWLIST = new Set<string>(
  AUTHORIZED_PROJECTS
);
export const INTERNAL_TEST_BOOKING_FORBIDDEN_PROJECTS = new Set<string>(
  FORBIDDEN_PROJECTS
);

export interface InternalTestBookingSettings {
  readonly enabled: boolean;
  readonly expiresAtUtc: string | undefined;
  readonly projectId: string | undefined;
  readonly emulatorHost: string | undefined;
}

export function internalTestBookingSettingsFromEnv(
  env: NodeJS.ProcessEnv = process.env
): InternalTestBookingSettings {
  return {
    enabled: env['INTERNAL_TEST_BOOKING_ENABLED'] === 'true',
    expiresAtUtc: env['INTERNAL_TEST_BOOKING_EXPIRES_AT_UTC'],
    projectId:
      env['GOOGLE_CLOUD_PROJECT'] ??
      env['GCLOUD_PROJECT'] ??
      env['GCLOUD_PROJECT_ID'],
    emulatorHost: env['FIRESTORE_EMULATOR_HOST']
  };
}

/** True for an explicit loopback host:port Firestore emulator authority. */
export function isLoopbackEmulatorAuthority(host: string): boolean {
  const authority = /^(localhost|127\.0\.0\.1|\[::1\]):([0-9]{1,5})$/i.exec(
    host.trim()
  );
  const port = Number(authority?.[2]);
  return authority !== null && port >= 1 && port <= 65_535;
}

export function assertInternalTestBookingWritable(
  nowUtc: string,
  settings: InternalTestBookingSettings
): void {
  if (!settings.enabled) throw new ServiceUnavailableError();
  try {
    assertUtcTimestamp(
      settings.expiresAtUtc ?? '',
      'internalTestBooking.expiresAtUtc'
    );
    assertUtcTimestamp(nowUtc, 'internalTestBooking.nowUtc');
  } catch {
    throw new ServiceUnavailableError();
  }
  const expiresAtMs = Date.parse(settings.expiresAtUtc ?? '');
  if (!Number.isFinite(expiresAtMs)) throw new ServiceUnavailableError();
  const nowMs = Date.parse(nowUtc);
  if (!Number.isFinite(nowMs) || nowMs >= expiresAtMs) {
    throw new ServiceUnavailableError();
  }

  const projectId = settings.projectId?.trim() ?? '';
  if ((FORBIDDEN_PROJECTS as readonly string[]).includes(projectId)) {
    throw new ServiceUnavailableError();
  }
  const emulatorHost = settings.emulatorHost?.trim() ?? '';
  if (emulatorHost !== '') {
    if (!isLoopbackEmulatorAuthority(emulatorHost)) {
      throw new ServiceUnavailableError();
    }
    return;
  }
  if (!(AUTHORIZED_PROJECTS as readonly string[]).includes(projectId)) {
    throw new ServiceUnavailableError();
  }
}
