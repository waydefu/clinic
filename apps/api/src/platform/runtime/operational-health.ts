import {
  evaluateOperationalHealth,
  type OperationalHealthEvaluation,
  type OperationalHealthInput,
  type ProbeResult
} from '@beauessence/domain';

import { apiCloudRequiredConfigPresent } from './c1-required-config.js';

export const OPERATIONAL_HEALTH_PROBE = 'OperationalHealthProbe';

export interface OperationalHealthProbe {
  snapshot(): OperationalHealthInput;
}

export class ProcessOnlyOperationalHealthProbe implements OperationalHealthProbe {
  public snapshot(): OperationalHealthInput {
    return {
      processAlive: true,
      firestore: 'not_probed',
      calendarAdapter: 'not_probed',
      requiredConfigPresent: apiCloudRequiredConfigPresent(),
      bookingGateEnabled:
        process.env['INTERNAL_TEST_BOOKING_ENABLED'] === 'true',
      outboxDeadLetterCount: 'not_probed',
      outboxOldestAgeSeconds: 'not_probed',
      candidateBacklog: 'not_probed',
      calendarSyncStale: 'not_probed',
      calendarGoneRecoveryNeeded: 'not_probed',
      backupFailed: 'not_probed',
      iamAlertIntegrated: 'not_probed',
      workerDegraded: 'not_probed'
    };
  }
}

export class StaticOperationalHealthProbe implements OperationalHealthProbe {
  public constructor(private readonly input: OperationalHealthInput) {}

  public snapshot(): OperationalHealthInput {
    return this.input;
  }
}

export function evaluateProbe(
  probe: OperationalHealthProbe
): OperationalHealthEvaluation {
  return evaluateOperationalHealth(probe.snapshot());
}

export function probeResultFromBoolean(available: boolean | null): ProbeResult {
  if (available === null) return 'not_probed';
  return available ? 'ok' : 'unavailable';
}
