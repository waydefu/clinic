import { verifyCalendarPilotClientSession } from '../public/modules/pilot-google-totp-session.js';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { hydrateStaff } from '../public/modules/hydrate-staff.js';
import { isInternalTestBookingEnabled } from '../public/modules/api-client.js';
// @ts-expect-error — the repository gate is plain ESM with no type declarations.
import { sourceWithParts } from '../../../scripts/web-merge.mjs';

describe('public booking vs staff surfaces', () => {
  it('enables Canonical Booking API on isolated C1 preview without Google login', () => {
    // #268 comment 6569852361 allows only the fixed host, not legacy previews.
    expect(
      isInternalTestBookingEnabled({
        protocol: 'https:',
        pathname: '/staff',
        port: '',
        hostname: 'beauessence-clinic-stg-c1a01.web.app',
        search: ''
      })
    ).toBe(true);
    expect(
      isInternalTestBookingEnabled({
        protocol: 'https:',
        pathname: '/staff',
        port: '',
        hostname:
          'beauessence-clinic-stg-c1a01--internal-preproduction-3u85hkcz.web.app',
        search: '?internalTestBooking=1'
      })
    ).toBe(false);
    expect(
      isInternalTestBookingEnabled({
        protocol: 'https:',
        pathname: '/staff',
        port: '',
        hostname: '127.0.0.1',
        search: ''
      })
    ).toBe(false);
    expect(
      isInternalTestBookingEnabled({
        protocol: 'https:',
        pathname: '/staff',
        port: '',
        hostname: 'beauessence-clinic-staging.web.app',
        search: '?internalTestBooking=1'
      })
    ).toBe(false);
  });

  it('maps a server staff session onto Workbench chrome without public access', async () => {
    const storage = {
      getItem(name: string) {
        if (name === 'calPilotCsrf') return 'csrf_test';
        if (name === 'calPilotRole') return 'front_desk';
        return null;
      }
    };
    await verifyCalendarPilotClientSession('opaque_server_staff', {
      storage: storage as never,
      fetchImpl: async () =>
        Promise.resolve({
          ok: true,
          json: async () =>
            Promise.resolve({
              actorId: 'opaque_server_staff',
              actorRole: storage.getItem('calPilotRole')
            })
        })
    });
    const next = hydrateStaff(
      {
        workspace: {
          authenticated: false,
          currentAccountId: 'admin_test_001',
          accounts: [
            { id: 'admin_test_001', role: 'manager', status: 'active' },
            {
              id: 'front_desk_test_001',
              role: 'front_desk',
              status: 'active'
            }
          ]
        },
        session: { authenticated: false, account: null }
      },
      storage
    );
    expect(next.session.authenticated).toBe(true);
    expect(next.session.account.id).toBe('opaque_server_staff');
    expect(next.workspace.currentAccountId).toBe('opaque_server_staff');
  });

  it('does not load CAL-PILOT on the Booking Page', () => {
    const patient = readFileSync(
      fileURLToPath(new URL('../public/patient.html', import.meta.url)),
      'utf8'
    );
    const loader = readFileSync(
      fileURLToPath(
        new URL('../public/calendar-pilot-entry.js', import.meta.url)
      ),
      'utf8'
    );
    const apiClient = readFileSync(
      fileURLToPath(
        new URL('../public/modules/api-client.js', import.meta.url)
      ),
      'utf8'
    );
    const transport = readFileSync(
      fileURLToPath(
        new URL(
          '../public/modules/internal-test-booking-transport.js',
          import.meta.url
        )
      ),
      'utf8'
    );
    const sendKeys = readFileSync(
      fileURLToPath(
        new URL('../public/modules/booking-send-keys.js', import.meta.url)
      ),
      'utf8'
    );
    expect(patient).not.toContain('calendar-pilot-entry.js');
    expect(patient).not.toContain('用 Google 帳號登入');
    expect(loader).toContain("location.pathname === '/booking'");
    expect(loader).not.toContain("sessionStorage.getItem('calPilotCsrf')");
    expect(apiClient).toContain('beauessence-clinic-stg-');
    for (const pathname of ['/staff', '/booking']) {
      const location = {
        protocol: 'https:',
        hostname: 'beauessence-clinic-stg-c1a01.web.app',
        port: '',
        pathname,
        search: ''
      };
      expect(isInternalTestBookingEnabled(location)).toBe(true);
      expect(
        isInternalTestBookingEnabled({
          ...location,
          hostname: 'beauessence-clinic-stg-c1a01--unapproved.web.app',
          search: '?internalTestBooking=1'
        })
      ).toBe(false);
    }
    expect(sendKeys).toContain("path === '/booking'");
    expect(transport).toContain("publicBooking ? 'omit' : 'same-origin'");
    const client = readFileSync(
      fileURLToPath(new URL('./calendar-pilot-entry.js', import.meta.url)),
      'utf8'
    );
    const totpSession = readFileSync(
      fileURLToPath(
        new URL(
          '../public/modules/pilot-google-totp-session.js',
          import.meta.url
        )
      ),
      'utf8'
    );
    // The CAL-PILOT client's boot order lives in its own bundled module.
    const boot = readFileSync(
      fileURLToPath(new URL('./calendar-pilot-boot.js', import.meta.url)),
      'utf8'
    );
    expect(client).toContain('handoffToStaffWorkbench');
    expect(client).toContain('用 Google 帳號登入');
    expect(client).toContain(
      '這是測試網站，只放測試資料：請不要輸入真實客人的姓名、電話或病歷。'
    );
    expect(client).toContain('pilot-google-totp-session.js');
    expect(client).toContain("from './calendar-pilot-boot.js'");
    expect(boot).toContain(
      'CALENDAR_PILOT_AUTH_OUTCOME.NEEDS_REAUTHENTICATION'
    );
    expect(client).not.toContain('await user.getIdToken(true)');
    expect(boot).not.toContain('await user.getIdToken(true)');
    expect(totpSession).toContain(
      '驗證器設定好了。請再用 Google 帳號登入一次，並輸入驗證器上的 6 位數字。'
    );
    expect(totpSession).toContain(
      '上次登入還差驗證碼這一步。請再用 Google 帳號登入，並輸入驗證器上的 6 位數字。'
    );
    expect(totpSession).toContain('await abandonFirebaseClientSession(ports)');
    expect(totpSession).toContain('teardownCalendarPilotSessions');
    expect(totpSession).toContain("credentials: 'same-origin'");
    expect(totpSession).toContain('runWorkbenchCalendarPilotLogout');
    const admin = sourceWithParts('admin-bootstrap.js');
    expect(admin).not.toContain("void fetch('/v1/calendar-session'");
    expect(admin).toContain('runWorkbenchCalendarPilotLogout');
    expect(admin).toContain(
      "await import('./modules/pilot-google-totp-session.js')"
    );
    expect(admin).toContain("import('./calendar-pilot-client.js')");
    expect(client).toContain('signOutCalendarPilotFirebase');
    expect(client).toContain('teardownCalendarPilotSessions');
    expect(client).not.toContain('.catch(\n      () => undefined');
  });

  it('does not map a missing CSRF, patient role, or disabled account onto Workbench', async () => {
    await verifyCalendarPilotClientSession('opaque_server_staff', {
      storage: { getItem: () => 'opaque_hint', removeItem: () => {} },
      fetchImpl: () =>
        Promise.resolve({ ok: false, json: () => Promise.resolve({}) })
    });
    const workspace = {
      authenticated: false,
      currentAccountId: 'admin_test_001',
      accounts: [
        {
          id: 'front_desk_test_001',
          role: 'front_desk',
          status: 'disabled'
        }
      ]
    };
    const session = { authenticated: false, account: null };
    expect(
      hydrateStaff(
        { workspace, session },
        {
          getItem(name: string) {
            if (name === 'calPilotRole') return 'front_desk';
            return null;
          }
        }
      ).session.authenticated
    ).toBe(false);
    expect(
      hydrateStaff(
        { workspace, session },
        {
          getItem(name: string) {
            if (name === 'calPilotCsrf') return 'csrf_test';
            if (name === 'calPilotRole') return 'patient';
            return null;
          }
        }
      ).session.authenticated
    ).toBe(false);
    expect(
      hydrateStaff(
        { workspace, session },
        {
          getItem(name: string) {
            if (name === 'calPilotCsrf') return 'csrf_test';
            if (name === 'calPilotRole') return 'front_desk';
            return null;
          }
        }
      ).session.authenticated
    ).toBe(false);
  });
});
