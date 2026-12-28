import {
  ApiErrorResponseSchema,
  type ApiErrorCode
} from '@beauessence/contracts';
import { DomainError } from '@beauessence/domain';
import { HttpException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  AuthenticationRequiredError,
  AuthorizationDeniedError,
  ConflictError,
  DOMAIN_TO_API_CODE,
  PolicyAcceptanceRequiredError,
  RateLimitedError,
  ServiceUnavailableError,
  mapErrorToApiResponse
} from './api-error.js';
import { MissingVerifiedPatientError } from '../../appointments/appointment.application-service.js';

const CORRELATION = 'corr_req_0001';

describe('mapErrorToApiResponse', () => {
  it('maps a Zod parse failure to 400 VALIDATION_FAILED', () => {
    const zodError = z.string().safeParse(123).error;
    const mapped = mapErrorToApiResponse(zodError, CORRELATION);
    expect(mapped.status).toBe(400);
    expect(mapped.body.error.code).toBe('VALIDATION_FAILED');
  });

  it.each<[string, ApiErrorCode, number]>([
    ['APPOINTMENT_NOT_FOUND', 'NOT_FOUND', 404],
    ['SLOT_UNAVAILABLE', 'CONFLICT', 409],
    ['IDEMPOTENCY_KEY_REUSED', 'IDEMPOTENCY_MISMATCH', 409],
    ['COMPLETION_NOT_AUTHORIZED', 'AUTHORIZATION_DENIED', 403],
    ['INVALID_VALUE', 'VALIDATION_FAILED', 400],
    ['PAYROLL_PERIOD_ALREADY_CLOSED', 'CONFLICT', 409],
    ['SCHEDULE_VERSION_CONFLICT', 'CONFLICT', 409]
  ])('maps DomainError %s to %s (%d)', (domainCode, apiCode, status) => {
    const mapped = mapErrorToApiResponse(
      new DomainError(domainCode as never, 'internal detail'),
      CORRELATION
    );
    expect(mapped.body.error.code).toBe(apiCode);
    expect(mapped.status).toBe(status);
  });

  it.each([
    [new AuthenticationRequiredError(), 'AUTHENTICATION_REQUIRED', 401],
    [new AuthorizationDeniedError(), 'AUTHORIZATION_DENIED', 403],
    [new PolicyAcceptanceRequiredError(), 'POLICY_ACCEPTANCE_REQUIRED', 428],
    [new RateLimitedError(), 'RATE_LIMITED', 429],
    [new ServiceUnavailableError(), 'SERVICE_UNAVAILABLE', 503]
  ] as const)('maps %s to its status', (error, apiCode, status) => {
    const mapped = mapErrorToApiResponse(error, CORRELATION);
    expect(mapped.body.error.code).toBe(apiCode);
    expect(mapped.status).toBe(status);
  });

  it.each<[number, ApiErrorCode, number]>([
    [404, 'NOT_FOUND', 404],
    [413, 'VALIDATION_FAILED', 400],
    [415, 'VALIDATION_FAILED', 400],
    [499, 'VALIDATION_FAILED', 400],
    [399, 'INTERNAL_ERROR', 500],
    [500, 'INTERNAL_ERROR', 500],
    [502, 'INTERNAL_ERROR', 500]
  ])('maps an HTTP exception %d to %s (%d)', (raised, apiCode, status) => {
    const mapped = mapErrorToApiResponse(
      new HttpException('internal detail', raised),
      CORRELATION
    );
    expect(mapped.body.error.code).toBe(apiCode);
    expect(mapped.status).toBe(status);
  });

  it('maps an unknown error to 500 INTERNAL_ERROR', () => {
    const mapped = mapErrorToApiResponse(new Error('boom'), CORRELATION);
    expect(mapped.status).toBe(500);
    expect(mapped.body.error.code).toBe('INTERNAL_ERROR');
  });

  it('lists only fixed missing CP-07 steps when closure is blocked', () => {
    const mapped = mapErrorToApiResponse(
      new ConflictError(['access_revocation', 'controlled_copy_retention']),
      CORRELATION
    );
    expect(mapped.status).toBe(409);
    expect(mapped.body.error.message).toContain('員工與開發者權限撤銷證據');
    expect(mapped.body.error.message).toContain('受控副本保存期');
    expect(mapped.body.error.message).not.toContain('evidenceRef');
  });

  it('maps a missing verified patient identity to 401, not 500', () => {
    // 缺少已驗證的患者身分是呼叫端的狀態，不是伺服器故障。這個錯誤先前繼承的是
    // 一般 Error，於是落到「未知錯誤」那一支，回 500——對呼叫端毫無指引，還會
    // 把用戶端狀況算進伺服器錯誤率裡。
    const mapped = mapErrorToApiResponse(
      new MissingVerifiedPatientError(),
      CORRELATION
    );
    expect(mapped.status).toBe(401);
    expect(mapped.body.error.code).toBe('AUTHENTICATION_REQUIRED');
  });

  it('never leaks the domain message into the response body', () => {
    const mapped = mapErrorToApiResponse(
      new DomainError(
        'APPOINTMENT_NOT_FOUND',
        '找不到病患 王小明 的預約 appt_123'
      ),
      CORRELATION
    );
    expect(mapped.body.error.message).toBe('找不到指定的資料。');
    expect(mapped.body.error.message).not.toContain('王小明');
    expect(mapped.body.error.message).not.toContain('appt_123');
  });

  it('replaces a non-opaque correlation id rather than echoing it', () => {
    const mapped = mapErrorToApiResponse(
      new Error('x'),
      'user@example.com 0912-345-678'
    );
    expect(mapped.body.error.correlationId).toBe('unknown');
  });

  // 429 說「太快了」卻不說「該等多久」，等於把退避的責任丟回給呼叫端去猜；
  // 猜錯就是太早重試，而那正是這個限制想擋掉的負載。瀏覽器端的 api-client
  // 也早就假設這個標頭存在了。
  // OWNER-ANSWERS-2026-12-28：照實際剩下的時間，不滿 1 分鐘寫 1 分鐘。
  it.each([
    [0.2, 1],
    [60, 1],
    [60.5, 2],
    [1800, 30]
  ])('says how long to wait: %d seconds is %d minutes', (seconds, minutes) => {
    expect(
      mapErrorToApiResponse(new RateLimitedError(seconds), CORRELATION).body
        .error.message
    ).toBe(`操作過於頻繁，請 ${minutes} 分鐘後再試。`);
  });

  it('keeps the plain sentence when the time left is not known', () => {
    expect(
      mapErrorToApiResponse(new RateLimitedError(), CORRELATION).body.error
        .message
    ).toBe('操作過於頻繁，請稍後再試。');
  });

  describe('Retry-After', () => {
    it('tells a rate-limited caller how long to wait', () => {
      const mapped = mapErrorToApiResponse(
        new RateLimitedError(42.3),
        CORRELATION
      );

      expect(mapped.status).toBe(429);
      // 秒數而非 HTTP date：不需要兩端時鐘一致。無條件進位，免得客戶端剛好
      // 在視窗重開前一刻回來。
      expect(mapped.headers['Retry-After']).toBe('43');
    });

    it('never invites an immediate retry', () => {
      const mapped = mapErrorToApiResponse(
        new RateLimitedError(0.2),
        CORRELATION
      );
      expect(mapped.headers['Retry-After']).toBe('1');
    });

    it('applies to 503 as well, since it raises the same question', () => {
      const mapped = mapErrorToApiResponse(
        new ServiceUnavailableError(30),
        CORRELATION
      );
      expect(mapped.status).toBe(503);
      expect(mapped.headers['Retry-After']).toBe('30');
    });

    // 不知道要等多久時就不要編一個數字出來——沒有標頭比錯的標頭好。
    it('omits the header when the wait is unknown', () => {
      expect(
        mapErrorToApiResponse(new RateLimitedError(), CORRELATION).headers
      ).toEqual({});
    });

    it('adds no headers to failures that are not about waiting', () => {
      expect(
        mapErrorToApiResponse(new AuthenticationRequiredError(), CORRELATION)
          .headers
      ).toEqual({});
    });
  });

  it('reuses domain codes instead of inventing SLOT_TAKEN or INVALID_TRANSITION', () => {
    expect(DOMAIN_TO_API_CODE.SLOT_UNAVAILABLE).toBe('CONFLICT');
    expect(DOMAIN_TO_API_CODE.TRANSITION_NOT_ALLOWED).toBe('CONFLICT');
    expect(DOMAIN_TO_API_CODE.APPOINTMENT_NOT_FOUND).toBe('NOT_FOUND');
    expect(DOMAIN_TO_API_CODE.CANCELLATION_WINDOW_CLOSED).toBe('CONFLICT');
    expect(DOMAIN_TO_API_CODE.FOLLOW_UP_ALREADY_SCHEDULED).toBe('CONFLICT');
    expect(DOMAIN_TO_API_CODE.FOLLOW_UP_NOT_ENTITLED).toBe('NOT_FOUND');
  });

  it('always produces a body that satisfies the v1 error envelope', () => {
    const errors: unknown[] = [
      z.string().safeParse(1).error,
      new DomainError('SLOT_UNAVAILABLE', 'x'),
      new AuthenticationRequiredError(),
      new RateLimitedError(),
      new Error('x')
    ];
    for (const error of errors) {
      const mapped = mapErrorToApiResponse(error, CORRELATION);
      expect(ApiErrorResponseSchema.safeParse(mapped.body).success).toBe(true);
    }
  });

  it('gives a patient-archive conflict a stable reason and a specific message', () => {
    const mapped = mapErrorToApiResponse(
      new ConflictError(undefined, 'PATIENT_HAS_UPCOMING_APPOINTMENT'),
      CORRELATION
    );
    expect(mapped.status).toBe(409);
    expect(mapped.body.error.code).toBe('CONFLICT');
    expect(mapped.body.error.reason).toBe('PATIENT_HAS_UPCOMING_APPOINTMENT');
    expect(mapped.body.error.message).toContain('未來的預約');
    expect(ApiErrorResponseSchema.safeParse(mapped.body).success).toBe(true);
    const plain = mapErrorToApiResponse(new ConflictError(), CORRELATION);
    expect(plain.body.error).not.toHaveProperty('reason');
  });
});
