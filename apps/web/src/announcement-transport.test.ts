import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  readAnnouncementDraft,
  saveAnnouncement
} from '../public/modules/announcement-transport.js';
import { requestBusinessApi } from '../public/modules/business-view.js';

afterEach(() => vi.unstubAllGlobals());

const reply = (status: number, json: unknown) =>
  vi.fn((_url: string, _init: RequestInit) =>
    Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(json)
    })
  );

const FIELDS = {
  expectedRevision: 3,
  status: 'published',
  title: '休診通知',
  body: '下週一休診。'
};

describe('readAnnouncementDraft', () => {
  it('reads the draft with the session and no body', async () => {
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => (key === 'calPilotCsrf' ? 'csrf_token_a' : null)
    });
    const draft = {
      status: 'draft',
      title: '',
      body: '',
      revision: 0,
      updatedAt: null
    };
    const fetchImpl = reply(200, draft);
    await expect(
      readAnnouncementDraft({ fetchImpl: fetchImpl as never })
    ).resolves.toEqual(draft);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('/v1/announcement/draft');
    expect(init.method).toBe('GET');
    expect(init.credentials).toBe('same-origin');
    expect(init.body).toBeUndefined();
  });

  it('turns a refusal into the client error with its code', async () => {
    const fetchImpl = reply(403, {
      error: { code: 'AUTHORIZATION_DENIED', correlationId: 'corr_001' }
    });
    await expect(
      readAnnouncementDraft({ fetchImpl: fetchImpl as never })
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
  });
});

describe('saveAnnouncement', () => {
  it('sends the revision, content, a fresh key and the csrf header', async () => {
    vi.stubGlobal('sessionStorage', { getItem: () => 'csrf_token_a' });
    const saved = {
      ...FIELDS,
      revision: 4,
      updatedAt: '2026-12-20T02:00:00.000Z'
    };
    const fetchImpl = reply(200, saved);
    await expect(
      saveAnnouncement(FIELDS, { fetchImpl: fetchImpl as never })
    ).resolves.toEqual(saved);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('/v1/announcement');
    expect(init.method).toBe('PUT');
    expect((init.headers as Record<string, string>)['X-CSRF-Token']).toBe(
      'csrf_token_a'
    );
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body).toEqual({
      ...FIELDS,
      idempotencyKey: expect.stringMatching(/^idem_[0-9a-f]{32}$/)
    });
  });

  it('keeps a given key, so a resend after a timeout is the same request', async () => {
    const fetchImpl = reply(200, {});
    await saveAnnouncement(
      { ...FIELDS, idempotencyKey: 'idem_held_key_000001' },
      { fetchImpl: fetchImpl as never }
    );
    await saveAnnouncement(
      { ...FIELDS, idempotencyKey: 'idem_held_key_000001' },
      { fetchImpl: fetchImpl as never }
    );
    const keys = fetchImpl.mock.calls.map(
      ([, init]) => JSON.parse(init.body as string).idempotencyKey as string
    );
    expect(keys).toEqual(['idem_held_key_000001', 'idem_held_key_000001']);
  });

  it('surfaces a stale revision as CONFLICT and a reused key as IDEMPOTENCY_MISMATCH', async () => {
    for (const code of ['CONFLICT', 'IDEMPOTENCY_MISMATCH'])
      await expect(
        saveAnnouncement(FIELDS, {
          fetchImpl: reply(409, { error: { code } }) as never
        })
      ).rejects.toMatchObject({ code });
  });

  // 伺服器那一句是給客人看的，叫人打給診所；員工看工作臺自己的那一句。
  it('says that the page is paused in the words for staff, only when it is', async () => {
    const customers = '目前暫停線上預約，請來電 02-2577-1314。';
    const answer = (headers: Record<string, string>) =>
      vi.fn(() =>
        Promise.resolve({
          ok: false,
          status: 503,
          headers: new Headers(headers),
          json: () =>
            Promise.resolve({
              error: { code: 'SERVICE_UNAVAILABLE', message: customers }
            })
        })
      ) as never;
    const storage = { getItem: () => 'csrf_token_a' } as never;
    const sends = [
      (fetchImpl: never) => saveAnnouncement(FIELDS, { fetchImpl }),
      (fetchImpl: never) =>
        requestBusinessApi('/v1/business-delivery/retention/archive', {
          method: 'POST',
          body: {},
          storage,
          fetchImpl
        })
    ];
    for (const send of sends) {
      await expect(
        send(answer({ 'X-Clinic-Maintenance': 'on' }))
      ).rejects.toThrow('預約頁暫停中，現在只能看、不能改。');
      await expect(send(answer({}))).rejects.toThrow(customers);
    }
  });

  it('refuses to send without a whole-number revision', () => {
    for (const expectedRevision of [undefined, -1, 1.5, '3'])
      expect(() =>
        saveAnnouncement(
          { ...FIELDS, expectedRevision },
          {
            fetchImpl: vi.fn() as never
          }
        )
      ).toThrow(TypeError);
  });
});

describe('卡住的連線', () => {
  it('30 秒後中止，說明連不上、可重試，重送沿用同一把鍵', async () => {
    const deadline = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(deadline.signal);
    const keys: string[] = [];
    const hang = vi.fn((_: string, init: RequestInit) => {
      keys.push(JSON.parse(init.body as string).idempotencyKey);
      return new Promise((_resolve, reject) => {
        if (init.signal?.aborted) reject(init.signal.reason as Error);
        init.signal?.addEventListener('abort', () =>
          reject(init.signal?.reason as Error)
        );
      });
    });
    const save = () =>
      saveAnnouncement(
        { ...FIELDS, idempotencyKey: 'idem_held_key_000001' },
        { fetchImpl: hang as never }
      );
    const pending = save();
    deadline.abort(new DOMException('timed out', 'TimeoutError'));
    await expect(pending).rejects.toMatchObject({
      message: '目前無法連線',
      retryable: true
    });
    await expect(save()).rejects.toMatchObject({ retryable: true });
    expect(timeout).toHaveBeenCalledWith(30_000);
    expect(keys).toEqual(['idem_held_key_000001', 'idem_held_key_000001']);
    timeout.mockRestore();
  });

  it('回應讀到一半逾時不當成已完成', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.reject(new DOMException('timed out', 'TimeoutError'))
      })
    );
    await expect(
      readAnnouncementDraft({ fetchImpl: fetchImpl as never })
    ).rejects.toMatchObject({ retryable: true });
  });
});
