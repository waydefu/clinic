import { describe, expect, it } from 'vitest';

import {
  MAX_REAUTH_TOTP_ATTEMPTS,
  REAUTH_TOTP_MESSAGES,
  reauthTotpFailure
} from './reauth-totp-dialog.js';

describe('reauthTotpFailure (F-W12-33)', () => {
  const wrong = Object.assign(new Error('raw'), {
    code: 'auth/invalid-verification-code'
  });

  it('lets the person retry a wrong code twice, then stops on the third', () => {
    expect(MAX_REAUTH_TOTP_ATTEMPTS).toBe(3);
    for (const attempt of [1, 2])
      expect(reauthTotpFailure(wrong, attempt)).toEqual({
        retry: true,
        message: REAUTH_TOTP_MESSAGES.wrong
      });
    const last = reauthTotpFailure(wrong, 3);
    expect(last.retry).toBe(false);
    expect(last.error).toMatchObject({
      userMessage: REAUTH_TOTP_MESSAGES.tooMany
    });
  });

  it('never retries, and never invents a user message, for other errors', () => {
    const other = Object.assign(new Error('raw'), {
      code: 'auth/network-request-failed'
    });
    const failure = reauthTotpFailure(other, 1);
    expect(failure).toEqual({ retry: false, error: other });
    expect(other).not.toHaveProperty('userMessage');
  });
});
