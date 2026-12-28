import { SharedMaintenanceControl } from '@beauessence/domain/maintenance-control.node';

import { ServiceUnavailableError } from '../errors/api-error.js';

export const MAINTENANCE_GATE = 'ApiMaintenanceGate';

/**
 * The gate a controller checks before doing work, so a maintenance window is a
 * clean 503 rather than a half-applied write. The production gate reads a shared
 * flag whose ownership target was approved in D-010; the shared store still
 * requires C0 review, separate C1 deployment authority and routed evidence.
 * This static implementation only fixes the boundary and mapping.
 */
export interface MaintenanceGate {
  assertAvailable(): void | Promise<void>;
  /**
   * One read for the staff read-only window: `paused` only for an explicit
   * pause, 503 when the control is unreadable or unrecognised. A gate without
   * it never reports `paused`.
   */
  readState?(): Promise<'open' | 'paused'>;
}

export class StaticMaintenanceGate implements MaintenanceGate {
  public constructor(private readonly underMaintenance: boolean) {}

  public assertAvailable(): void {
    if (this.underMaintenance) {
      throw new ServiceUnavailableError();
    }
  }

  public readState(): Promise<'open' | 'paused'> {
    return Promise.resolve(this.underMaintenance ? 'paused' : 'open');
  }
}

export interface MaintenanceControlPort {
  read: () => Promise<unknown>;
  write: (underMaintenance: boolean) => Promise<void>;
}

/** Source-only control readback is not worker drain or permission to restore. */
export async function setMaintenanceControl(
  control: MaintenanceControlPort,
  underMaintenance: boolean
): Promise<void> {
  if (typeof underMaintenance !== 'boolean')
    throw new ServiceUnavailableError();
  try {
    if (typeof (await control.read()) === 'boolean') {
      await control.write(underMaintenance);
      if ((await control.read()) === underMaintenance) return;
    }
  } catch {
    // A lost reply is not permission to blindly restore the previous value.
  }
  throw new ServiceUnavailableError();
}

/** Read boundary only: this does not create or wire an operational shared store. */
export class ReadThroughMaintenanceGate implements MaintenanceGate {
  public constructor(private readonly readControl: () => Promise<unknown>) {}

  public async assertAvailable(): Promise<void> {
    try {
      if ((await this.readControl()) === false) return;
    } catch {
      // A failed control read is not evidence that writes are safe.
    }
    throw new ServiceUnavailableError();
  }

  public async readState(): Promise<'open' | 'paused'> {
    try {
      const value = await this.readControl();
      if (value === false) return 'open';
      if (value === true) return 'paused';
    } catch {
      // A failed control read is not evidence that reads are safe.
    }
    throw new ServiceUnavailableError();
  }
}

export class ControlledMaintenanceGate implements MaintenanceGate {
  public constructor(
    public readonly control = new SharedMaintenanceControl()
  ) {}

  public async assertAvailable(): Promise<void> {
    try {
      await this.control.assertAvailable();
    } catch (error) {
      throw new ServiceUnavailableError(undefined, { cause: error });
    }
  }

  public async readState(): Promise<'open' | 'paused'> {
    try {
      return await this.control.readState();
    } catch (error) {
      throw new ServiceUnavailableError(undefined, { cause: error });
    }
  }
}
