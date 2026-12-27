import { NotFoundException } from '@nestjs/common';
import {
  ROLES,
  resolveApprovedBusinessDeliveryPolicy
} from '@beauessence/domain';
import type {
  PatientArchivedResponse,
  PatientIdentityCandidatesResponse,
  PatientIdentityConfirmedResponse,
  PatientLegalHoldResponse,
  PatientPermanentlyDeletedResponse,
  PatientRestoredResponse,
  PendingPatientDeletionResponse
} from '@beauessence/contracts';
import { ZodError } from 'zod';
import { describe, expect, it, vi } from 'vitest';

import type { AuthenticationContext } from '../auth/authentication-context.js';
import type { PassedSensitiveCheck } from '../auth/step-up/sensitive-operation-gate.js';
import type {
  ArchivePatientCommand,
  ConfirmArchivedIdentityCommand,
  PermanentlyDeletePatientCommand,
  RestorePatientCommand,
  SetPatientLegalHoldCommand
} from '../firestore/business-delivery-retention.repository.js';
import { CANDIDATE_ROLE_PERMISSIONS } from '../platform/authorization/rbac.js';
import {
  AuthenticationRequiredError,
  AuthorizationDeniedError
} from '../platform/errors/api-error.js';
import type { BusinessDeliveryConfig } from './business-delivery.config.js';
import { BusinessRetentionApplicationService } from './business-retention.application-service.js';
import type { BusinessRetentionRepositoryPort } from './business-retention.application-service.js';
import {
  decodePendingDeletionCursor,
  encodePendingDeletionCursor
} from './pending-deletion-cursor.js';
import { PASSED_CHECK } from '../../../../tests/helpers/passed-check.js';

const POLICY = resolveApprovedBusinessDeliveryPolicy(
  'BD-POLICY-2026-09-29',
  'internal_synthetic'
);
const NOW = '2030-10-20T00:00:00.000Z';
const ENABLED: BusinessDeliveryConfig = {
  enabled: true,
  policy: POLICY,
  scope: 'internal_synthetic',
  observedSince: '2030-09-01T00:00:00.000Z'
};
const PATIENT_ID = 'patient_ret_1';
const ARCHIVED: PatientArchivedResponse = {
  patientId: PATIENT_ID,
  state: 'archived',
  restorableUntil: '2030-11-19T00:00:00.000Z'
};
const RESTORED: PatientRestoredResponse = {
  patientId: PATIENT_ID,
  state: 'active'
};
const PROVISIONAL_ID = 'patient_ret_provisional';
const CONFIRMED: PatientIdentityConfirmedResponse = {
  patientId: PATIENT_ID,
  provisionalPatientId: PROVISIONAL_ID,
  state: 'active'
};
const CANDIDATES: PatientIdentityCandidatesResponse = {
  patientId: PROVISIONAL_ID,
  candidates: [
    {
      patientId: PATIENT_ID,
      archivedAt: '2030-10-01T00:00:00.000Z',
      legalHold: false
    }
  ]
};
const DELETED: PatientPermanentlyDeletedResponse = {
  patientId: PATIENT_ID,
  state: 'deleted',
  layers: {
    patients: 1,
    appointments: 0,
    patient_booking_guards: 0,
    patient_follow_up_states: 0,
    return_sessions: 0,
    follow_ups: 0,
    patient_lookup_index_v2: 0
  }
};
const HELD: PatientLegalHoldResponse = {
  patientId: PATIENT_ID,
  legalHold: true
};
const PENDING: PendingPatientDeletionResponse = {
  patients: [
    {
      patientId: PATIENT_ID,
      archivedAt: '2030-10-01T00:00:00.000Z',
      restorableUntil: '2030-10-31T00:00:00.000Z',
      legalHold: false
    }
  ]
};

const managers = ROLES.filter((role) =>
  CANDIDATE_ROLE_PERMISSIONS[role].includes('manage_business_retention')
);
const MANAGER = managers[0]!;

function staff(actorRole: string): AuthenticationContext {
  return { actorId: 'staff_uid_ret_1', actorRole };
}

function setup(
  config: BusinessDeliveryConfig = ENABLED,
  reauthenticate: () => Promise<PassedSensitiveCheck> = () =>
    Promise.resolve(PASSED_CHECK)
) {
  const calls: {
    archive: ArchivePatientCommand[];
    restore: RestorePatientCommand[];
    confirm: ConfirmArchivedIdentityCommand[];
    candidates: string[];
    permanentlyDelete: PermanentlyDeletePatientCommand[];
    setLegalHold: SetPatientLegalHoldCommand[];
    pendingDeletion: string[];
  } = {
    archive: [],
    restore: [],
    confirm: [],
    candidates: [],
    permanentlyDelete: [],
    setLegalHold: [],
    pendingDeletion: []
  };
  const repository: BusinessRetentionRepositoryPort = {
    archive: vi.fn((command) => {
      calls.archive.push(command);
      return Promise.resolve(ARCHIVED);
    }),
    restore: vi.fn((command) => {
      calls.restore.push(command);
      return Promise.resolve(RESTORED);
    }),
    confirmArchivedIdentity: vi.fn((command) => {
      calls.confirm.push(command);
      return Promise.resolve(CONFIRMED);
    }),
    identityCandidates: vi.fn((patientId) => {
      calls.candidates.push(patientId);
      return Promise.resolve(CANDIDATES);
    }),
    permanentlyDelete: vi.fn((command) => {
      calls.permanentlyDelete.push(command);
      return Promise.resolve(DELETED);
    }),
    setLegalHold: vi.fn((command) => {
      calls.setLegalHold.push(command);
      return Promise.resolve(HELD);
    }),
    pendingDeletion: vi.fn((now) => {
      calls.pendingDeletion.push(now);
      return Promise.resolve(PENDING);
    }),
    searchPatients: vi.fn(() => Promise.resolve({ patients: [] })),
    identityReviews: vi.fn(() => Promise.resolve({ patients: [] }))
  };
  const assertFresh = vi.fn(reauthenticate);
  const assertServerStepUp = vi.fn(() => Promise.resolve(PASSED_CHECK));
  const service = new BusinessRetentionApplicationService(
    config,
    repository,
    { assertFresh, assertServerStepUp },
    () => NOW
  );
  return { service, repository, calls, assertFresh, assertServerStepUp };
}

const confirmRequest = {
  idempotencyKey: 'confirm-identity-key-01',
  provisionalPatientId: PROVISIONAL_ID,
  archivedPatientId: PATIENT_ID,
  reasonCode: 'duplicate_record'
};

const patientRequest = {
  idempotencyKey: 'retention-key-000001',
  patientId: PATIENT_ID
};

describe('BusinessRetentionApplicationService authorization', () => {
  it('grants retention operations to manager and system_admin (MAINTAINER-ROLE-2026-12-15)', () => {
    expect(managers).toEqual(['manager', 'system_admin']);
    expect(POLICY.retention).toEqual({ recoverableDays: 30 });
  });

  // OWNER-CONFIRM-2026-12-23: permanent deletion and legal hold are the manager's alone.
  describe('permanent deletion and legal hold', () => {
    const deletion = { ...patientRequest, reasonCode: 'patient_request' };
    const holding = { ...patientRequest, hold: true, reasonCode: 'other' };
    type Service = ReturnType<typeof setup>['service'];
    const operations: readonly (readonly [
      string,
      unknown,
      (service: Service, body: unknown, role: string) => Promise<unknown>
    ])[] = [
      [
        'permanent deletion',
        deletion,
        (service, body, role) =>
          service.permanentlyDelete(body, 'fresh', staff(role))
      ],
      [
        'setting a hold',
        holding,
        (service, body, role) =>
          service.setLegalHold(body, 'fresh', staff(role))
      ],
      [
        'clearing a hold',
        { ...holding, hold: false },
        (service, body, role) =>
          service.setLegalHold(body, 'fresh', staff(role))
      ]
    ];

    it.each(operations)(
      'refuses %s to system_admin before the body, the re-authentication or storage',
      async (_label, body, run) => {
        const { service, repository, assertFresh, assertServerStepUp } =
          setup();
        for (const sent of [body, {}])
          await expect(
            run(service, sent, 'system_admin')
          ).rejects.toBeInstanceOf(AuthorizationDeniedError);
        expect(assertFresh).not.toHaveBeenCalled();
        expect(assertServerStepUp).not.toHaveBeenCalled();
        for (const method of Object.values(repository))
          expect(method).not.toHaveBeenCalled();
      }
    );

    it.each(operations)(
      'answers 404 for %s to system_admin while the feature is off',
      async (_label, body, run) => {
        const { service } = setup({ enabled: false });
        await expect(run(service, body, 'system_admin')).rejects.toBeInstanceOf(
          NotFoundException
        );
      }
    );

    it.each(operations)('still allows %s to the manager', async (...row) => {
      const [, body, run] = row;
      const { service, calls } = setup();
      await run(service, body, 'manager');
      expect([...calls.permanentlyDelete, ...calls.setLegalHold]).toEqual([
        expect.objectContaining(body as object)
      ]);
    });

    it('leaves archive, restore and the pending list with system_admin', async () => {
      const { service } = setup();
      const maintainer = staff('system_admin');
      await expect(
        service.archive(patientRequest, 'fresh', maintainer)
      ).resolves.toEqual(ARCHIVED);
      await expect(
        service.restore(patientRequest, maintainer)
      ).resolves.toEqual(RESTORED);
      await expect(service.pendingDeletion(maintainer)).resolves.toEqual(
        PENDING
      );
    });
  });

  it('lets system_admin list identity candidates', async () => {
    const { service } = setup();
    await expect(
      service.identityCandidates(PROVISIONAL_ID, staff('system_admin'))
    ).resolves.toEqual(CANDIDATES);
  });

  it.each(ROLES.filter((role) => !managers.includes(role)))(
    'denies the %s role before storage access',
    async (role) => {
      const { service, repository } = setup();
      await expect(
        service.archive(patientRequest, 'fresh', staff(role))
      ).rejects.toBeInstanceOf(AuthorizationDeniedError);
      await expect(
        service.restore(patientRequest, staff(role))
      ).rejects.toBeInstanceOf(AuthorizationDeniedError);
      await expect(
        service.permanentlyDelete(
          { ...patientRequest, reasonCode: 'patient_request' },
          'fresh',
          staff(role)
        )
      ).rejects.toBeInstanceOf(AuthorizationDeniedError);
      await expect(
        service.setLegalHold(
          { ...patientRequest, hold: true, reasonCode: 'other' },
          'fresh',
          staff(role)
        )
      ).rejects.toBeInstanceOf(AuthorizationDeniedError);
      await expect(service.pendingDeletion(staff(role))).rejects.toBeInstanceOf(
        AuthorizationDeniedError
      );
      await expect(
        service.confirmArchivedIdentity(confirmRequest, staff(role))
      ).rejects.toBeInstanceOf(AuthorizationDeniedError);
      await expect(
        service.identityCandidates(PROVISIONAL_ID, staff(role))
      ).rejects.toBeInstanceOf(AuthorizationDeniedError);
      expect(repository.confirmArchivedIdentity).not.toHaveBeenCalled();
      expect(repository.identityCandidates).not.toHaveBeenCalled();
      expect(repository.archive).not.toHaveBeenCalled();
      expect(repository.restore).not.toHaveBeenCalled();
      expect(repository.permanentlyDelete).not.toHaveBeenCalled();
      expect(repository.setLegalHold).not.toHaveBeenCalled();
      expect(repository.pendingDeletion).not.toHaveBeenCalled();
    }
  );

  it.each(ROLES.filter((role) => !managers.includes(role)))(
    'denies patient search and identity reviews to the %s role',
    async (role) => {
      const { service, repository } = setup();
      await expect(
        service.searchPatients({ q: '陳雅婷' }, staff(role))
      ).rejects.toBeInstanceOf(AuthorizationDeniedError);
      await expect(service.identityReviews(staff(role))).rejects.toBeInstanceOf(
        AuthorizationDeniedError
      );
      expect(repository.searchPatients).not.toHaveBeenCalled();
      expect(repository.identityReviews).not.toHaveBeenCalled();
    }
  );

  it('lets a manager search, rejecting an empty or over-long query first', async () => {
    const { service, repository } = setup();
    await service.searchPatients({ q: '陳雅婷' }, staff(MANAGER));
    expect(repository.searchPatients).toHaveBeenCalledWith({
      query: '陳雅婷',
      actorRef: expect.stringMatching(/^[a-f0-9]{64}$/),
      now: NOW
    });
    for (const bad of [
      { q: '' },
      { q: '   ' },
      undefined,
      { q: 'x'.repeat(31) },
      'synthetic',
      { q: '陳雅婷', extra: true }
    ]) {
      await expect(
        service.searchPatients(bad, staff(MANAGER))
      ).rejects.toBeInstanceOf(ZodError);
    }
    expect(repository.searchPatients).toHaveBeenCalledOnce();
  });

  it('answers 404 before other work when the feature is disabled', async () => {
    const { service, repository, assertFresh } = setup({ enabled: false });
    await expect(
      service.archive(patientRequest, 'fresh', staff(MANAGER))
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.pendingDeletion(staff(MANAGER))
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.confirmArchivedIdentity(confirmRequest, staff(MANAGER))
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.identityCandidates(PROVISIONAL_ID, staff(MANAGER))
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(assertFresh).not.toHaveBeenCalled();
    expect(repository.archive).not.toHaveBeenCalled();
    expect(repository.pendingDeletion).not.toHaveBeenCalled();
    expect(repository.confirmArchivedIdentity).not.toHaveBeenCalled();
    expect(repository.identityCandidates).not.toHaveBeenCalled();
  });
});

describe('BusinessRetentionApplicationService operations', () => {
  it('requires re-authentication before archiving and passes only server actor data', async () => {
    const denied = setup(ENABLED, () =>
      Promise.reject(new AuthenticationRequiredError())
    );
    await expect(
      denied.service.archive(patientRequest, undefined, staff(MANAGER))
    ).rejects.toBeInstanceOf(AuthenticationRequiredError);
    expect(denied.repository.archive).not.toHaveBeenCalled();

    const { service, calls, assertFresh } = setup();
    await expect(
      service.archive(patientRequest, 'fresh-token', staff(MANAGER))
    ).resolves.toEqual(ARCHIVED);
    expect(assertFresh).toHaveBeenCalledWith({
      idToken: 'fresh-token',
      actorId: 'staff_uid_ret_1',
      now: NOW,
      maxAgeSeconds: 600
    });
    expect(calls.archive[0]).toMatchObject({
      ...patientRequest,
      actorRef: expect.stringMatching(/^[a-f0-9]{64}$/),
      now: NOW,
      scope: 'internal_synthetic',
      policy: POLICY
    });
  });

  it('does not require re-authentication to restore', async () => {
    const { service, calls, assertFresh } = setup();
    await expect(
      service.restore(patientRequest, staff(MANAGER))
    ).resolves.toEqual(RESTORED);
    expect(assertFresh).not.toHaveBeenCalled();
    expect(calls.restore[0]).toMatchObject({
      ...patientRequest,
      scope: 'internal_synthetic',
      policy: POLICY
    });
  });

  it.each([true, false])(
    'requires re-authentication before a legal hold is set to %s',
    async (hold) => {
      const request = { ...patientRequest, hold, reasonCode: 'other' };
      const denied = setup(ENABLED, () =>
        Promise.reject(new AuthorizationDeniedError())
      );
      await expect(
        denied.service.setLegalHold(request, undefined, staff(MANAGER))
      ).rejects.toBeInstanceOf(AuthorizationDeniedError);
      expect(denied.repository.setLegalHold).not.toHaveBeenCalled();

      const { service, calls, assertFresh } = setup();
      await expect(
        service.setLegalHold(request, 'fresh-token', staff(MANAGER))
      ).resolves.toEqual(HELD);
      expect(assertFresh).toHaveBeenCalledWith({
        idToken: 'fresh-token',
        actorId: 'staff_uid_ret_1',
        now: NOW,
        maxAgeSeconds: 600,
        reauthRefusal: 'denied'
      });
      expect(calls.setLegalHold).toEqual([expect.objectContaining(request)]);
    }
  );

  it('reauthenticates and validates the reason before permanent deletion', async () => {
    const { service, calls, assertFresh } = setup();
    await expect(
      service.permanentlyDelete(
        { ...patientRequest, reasonCode: 'patient_request' },
        'fresh-token',
        staff(MANAGER)
      )
    ).resolves.toEqual(DELETED);
    expect(assertFresh).toHaveBeenCalledOnce();
    expect(calls.permanentlyDelete[0]).toMatchObject({
      ...patientRequest,
      reasonCode: 'patient_request',
      scope: 'internal_synthetic'
    });
    await expect(
      service.permanentlyDelete(
        { ...patientRequest, reasonCode: 'arbitrary' },
        'fresh-token',
        staff(MANAGER)
      )
    ).rejects.toBeInstanceOf(ZodError);
  });

  it('confirms an archived identity with the server actor, no re-authentication and no client-chosen audit fields', async () => {
    const { service, calls, assertFresh } = setup();
    await expect(
      service.confirmArchivedIdentity(confirmRequest, staff(MANAGER))
    ).resolves.toEqual(CONFIRMED);
    expect(assertFresh).not.toHaveBeenCalled();
    expect(calls.confirm[0]).toMatchObject({
      idempotencyKey: confirmRequest.idempotencyKey,
      patientId: PATIENT_ID,
      provisionalPatientId: PROVISIONAL_ID,
      reasonCode: 'duplicate_record',
      actorRef: expect.stringMatching(/^[a-f0-9]{64}$/),
      now: NOW,
      scope: 'internal_synthetic',
      policy: POLICY
    });
  });

  it.each([
    ['the system-only expiry reason', { reasonCode: 'retention_expired' }],
    ['an unknown reason', { reasonCode: 'arbitrary' }],
    ['a client-supplied actor', { actorRef: 'x'.repeat(64) }],
    ['a client-supplied archive list', { pendingArchivedPatientIds: ['a'] }],
    ['a non-opaque candidate id', { archivedPatientId: '../patients/x' }]
  ])('rejects %s before storage access', async (_label, extra) => {
    const { service, repository } = setup();
    await expect(
      service.confirmArchivedIdentity(
        { ...confirmRequest, ...extra },
        staff(MANAGER)
      )
    ).rejects.toBeInstanceOf(ZodError);
    expect(repository.confirmArchivedIdentity).not.toHaveBeenCalled();
  });

  it('lists identity candidates for managers only and validates the opaque id', async () => {
    const { service, calls } = setup();
    await expect(
      service.identityCandidates(PROVISIONAL_ID, staff(MANAGER))
    ).resolves.toEqual(CANDIDATES);
    expect(calls.candidates).toEqual([PROVISIONAL_ID]);
    await expect(
      service.identityCandidates('../x', staff(MANAGER))
    ).rejects.toBeInstanceOf(ZodError);
    await expect(
      service.identityCandidates(undefined, staff(MANAGER))
    ).rejects.toBeInstanceOf(ZodError);
  });

  it('returns pending deletion records', async () => {
    const { service, calls } = setup();
    await expect(service.pendingDeletion(staff(MANAGER))).resolves.toEqual(
      PENDING
    );
    expect(calls.pendingDeletion).toEqual([NOW]);
  });
});

// A03 (SOL-RETENTION): the manual-review list read every expired archived
// patient in one unbounded query. Auto-archive keeps archiving and nothing is
// auto-deleted, so that list only grows. It now pages, with the cursor in the
// x-next-cursor header and the body left as { patients }.
describe('BusinessRetentionApplicationService pending-deletion paging', () => {
  const NEXT = {
    restorableUntil: '2030-10-31T00:00:00.000Z',
    patientId: PATIENT_ID
  };

  it('asks the repository for one bounded page and turns its position into a cursor', async () => {
    const { service, repository } = setup();
    vi.mocked(repository.pendingDeletion).mockResolvedValueOnce({
      patients: PENDING.patients,
      next: NEXT
    });

    const page = await service.pendingDeletionPage(staff(MANAGER), {
      limit: '2'
    });

    expect(repository.pendingDeletion).toHaveBeenCalledWith(NOW, { limit: 2 });
    expect(page.response).toEqual(PENDING);
    expect(Object.keys(page.response)).toEqual(['patients']);
    expect(decodePendingDeletionCursor(page.nextCursor as string)).toEqual(
      NEXT
    );
  });

  it('continues after a cursor and reports no cursor on the last page', async () => {
    const { service, repository } = setup();

    const page = await service.pendingDeletionPage(staff(MANAGER), {
      cursor: encodePendingDeletionCursor(NEXT)
    });

    expect(repository.pendingDeletion).toHaveBeenCalledWith(NOW, {
      after: NEXT
    });
    expect(page.nextCursor).toBeUndefined();
    expect(page.response).toEqual(PENDING);
  });

  it('refuses a bad limit, cursor or extra field before reading', async () => {
    const { service, repository } = setup();

    for (const query of [
      { limit: '0' },
      { limit: '101' },
      { limit: 'many' },
      { cursor: 'a/b' },
      { patientId: PATIENT_ID }
    ])
      await expect(
        service.pendingDeletionPage(staff(MANAGER), query)
      ).rejects.toBeInstanceOf(ZodError);
    // Well-formed text that is not a position this service issued.
    await expect(
      service.pendingDeletionPage(staff(MANAGER), { cursor: 'e30' })
    ).rejects.toMatchObject({ code: 'INVALID_VALUE' });
    expect(repository.pendingDeletion).not.toHaveBeenCalled();
  });

  it('checks the feature and the role before it looks at the cursor', async () => {
    const off = setup({ enabled: false });
    await expect(
      off.service.pendingDeletionPage(staff(MANAGER), { cursor: 'a/b' })
    ).rejects.toBeInstanceOf(NotFoundException);
    const denied = setup();
    const nonManager = ROLES.find((role) => !managers.includes(role)) ?? '';
    await expect(
      denied.service.pendingDeletionPage(staff(nonManager), { cursor: 'a/b' })
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
    expect(off.repository.pendingDeletion).not.toHaveBeenCalled();
    expect(denied.repository.pendingDeletion).not.toHaveBeenCalled();
  });
});
