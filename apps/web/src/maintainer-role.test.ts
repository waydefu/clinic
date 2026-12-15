import { describe, expect, it } from 'vitest';

import { PERMISSIONS, ROLE_LABELS } from '../public/modules/constants.js';
import { hydrateStaff } from '../public/modules/hydrate-staff.js';
import {
  hasPermission,
  permissionsFor
} from '../public/modules/permissions.js';
import {
  MILESTONE_NOT_FOR_MAINTAINER,
  canAcknowledgeMilestones
} from '../public/modules/business-view.js';
import { verifyCalendarPilotClientSession } from '../public/modules/pilot-google-totp-session.js';
import { ROLES } from '../public/vendor/domain/roles.js';

// MAINTAINER-ROLE-2026-12-15: the maintainer is the existing `system_admin`.
describe('maintainer role in the workbench', () => {
  it('uses a role the shared domain already knows and labels it 維護者', () => {
    expect(ROLES).toContain('system_admin');
    expect(ROLE_LABELS.system_admin).toBe('維護者');
  });

  it('holds every workbench permission, like the manager', () => {
    const state = {
      workspace: {
        authenticated: true,
        currentAccountId: 'maintainer_synthetic',
        accounts: [
          {
            id: 'maintainer_synthetic',
            role: 'system_admin',
            status: 'active'
          }
        ]
      }
    };
    expect(permissionsFor(state).sort()).toEqual(
      Object.values(PERMISSIONS).sort()
    );
    expect(hasPermission(state, PERMISSIONS.CORRECT_NO_SHOW)).toBe(true);
  });

  it('hydrates a server-verified system_admin session and nothing weaker than verified', async () => {
    const values: Record<string, string> = {
      calPilotCsrf: 'csrf_test',
      calPilotRole: 'system_admin'
    };
    const storage = { getItem: (name: string) => values[name] ?? null };
    const base = {
      workspace: { authenticated: false, currentAccountId: null, accounts: [] },
      session: { authenticated: false, account: null }
    };
    // Stored role alone is not an actor: nothing has been verified yet.
    expect(hydrateStaff(base, storage as never).session.authenticated).toBe(
      false
    );
    await verifyCalendarPilotClientSession('opaque_server_maintainer', {
      storage: storage as never,
      fetchImpl: () =>
        Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              actorId: 'opaque_server_maintainer',
              actorRole: 'system_admin'
            })
        }) as never
    });
    const next = hydrateStaff(base, storage as never);
    expect(next.session.authenticated).toBe(true);
    expect(next.session.account.role).toBe('system_admin');
    expect(next.session.permissions).toContain(PERMISSIONS.MANAGE_SCHEDULE);
  });

  it('keeps launch and final payment confirmation with the manager', () => {
    expect(canAcknowledgeMilestones('manager')).toBe(true);
    expect(canAcknowledgeMilestones('system_admin')).toBe(false);
    expect(MILESTONE_NOT_FOR_MAINTAINER).toBe('這一步由診所主管確認。');
  });
});
