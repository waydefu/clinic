import { Controller, Get, Inject, Optional, Req } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  HealthResponseSchema,
  OperationalHealthResponseSchema,
  type HealthResponse,
  type OperationalHealthResponse
} from '@beauessence/contracts';
import {
  evaluateOperationalHealth,
  normaliseRole,
  PAUSED_READ_ROLES,
  type OperationalHealthInput
} from '@beauessence/domain';

import type {
  APPOINTMENT_AUTHENTICATOR,
  AppointmentAuthenticator,
  AuthenticatableRequest
} from './appointments/appointment.controller.js';
import { authenticateRequest } from './auth/authentication-rate-limit.js';
import { readCalendarPilotSessionCookie } from './auth/calendar-pilot-session.js';
import { ServiceUnavailableError } from './platform/errors/api-error.js';
import { firestoreFailure } from './platform/errors/firestore-failure.js';
import { admitResponse } from './platform/contracts/response-contract.js';
import {
  MAINTENANCE_GATE,
  type MaintenanceGate
} from './platform/runtime/maintenance-gate.js';
import {
  OPERATIONAL_HEALTH_PROBE,
  ProcessOnlyOperationalHealthProbe,
  type OperationalHealthProbe
} from './platform/runtime/operational-health.js';
import { deriveClientIp } from './platform/runtime/client-ip.js';
import {
  WP_B2_RATE_LIMITER,
  type WpB2RateLimiter
} from './platform/runtime/wp-b2-rate-limiter.js';

// Spelled out, with its type from the source: importing the value would close an
// import cycle through the maintenance guard, which imports this controller.
const AUTHENTICATOR: typeof APPOINTMENT_AUTHENTICATOR =
  'AppointmentAuthenticator';

/** A hung session store must not hang the health answer. */
export const STAFF_CHECK_TIMEOUT_MS = 5_000;

/** A database that takes longer than this is not one anybody can work with. */
export const DATABASE_CHECK_TIMEOUT_MS = 2_000;

@Controller('health')
export class HealthController {
  public constructor(
    @Optional()
    @Inject(OPERATIONAL_HEALTH_PROBE)
    private readonly probe?: OperationalHealthProbe,
    @Inject(ModuleRef)
    private readonly modules?: ModuleRef,
    @Optional()
    @Inject(MAINTENANCE_GATE)
    private readonly gate?: MaintenanceGate
  ) {}

  @Get()
  public getHealth(): HealthResponse {
    return admitResponse(HealthResponseSchema, {
      service: 'api',
      status: 'ok'
    });
  }

  @Get('live')
  public getLive(): HealthResponse {
    return admitResponse(HealthResponseSchema, {
      service: 'api',
      status: 'ok'
    });
  }

  @Get('ready')
  public async getReady(): Promise<HealthResponse> {
    const evaluation = evaluateOperationalHealth(await this.snapshot());
    if (evaluation.readiness === 'not_ready') {
      throw new ServiceUnavailableError();
    }
    return admitResponse(HealthResponseSchema, {
      service: 'api',
      status: 'ok'
    });
  }

  @Get('operational')
  public async getOperational(
    @Req() request: AuthenticatableRequest
  ): Promise<OperationalHealthResponse> {
    const evaluation = evaluateOperationalHealth(await this.snapshot());
    const staff = await this.hasStaffSession(request);
    return admitResponse(OperationalHealthResponseSchema, {
      service: 'api',
      status: evaluation.status,
      liveness: evaluation.liveness,
      readiness: evaluation.readiness,
      checks: staff ? [...evaluation.checks] : [],
      firingAlerts: staff ? [...evaluation.firingAlerts] : []
    });
  }

  /**
   * Decides only whether details are shown, so every failure means "no".
   * Attempts go through the same limiter as other routes: otherwise this one
   * would be a place to try session cookies without being counted.
   */
  private async hasStaffSession(
    request: AuthenticatableRequest
  ): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // GET only: HEAD has no body, and the authenticator would ask it for a
      // CSRF token and count a failure against a good session.
      const raw: unknown = request.headers['cookie'];
      const cookie = Array.isArray(raw) ? raw.join('; ') : raw;
      if (
        request.method !== 'GET' ||
        typeof cookie !== 'string' ||
        readCalendarPilotSessionCookie(cookie) === undefined
      )
        return false;
      // Looked up here: the booking module that provides it exports nothing,
      // and some module compositions have none.
      if (this.modules === undefined) return false;
      const authenticator = this.modules.get<AppointmentAuthenticator>(
        AUTHENTICATOR,
        { strict: false }
      );
      const limiter = this.modules.get<WpB2RateLimiter>(WP_B2_RATE_LIMITER, {
        strict: false
      });
      const verify = async (): Promise<boolean> => {
        const authentication = await authenticateRequest(limiter, request, () =>
          authenticator.authenticate(request)
        );
        await limiter.assertRequest({
          ip: deriveClientIp(request),
          actorId: authentication.actorId,
          actorRole: authentication.actorRole,
          write: false
        });
        const role = normaliseRole(authentication.actorRole);
        return (
          authentication.verifiedPatientId === undefined &&
          role !== undefined &&
          PAUSED_READ_ROLES.includes(role)
        );
      };
      return await Promise.race([
        verify(),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(resolve, STAFF_CHECK_TIMEOUT_MS, false);
        })
      ]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private async snapshot(): Promise<OperationalHealthInput> {
    return {
      ...(this.probe ?? new ProcessOnlyOperationalHealthProbe()).snapshot(),
      ...(await this.admission())
    };
  }

  /**
   * Reads the pause switch the way every other route does before it does
   * anything. Open or paused on purpose, the database answered. Unreadable, it
   * did not. A switch that is missing, or whose window has ended, is a setting
   * nobody made: the database is fine and every route still refuses.
   */
  private async admission(): Promise<Partial<OperationalHealthInput>> {
    if (this.gate?.readState === undefined) return {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const answered = await Promise.race([
        this.gate.readState().then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(resolve, DATABASE_CHECK_TIMEOUT_MS, false);
        })
      ]);
      return { firestore: answered ? 'ok' : 'unavailable' };
    } catch (error) {
      return firestoreFailure(error) === undefined
        ? { firestore: 'ok', requiredConfigPresent: false }
        : { firestore: 'unavailable' };
    } finally {
      clearTimeout(timer);
    }
  }
}
