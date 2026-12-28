import {
  Injectable,
  Inject,
  SetMetadata,
  type CanActivate,
  type CustomDecorator,
  type ExecutionContext
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { normaliseRole, PAUSED_READ_ROLES } from '@beauessence/domain';

import { HealthController } from '../../health.controller.js';
import { BookingPausedError } from '../errors/api-error.js';
import { MAINTENANCE_GATE, type MaintenanceGate } from './maintenance-gate.js';
import { NO_STORE_CACHE_CONTROL } from './no-store.interceptor.js';

const READABLE_DURING_MAINTENANCE = 'clinic:readable-during-maintenance';
const SIGN_OUT_DURING_MAINTENANCE = 'clinic:sign-out-during-maintenance';
/**
 * Present only while the booking page is explicitly paused: on a read it still
 * serves, and on a 503 that stopped the request before its handler ran. Never
 * on a 503 whose control could not be read (OWNER-ANSWERS-2026-12-28).
 */
export const MAINTENANCE_RESPONSE_HEADER = 'X-Clinic-Maintenance';

/**
 * Marks a GET handler that a signed-in staff member may still read while the
 * booking page is paused (OWNER-ANSWERS-2026-12-17). The default stays closed.
 * The guard cannot see who is calling, so a handler that customers can also
 * reach must call `assertStaffWhilePaused` once it has authenticated them.
 * Never put it on a handler that writes.
 */
export const ReadableDuringMaintenance = (): CustomDecorator =>
  SetMetadata(READABLE_DURING_MAINTENANCE, true);

/** For the test that pins which handlers carry the mark. */
export function isReadableDuringMaintenance(handler: object): boolean {
  return Reflect.getMetadata(READABLE_DURING_MAINTENANCE, handler) === true;
}

/**
 * Marks the staff sign-out (DELETE only). Staff may read while the booking page
 * is paused, so they can end that session in the same states: open or an
 * explicit pause, and 503 when the control cannot be read, as for the reads.
 * Only the sign-out carries it; it is not a general write exemption.
 */
export const SignOutDuringMaintenance = (): CustomDecorator =>
  SetMetadata(SIGN_OUT_DURING_MAINTENANCE, true);

/** For the test that pins which handlers carry the mark. */
export function isSignOutDuringMaintenance(handler: object): boolean {
  return Reflect.getMetadata(SIGN_OUT_DURING_MAINTENANCE, handler) === true;
}

/** Set on the request by the guard when it admitted a read during a pause. */
const PAUSED_READ = 'maintenancePausedRead';

/**
 * Customers are refused on a paused read. Fails closed: only a verified staff
 * role passes; anything unknown, anonymous or patient-shaped gets the 503 a
 * customer endpoint gives during a pause.
 */
export function assertStaffWhilePaused(
  request: object,
  authentication: {
    readonly actorId: string;
    readonly actorRole: string;
    readonly verifiedPatientId?: string;
  }
): void {
  if ((request as Record<string, unknown>)[PAUSED_READ] !== true) return;
  const role = normaliseRole(authentication.actorRole);
  if (
    role === undefined ||
    !PAUSED_READ_ROLES.includes(role) ||
    authentication.verifiedPatientId !== undefined ||
    authentication.actorId === 'anonymous'
  )
    throw new BookingPausedError();
}

/** HTTP admission only; this is not a shared flag or a worker-drain control. */
@Injectable()
export class MaintenanceGuard implements CanActivate {
  public constructor(
    @Inject(MAINTENANCE_GATE) private readonly gate: MaintenanceGate,
    @Inject(Reflector) private readonly reflector: Reflector
  ) {}

  public async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context
      .switchToHttp()
      .getRequest<{ method?: string } & Record<string, unknown>>();
    if (
      context.getClass() === HealthController &&
      (request.method === 'GET' || request.method === 'HEAD')
    ) {
      return true;
    }
    const reply = context
      .switchToHttp()
      .getResponse<{ header(name: string, value: string): unknown }>();
    // Guards run before interceptors, including on a rejected admission.
    reply.header('Cache-Control', NO_STORE_CACHE_CONTROL);
    if (
      request.method === 'DELETE' &&
      this.gate.readState !== undefined &&
      this.reflector.get<boolean | undefined>(
        SIGN_OUT_DURING_MAINTENANCE,
        context.getHandler()
      ) === true
    ) {
      await this.gate.readState();
      return true;
    }
    // GET only: HEAD and every write keep the full gate.
    if (
      request.method === 'GET' &&
      this.gate.readState !== undefined &&
      this.reflector.get<boolean | undefined>(
        READABLE_DURING_MAINTENANCE,
        context.getHandler()
      ) === true
    ) {
      if ((await this.gate.readState()) === 'paused') {
        request[PAUSED_READ] = true;
        reply.header(MAINTENANCE_RESPONSE_HEADER, 'on');
      }
      return true;
    }
    try {
      await this.gate.assertAvailable();
    } catch (error) {
      // Still refused either way; only an explicit pause may say so.
      const state = await this.gate.readState?.().catch(() => undefined);
      if (state !== 'paused') throw error;
      reply.header(MAINTENANCE_RESPONSE_HEADER, 'on');
      throw new BookingPausedError(undefined, { cause: error });
    }
    return true;
  }
}
