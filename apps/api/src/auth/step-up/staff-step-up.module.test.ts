import 'reflect-metadata';

import { afterEach, describe, expect, it } from 'vitest';

import { NOOP_STRUCTURED_LOGGER } from '../../platform/runtime/structured-logger.js';
import { StaffStepUpModule } from './staff-step-up.module.js';
import { StaffStepUpService } from './staff-step-up.service.js';
import { STAFF_STEP_UP_SERVICE } from './step-up.tokens.js';

const factory = () => {
  const providers = Reflect.getMetadata(
    'providers',
    StaffStepUpModule
  ) as Array<{
    provide?: unknown;
    useFactory?: (logger: unknown) => unknown;
  }>;
  const provider = providers.find(
    (entry) => entry.provide === STAFF_STEP_UP_SERVICE
  );
  const create = provider?.useFactory;
  return () => create?.(NOOP_STRUCTURED_LOGGER);
};

const saved = { ...process.env };
afterEach(() => {
  for (const name of Object.keys(process.env))
    if (name.startsWith('STAFF_STEP_UP_')) delete process.env[name];
  Object.assign(process.env, saved);
});

describe('StaffStepUpModule wiring', () => {
  it('starts with none of the step-up variables set (no key service, enrollment closed)', () => {
    delete process.env['STAFF_STEP_UP_MODE'];
    delete process.env['STAFF_STEP_UP_ENROLLMENT'];
    delete process.env['STAFF_STEP_UP_KMS_KEY'];
    expect(factory()()).toBeInstanceOf(StaffStepUpService);
  });

  it('does not start in an unknown mode', () => {
    process.env['STAFF_STEP_UP_MODE'] = 'both';
    expect(() => factory()()).toThrow(/STAFF_STEP_UP_MODE/);
  });

  it('does not start with a key name that is not a cryptoKeys resource', () => {
    process.env['GOOGLE_CLOUD_PROJECT'] = 'project-alpha-demo';
    process.env['STAFF_STEP_UP_KMS_KEY'] = 'key_alpha';
    expect(() => factory()()).toThrow(/STAFF_STEP_UP_KMS_KEY/);
  });
});
