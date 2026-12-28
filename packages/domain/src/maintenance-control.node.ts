import { isUtcIsoTimestamp } from './timestamp.js';

export type MaintenanceControlReader = () => Promise<unknown>;

export function isMaintenanceWriteAllowed(
  control: unknown,
  nowUtc: string
): boolean {
  if (typeof control !== 'object' || control === null) return false;
  if (Array.isArray(control)) return false;
  const state = control as Record<string, unknown>;
  return (
    state['underMaintenance'] === false &&
    typeof state['expiresAtUtc'] === 'string' &&
    isUtcIsoTimestamp(state['expiresAtUtc']) &&
    isUtcIsoTimestamp(nowUtc) &&
    Date.parse(state['expiresAtUtc']) > Date.parse(nowUtc)
  );
}

/**
 * An explicit, well-formed pause. Anything else that is not open (a missing or
 * malformed document, an expired open window) is unknown, not paused.
 */
export function isMaintenancePaused(control: unknown): boolean {
  if (typeof control !== 'object' || control === null) return false;
  if (Array.isArray(control)) return false;
  const state = control as Record<string, unknown>;
  return (
    state['underMaintenance'] === true &&
    typeof state['expiresAtUtc'] === 'string' &&
    isUtcIsoTimestamp(state['expiresAtUtc'])
  );
}

/**
 * A failed read is not evidence that admission is safe. The cause tells a
 * control that could not be read from one that is closed.
 */
function unreadableControl(cause: unknown): Error {
  return new Error('Maintenance control is unavailable.', { cause });
}

/** Callback accounting is not distributed quiescence or provider cancellation. */
export class SharedMaintenanceControl {
  private active = 0;
  private readonly readControl: MaintenanceControlReader;
  private readonly clock: () => string;

  public constructor(
    readControl: MaintenanceControlReader = () => Promise.resolve(undefined),
    clock: () => string = () => new Date().toISOString()
  ) {
    this.readControl = readControl;
    this.clock = clock;
  }

  public get inFlightCallbacks(): number {
    return this.active;
  }

  public async assertAvailable(): Promise<void> {
    try {
      if (isMaintenanceWriteAllowed(await this.readControl(), this.clock()))
        return;
    } catch (error) {
      throw unreadableControl(error);
    }
    throw new Error('Maintenance control is unavailable.');
  }

  /**
   * One read, for the staff read-only window: `paused` only for an explicit
   * pause; an unreadable or unrecognised control throws like `assertAvailable`.
   */
  public async readState(): Promise<'open' | 'paused'> {
    try {
      const control = await this.readControl();
      if (isMaintenanceWriteAllowed(control, this.clock())) return 'open';
      if (isMaintenancePaused(control)) return 'paused';
    } catch (error) {
      throw unreadableControl(error);
    }
    throw new Error('Maintenance control is unavailable.');
  }

  public track(): () => void {
    this.active += 1;
    let active = true;
    return () => {
      if (active) {
        active = false;
        this.active -= 1;
      }
    };
  }

  public async run<T>(work: () => Promise<T>): Promise<T> {
    const finish = this.track();
    try {
      await this.assertAvailable();
      return await work();
    } finally {
      finish();
    }
  }
}

/** Structural subset of the Admin SDK Firestore so domain stays SDK-free. */
export interface MaintenanceControlFirestore {
  doc(path: string): {
    get(): Promise<{ data(): unknown }>;
  };
}

export const MAINTENANCE_CONTROL_DOC_PATH = 'platform_controls/maintenance';

/** No cache: every admission re-reads. Missing doc yields undefined (closed). */
export function firestoreMaintenanceControlReader(
  db: MaintenanceControlFirestore
): MaintenanceControlReader {
  return async () => (await db.doc(MAINTENANCE_CONTROL_DOC_PATH).get()).data();
}

/** Production composition roots only; defaults elsewhere stay fail-closed. */
export function createFirestoreMaintenanceControl(
  db: MaintenanceControlFirestore
): SharedMaintenanceControl {
  return new SharedMaintenanceControl(firestoreMaintenanceControlReader(db));
}
