import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  ALERT_CLAIM_SECONDS,
  ALERT_POLICY_ALLOWLIST,
  AlertSendError,
  alertAckDecision,
  consumeAlertMessage,
  projectAlert,
  type AlertDedupePort,
  type AlertNotice,
  type AlertSenderPort
} from './alert-notification-consumer.js';

const payload = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    version: '1.2',
    incident: {
      incident_id: 'inc-1',
      policy_name: 'WP-B4 backup failure',
      state: 'open',
      summary: 'patient Wang 0912-345-678 failed',
      resource_name: 'svc-with-label',
      documentation: { content: 'free text' },
      ...over
    }
  });

/** A dedupe store with its own clock, as a real one would have. */
function fakeDedupe() {
  const clock = { seconds: 0 };
  const records = new Map<
    string,
    { claimId: string; expiresAt: number; sent: boolean }
  >();
  let claims = 0;
  const dedupe: AlertDedupePort = {
    claim: (key, claimSeconds) => {
      const record = records.get(key);
      if (record?.sent === true) return Promise.resolve({ state: 'sent' });
      if (record !== undefined && clock.seconds < record.expiresAt)
        return Promise.resolve({ state: 'held' });
      claims += 1;
      const claimId = `claim_${claims}`;
      records.set(key, {
        claimId,
        expiresAt: clock.seconds + claimSeconds,
        sent: false
      });
      return Promise.resolve({ state: 'claimed', claimId });
    },
    markSent: (key) => {
      records.set(key, { claimId: '', expiresAt: 0, sent: true });
      return Promise.resolve();
    },
    release: (key, claimId) => {
      if (records.get(key)?.claimId === claimId) records.delete(key);
      return Promise.resolve();
    }
  };
  return { clock, dedupe };
}

function fakes(failWith?: Error) {
  const sent: AlertNotice[] = [];
  const sender: AlertSenderPort = {
    send: (notice) => {
      if (failWith) return Promise.reject(failWith);
      sent.push(notice);
      return Promise.resolve();
    }
  };
  return { sent, sender, ...fakeDedupe() };
}

describe('alert notification consumer (fakes only)', () => {
  it('projects only allowlisted fields and drops free text', () => {
    const notice = projectAlert(payload());
    expect(notice).toEqual({
      incidentId: 'inc-1',
      state: 'open',
      policy: 'WP-B4 backup failure'
    });
    expect(JSON.stringify(notice)).not.toMatch(
      /Wang|0912|svc-with-label|free text/
    );
  });

  it('rejects unknown policy, bad state, bad id and non-JSON', () => {
    for (const raw of [
      payload({ policy_name: 'other' }),
      payload({ state: 'weird' }),
      payload({ incident_id: 'a b' }),
      'not json',
      '{}'
    ]) {
      expect(projectAlert(raw)).toBeNull();
    }
  });

  it('sends once and treats redelivery as duplicate', async () => {
    const f = fakes();
    expect(await consumeAlertMessage(payload(), f.sender, f.dedupe)).toBe(
      'sent'
    );
    expect(await consumeAlertMessage(payload(), f.sender, f.dedupe)).toBe(
      'duplicate'
    );
    expect(f.sent).toHaveLength(1);
  });

  it('open and closed of one incident are distinct sends', async () => {
    const f = fakes();
    await consumeAlertMessage(payload(), f.sender, f.dedupe);
    expect(
      await consumeAlertMessage(
        payload({ state: 'closed' }),
        f.sender,
        f.dedupe
      )
    ).toBe('sent');
    expect(f.sent).toHaveLength(2);
  });

  it('retryable failure releases the key so redelivery can succeed', async () => {
    const failing = fakes(new AlertSendError(true));
    expect(
      await consumeAlertMessage(payload(), failing.sender, failing.dedupe)
    ).toBe('retry');
    const working = fakes();
    expect(
      await consumeAlertMessage(payload(), working.sender, failing.dedupe)
    ).toBe('sent');
    expect(working.sent).toHaveLength(1);
  });

  it('sends again after a process stopped between the claim and the send', async () => {
    const f = fakes();
    const stopped: AlertSenderPort = {
      send: () => new Promise<void>(() => undefined)
    };
    void consumeAlertMessage(payload(), stopped, f.dedupe);
    await Promise.resolve();

    // The other delivery may still be sending: not done, so not acknowledged.
    f.clock.seconds = ALERT_CLAIM_SECONDS - 1;
    const early = await consumeAlertMessage(payload(), f.sender, f.dedupe);
    expect(early).toBe('retry');
    expect(alertAckDecision(early)).toBe('nack');
    expect(f.sent).toHaveLength(0);

    f.clock.seconds = ALERT_CLAIM_SECONDS;
    expect(await consumeAlertMessage(payload(), f.sender, f.dedupe)).toBe(
      'sent'
    );
    f.clock.seconds = ALERT_CLAIM_SECONDS * 100;
    expect(await consumeAlertMessage(payload(), f.sender, f.dedupe)).toBe(
      'duplicate'
    );
    expect(f.sent).toHaveLength(1);
  });

  it('does not give up the claim of a newer delivery when an old send fails late', async () => {
    const f = fakes();
    let failOldSend = (_error: Error) => {};
    const old = consumeAlertMessage(
      payload(),
      {
        send: () =>
          new Promise<void>((_resolve, reject) => {
            failOldSend = reject;
          })
      },
      f.dedupe
    );
    await Promise.resolve();
    f.clock.seconds = ALERT_CLAIM_SECONDS;
    void consumeAlertMessage(
      payload(),
      { send: () => new Promise<void>(() => undefined) },
      f.dedupe
    );
    await Promise.resolve();
    failOldSend(new AlertSendError(true));
    expect(await old).toBe('retry');
    expect(await consumeAlertMessage(payload(), f.sender, f.dedupe)).toBe(
      'retry'
    );
    expect(f.sent).toHaveLength(0);
  });

  it('counts an alert as sent even if that cannot be recorded', async () => {
    const f = fakes();
    expect(
      await consumeAlertMessage(payload(), f.sender, {
        ...f.dedupe,
        markSent: () => Promise.reject(new Error('synthetic store failure'))
      })
    ).toBe('sent');
    expect(f.sent).toHaveLength(1);
  });

  it('keeps the outcome of a failed send when the claim cannot be released', async () => {
    const f = fakes(new AlertSendError(false));
    expect(
      await consumeAlertMessage(payload(), f.sender, {
        ...f.dedupe,
        release: () => Promise.reject(new Error('synthetic store failure'))
      })
    ).toBe('dead_letter');
  });

  it('non-retryable failure and malformed input never loop or send', async () => {
    const f = fakes(new AlertSendError(false));
    expect(await consumeAlertMessage(payload(), f.sender, f.dedupe)).toBe(
      'dead_letter'
    );
    expect(await consumeAlertMessage('nope', f.sender, f.dedupe)).toBe(
      'rejected_malformed'
    );
    expect(f.sent).toHaveLength(0);
  });

  it('keeps the policy allowlist equal to the Terraform policy names', () => {
    const tf = readFileSync(
      new URL(
        '../../../infra/terraform/wp-b4-alerting/main.tf',
        import.meta.url
      ),
      'utf8'
    );
    const names = [...tf.matchAll(/display_name = "(WP-B4 [^"]+)"/g)]
      .map((m) => m[1] as string)
      .filter((n) => !/Pub\/Sub|human email| threshold$/.test(n));
    expect([...ALERT_POLICY_ALLOWLIST].sort()).toEqual(
      [...new Set(names)].sort()
    );
  });
});
