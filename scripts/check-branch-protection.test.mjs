import { describe, expect, it, vi } from 'vitest';
import {
  enforcedChecks,
  fetchGitHubApi,
  missingChecks,
  protectionPolicyFailures,
  unexpectedChecks
} from './check-branch-protection.mjs';
import { REQUEST_TIMEOUT_MS } from './request-deadline.mjs';

const NOT_CONFIGURED = { status: 404, body: '' };
const NO_RULESETS = { status: 200, body: '[]' };

function classic(payload) {
  return { status: 200, body: JSON.stringify(payload) };
}

describe('reading enforced status checks', () => {
  // GitHub 回傳兩種形狀：新的 checks[].context 與舊的 contexts[]。只讀其中一種
  // 的話，另一種設定會被讀成「什麼都沒設」——而這道 gate 誤報安全比誤報失敗糟。
  it('reads the modern checks[].context shape', () => {
    const { enforced } = enforcedChecks({
      protection: classic({
        required_status_checks: {
          checks: [{ context: 'Verification evidence' }]
        }
      }),
      rulesets: NO_RULESETS
    });

    expect([...enforced]).toEqual(['Verification evidence']);
  });

  it('reads the legacy contexts[] shape', () => {
    const { enforced } = enforcedChecks({
      protection: classic({
        required_status_checks: { contexts: ['Verification evidence'] }
      }),
      rulesets: NO_RULESETS
    });

    expect([...enforced]).toEqual(['Verification evidence']);
  });

  it('reads rulesets as an alternative to classic protection', () => {
    const { enforced } = enforcedChecks({
      protection: NOT_CONFIGURED,
      rulesets: {
        status: 200,
        body: JSON.stringify([
          {
            type: 'required_status_checks',
            parameters: {
              required_status_checks: [{ context: 'Verification evidence' }]
            }
          }
        ])
      }
    });

    expect([...enforced]).toEqual(['Verification evidence']);
  });

  it('ignores ruleset rules of other types', () => {
    const { enforced } = enforcedChecks({
      protection: NOT_CONFIGURED,
      rulesets: {
        status: 200,
        body: JSON.stringify([
          { type: 'deletion' },
          { type: 'non_fast_forward' }
        ])
      }
    });

    expect(enforced.size).toBe(0);
  });

  it('merges both sources without duplicating a shared context', () => {
    const { enforced } = enforcedChecks({
      protection: classic({
        required_status_checks: {
          checks: [{ context: 'Verification evidence' }]
        }
      }),
      rulesets: {
        status: 200,
        body: JSON.stringify([
          {
            type: 'required_status_checks',
            parameters: {
              required_status_checks: [
                { context: 'Verification evidence' },
                { context: 'Semgrep' }
              ]
            }
          }
        ])
      }
    });

    expect([...enforced].sort()).toEqual(['Semgrep', 'Verification evidence']);
  });

  it('treats an unprotected branch as zero enforced checks, not an error', () => {
    const { enforced, unreadable } = enforcedChecks({
      protection: NOT_CONFIGURED,
      rulesets: NO_RULESETS
    });

    expect(unreadable).toBeUndefined();
    expect(enforced.size).toBe(0);
  });

  it.each([401, 403, 404, 500])(
    'reports unreadable rulesets on HTTP %i even when classic checks pass',
    (status) => {
      const result = enforcedChecks({
        protection: classic({
          required_status_checks: { contexts: ['Verification evidence'] }
        }),
        rulesets: { status, body: '' }
      });

      expect(result).toEqual({ unreadable: status });
      expect(result.enforced).toBeUndefined();
    }
  );

  // 403 代表 token 權限不足。那必須是「沒查」，絕不能被當成「查了、沒設定」。
  it('reports an unreadable status instead of pretending nothing is enforced', () => {
    const result = enforcedChecks({
      protection: { status: 403, body: '' },
      rulesets: NO_RULESETS
    });

    expect(result.unreadable).toBe(403);
    expect(result.enforced).toBeUndefined();
  });
});

describe('missing required checks', () => {
  it('names the checks that are not enforced', () => {
    expect(
      missingChecks(new Set(['Other']), ['Verification evidence', 'Other'])
    ).toEqual(['Verification evidence']);
  });

  it('returns nothing when every required check is enforced', () => {
    expect(missingChecks(new Set(['A', 'B']), ['A', 'B'])).toEqual([]);
  });
});

describe('D-013 protection policy', () => {
  const compliant = {
    enforce_admins: { enabled: true },
    allow_force_pushes: { enabled: false },
    allow_deletions: { enabled: false },
    required_status_checks: {
      strict: true,
      contexts: ['Verification evidence']
    },
    required_pull_request_reviews: { required_approving_review_count: 0 },
    required_conversation_resolution: { enabled: true }
  };

  it('accepts administrators bound by required checks with force push and deletion off', () => {
    expect(protectionPolicyFailures(compliant)).toEqual([]);
  });

  it('requires strict status checks, zero approvals and conversation resolution', () => {
    expect(
      protectionPolicyFailures({
        ...compliant,
        required_status_checks: {
          ...compliant.required_status_checks,
          strict: false
        },
        required_pull_request_reviews: { required_approving_review_count: 1 },
        required_conversation_resolution: { enabled: false }
      })
    ).toEqual(
      expect.arrayContaining([
        'required_status_checks.strict must be true',
        'required_approving_review_count must be 0',
        'required_conversation_resolution must be enabled'
      ])
    );
  });

  it('fails closed when an approved field is missing', () => {
    expect(
      protectionPolicyFailures({
        ...compliant,
        required_status_checks: { contexts: ['Verification evidence'] },
        required_pull_request_reviews: {},
        required_conversation_resolution: {}
      })
    ).toEqual(
      expect.arrayContaining([
        'required_status_checks.strict must be true',
        'required_approving_review_count must be 0',
        'required_conversation_resolution must be enabled'
      ])
    );
  });

  it('requires the exact approved classic context independently of rulesets', () => {
    expect(
      protectionPolicyFailures({
        ...compliant,
        required_status_checks: { strict: true, contexts: ['Other'] }
      })
    ).toContain(
      'classic required status checks must exactly match the approved set'
    );
    expect(
      protectionPolicyFailures({
        ...compliant,
        required_status_checks: {
          strict: true,
          contexts: ['Verification evidence', 'Other']
        }
      })
    ).toContain(
      'classic required status checks must exactly match the approved set'
    );
    expect(
      protectionPolicyFailures({
        ...compliant,
        required_status_checks: {
          strict: true,
          checks: [{ context: 'Verification evidence' }]
        }
      })
    ).toEqual([]);
  });

  it('cannot override the named D-013 check set through the local environment', async () => {
    vi.stubEnv('BRANCH_PROTECTION_CHECKS', '');
    try {
      vi.resetModules();
      const { missingChecks: freshMissingChecks } =
        await import('./check-branch-protection.mjs');
      expect(freshMissingChecks(new Set())).toEqual(['Verification evidence']);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('rejects extra required checks introduced by rulesets, not just missing ones', () => {
    const { enforced } = enforcedChecks({
      protection: classic(compliant),
      rulesets: classic([
        {
          type: 'required_status_checks',
          parameters: {
            required_status_checks: [{ context: 'Other' }]
          }
        }
      ])
    });
    expect(unexpectedChecks(enforced)).toEqual(['Other']);
  });

  it('rejects an administrator bypass', () => {
    expect(
      protectionPolicyFailures({
        ...compliant,
        enforce_admins: { enabled: false }
      })
    ).toContain('enforce_admins must be true (administrators cannot bypass)');
  });

  it('rejects omitted enforce_admins instead of treating silence as approved', () => {
    expect(protectionPolicyFailures({}).length).toBeGreaterThan(0);
  });

  it('rejects force pushes and branch deletion', () => {
    expect(
      protectionPolicyFailures({
        ...compliant,
        allow_force_pushes: { enabled: true }
      })
    ).toContain('allow_force_pushes must stay disabled');
    expect(
      protectionPolicyFailures({
        ...compliant,
        allow_deletions: { enabled: true }
      })
    ).toContain('allow_deletions must stay disabled');
  });
});

describe('GitHub API request timeout (E1-21)', () => {
  it('passes an AbortSignal and returns the response payload', async () => {
    const fetchImpl = vi.fn((_url, init) => {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(init.signal.aborted).toBe(false);
      return Promise.resolve({
        status: 200,
        text: () => Promise.resolve('[]')
      });
    });

    const result = await fetchGitHubApi('/repos/waydefu/clinic/rules', {
      token: 'synthetic-token',
      fetchImpl
    });

    expect(result).toEqual({ status: 200, body: '[]' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('aborts and rejects when GitHub API hangs past REQUEST_TIMEOUT_MS', async () => {
    vi.useFakeTimers();
    try {
      let capturedSignal;
      const hangingFetch = (_url, init) => {
        capturedSignal = init.signal;
        return new Promise(() => {});
      };

      const pending = expect(
        fetchGitHubApi('/repos/waydefu/clinic/branches/main/protection', {
          token: 'synthetic-token',
          fetchImpl: hangingFetch
        })
      ).rejects.toThrow('Request timed out.');

      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
      await pending;
      expect(capturedSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
