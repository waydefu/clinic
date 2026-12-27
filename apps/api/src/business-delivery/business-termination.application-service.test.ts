import { NotFoundException } from '@nestjs/common';
import {
  ROLES,
  resolveApprovedBusinessDeliveryPolicy
} from '@beauessence/domain';
import {
  BusinessTerminationListResponseSchema,
  type BusinessTerminationResponse,
  type BusinessTerminationAcknowledgementRequest
} from '@beauessence/contracts';
import { ZodError } from 'zod';
import { describe, expect, it, vi } from 'vitest';

import type { AuthenticationContext } from '../auth/authentication-context.js';
import type { PassedSensitiveCheck } from '../auth/step-up/sensitive-operation-gate.js';
import type {
  AcknowledgeTerminationCommand,
  CancelTerminationCommand,
  CloseTerminationCommand,
  CreateTerminationCommand
} from '../firestore/business-delivery-termination.repository.js';
import { admitResponse } from '../platform/contracts/response-contract.js';
import { CANDIDATE_ROLE_PERMISSIONS } from '../platform/authorization/rbac.js';
import {
  AuthenticationRequiredError,
  AuthorizationDeniedError
} from '../platform/errors/api-error.js';
import type { BusinessDeliveryConfig } from './business-delivery.config.js';
import { BusinessTerminationApplicationService } from './business-termination.application-service.js';
import { PASSED_CHECK } from '../../../../tests/helpers/passed-check.js';

const POLICY = resolveApprovedBusinessDeliveryPolicy(
  'BD-POLICY-2026-09-29',
  'internal_synthetic'
);
const NOW = '2030-10-20T04:00:00.000Z';
const ENABLED: BusinessDeliveryConfig = {
  enabled: true,
  policy: POLICY,
  scope: 'internal_synthetic',
  observedSince: '2030-09-01T00:00:00.000Z'
};
const TERMINATION_ID = `term_${'a'.repeat(40)}`;
const EXPORT_ID = `exp_${'b'.repeat(40)}`;
const managers = ROLES.filter((role) =>
  CANDIDATE_ROLE_PERMISSIONS[role].includes('manage_business_termination')
);
const MANAGER = managers[0]!;

const TERMINATION: BusinessTerminationResponse = {
  terminationId: TERMINATION_ID,
  state: 'termination_pending',
  noticeDate: '2030-10-20',
  noticeStartedAt: NOW,
  noticeDueAt: '2030-11-19T04:00:00.000Z',
  controlledRetentionUntil: null,
  version: 1,
  receipts: [],
  closeReadiness: {
    ready: false,
    missingSteps: [
      'data_return',
      'controlled_copy_retention',
      'backup_disposition',
      'audit_disposition',
      'access_revocation'
    ]
  }
};

function staff(actorRole: string): AuthenticationContext {
  return { actorId: 'staff_uid_term_1', actorRole };
}

function setup(
  config: BusinessDeliveryConfig = ENABLED,
  assertFresh: () => Promise<PassedSensitiveCheck> = () =>
    Promise.resolve(PASSED_CHECK),
  nowUtc: () => string = () => NOW
) {
  const calls: {
    create: CreateTerminationCommand[];
    get: string[];
    list: { scope: string; limit: number }[];
    acknowledge: AcknowledgeTerminationCommand[];
    close: CloseTerminationCommand[];
    cancel: CancelTerminationCommand[];
  } = {
    create: [],
    get: [],
    list: [],
    acknowledge: [],
    close: [],
    cancel: []
  };
  const repository = {
    create: vi.fn((command: CreateTerminationCommand) => {
      calls.create.push(command);
      return Promise.resolve(TERMINATION);
    }),
    get: vi.fn((terminationId: string) => {
      calls.get.push(terminationId);
      return Promise.resolve(
        terminationId === TERMINATION_ID ? TERMINATION : undefined
      );
    }),
    list: vi.fn((scope: string, limit: number) => {
      calls.list.push({ scope, limit });
      return Promise.resolve([
        {
          terminationId: TERMINATION_ID,
          state: TERMINATION.state,
          noticeDate: TERMINATION.noticeDate,
          noticeDueAt: TERMINATION.noticeDueAt
        }
      ]);
    }),
    acknowledge: vi.fn((command: AcknowledgeTerminationCommand) => {
      calls.acknowledge.push(command);
      return Promise.resolve(TERMINATION);
    }),
    close: vi.fn((command: CloseTerminationCommand) => {
      calls.close.push(command);
      return Promise.resolve(TERMINATION);
    }),
    cancel: vi.fn((command: CancelTerminationCommand) => {
      calls.cancel.push(command);
      return Promise.resolve(TERMINATION);
    })
  };
  const assertFreshMock = vi.fn(assertFresh);
  const service = new BusinessTerminationApplicationService(
    config,
    repository,
    {
      assertFresh: assertFreshMock,
      assertServerStepUp: () => Promise.resolve(PASSED_CHECK)
    },
    nowUtc
  );
  return { service, repository, calls, assertFresh: assertFreshMock };
}

const createBody = {
  idempotencyKey: 'termination-key-0001',
  noticeDate: '2030-10-20'
};
const dataReturnBody: BusinessTerminationAcknowledgementRequest = {
  idempotencyKey: 'termination-key-0002',
  receiptKind: 'data_return',
  exportId: EXPORT_ID
};
const checklistBody: BusinessTerminationAcknowledgementRequest = {
  idempotencyKey: 'termination-key-0003',
  receiptKind: 'access_revocation',
  evidenceRef: 'evidence_revocation_1'
};
const closeBody = {
  idempotencyKey: 'termination-key-0004',
  expectedVersion: 2
};

describe('BusinessTerminationApplicationService permissions and reauthentication', () => {
  it('grants termination operations to manager and system_admin only (MAINTAINER-ROLE-2026-12-15)', async () => {
    expect(managers).toEqual(['manager', 'system_admin']);
    const { service, repository } = setup();
    for (const role of ROLES.filter(
      (candidate) => !managers.includes(candidate)
    )) {
      await expect(
        service.create(createBody, 'fresh', staff(role))
      ).rejects.toBeInstanceOf(AuthorizationDeniedError);
      await expect(
        service.get(TERMINATION_ID, staff(role))
      ).rejects.toBeInstanceOf(AuthorizationDeniedError);
      await expect(
        service.acknowledge(
          TERMINATION_ID,
          dataReturnBody,
          'fresh',
          staff(role)
        )
      ).rejects.toBeInstanceOf(AuthorizationDeniedError);
      await expect(
        service.close(TERMINATION_ID, closeBody, 'fresh', staff(role))
      ).rejects.toBeInstanceOf(AuthorizationDeniedError);
    }
    expect(repository.create).not.toHaveBeenCalled();
    expect(repository.get).not.toHaveBeenCalled();
    expect(repository.acknowledge).not.toHaveBeenCalled();
    expect(repository.close).not.toHaveBeenCalled();
  });

  it('turns off all operations before authorization or storage access', async () => {
    const { service, repository, assertFresh } = setup({ enabled: false });
    await expect(
      service.create(createBody, 'fresh', staff(MANAGER))
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.get(TERMINATION_ID, staff(MANAGER))
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.acknowledge(
        TERMINATION_ID,
        dataReturnBody,
        'fresh',
        staff(MANAGER)
      )
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.close(TERMINATION_ID, closeBody, 'fresh', staff(MANAGER))
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(assertFresh).not.toHaveBeenCalled();
    expect(repository.create).not.toHaveBeenCalled();
    expect(repository.get).not.toHaveBeenCalled();
    expect(repository.acknowledge).not.toHaveBeenCalled();
    expect(repository.close).not.toHaveBeenCalled();
  });

  it('requires fresh reauthentication for every write and no reauth for GET', async () => {
    const denied = setup(ENABLED, () =>
      Promise.reject(new AuthenticationRequiredError())
    );
    await expect(
      denied.service.create(createBody, undefined, staff(MANAGER))
    ).rejects.toBeInstanceOf(AuthenticationRequiredError);
    await expect(
      denied.service.acknowledge(
        TERMINATION_ID,
        dataReturnBody,
        undefined,
        staff(MANAGER)
      )
    ).rejects.toBeInstanceOf(AuthenticationRequiredError);
    await expect(
      denied.service.close(TERMINATION_ID, closeBody, undefined, staff(MANAGER))
    ).rejects.toBeInstanceOf(AuthenticationRequiredError);
    expect(denied.repository.create).not.toHaveBeenCalled();
    expect(denied.repository.acknowledge).not.toHaveBeenCalled();
    expect(denied.repository.close).not.toHaveBeenCalled();

    const allowed = setup();
    await allowed.service.create(createBody, 'fresh-token', staff(MANAGER));
    await allowed.service.acknowledge(
      TERMINATION_ID,
      dataReturnBody,
      'fresh-token',
      staff(MANAGER)
    );
    await allowed.service.close(
      TERMINATION_ID,
      closeBody,
      'fresh-token',
      staff(MANAGER)
    );
    await allowed.service.get(TERMINATION_ID, staff(MANAGER));
    expect(allowed.assertFresh).toHaveBeenCalledTimes(3);
    expect(allowed.assertFresh).toHaveBeenNthCalledWith(1, {
      idToken: 'fresh-token',
      actorId: 'staff_uid_term_1',
      now: NOW,
      maxAgeSeconds: 600
    });
    expect(allowed.calls.create[0]).toMatchObject({
      noticeDate: createBody.noticeDate,
      now: NOW,
      policy: POLICY,
      actorRef: expect.stringMatching(/^[a-f0-9]{64}$/)
    });
    expect(allowed.calls.acknowledge[0]).toMatchObject({
      request: dataReturnBody,
      now: NOW,
      actorRef: expect.stringMatching(/^[a-f0-9]{64}$/)
    });
  });
});

describe('BusinessTerminationApplicationService validation', () => {
  it('passes same-body prior-day retries to the repository after Taipei midnight', async () => {
    const nextTaipeiDay = '2030-10-20T16:00:00.000Z';
    const { service, repository, calls, assertFresh } = setup(
      ENABLED,
      () => Promise.resolve(PASSED_CHECK),
      () => nextTaipeiDay
    );

    await service.create(createBody, 'fresh', staff(MANAGER));

    expect(assertFresh).toHaveBeenCalledOnce();
    expect(calls.create[0]).toMatchObject({
      noticeDate: createBody.noticeDate,
      now: nextTaipeiDay,
      scope: 'internal_synthetic',
      policy: POLICY
    });
    expect(repository.create).toHaveBeenCalledOnce();
  });

  it('rejects malformed or guessed data-return metadata', async () => {
    const { service, repository } = setup();
    await expect(
      service.acknowledge(
        TERMINATION_ID,
        { ...dataReturnBody, sha256: 'a'.repeat(64) },
        'fresh',
        staff(MANAGER)
      )
    ).rejects.toBeInstanceOf(ZodError);
    await expect(
      service.acknowledge(
        TERMINATION_ID,
        { ...dataReturnBody, exportId: 'guessed_export' },
        'fresh',
        staff(MANAGER)
      )
    ).rejects.toMatchObject({
      name: 'ConflictError',
      reason: 'TERMINATION_EXPORT_NOT_FOUND'
    });
    expect(repository.acknowledge).not.toHaveBeenCalled();
  });

  it('accepts opaque human evidence without accepting actor, time or completion claims', async () => {
    const { service, calls } = setup();
    await service.acknowledge(
      TERMINATION_ID,
      checklistBody,
      'fresh',
      staff(MANAGER)
    );
    expect(calls.acknowledge[0]?.request).toEqual(checklistBody);
    await expect(
      service.acknowledge(
        TERMINATION_ID,
        { ...checklistBody, actorRef: 'b'.repeat(64) },
        'fresh',
        staff(MANAGER)
      )
    ).rejects.toBeInstanceOf(ZodError);
    await expect(
      service.close(
        TERMINATION_ID,
        { ...closeBody, complete: true },
        'fresh',
        staff(MANAGER)
      )
    ).rejects.toBeInstanceOf(ZodError);
  });

  it('returns 404 for unknown termination IDs and validates expected versions', async () => {
    const { service, repository } = setup();
    await expect(service.get(undefined, staff(MANAGER))).rejects.toBeInstanceOf(
      NotFoundException
    );
    await expect(
      service.close(
        TERMINATION_ID,
        { ...closeBody, expectedVersion: -1 },
        'fresh',
        staff(MANAGER)
      )
    ).rejects.toBeInstanceOf(ZodError);
    expect(repository.get).not.toHaveBeenCalled();
    expect(repository.close).not.toHaveBeenCalled();
  });
});

describe('BusinessTerminationApplicationService list', () => {
  it('lists cases for the manager within the configured scope only', async () => {
    const { service, calls } = setup();
    const response = await service.list(staff(MANAGER));
    expect(response.terminations).toHaveLength(1);
    expect(response.terminations[0]).not.toHaveProperty('receipts');
    expect(calls.list).toEqual([{ scope: 'internal_synthetic', limit: 20 }]);
  });

  it('produces a list the route response contract admits', async () => {
    const { service } = setup();
    const response = await service.list(staff(MANAGER));
    expect(
      admitResponse(BusinessTerminationListResponseSchema, response)
    ).toEqual(response);
  });

  it('lets system_admin list terminations', async () => {
    const { service } = setup();
    const response = await service.list(staff('system_admin'));
    expect(
      admitResponse(BusinessTerminationListResponseSchema, response)
    ).toEqual(response);
  });

  it('refuses every other role before reading storage', async () => {
    const { service, repository } = setup();
    for (const role of ROLES.filter(
      (candidate) => !managers.includes(candidate)
    )) {
      await expect(service.list(staff(role))).rejects.toBeInstanceOf(
        AuthorizationDeniedError
      );
    }
    expect(repository.list).not.toHaveBeenCalled();
  });

  it('is not found while the feature is off', async () => {
    const { service, repository } = setup({ enabled: false });
    await expect(service.list(staff(MANAGER))).rejects.toBeInstanceOf(
      NotFoundException
    );
    expect(repository.list).not.toHaveBeenCalled();
  });
});

describe('BusinessTerminationApplicationService cancel', () => {
  const cancelBody = {
    idempotencyKey: 'termination-key-0005',
    expectedVersion: 1,
    reasonCode: 'opened_by_mistake'
  };

  it('passes the reason with server-derived actor and time', async () => {
    const { service, calls, assertFresh } = setup();
    await service.cancel(TERMINATION_ID, cancelBody, 'fresh', staff(MANAGER));
    expect(assertFresh).toHaveBeenCalledOnce();
    expect(calls.cancel).toEqual([
      {
        ...cancelBody,
        terminationId: TERMINATION_ID,
        actorRef: expect.stringMatching(/^[a-f0-9]{64}$/),
        now: NOW,
        scope: 'internal_synthetic',
        policy: POLICY,
        check: PASSED_CHECK
      }
    ]);
  });

  it('is open to the same roles as opening a notice, and to no other', async () => {
    for (const role of ROLES) {
      const { service, repository } = setup();
      const result = service.cancel(
        TERMINATION_ID,
        cancelBody,
        'fresh',
        staff(role)
      );
      if (managers.includes(role)) await expect(result).resolves.toBeDefined();
      else {
        await expect(result).rejects.toBeInstanceOf(AuthorizationDeniedError);
        expect(repository.cancel).not.toHaveBeenCalled();
      }
    }
  });

  it('needs fresh re-authentication, a known id and the feature turned on', async () => {
    const denied = setup(ENABLED, () =>
      Promise.reject(new AuthenticationRequiredError())
    );
    await expect(
      denied.service.cancel(
        TERMINATION_ID,
        cancelBody,
        undefined,
        staff(MANAGER)
      )
    ).rejects.toBeInstanceOf(AuthenticationRequiredError);
    const off = setup({ enabled: false });
    await expect(
      off.service.cancel(TERMINATION_ID, cancelBody, 'fresh', staff(MANAGER))
    ).rejects.toBeInstanceOf(NotFoundException);
    const unknown = setup();
    await expect(
      unknown.service.cancel(undefined, cancelBody, 'fresh', staff(MANAGER))
    ).rejects.toBeInstanceOf(NotFoundException);
    for (const { repository } of [denied, off, unknown])
      expect(repository.cancel).not.toHaveBeenCalled();
  });

  it.each([
    ['no reason', { reasonCode: undefined }],
    ['an empty reason', { reasonCode: '' }],
    ['a free-text reason', { reasonCode: '按錯了' }],
    ['no version', { expectedVersion: undefined }],
    ['a client-supplied time', { cancelledAt: NOW }]
  ])('rejects %s before re-authentication', async (_case, patch) => {
    const { service, repository, assertFresh } = setup();
    await expect(
      service.cancel(
        TERMINATION_ID,
        { ...cancelBody, ...patch },
        'fresh',
        staff(MANAGER)
      )
    ).rejects.toBeInstanceOf(ZodError);
    expect(assertFresh).not.toHaveBeenCalled();
    expect(repository.cancel).not.toHaveBeenCalled();
  });
});
