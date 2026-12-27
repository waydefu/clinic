import { resolveApprovedBusinessDeliveryPolicy } from '@beauessence/domain';
import { describe, expect, it } from 'vitest';

import { AppointmentApplicationService } from '../../appointments/appointment.application-service.js';
import { BusinessDeliveryApplicationService } from '../../business-delivery/business-delivery.application-service.js';
import type { BusinessDeliveryConfig } from '../../business-delivery/business-delivery.config.js';
import { BusinessExportApplicationService } from '../../business-delivery/business-export.application-service.js';
import { BusinessRetentionApplicationService } from '../../business-delivery/business-retention.application-service.js';
import { BusinessTerminationApplicationService } from '../../business-delivery/business-termination.application-service.js';
import { AuthenticationRequiredError } from '../../platform/errors/api-error.js';
import type { AuthenticationContext } from '../authentication-context.js';
import type { PassedSensitiveCheck } from './sensitive-operation-gate.js';
import {
  ACTOR,
  makeHarness
} from '../../../../../tests/helpers/step-up-harness.js';

const CONFIG: BusinessDeliveryConfig = {
  enabled: true,
  policy: resolveApprovedBusinessDeliveryPolicy(
    'BD-POLICY-2026-09-29',
    'internal_synthetic'
  ),
  scope: 'internal_synthetic',
  observedSince: '2030-09-01T00:00:00.000Z'
};
const NOW = '2031-03-01T00:00:30.000Z';
const TERMINATION_ID = `term_${'a'.repeat(40)}`;
const EXPORT_ID = `exp_${'b'.repeat(40)}`;

/** A repository whose every method records its name and answers with `{}`. */
function recorder() {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const repository = new Proxy(
    {},
    {
      get:
        (_target, method: string) =>
        (...args: unknown[]) => {
          calls.push({ method, args });
          return Promise.resolve(
            method === 'acknowledge' ? { revision: 1, replayed: false } : {}
          );
        }
    }
  );
  return { calls, repository };
}

const context = (role: string, sessionId?: string): AuthenticationContext => ({
  actorId: ACTOR.actorId,
  actorRole: role,
  ...(sessionId === undefined ? {} : { sessionId })
});

interface Operation {
  readonly name: string;
  /** Roles the permission table lets through to the check. */
  readonly roles: readonly string[];
  readonly method: string;
  readonly run: (
    h: ReturnType<typeof makeHarness>,
    repository: object,
    authentication: AuthenticationContext,
    idToken?: string
  ) => Promise<unknown>;
}

const business = (h: ReturnType<typeof makeHarness>) => h.gate;
const idem = (key: string) => `${key}_idempotency_key`;
const patient = {
  idempotencyKey: idem('retention'),
  patientId: 'patient_alpha'
};

const OPERATIONS: readonly Operation[] = [
  {
    name: 'confirm milestone',
    roles: ['manager'],
    method: 'acknowledge',
    run: (h, r, a, idToken) =>
      new BusinessDeliveryApplicationService(
        CONFIG,
        r as never,
        business(h),
        () => NOW
      ).acknowledge(
        'formal_launch',
        {
          idempotencyKey: idem('milestone'),
          expectedVersion: 0,
          evidenceRef: 'evidence_alpha',
          launchDate: '2031-03-01'
        },
        idToken,
        a
      )
  },
  {
    name: 'correct launch date',
    roles: ['manager'],
    method: 'correctLaunchDate',
    run: (h, r, a, idToken) =>
      new BusinessDeliveryApplicationService(
        CONFIG,
        r as never,
        business(h),
        () => NOW
      ).correctLaunchDate(
        {
          idempotencyKey: idem('correction'),
          expectedVersion: 1,
          launchDate: '2031-02-27',
          reasonCode: 'wrong_date'
        },
        idToken,
        a
      )
  },
  {
    name: 'create export',
    roles: ['manager', 'system_admin'],
    method: 'create',
    run: (h, r, a, idToken) =>
      new BusinessExportApplicationService(
        CONFIG,
        r as never,
        business(h),
        () => NOW
      ).create(
        {
          idempotencyKey: idem('export'),
          format: 'csv',
          from: '2031-02-01',
          to: '2031-02-28'
        },
        idToken,
        a
      )
  },
  {
    name: 'archive patient',
    roles: ['manager', 'system_admin'],
    method: 'archive',
    run: (h, r, a, idToken) =>
      new BusinessRetentionApplicationService(
        CONFIG,
        r as never,
        business(h),
        () => NOW
      ).archive(patient, idToken, a)
  },
  {
    name: 'permanently delete patient',
    roles: ['manager'],
    method: 'permanentlyDelete',
    run: (h, r, a, idToken) =>
      new BusinessRetentionApplicationService(
        CONFIG,
        r as never,
        business(h),
        () => NOW
      ).permanentlyDelete(
        { ...patient, reasonCode: 'patient_request' },
        idToken,
        a
      )
  },
  {
    name: 'open termination',
    roles: ['manager', 'system_admin'],
    method: 'create',
    run: (h, r, a, idToken) =>
      new BusinessTerminationApplicationService(
        CONFIG,
        r as never,
        business(h),
        () => NOW
      ).create(
        { idempotencyKey: idem('termination'), noticeDate: '2031-03-01' },
        idToken,
        a
      )
  },
  {
    name: 'confirm termination step',
    roles: ['manager', 'system_admin'],
    method: 'acknowledge',
    run: (h, r, a, idToken) =>
      new BusinessTerminationApplicationService(
        CONFIG,
        r as never,
        business(h),
        () => NOW
      ).acknowledge(
        TERMINATION_ID,
        {
          idempotencyKey: idem('ack'),
          receiptKind: 'data_return',
          exportId: EXPORT_ID
        },
        idToken,
        a
      )
  },
  {
    name: 'close termination',
    roles: ['manager', 'system_admin'],
    method: 'close',
    run: (h, r, a, idToken) =>
      new BusinessTerminationApplicationService(
        CONFIG,
        r as never,
        business(h),
        () => NOW
      ).close(
        TERMINATION_ID,
        { idempotencyKey: idem('close'), expectedVersion: 2 },
        idToken,
        a
      )
  },
  {
    name: 'cancel termination',
    roles: ['manager', 'system_admin'],
    method: 'cancel',
    run: (h, r, a, idToken) =>
      new BusinessTerminationApplicationService(
        CONFIG,
        r as never,
        business(h),
        () => NOW
      ).cancel(
        TERMINATION_ID,
        {
          idempotencyKey: idem('cancel'),
          expectedVersion: 1,
          reasonCode: 'opened_by_mistake'
        },
        idToken,
        a
      )
  },
  {
    name: 'delete appointment',
    roles: ['manager', 'system_admin'],
    method: 'deleteAppointment',
    run: (h, r, a, idToken) =>
      new AppointmentApplicationService(
        r as never,
        { assertCanDelete: () => Promise.resolve() } as never,
        { next: () => 'id_alpha' },
        { nowUtc: () => NOW },
        { next: () => 'corr_alpha' },
        undefined,
        undefined,
        business(h)
      ).delete(
        'appointment_alpha',
        { idempotencyKey: idem('delete'), reasonCode: 'duplicate' } as never,
        idToken,
        a
      )
  },
  {
    name: 'set legal hold',
    roles: ['manager'],
    method: 'setLegalHold',
    run: (h, r, a, idToken) =>
      new BusinessRetentionApplicationService(
        CONFIG,
        r as never,
        business(h),
        () => NOW
      ).setLegalHold(
        { ...patient, hold: true, reasonCode: 'other' },
        idToken,
        a
      )
  },
  {
    name: 'clear legal hold',
    roles: ['manager'],
    method: 'setLegalHold',
    run: (h, r, a, idToken) =>
      new BusinessRetentionApplicationService(
        CONFIG,
        r as never,
        business(h),
        () => NOW
      ).setLegalHold(
        { ...patient, hold: false, reasonCode: 'other' },
        idToken,
        a
      )
  },
  {
    name: 'download export',
    roles: ['manager', 'system_admin'],
    method: 'download',
    run: (h, r, a) =>
      new BusinessExportApplicationService(
        CONFIG,
        r as never,
        business(h),
        () => NOW
      ).download(EXPORT_ID, a)
  }
];

/** What a transaction gets from the check the service gave the repository. */
async function receiptFor(
  h: ReturnType<typeof makeHarness>,
  calls: ReturnType<typeof recorder>['calls'],
  operation: Operation
) {
  const call = calls.find((entry) => entry.method === operation.method);
  const check = (call?.args ?? [])
    .flatMap((arg) => [arg, (arg as { check?: unknown }).check])
    .find(
      (value): value is PassedSensitiveCheck =>
        typeof (value as PassedSensitiveCheck | undefined)?.confirm ===
        'function'
    );
  if (check === undefined)
    throw new Error(`${operation.name}: the repository got no check.`);
  return h.db
    .asFirestore()
    .runTransaction((transaction) => check.confirm(transaction));
}

describe.each(OPERATIONS)('$name in server mode', (operation) => {
  it.each(operation.roles)(
    'is refused for %s without a code, and the repository is never called',
    async (role) => {
      const h = makeHarness();
      await h.enroll();
      h.clock.ms = Date.parse(NOW);
      const { calls, repository } = recorder();
      await expect(
        operation.run(h, repository, context(role, ACTOR.sessionId))
      ).rejects.toMatchObject({ apiCode: 'STEP_UP_REQUIRED' });
      expect(calls).toEqual([]);
    }
  );

  it('refuses a request that carries no session id', async () => {
    const h = makeHarness();
    await h.enroll();
    const { calls, repository } = recorder();
    await expect(
      operation.run(h, repository, context('manager'))
    ).rejects.toMatchObject({ apiCode: 'STEP_UP_REQUIRED' });
    expect(calls).toEqual([]);
  });

  it.each(operation.roles)(
    'goes through for %s after the code, and the repository can confirm it',
    async (role) => {
      const h = makeHarness();
      await h.enroll();
      await h.service.verify(ACTOR, await h.codeAt());
      h.clock.ms += 1_000;
      const { calls, repository } = recorder();
      await operation.run(h, repository, context(role, ACTOR.sessionId));
      const session = h.db.read(
        `calendar_pilot_sessions/${ACTOR.sessionId}`
      ) as Record<string, unknown>;
      await expect(receiptFor(h, calls, operation)).resolves.toEqual({
        reauthenticated: true,
        stepUpId: session['stepUpId'],
        factorVersion: 1
      });
    }
  );
});

describe('manager-only operations stay refused for system_admin after the code', () => {
  it.each(
    OPERATIONS.filter((operation) => !operation.roles.includes('system_admin'))
  )('$name', async (operation) => {
    const h = makeHarness();
    await h.enroll();
    await h.service.verify(ACTOR, await h.codeAt());
    h.clock.ms += 1_000;
    const { calls, repository } = recorder();
    await expect(
      operation.run(h, repository, context('system_admin', ACTOR.sessionId))
    ).rejects.toMatchObject({ apiCode: 'AUTHORIZATION_DENIED' });
    expect(calls).toEqual([]);
  });
});

describe('the same operations in firebase mode', () => {
  // The page reads a 401 as an ended session, so these answer 403 instead.
  const ANSWERS_403 = [
    'delete appointment',
    'set legal hold',
    'clear legal hold'
  ];
  const DOWNLOAD = 'download export';
  const harness = () =>
    makeHarness({
      mode: 'firebase',
      reauthentication: ({ idToken }) =>
        idToken === 'reauth_token_alpha'
          ? Promise.resolve()
          : Promise.reject(new AuthenticationRequiredError())
    });

  it('download export still asks for nothing and records nothing extra', async () => {
    const operation = OPERATIONS.find(({ name }) => name === DOWNLOAD)!;
    const h = harness();
    const { calls, repository } = recorder();
    await operation.run(h, repository, context('manager', ACTOR.sessionId));
    await expect(receiptFor(h, calls, operation)).resolves.toEqual({
      reauthenticated: false
    });
  });

  describe.each(OPERATIONS.filter(({ name }) => name !== DOWNLOAD))(
    '$name',
    (operation) => {
      it.each([
        ['missing', undefined],
        ['not accepted', 'reauth_token_beta']
      ])(
        'is refused when the re-login credential is %s, and the repository is never called',
        async (_label, idToken) => {
          const h = harness();
          const { calls, repository } = recorder();
          await expect(
            operation.run(
              h,
              repository,
              context('manager', ACTOR.sessionId),
              idToken
            )
          ).rejects.toMatchObject({
            apiCode: ANSWERS_403.includes(operation.name)
              ? 'AUTHORIZATION_DENIED'
              : 'AUTHENTICATION_REQUIRED'
          });
          expect(calls).toEqual([]);
        }
      );

      it('goes through with the credential and records nothing about a code', async () => {
        const h = harness();
        const { calls, repository } = recorder();
        await operation.run(
          h,
          repository,
          context('manager', ACTOR.sessionId),
          'reauth_token_alpha'
        );
        await expect(receiptFor(h, calls, operation)).resolves.toEqual({
          reauthenticated: true
        });
      });
    }
  );
});
