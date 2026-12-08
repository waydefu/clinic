import { describe, expect, it } from 'vitest';
import { EXPECTED, settingsDrift } from './check-github-settings.mjs';

const ok = (payload) => ({ status: 200, body: JSON.stringify(payload) });

function inputs(over = {}) {
  return {
    repo: ok({
      has_wiki: false,
      security_and_analysis: {
        secret_scanning: { status: 'enabled' },
        secret_scanning_push_protection: { status: 'enabled' }
      },
      ...over.repo
    }),
    permissions: ok({
      allowed_actions: 'selected',
      sha_pinning_required: true,
      ...over.permissions
    }),
    selectedActions: ok({
      github_owned_allowed: true,
      verified_allowed: false,
      patterns_allowed: ['pnpm/action-setup@*'],
      ...over.selected
    })
  };
}

const security = (scanning, push) => ({
  security_and_analysis: {
    secret_scanning: { status: scanning },
    secret_scanning_push_protection: { status: push }
  }
});

describe('settingsDrift', () => {
  it('reports no drift when everything matches', () => {
    expect(settingsDrift(inputs())).toEqual({ drift: [] });
    expect(Object.keys(EXPECTED)).toHaveLength(8);
  });

  it.each([
    [
      'security_and_analysis.secret_scanning.status',
      { repo: security('disabled', 'enabled') }
    ],
    [
      'security_and_analysis.secret_scanning_push_protection.status',
      { repo: security('enabled', 'disabled') }
    ],
    ['has_wiki', { repo: { has_wiki: true } }],
    ['actions.allowed_actions', { permissions: { allowed_actions: 'all' } }],
    [
      'actions.sha_pinning_required',
      { permissions: { sha_pinning_required: false } }
    ],
    [
      'selected_actions.github_owned_allowed',
      { selected: { github_owned_allowed: false } }
    ],
    [
      'selected_actions.verified_allowed',
      { selected: { verified_allowed: true } }
    ],
    [
      'selected_actions.patterns_allowed',
      { selected: { patterns_allowed: ['pnpm/action-setup@*', 'evil/x@*'] } }
    ]
  ])('flags a wrong %s', (setting, over) => {
    const { drift } = settingsDrift(inputs(over));
    expect(drift.map((row) => row.setting)).toEqual([setting]);
  });

  it('flags an empty patterns list', () => {
    expect(
      settingsDrift(inputs({ selected: { patterns_allowed: [] } })).drift
    ).toHaveLength(1);
  });

  it('is unreadable on any non-200', () => {
    expect(
      settingsDrift({ ...inputs(), permissions: { status: 403, body: '' } })
    ).toEqual({ unreadable: ['permissions (HTTP 403)'] });
  });

  it('is unreadable, not passing, when security_and_analysis is missing', () => {
    expect(
      settingsDrift({ ...inputs(), repo: ok({ has_wiki: false }) })
    ).toEqual({ unreadable: ['repo.security_and_analysis'] });
  });
});
