import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  API_CLOUD_ALWAYS_REQUIRED_ENV,
  apiCloudRequiredConfigPresent
} from './c1-required-config.js';
import { ProcessOnlyOperationalHealthProbe } from './operational-health.js';

function presentEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const present: NodeJS.ProcessEnv = {};
  // A value of its own for each: the staff lists may not share an address.
  for (const name of API_CLOUD_ALWAYS_REQUIRED_ENV)
    present[name] = `set_${name}`;
  present.GOOGLE_CLOUD_PROJECT = 'beauessence-clinic-stg-c1a01';
  present.INTERNAL_TEST_BOOKING_ENABLED = 'false';
  present.INTERNAL_TEST_SOURCE_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  present.CALENDAR_PILOT_FIREBASE_AUTH_DOMAIN =
    'beauessence-clinic-stg-c1a01.web.app';
  return { ...present, ...overrides };
}

afterEach(() => vi.unstubAllEnvs());

describe('isolated C1 API required config', () => {
  it('stays open for emulator and non-C1 local processes', () => {
    expect(
      apiCloudRequiredConfigPresent({
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080'
      })
    ).toBe(true);
    expect(apiCloudRequiredConfigPresent({})).toBe(true);
  });

  it('is not ready on Cloud Run without a project name', () => {
    expect(apiCloudRequiredConfigPresent({ K_SERVICE: 'synthetic-api' })).toBe(
      false
    );
    expect(
      apiCloudRequiredConfigPresent(
        presentEnv({ K_SERVICE: 'synthetic-api', GOOGLE_CLOUD_PROJECT: ' ' })
      )
    ).toBe(false);
  });

  it('does not vouch for a cloud project that has no list of required values', () => {
    expect(
      apiCloudRequiredConfigPresent({
        GOOGLE_CLOUD_PROJECT: 'synthetic-other-project'
      })
    ).toBe('not_probed');
  });

  it('fails closed on isolated C1 cloud when a required value is missing', () => {
    expect(
      apiCloudRequiredConfigPresent({
        GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01'
      })
    ).toBe(false);
    expect(apiCloudRequiredConfigPresent(presentEnv())).toBe(true);
  });

  // 同一個信箱在兩份名單：只擋那一位，這裡亮紅燈（OWNER-ANSWERS-2026-12-28）。
  it('is not ready while one address is on two staff lists', () => {
    const lists = {
      CALENDAR_PILOT_MANAGER_EMAILS: 'a@example.com, shared@example.com',
      CALENDAR_PILOT_FRONT_DESK_EMAILS: 'b@example.com',
      CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS: 'c@example.com'
    };
    expect(apiCloudRequiredConfigPresent(presentEnv(lists))).toBe(true);
    for (const name of [
      'CALENDAR_PILOT_FRONT_DESK_EMAILS',
      'CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS'
    ] as const)
      expect(
        apiCloudRequiredConfigPresent(
          presentEnv({ ...lists, [name]: `${lists[name]},Shared@example.com` })
        )
      ).toBe(false);
  });

  it('fails closed when isolated C1 authDomain is missing or unauthorized', () => {
    expect(
      apiCloudRequiredConfigPresent(
        presentEnv({ CALENDAR_PILOT_FIREBASE_AUTH_DOMAIN: '' })
      )
    ).toBe(false);
    expect(
      apiCloudRequiredConfigPresent(
        presentEnv({
          CALENDAR_PILOT_FIREBASE_AUTH_DOMAIN:
            'beauessence-clinic-stg-c1a01.firebaseapp.com'
        })
      )
    ).toBe(false);
    expect(
      apiCloudRequiredConfigPresent(
        presentEnv({
          CALENDAR_PILOT_FIREBASE_AUTH_DOMAIN: 'beauessence.com.tw'
        })
      )
    ).toBe(false);
    expect(
      apiCloudRequiredConfigPresent(
        presentEnv({ CALENDAR_PILOT_FIREBASE_AUTH_DOMAIN: 'example.com' })
      )
    ).toBe(false);
  });

  it('requires booking expiry only when isolated booking writes are enabled', () => {
    expect(
      apiCloudRequiredConfigPresent(
        presentEnv({ INTERNAL_TEST_BOOKING_ENABLED: 'true' })
      )
    ).toBe(false);
    expect(
      apiCloudRequiredConfigPresent(
        presentEnv({
          INTERNAL_TEST_BOOKING_ENABLED: 'true',
          INTERNAL_TEST_BOOKING_EXPIRES_AT_UTC: '2099-01-01T00:00:00.000Z'
        })
      )
    ).toBe(true);
  });

  it.each([
    ['passed', '2020-01-01T00:00:00Z', false],
    ['not a date', 'tomorrow', false],
    ['still ahead', '2099-01-01T00:00:00Z', true]
  ])(
    'says the same as the booking gate about an end date that has %s',
    (_name, expiresAtUtc, open) => {
      const env = presentEnv({
        INTERNAL_TEST_BOOKING_ENABLED: 'true',
        INTERNAL_TEST_BOOKING_EXPIRES_AT_UTC: expiresAtUtc,
        FIRESTORE_EMULATOR_HOST: undefined
      });
      expect(apiCloudRequiredConfigPresent(env)).toBe(open);
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
      expect(new ProcessOnlyOperationalHealthProbe().snapshot()).toMatchObject({
        bookingGateEnabled: open,
        requiredConfigPresent: open
      });
    }
  );
});
