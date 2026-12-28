import { describe, expect, it, vi } from 'vitest';

import type { AuthenticationContext } from '../../auth/authentication-context.js';
import {
  createConsultantAuthorizationPolicy,
  createContactAuthorizationPolicy,
  createRbacAppointmentPolicy,
  createScheduleAuthorizationPolicy
} from './rbac-appointment-policy.js';
import {
  AuthorizationDeniedError,
  mapErrorToApiResponse
} from '../errors/api-error.js';
import { CANDIDATE_ROLE_PERMISSIONS, type CandidateRole } from './rbac.js';

const COMMAND = {} as never;

function policyFor(role: CandidateRole) {
  return createRbacAppointmentPolicy(() => role);
}

function context(
  overrides: Partial<AuthenticationContext> = {}
): AuthenticationContext {
  return {
    actorId: 'actor_001',
    actorRole: 'opaque_role_from_idp',
    ...overrides
  };
}

describe('createRbacAppointmentPolicy', () => {
  it('scopes a verified patient to their own bookings', async () => {
    await expect(
      policyFor('patient').assertCanCreate(
        context({ verifiedPatientId: 'patient_001' }),
        COMMAND
      )
    ).resolves.toBeUndefined();
  });

  it('denies a patient with no verified identity instead of widening the scope', async () => {
    // 這是 fail-open 的回歸測試。先前缺少 verifiedPatientId 時會落到
    // `{ kind: 'any' }`——而 patient 本來就持有 create_appointment，於是「無法證明
    // 自己是誰」反而變成「可以替任何人預約」。授權策略必須自己站得住，不能倚賴
    // 上游的 application service 剛好先擋掉。
    await expect(
      policyFor('patient').assertCanCreate(context(), COMMAND)
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
  });

  it('maps that denial to 403, never to a 500', async () => {
    const error = await policyFor('patient')
      .assertCanCreate(context(), COMMAND)
      .catch((reason: unknown) => reason);

    expect(mapErrorToApiResponse(error, 'corr_001').status).toBe(403);
  });

  it('lets staff create against the clinic-wide scope', async () => {
    await expect(
      policyFor('front_desk').assertCanCreate(context(), COMMAND)
    ).resolves.toBeUndefined();
  });

  it('denies a role that holds no create permission', async () => {
    await expect(
      policyFor('auditor').assertCanCreate(context(), COMMAND)
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
  });

  it('scopes a verified patient reschedule to their own bookings', async () => {
    await expect(
      policyFor('patient').assertCanReschedule(
        context({ verifiedPatientId: 'patient_001' }),
        { appointmentPatientId: 'patient_001' }
      )
    ).resolves.toBeUndefined();
  });

  it('denies a patient rescheduling another patient resource', async () => {
    await expect(
      policyFor('patient').assertCanReschedule(
        context({ verifiedPatientId: 'patient_001' }),
        { appointmentPatientId: 'patient_002' }
      )
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
  });

  it('denies a patient reschedule with no verified identity', async () => {
    await expect(
      policyFor('patient').assertCanReschedule(context(), {})
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
  });

  it('denies a patient reschedule when the appointment owner is unknown', async () => {
    await expect(
      policyFor('patient').assertCanReschedule(
        context({ verifiedPatientId: 'patient_001' }),
        {}
      )
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
  });

  it('lets staff reschedule against the clinic-wide scope', async () => {
    await expect(
      policyFor('front_desk').assertCanReschedule(context(), {})
    ).resolves.toBeUndefined();
  });

  it('scopes a verified patient cancel and query to their own bookings', async () => {
    const own = { appointmentPatientId: 'patient_001' };
    const patient = context({ verifiedPatientId: 'patient_001' });
    await expect(
      policyFor('patient').assertCanCancel(patient, own)
    ).resolves.toBeUndefined();
    await expect(
      policyFor('patient').assertCanQuery(patient, own)
    ).resolves.toBeUndefined();
  });

  it('denies a patient cancelling or querying another patient resource', async () => {
    const other = { appointmentPatientId: 'patient_002' };
    const patient = context({ verifiedPatientId: 'patient_001' });
    await expect(
      policyFor('patient').assertCanCancel(patient, other)
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
    await expect(
      policyFor('patient').assertCanQuery(patient, other)
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
  });

  it('lets staff cancel and query against the clinic-wide scope', async () => {
    await expect(
      policyFor('front_desk').assertCanCancel(context(), {})
    ).resolves.toBeUndefined();
    await expect(
      policyFor('front_desk').assertCanQuery(context(), {})
    ).resolves.toBeUndefined();
  });

  it('denies a physician from cancelling or querying', async () => {
    await expect(
      policyFor('physician').assertCanCancel(context(), {})
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
    await expect(
      policyFor('physician').assertCanQuery(context(), {})
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
  });

  it('denies a physician from rescheduling', async () => {
    await expect(
      policyFor('physician').assertCanReschedule(context(), {})
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
  });

  it('lets front-desk complete and denies a patient or physician', async () => {
    await expect(
      policyFor('front_desk').assertCanComplete(context(), {})
    ).resolves.toBeUndefined();
    await expect(
      policyFor('patient').assertCanComplete(
        context({ verifiedPatientId: 'patient_001' }),
        { appointmentPatientId: 'patient_001' }
      )
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
    await expect(
      policyFor('physician').assertCanComplete(context(), {})
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
  });

  it('lets front-desk decide follow-up and denies a patient, consultant or physician', async () => {
    await expect(
      policyFor('front_desk').assertCanDecideFollowUp(context(), {})
    ).resolves.toBeUndefined();
    await expect(
      policyFor('consultant').assertCanDecideFollowUp(context(), {})
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
    await expect(
      policyFor('patient').assertCanDecideFollowUp(
        context({ verifiedPatientId: 'patient_001' }),
        { appointmentPatientId: 'patient_001' }
      )
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
    await expect(
      policyFor('physician').assertCanDecideFollowUp(context(), {})
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
  });

  it('lets front-desk and manager update the counter note; denies others', async () => {
    for (const role of ['front_desk', 'manager'] as const) {
      await expect(
        policyFor(role).assertCanUpdateNotes(context())
      ).resolves.toBeUndefined();
    }
    for (const role of ['patient', 'physician', 'auditor'] as const) {
      await expect(
        policyFor(role).assertCanUpdateNotes(
          context({ verifiedPatientId: 'patient_001' })
        )
      ).rejects.toBeInstanceOf(AuthorizationDeniedError);
    }
  });

  it('lets the counter assign a consultant; denies patients and other roles', async () => {
    for (const role of ['front_desk', 'manager', 'system_admin'] as const)
      await expect(
        policyFor(role).assertCanAssignConsultant(context())
      ).resolves.toBeUndefined();
    for (const role of ['patient', 'consultant', 'physician'] as const)
      await expect(
        policyFor(role).assertCanAssignConsultant(
          context({ verifiedPatientId: 'patient_001' })
        )
      ).rejects.toBeInstanceOf(AuthorizationDeniedError);
  });

  it('lets only managers flag a patient', async () => {
    for (const role of ['manager', 'system_admin'] as const)
      await expect(
        policyFor(role).assertCanSetPatientFlag(context())
      ).resolves.toBeUndefined();
    for (const role of [
      'patient',
      'front_desk',
      'consultant',
      'physician',
      'auditor'
    ] as const)
      await expect(
        policyFor(role).assertCanSetPatientFlag(
          context({ verifiedPatientId: 'patient_001' })
        )
      ).rejects.toBeInstanceOf(AuthorizationDeniedError);
  });

  it('lets the three counter roles settle an identity review and denies every other role', async () => {
    const roles = Object.keys(CANDIDATE_ROLE_PERMISSIONS) as CandidateRole[];
    const allowed: CandidateRole[] = ['front_desk', 'manager', 'system_admin'];
    for (const role of allowed)
      await expect(
        policyFor(role).assertCanResolveIdentityReview(context())
      ).resolves.toBeUndefined();
    for (const role of roles.filter((other) => !allowed.includes(other)))
      await expect(
        policyFor(role).assertCanResolveIdentityReview(
          context({ verifiedPatientId: 'patient_001' })
        )
      ).rejects.toBeInstanceOf(AuthorizationDeniedError);
  });

  it('lets the counter read the consultant roster and only managers change it', async () => {
    const roster = (role: CandidateRole) =>
      createConsultantAuthorizationPolicy(() => role);
    for (const role of ['manager', 'system_admin'] as const) {
      await expect(
        roster(role).assertCanRead(context())
      ).resolves.toBeUndefined();
      await expect(
        roster(role).assertCanManage(context())
      ).resolves.toBeUndefined();
    }
    await expect(
      roster('front_desk').assertCanRead(context())
    ).resolves.toBeUndefined();
    await expect(
      roster('front_desk').assertCanManage(context())
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
    await expect(
      roster('patient').assertCanRead(
        context({ verifiedPatientId: 'patient_001' })
      )
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
  });

  it('lets the three counter roles manage contacts and denies every other role (CONTACT-TASKS-2026-12-17)', async () => {
    const contacts = (role: CandidateRole) =>
      createContactAuthorizationPolicy(() => role);
    for (const role of ['front_desk', 'manager', 'system_admin'] as const)
      await expect(
        contacts(role).assertCanManage(context())
      ).resolves.toBeUndefined();
    for (const role of [
      'consultant',
      'physician',
      'auditor',
      'service_account'
    ] as const)
      await expect(
        contacts(role).assertCanManage(context())
      ).rejects.toBeInstanceOf(AuthorizationDeniedError);
    await expect(
      contacts('patient').assertCanManage(
        context({ verifiedPatientId: 'patient_001' })
      )
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
  });

  it('lets a manager delete and denies the front desk', async () => {
    await expect(
      policyFor('manager').assertCanDelete(context())
    ).resolves.toBeUndefined();
    await expect(
      policyFor('front_desk').assertCanDelete(context())
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
  });

  it('lets only a manager or the system_admin maintainer correct a no-show (C-03, MAINTAINER-ROLE-2026-12-15)', async () => {
    for (const role of ['manager', 'system_admin'] as const)
      await expect(
        policyFor(role).assertCanCorrectNoShow(context())
      ).resolves.toBeUndefined();
    for (const role of [
      'front_desk',
      'consultant',
      'physician',
      'patient',
      'auditor',
      'service_account'
    ] as const) {
      await expect(
        policyFor(role).assertCanCorrectNoShow(context())
      ).rejects.toBeInstanceOf(AuthorizationDeniedError);
    }
  });

  it('lets only a manager or the system_admin maintainer correct an arrival (OWNER-ANSWERS-2026-12-17)', async () => {
    for (const role of ['manager', 'system_admin'] as const)
      await expect(
        policyFor(role).assertCanCorrectArrival(context())
      ).resolves.toBeUndefined();
    for (const role of [
      'front_desk',
      'consultant',
      'physician',
      'patient',
      'auditor',
      'service_account'
    ] as const) {
      await expect(
        policyFor(role).assertCanCorrectArrival(context())
      ).rejects.toBeInstanceOf(AuthorizationDeniedError);
    }
  });

  it('resolves the opaque role through the injected resolver rather than guessing', async () => {
    const resolveRole = vi.fn<
      (context: AuthenticationContext) => CandidateRole
    >(() => 'front_desk');
    const authentication = context();

    await createRbacAppointmentPolicy(resolveRole).assertCanCreate(
      authentication,
      COMMAND
    );

    expect(resolveRole).toHaveBeenCalledWith(authentication);
  });
});

describe('who may read that nobody reached the patient', () => {
  it('is exactly who may work the contact list, and a refusal is only "no"', async () => {
    for (const role of Object.keys(
      CANDIDATE_ROLE_PERMISSIONS
    ) as CandidateRole[])
      expect(
        await policyFor(role).mayReadContactResults?.(context()),
        role
      ).toBe(['front_desk', 'manager', 'system_admin'].includes(role));
  });
});

describe('createScheduleAuthorizationPolicy grid read', () => {
  it('keeps the WP-B5-1A create_appointment gate, with no independent grid-read permission', async () => {
    for (const role of Object.keys(
      CANDIDATE_ROLE_PERMISSIONS
    ) as CandidateRole[]) {
      const permissions = CANDIDATE_ROLE_PERMISSIONS[role];
      const allowed = [
        'patient',
        'front_desk',
        'manager',
        'system_admin'
      ].includes(role);
      expect(permissions).not.toContain('read_schedule_grid');
      expect(permissions.includes('create_appointment')).toBe(allowed);
      const outcome = createScheduleAuthorizationPolicy(
        () => role
      ).assertCanReadGrid(context());
      if (allowed) await expect(outcome).resolves.toBeUndefined();
      else
        await expect(outcome).rejects.toBeInstanceOf(AuthorizationDeniedError);
    }
  });
});
