import { describe, expect, it } from 'vitest';
import { evaluateWindowPreflight } from './rc-window-preflight.mjs';

const SHA = 'a'.repeat(40);
const NOW = '2026-11-29T12:00:00Z';
const open = {
  schemaVersion: 1,
  projectId: 'beauessence-clinic-stg-c1a01',
  expectedReleaseSha: SHA,
  configuredSourceSha: SHA,
  firestoreEmulatorHost: '',
  plannedEndAtUtc: '2026-11-29T13:00:00Z',
  booking: { enabled: true, expiresAtUtc: '2026-11-29T14:00:00Z' },
  maintenance: {
    underMaintenance: false,
    expiresAtUtc: '2026-11-29T13:00:00Z'
  }
};
const check = (overrides = {}, nowUtc = NOW) =>
  evaluateWindowPreflight({ ...open, ...overrides }, { nowUtc });

describe('local proposed C1 window preflight', () => {
  it('allows the half-open proposed window ending at the earlier expiry', () => {
    expect(check()).toMatchObject({
      verdict: 'WINDOW_INPUTS_CONSISTENT',
      usableUntilUtc: '2026-11-29T13:00:00Z',
      issues: []
    });
  });

  it.each([
    ['staging', { projectId: 'beauessence-clinic-staging' }],
    ['other C1', { projectId: 'beauessence-clinic-stg-other' }],
    ['malformed release SHA', { expectedReleaseSha: 'fake' }],
    ['mismatched source SHA', { configuredSourceSha: 'b'.repeat(40) }],
    ['emulator', { firestoreEmulatorHost: '127.0.0.1:8080' }],
    ['missing emulator scope', { firestoreEmulatorHost: undefined }],
    ['ambiguous boolean', { booking: { ...open.booking, enabled: 'true' } }],
    [
      'maintenance still enabled',
      { maintenance: { ...open.maintenance, underMaintenance: true } }
    ],
    ['booking still off', { booking: { ...open.booking, enabled: false } }],
    ['expired booking', { booking: { enabled: true, expiresAtUtc: NOW } }],
    [
      'booking shorter than window',
      { booking: { enabled: true, expiresAtUtc: '2026-11-29T12:30:00Z' } }
    ],
    [
      'expired maintenance',
      {
        maintenance: {
          underMaintenance: false,
          expiresAtUtc: '2026-11-29T11:00:00Z'
        }
      }
    ],
    [
      'invalid date',
      {
        maintenance: {
          underMaintenance: false,
          expiresAtUtc: '2026-02-31T13:00:00Z'
        }
      }
    ],
    ['timezone offset', { plannedEndAtUtc: '2026-11-29T21:00:00+08:00' }],
    ['empty planned window', { plannedEndAtUtc: NOW }],
    ['unknown schema', { schemaVersion: 2 }]
  ])('fails closed: %s', (_label, overrides) => {
    expect(check(overrides).verdict).toBe('NOT_READY');
  });

  it('requires a valid injected clock', () => {
    expect(check({}, 'now').verdict).toBe('NOT_READY');
  });

  it('reports closed input flags without requiring stale open-window expiries', () => {
    expect(
      check({
        plannedEndAtUtc: undefined,
        booking: { enabled: false, expiresAtUtc: '' },
        maintenance: { underMaintenance: true, expiresAtUtc: 'expired' }
      })
    ).toMatchObject({ verdict: 'CLOSED_FLAGS', issues: [] });
  });

  it('never treats closed flags for a different project as a valid C1 readback', () => {
    expect(
      check({
        projectId: 'beauessence-clinic-staging',
        booking: { enabled: false },
        maintenance: { underMaintenance: true }
      }).verdict
    ).toBe('NOT_READY');
  });

  it('handles a malformed JSON shape without throwing or echoing input values', () => {
    const result = evaluateWindowPreflight(
      { booking: null, projectId: 'private-value' },
      { nowUtc: NOW }
    );
    expect(result.verdict).toBe('NOT_READY');
    expect(JSON.stringify(result)).not.toContain('private-value');
  });
});
