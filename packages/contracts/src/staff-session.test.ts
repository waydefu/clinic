import { describe, expect, it } from 'vitest';

import {
  StaffSessionClientConfigResponseSchema,
  StaffSessionCreateResponseSchema,
  StaffSessionDestroyResponseSchema,
  StaffSessionMeResponseSchema,
  StaffSessionRequestSchema
} from './index.js';

const cases = [
  [
    'client-config',
    StaffSessionClientConfigResponseSchema,
    {
      apiKey: 'synthetic-api-key',
      authDomain: 'synthetic-project.web.app',
      projectId: 'synthetic-project'
    }
  ],
  [
    'me',
    StaffSessionMeResponseSchema,
    { actorId: 'user_001', actorRole: 'front_desk' }
  ],
  [
    'create',
    StaffSessionCreateResponseSchema,
    { csrfToken: 'csrf-token', role: 'manager' }
  ],
  ['destroy', StaffSessionDestroyResponseSchema, { signedOut: true }]
] as const;

describe('staff session contracts', () => {
  it('accepts a bounded idToken request and rejects extras', () => {
    const body = { idToken: 'x'.repeat(100) };
    expect(StaffSessionRequestSchema.safeParse(body).success).toBe(true);
    expect(
      StaffSessionRequestSchema.safeParse({ ...body, extra: 1 }).success
    ).toBe(false);
    expect(
      StaffSessionRequestSchema.safeParse({ idToken: 'short' }).success
    ).toBe(false);
  });

  it.each(cases)(
    '%s response accepts a sample and rejects extras',
    (_name, schema, sample) => {
      expect(schema.safeParse(sample).success).toBe(true);
      expect(schema.safeParse({ ...sample, extra: 'x' }).success).toBe(false);
    }
  );

  it.each([
    ['firebase', true],
    ['none', true],
    ['server', false],
    [null, false]
  ])('client-config with loginSecondFactor %j: %s', (value, accepted) => {
    expect(
      StaffSessionClientConfigResponseSchema.safeParse({
        ...cases[0][2],
        loginSecondFactor: value
      }).success
    ).toBe(accepted);
  });

  it('accepts the maintainer role on me and create', () => {
    expect(
      StaffSessionMeResponseSchema.safeParse({
        actorId: 'user_001',
        actorRole: 'system_admin'
      }).success
    ).toBe(true);
    expect(
      StaffSessionCreateResponseSchema.safeParse({
        csrfToken: 'csrf-token',
        role: 'system_admin'
      }).success
    ).toBe(true);
  });

  it('rejects an unknown role', () => {
    expect(
      StaffSessionMeResponseSchema.safeParse({
        actorId: 'user_001',
        actorRole: 'owner'
      }).success
    ).toBe(false);
    expect(
      StaffSessionCreateResponseSchema.safeParse({
        csrfToken: 'csrf-token',
        role: 'auditor'
      }).success
    ).toBe(false);
  });
});
