import 'reflect-metadata';

import { describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';

import { NotFoundException } from '@nestjs/common';

import { makeHarness } from '../../../../../tests/helpers/step-up-harness.js';
import { AuthenticationRequiredError } from '../../platform/errors/api-error.js';
import { StepUpSessionGuard } from '../calendar-pilot.guard.js';
import { StaffStepUpController } from './staff-step-up.controller.js';
import type { StaffStepUpService } from './staff-step-up.service.js';

const status = { mode: 'server', enrolled: true, verifiedUntil: null } as const;
const service = () => ({
  status: vi.fn(() => Promise.resolve(status)),
  verify: vi.fn(() => Promise.resolve(status)),
  end: vi.fn(() => Promise.resolve(status)),
  assertEnrollmentOpen: vi.fn(),
  enrollStart: vi.fn(),
  enrollConfirm: vi.fn(() => Promise.resolve())
});
const request = (sessionId: string | undefined) =>
  ({
    calendarPilotAuthentication: {
      actorId: 'actor_alpha',
      actorRole: 'manager',
      ...(sessionId === undefined ? {} : { sessionId })
    }
  }) as never;

describe('StaffStepUpController', () => {
  it('sits behind the session guard that also carries the session id', () => {
    expect(Reflect.getMetadata('__guards__', StaffStepUpController)).toEqual([
      StepUpSessionGuard
    ]);
  });

  it('passes the session identity to the service, never anything from the body', async () => {
    const svc = service();
    const controller = new StaffStepUpController(
      svc as unknown as StaffStepUpService
    );
    await controller.verify({ code: '123456' }, request('session_alpha'));
    expect(svc.verify).toHaveBeenCalledWith(
      {
        actorId: 'actor_alpha',
        actorRole: 'manager',
        sessionId: 'session_alpha'
      },
      '123456'
    );
    await controller.end(request('session_alpha'));
    await controller.status(request('session_alpha'));
    expect(svc.end).toHaveBeenCalledOnce();
  });

  it('refuses a request without a session id', async () => {
    const controller = new StaffStepUpController(
      service() as unknown as StaffStepUpService
    );
    await expect(controller.status(request(undefined))).rejects.toBeInstanceOf(
      AuthenticationRequiredError
    );
  });

  it.each([
    {},
    { code: '12345' },
    { code: 'abcdef' },
    { code: '123456', extra: 1 },
    undefined
  ])('refuses a body that is not exactly six digits: %j', async (body) => {
    const svc = service();
    const controller = new StaffStepUpController(
      svc as unknown as StaffStepUpService
    );
    await expect(
      controller.verify(body, request('session_alpha'))
    ).rejects.toBeInstanceOf(ZodError);
    expect(svc.verify).not.toHaveBeenCalled();
  });

  it('answers an enrollment confirm with only the fixed acknowledgement', async () => {
    const svc = service();
    const controller = new StaffStepUpController(
      svc as unknown as StaffStepUpService
    );
    await expect(
      controller.enrollConfirm(
        { permit: 'permitalphaalphaalpha', code: '123456' },
        undefined,
        request('session_alpha')
      )
    ).resolves.toEqual({ enrolled: true });
  });

  it('answers a missing route, not a body error, while enrollment is closed', async () => {
    const controller = new StaffStepUpController(
      makeHarness({ enrollmentOpen: false }).service
    );
    await expect(
      controller.enrollStart(
        { nonsense: 1 },
        undefined,
        request('session_alpha')
      )
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      controller.enrollConfirm(undefined, undefined, request('session_alpha'))
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
