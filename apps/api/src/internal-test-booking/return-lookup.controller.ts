import { randomUUID } from 'node:crypto';
import { Body, Controller, Inject, Post, Req } from '@nestjs/common';
import {
  ReturnLookupRequestSchema,
  ReturnLookupResponseSchema
} from '@beauessence/contracts';
import { DomainError, sanitizeStructuredLog } from '@beauessence/domain';
import { RateLimitedError } from '../platform/errors/api-error.js';
import {
  STRUCTURED_LOGGER,
  type StructuredLogger
} from '../platform/runtime/structured-logger.js';
import { admitResponse } from '../platform/contracts/response-contract.js';

import {
  APPOINTMENT_APPLICATION,
  APPOINTMENT_AUTHENTICATOR,
  type AppointmentAuthenticator,
  type AuthenticatableRequest
} from '../appointments/appointment.controller.js';
import { AppointmentApplicationService } from '../appointments/appointment.application-service.js';
import {
  assertInternalTestBookingWritable,
  type InternalTestBookingSettings
} from './internal-test-booking.gate.js';
import {
  INTERNAL_TEST_BOOKING_CLOCK,
  INTERNAL_TEST_BOOKING_SETTINGS,
  type InternalTestBookingClock
} from './internal-test-booking.tokens.js';
import { authenticateRequest } from '../auth/authentication-rate-limit.js';
import { deriveClientIp } from '../platform/runtime/client-ip.js';
import {
  WP_B2_RATE_LIMITER,
  WpB2RateLimiter
} from '../platform/runtime/wp-b2-rate-limiter.js';

@Controller('return-lookup')
export class ReturnLookupController {
  public constructor(
    @Inject(APPOINTMENT_APPLICATION)
    private readonly appointments: AppointmentApplicationService,
    @Inject(APPOINTMENT_AUTHENTICATOR)
    private readonly authenticator: AppointmentAuthenticator,
    @Inject(INTERNAL_TEST_BOOKING_SETTINGS)
    private readonly internalTestSettings: InternalTestBookingSettings,
    @Inject(INTERNAL_TEST_BOOKING_CLOCK)
    private readonly internalTestClock: InternalTestBookingClock,
    @Inject(WP_B2_RATE_LIMITER)
    private readonly rateLimiter: WpB2RateLimiter,
    @Inject(STRUCTURED_LOGGER)
    private readonly logger: StructuredLogger
  ) {}

  /**
   * One low-cardinality security event per request that reaches the lookup
   * (after request validation and the per-IP admission). Carries no phone,
   * birth date, hash, patient id, session id or IP. Logging failure never
   * changes the response.
   */
  private emitLookupEvent(
    startedMs: number,
    result: 'ok' | 'error' | 'rate_limited',
    errorCode: string | null
  ): void {
    try {
      this.logger.emit(
        sanitizeStructuredLog({
          timestamp: new Date().toISOString(),
          environment: 'internal_test',
          service: 'api',
          correlationId: randomUUID(),
          operation: 'return_lookup',
          result,
          errorCode,
          durationMs: Math.max(0, Date.now() - startedMs),
          retryState: 'none'
        })
      );
    } catch {
      // Logging must never change the lookup response.
    }
  }

  @Post()
  public async lookup(
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    assertInternalTestBookingWritable(
      this.internalTestClock.nowUtc(),
      this.internalTestSettings
    );
    const ip = deriveClientIp(request);
    // Every lookup is an IP-counted read, so consume its quota before any
    // credential provider work, even for a subsequently denied credential.
    await this.rateLimiter.assertUnauthenticatedIp(ip);
    const authentication = await authenticateRequest(
      this.rateLimiter,
      request,
      () => this.authenticator.authenticate(request),
      { ipAlreadyCounted: true }
    );
    request.authentication = authentication;
    // A request that fails validation is not a lookup and emits no event.
    const command = ReturnLookupRequestSchema.parse(body);
    const startedMs = Date.now();
    try {
      const response = admitResponse(
        ReturnLookupResponseSchema,
        await this.appointments.lookupReturn(command, ip, this.rateLimiter)
      );
      this.emitLookupEvent(startedMs, 'ok', null);
      return response;
    } catch (error) {
      if (error instanceof RateLimitedError) {
        this.emitLookupEvent(startedMs, 'rate_limited', 'RATE_LIMITED');
      } else {
        this.emitLookupEvent(
          startedMs,
          'error',
          error instanceof DomainError ? error.code : 'INTERNAL_ERROR'
        );
      }
      throw error;
    }
  }
}
