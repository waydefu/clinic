import { type CanActivate, Injectable } from '@nestjs/common';

import {
  internalTestBookingSettingsFromEnv,
  isLoopbackEmulatorAuthority
} from '../internal-test-booking/internal-test-booking.gate.js';
import { ServiceUnavailableError } from '../platform/errors/api-error.js';
import { isIsolatedC1ProjectId } from '../platform/runtime/c1-firebase-auth-domain.js';

/**
 * The synthetic-* routes are served only in the isolated C1 project or against
 * the Firestore emulator (CAL-PILOT D-009/D-016, IP-001). Settings are read per
 * request; the booking enabled/expiry flags are intentionally not consulted.
 */
@Injectable()
export class CalendarPilotSyntheticSurfaceGuard implements CanActivate {
  public canActivate(): boolean {
    const { projectId, emulatorHost } = internalTestBookingSettingsFromEnv();
    if (
      isIsolatedC1ProjectId(projectId) ||
      isLoopbackEmulatorAuthority(emulatorHost ?? '')
    ) {
      return true;
    }
    throw new ServiceUnavailableError();
  }
}
