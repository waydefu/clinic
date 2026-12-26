import { describe, expect, it } from 'vitest';

import { DomainError } from './errors.js';
import {
  assertSyntheticAuthorizationShape,
  authoriseSyntheticDelegatedAction,
  planSyntheticDelegationRecord,
  type SyntheticDelegationPolicy
} from './synthetic-delegated-authorization.js';

const policy = (
  overrides: Partial<SyntheticDelegationPolicy> = {}
): SyntheticDelegationPolicy => ({
  permission: 'delete_appointment',
  delegatedToRole: 'front_desk',
  enabled: true,
  authorizations: [
    {
      id: 'auth_synthetic_001',
      label: 'synthetic desk',
      secret: 'synthetic-key-001',
      enabled: true
    }
  ],
  ...overrides
});

describe('synthetic delegated authorization boundary', () => {
  it('keeps synthetic browser verification separate from server records', () => {
    const decision = authoriseSyntheticDelegatedAction(
      policy(),
      'front_desk',
      'synthetic-key-001'
    );

    expect(decision).toEqual({
      authorised: true,
      authorizationId: 'auth_synthetic_001',
      authorizationLabel: 'synthetic desk'
    });
    expect(planSyntheticDelegationRecord(policy(), decision)).toEqual({
      delegated: true,
      permission: 'delete_appointment',
      authorizationId: 'auth_synthetic_001',
      authorizationLabel: 'synthetic desk'
    });
  });

  it('fails closed for disabled or unknown synthetic authorization', () => {
    expect(
      authoriseSyntheticDelegatedAction(
        policy({ enabled: false }),
        'front_desk',
        'synthetic-key-001'
      )
    ).toEqual({ authorised: false, reason: 'delegation_disabled' });
    expect(
      authoriseSyntheticDelegatedAction(
        policy(),
        'front_desk',
        'wrong-synthetic-key'
      )
    ).toEqual({ authorised: false, reason: 'secret_not_recognised' });
  });

  it('names what is missing before it compares any secret', () => {
    const deny = (
      overrides: Partial<SyntheticDelegationPolicy>,
      role: 'front_desk' | 'consultant',
      secret: unknown
    ) => authoriseSyntheticDelegatedAction(policy(overrides), role, secret);
    const [first] = policy().authorizations;
    const off = { ...first!, enabled: false };
    const spare = { ...first!, id: 'auth_synthetic_002', secret: 'spare-key' };

    expect(deny({}, 'consultant', 'synthetic-key-001')).toEqual({
      authorised: false,
      reason: 'not_delegated_to_role'
    });
    expect(
      deny({ authorizations: [] }, 'front_desk', 'synthetic-key-001')
    ).toEqual({ authorised: false, reason: 'no_authorization_configured' });
    expect(
      deny({ authorizations: [off] }, 'front_desk', 'synthetic-key-001')
    ).toEqual({ authorised: false, reason: 'no_authorization_configured' });
    // One is off, another is on: the one that is off still does not count.
    expect(
      deny({ authorizations: [off, spare] }, 'front_desk', 'synthetic-key-001')
    ).toEqual({ authorised: false, reason: 'secret_not_recognised' });
    for (const secret of ['', undefined, 123456])
      expect(deny({}, 'front_desk', secret)).toEqual({
        authorised: false,
        reason: 'secret_required'
      });
  });

  it('validates synthetic input before browser-local storage', () => {
    expect(
      assertSyntheticAuthorizationShape('  synthetic desk  ', ' synthetic-key ')
    ).toEqual({ label: 'synthetic desk', secret: 'synthetic-key' });
  });

  it('rejects a blank or overlong label and a short secret', () => {
    expect(() =>
      assertSyntheticAuthorizationShape('   ', 'synthetic-key')
    ).toThrow(DomainError);
    expect(() =>
      assertSyntheticAuthorizationShape('x'.repeat(31), 'synthetic-key')
    ).toThrow(/1-30/);
    expect(() =>
      assertSyntheticAuthorizationShape('synthetic desk', '12345')
    ).toThrow(/at least 6/);
    expect(
      assertSyntheticAuthorizationShape('synthetic desk', '123456').secret
    ).toBe('123456');
  });

  it('never records the secret or a denied decision', () => {
    const allowed = authoriseSyntheticDelegatedAction(
      policy(),
      'front_desk',
      'synthetic-key-001'
    );
    expect(
      JSON.stringify(planSyntheticDelegationRecord(policy(), allowed))
    ).not.toContain('synthetic-key-001');

    const denied = authoriseSyntheticDelegatedAction(
      policy(),
      'front_desk',
      'wrong-synthetic-key'
    );
    expect(() => planSyntheticDelegationRecord(policy(), denied)).toThrow(
      DomainError
    );
  });
});
