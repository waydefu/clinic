import { afterEach, describe, expect, it, vi } from 'vitest';

import { ServiceUnavailableError } from '../platform/errors/api-error.js';
import { CalendarPilotSyntheticSurfaceGuard } from './calendar-pilot-synthetic-surface.guard.js';

const C1 = 'beauessence-clinic-stg-c1a01';

function check(project: string, emulator = ''): boolean {
  vi.stubEnv('GOOGLE_CLOUD_PROJECT', project);
  vi.stubEnv('GCLOUD_PROJECT', '');
  vi.stubEnv('GCLOUD_PROJECT_ID', '');
  vi.stubEnv('FIRESTORE_EMULATOR_HOST', emulator);
  return new CalendarPilotSyntheticSurfaceGuard().canActivate();
}

describe('CalendarPilotSyntheticSurfaceGuard', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('allows the isolated C1 project', () => {
    expect(check(C1)).toBe(true);
  });

  it('allows a loopback Firestore emulator', () => {
    expect(check('', '127.0.0.1:8080')).toBe(true);
  });

  it.each([
    ['', ''],
    ['other-project', ''],
    ['other-project', 'example.com:8080'],
    ['', 'localhost']
  ])('answers 503 for project %j emulator %j', (project, emulator) => {
    expect(() => check(project, emulator)).toThrow(ServiceUnavailableError);
  });
});
