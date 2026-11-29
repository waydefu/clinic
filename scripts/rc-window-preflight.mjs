import { readFileSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { isUtcIsoTimestamp } from '../apps/web/public/vendor/domain/timestamp.js';

const PROJECT = 'beauessence-clinic-stg-c1a01';
const SHA = /^[a-f0-9]{40}$/;
const validUtc = (value) =>
  typeof value === 'string' && isUtcIsoTimestamp(value);

const limitation =
  'Local input consistency only. Not an authorization, deployment, runtime readback or proof of complete window closure.';

function result(verdict, issues, usableUntilUtc = null) {
  return { verdict, issues, usableUntilUtc, limitation };
}

/**
 * Compare an explicit proposed C1 window with both write gate expiries.
 * Neither this function nor its CLI changes configuration. The clock is
 * injected for repeatable tests, but the CLI always uses its current UTC clock.
 * An expired/closed service can still boot; closed flags are NOT open-ready.
 */
export function evaluateWindowPreflight(input, { nowUtc } = {}) {
  const issues = [];
  if (input?.schemaVersion !== 1) issues.push('schemaVersion must be 1.');
  if (input?.projectId !== PROJECT)
    issues.push('Only the named isolated C1 project is allowed.');
  if (
    typeof input?.expectedReleaseSha !== 'string' ||
    !SHA.test(input.expectedReleaseSha) ||
    input.configuredSourceSha !== input.expectedReleaseSha
  )
    issues.push(
      'Expected release and configured source SHA must be the same full Git SHA.'
    );
  if (input?.firestoreEmulatorHost !== '')
    issues.push(
      'An isolated C1 cloud window must explicitly have no emulator host.'
    );
  if (!validUtc(nowUtc))
    issues.push('Clock must be a valid UTC ISO timestamp.');
  const booking = input?.booking;
  const maintenance = input?.maintenance;
  if (typeof booking?.enabled !== 'boolean')
    issues.push('Booking enabled must be a boolean.');
  if (typeof maintenance?.underMaintenance !== 'boolean')
    issues.push('Maintenance flag must be a boolean.');
  if (issues.length > 0) return result('NOT_READY', issues);

  if (booking.enabled === false && maintenance.underMaintenance === true)
    return result('CLOSED_FLAGS', []);
  if (booking.enabled !== true || maintenance.underMaintenance !== false)
    return result('NOT_READY', [
      'Booking and maintenance flags do not describe an open window.'
    ]);

  if (!validUtc(input.plannedEndAtUtc))
    issues.push('Planned end must be a valid UTC ISO timestamp.');
  if (!validUtc(booking.expiresAtUtc))
    issues.push('Booking expiry must be a valid UTC ISO timestamp.');
  if (!validUtc(maintenance.expiresAtUtc))
    issues.push('Maintenance expiry must be a valid UTC ISO timestamp.');
  if (issues.length > 0) return result('NOT_READY', issues);

  const now = Date.parse(nowUtc);
  const end = Date.parse(input.plannedEndAtUtc);
  const bookingEnd = Date.parse(booking.expiresAtUtc);
  const maintenanceEnd = Date.parse(maintenance.expiresAtUtc);
  const usableUntilUtc =
    bookingEnd <= maintenanceEnd
      ? booking.expiresAtUtc
      : maintenance.expiresAtUtc;

  // The service rejects at its exact expiry: planned writable interval is
  // [now, plannedEnd), and no operation may start at or after plannedEnd.
  if (end <= now) issues.push('The proposed window must end after now.');
  if (bookingEnd <= now) issues.push('Booking gate is already expired.');
  if (maintenanceEnd <= now)
    issues.push('Maintenance window is already expired.');
  if (end > bookingEnd)
    issues.push('Booking expiry does not cover the planned window.');
  if (end > maintenanceEnd)
    issues.push('Maintenance expiry does not cover the planned window.');

  return result(
    issues.length === 0 ? 'WINDOW_INPUTS_CONSISTENT' : 'NOT_READY',
    issues,
    usableUntilUtc
  );
}

function main() {
  const path = process.argv[2];
  if (!path || path === '--help') {
    console.log(
      'Usage: node scripts/rc-window-preflight.mjs <local-window-input.json>'
    );
    console.log(
      'schemaVersion=1, projectId, expectedReleaseSha, configuredSourceSha, firestoreEmulatorHost, plannedEndAtUtc, booking:{enabled,expiresAtUtc}, maintenance:{underMaintenance,expiresAtUtc}.'
    );
    console.log(limitation);
    process.exitCode = path === '--help' ? 0 : 2;
    return;
  }
  try {
    const input = JSON.parse(readFileSync(path, 'utf8'));
    const evaluated = evaluateWindowPreflight(input, {
      nowUtc: new Date().toISOString()
    });
    console.log(JSON.stringify(evaluated, null, 2));
    // Closed flags are explicitly not permission to start a window.
    if (evaluated.verdict !== 'WINDOW_INPUTS_CONSISTENT') process.exitCode = 1;
  } catch {
    console.error('Cannot read local window input JSON.');
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main();
