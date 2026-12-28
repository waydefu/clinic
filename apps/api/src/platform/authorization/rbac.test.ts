import { CALENDAR_DELIVERY_FAILURE_ROLES, ROLES } from '@beauessence/domain';
import { describe, expect, it } from 'vitest';

import type { AuthenticationContext } from '../../auth/authentication-context.js';
import {
  AuthenticationRequiredError,
  AuthorizationDeniedError
} from '../errors/api-error.js';
import { createRbacAppointmentPolicy } from './rbac-appointment-policy.js';
import {
  CANDIDATE_ROLE_PERMISSIONS,
  evaluateAccess,
  type AccessRequest
} from './rbac.js';

function context(
  overrides: Partial<AuthenticationContext> = {}
): AuthenticationContext {
  return {
    actorId: 'actor_001',
    actorRole: 'opaque-role-token',
    ...overrides
  };
}

const CREATE_COMMAND = {
  idempotencyKey: 'create-key-000001',
  slotId: 'slot_001',
  serviceId: 'service_001',
  bookingKind: 'initial'
} as const;

describe('evaluateAccess', () => {
  it('allows a permitted staff action on a clinic-wide resource', () => {
    const request: AccessRequest = {
      role: 'front_desk',
      accountActive: true,
      permission: 'complete_visit',
      scope: { kind: 'any' }
    };
    expect(() => evaluateAccess(context(), request)).not.toThrow();
  });

  it('allows a patient to act only on their own resource', () => {
    const request: AccessRequest = {
      role: 'patient',
      accountActive: true,
      permission: 'create_appointment',
      scope: { kind: 'own_patient', ownerPatientId: 'patient_001' }
    };
    expect(() =>
      evaluateAccess(context({ verifiedPatientId: 'patient_001' }), request)
    ).not.toThrow();
    // Another patient's resource is denied — the same way regardless of whether
    // it exists, so the result is not an ownership oracle.
    expect(() =>
      evaluateAccess(context({ verifiedPatientId: 'patient_002' }), request)
    ).toThrowError(AuthorizationDeniedError);
  });

  it('allows a patient to reschedule only their own resource', () => {
    const request: AccessRequest = {
      role: 'patient',
      accountActive: true,
      permission: 'reschedule_appointment',
      scope: { kind: 'own_patient', ownerPatientId: 'patient_001' }
    };
    expect(() =>
      evaluateAccess(context({ verifiedPatientId: 'patient_001' }), request)
    ).not.toThrow();
    expect(() =>
      evaluateAccess(context({ verifiedPatientId: 'patient_002' }), request)
    ).toThrowError(AuthorizationDeniedError);
  });

  it('denies an action the role does not carry', () => {
    expect(() =>
      evaluateAccess(context(), {
        role: 'patient',
        accountActive: true,
        permission: 'delete_appointment',
        scope: { kind: 'any' }
      })
    ).toThrowError(AuthorizationDeniedError);
  });

  it('fails a disabled account as authentication before any role check', () => {
    expect(() =>
      evaluateAccess(context(), {
        role: 'manager',
        accountActive: false,
        permission: 'delete_appointment',
        scope: { kind: 'any' }
      })
    ).toThrowError(AuthenticationRequiredError);
  });

  it('rejects a non-opaque actor id', () => {
    expect(() =>
      evaluateAccess(context({ actorId: 'actor 001!' }), {
        role: 'front_desk',
        accountActive: true,
        permission: 'complete_visit',
        scope: { kind: 'any' }
      })
    ).toThrowError(AuthenticationRequiredError);
  });

  it('keeps an assigned-patient action to assigned patients unless the role is broad', () => {
    const request: AccessRequest = {
      role: 'front_desk',
      accountActive: true,
      permission: 'decide_follow_up',
      scope: { kind: 'assigned_patient', patientId: 'patient_007' }
    };
    expect(() =>
      evaluateAccess(context(), request, {
        isAssignedManager: (id) => id === 'patient_007'
      })
    ).not.toThrow();
    expect(() =>
      evaluateAccess(context(), request, { isAssignedManager: () => false })
    ).toThrowError(AuthorizationDeniedError);
    // No predicate supplied → denied, never assumed.
    expect(() => evaluateAccess(context(), request)).toThrowError(
      AuthorizationDeniedError
    );
    // A manager has broad scope and needs no predicate.
    expect(() =>
      evaluateAccess(context(), { ...request, role: 'manager' })
    ).not.toThrow();
  });
});

describe('roles without accounts in this phase', () => {
  it.each(['consultant', 'physician', 'service_account'] as const)(
    'gives %s nothing until its rules are approved',
    (role) => {
      expect(CANDIDATE_ROLE_PERMISSIONS[role]).toEqual([]);
    }
  );
});

describe('MAINTAINER-ROLE-2026-12-15 system_admin grants', () => {
  const access =
    (role: AccessRequest['role'], permission: AccessRequest['permission']) =>
    () =>
      evaluateAccess(context(), {
        role,
        accountActive: true,
        permission,
        scope: { kind: 'any' }
      });

  it.each([
    'correct_no_show',
    'correct_arrival',
    'read_business_delivery',
    'export_business_data',
    'manage_business_retention',
    'manage_business_termination'
  ] as const)('allows system_admin to %s', (permission) => {
    expect(access('system_admin', permission)).not.toThrow();
    expect(access('manager', permission)).not.toThrow();
  });

  it('keeps confirming launch and final payment manager-only', () => {
    expect(access('system_admin', 'acknowledge_business_milestone')).toThrow(
      AuthorizationDeniedError
    );
    expect(access('manager', 'acknowledge_business_milestone')).not.toThrow();
  });

  it('keeps permanent deletion and legal hold manager-only (OWNER-CONFIRM-2026-12-23)', () => {
    expect(
      ROLES.filter((role) =>
        CANDIDATE_ROLE_PERMISSIONS[role].includes(
          'delete_or_hold_patient_records'
        )
      )
    ).toEqual(['manager']);
    expect(access('system_admin', 'delete_or_hold_patient_records')).toThrow(
      AuthorizationDeniedError
    );
    expect(access('manager', 'delete_or_hold_patient_records')).not.toThrow();
  });
});

describe('completion permission (D-006, MAINTAINER-ROLE-2026-12-15)', () => {
  const COMPLETERS = ['front_desk', 'manager', 'system_admin'];

  it('belongs to the front desk, the manager and the maintainer only', () => {
    expect(
      ROLES.filter((role) =>
        CANDIDATE_ROLE_PERMISSIONS[role].includes('complete_visit')
      ).sort()
    ).toEqual(COMPLETERS);
  });

  it.each(ROLES.map((role) => ({ role, allowed: COMPLETERS.includes(role) })))(
    'completing a visit as $role: allowed=$allowed',
    async ({ role, allowed }) => {
      const decision = createRbacAppointmentPolicy(
        () => role
      ).assertCanComplete(context({ verifiedPatientId: 'patient_001' }), {
        appointmentPatientId: 'patient_001'
      });
      if (allowed) await expect(decision).resolves.toBeUndefined();
      else
        await expect(decision).rejects.toBeInstanceOf(AuthorizationDeniedError);
    }
  );
});

describe('consultant permissions (DEMO-FOLLOWUP-2026-12-15)', () => {
  const holders = (permission: AccessRequest['permission']) =>
    ROLES.filter((role) =>
      CANDIDATE_ROLE_PERMISSIONS[role].includes(permission)
    ).sort();

  it('lets the three counter roles read and assign, and only managers manage', () => {
    expect(holders('read_consultants')).toEqual([
      'front_desk',
      'manager',
      'system_admin'
    ]);
    expect(holders('assign_consultant')).toEqual([
      'front_desk',
      'manager',
      'system_admin'
    ]);
    expect(holders('manage_consultants')).toEqual(['manager', 'system_admin']);
  });
});

describe('patient flag permission (DEMO-REQUESTS-2026-12-14)', () => {
  it('belongs to the manager and the maintainer only', () => {
    expect(
      ROLES.filter((role) =>
        CANDIDATE_ROLE_PERMISSIONS[role].includes('set_patient_flag')
      ).sort()
    ).toEqual(['manager', 'system_admin']);
  });
});

describe('identity review permission (IDENTITY-REVIEW-EXITS-2026-12-23)', () => {
  it('belongs to the front desk, the manager and the maintainer only', () => {
    expect(
      ROLES.filter((role) =>
        CANDIDATE_ROLE_PERMISSIONS[role].includes('resolve_identity_review')
      ).sort()
    ).toEqual(['front_desk', 'manager', 'system_admin']);
  });
});

describe('contact permission (CONTACT-TASKS-2026-12-17)', () => {
  it('belongs to the front desk, the manager and the maintainer only', () => {
    expect(
      ROLES.filter((role) =>
        CANDIDATE_ROLE_PERMISSIONS[role].includes('manage_contacts')
      ).sort()
    ).toEqual(['front_desk', 'manager', 'system_admin']);
  });
});

describe('pre-launch follow-up permission (OWNER-ANSWERS-2026-12-17)', () => {
  const PRE_LAUNCH_COMMAND = {
    ...CREATE_COMMAND,
    bookingKind: 'follow_up',
    intake: {
      name: '合成患者甲',
      phone: '0912000001',
      birthDate: '--01-15',
      nationality: 'domestic'
    },
    preLaunchPatient: true
  } as const;

  it('belongs to the front desk, the manager and the maintainer only', () => {
    expect(
      ROLES.filter((role) =>
        CANDIDATE_ROLE_PERMISSIONS[role].includes('create_pre_launch_follow_up')
      ).sort()
    ).toEqual(['front_desk', 'manager', 'system_admin']);
  });

  it.each(['front_desk', 'manager', 'system_admin'] as const)(
    'lets %s register it',
    async (role) => {
      await expect(
        createRbacAppointmentPolicy(() => role).assertCanCreate(
          context(),
          PRE_LAUNCH_COMMAND
        )
      ).resolves.toBeUndefined();
    }
  );

  it.each(
    ROLES.filter(
      (role) => !['front_desk', 'manager', 'system_admin'].includes(role)
    )
  )('refuses %s, even one that may create an appointment', async (role) => {
    await expect(
      createRbacAppointmentPolicy(() => role).assertCanCreate(
        context({ verifiedPatientId: 'patient_001' }),
        PRE_LAUNCH_COMMAND
      )
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
  });

  it('leaves an ordinary patient create alone', async () => {
    await expect(
      createRbacAppointmentPolicy(() => 'patient').assertCanCreate(
        context({ verifiedPatientId: 'patient_001' }),
        CREATE_COMMAND
      )
    ).resolves.toBeUndefined();
  });
});

describe('calendar delivery failures permission (OWNER-ANSWERS-2026-12-17)', () => {
  it('belongs to the manager and the maintainer only', () => {
    expect(
      ROLES.filter((role) =>
        CANDIDATE_ROLE_PERMISSIONS[role].includes(
          'read_calendar_delivery_failures'
        )
      ).sort()
    ).toEqual(['manager', 'system_admin']);
    // The calendar page asks for the list by this same set of roles.
    expect([...CALENDAR_DELIVERY_FAILURE_ROLES].sort()).toEqual([
      'manager',
      'system_admin'
    ]);
  });
});

describe('announcement permission (OWNER-ANSWERS-2026-12-17)', () => {
  it('belongs to managers and maintainers only', () => {
    expect(
      ROLES.filter((role) =>
        CANDIDATE_ROLE_PERMISSIONS[role].includes('manage_announcement')
      ).sort()
    ).toEqual(['manager', 'system_admin']);
  });
});

describe('createRbacAppointmentPolicy', () => {
  it('permits a front-desk create', async () => {
    const policy = createRbacAppointmentPolicy(() => 'front_desk');
    await expect(
      policy.assertCanCreate(context(), CREATE_COMMAND)
    ).resolves.toBeUndefined();
  });

  it('permits a patient creating their own booking', async () => {
    const policy = createRbacAppointmentPolicy(() => 'patient');
    await expect(
      policy.assertCanCreate(
        context({ verifiedPatientId: 'patient_001' }),
        CREATE_COMMAND
      )
    ).resolves.toBeUndefined();
  });

  it('rejects a role without create permission', async () => {
    const policy = createRbacAppointmentPolicy(() => 'auditor');
    await expect(
      policy.assertCanCreate(context(), CREATE_COMMAND)
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
  });
});
