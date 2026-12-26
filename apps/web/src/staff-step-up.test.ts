import { describe, expect, it, vi } from 'vitest';

import {
  STEP_UP_TEXT,
  createStaffStepUp,
  normalizeStepUpCode,
  parseStepUpStatus,
  stepUpCodeInputValue,
  stepUpErrorMessage
} from '../public/modules/staff-step-up.js';

// STAFF-STEP-UP-2026-12-17：網頁端只在伺服器回答 server 模式時才問 6 位數驗證碼。

const NOW = Date.parse('2026-12-21T06:00:00.000Z');

function storage(csrf: string | null = 'csrf_alpha') {
  return {
    getItem: vi.fn((key: string) => (key === 'calPilotCsrf' ? csrf : null))
  };
}

type Answer = { status?: number; json: unknown };

function fakeFetch(answers: Record<string, Answer | Answer[]>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const queues = new Map(
    Object.entries(answers).map(([key, value]) => [
      key,
      Array.isArray(value) ? [...value] : [value]
    ])
  );
  const impl = vi.fn((url: string, init: RequestInit) => {
    calls.push({ url, init });
    const key = `${init.method ?? 'GET'} ${url}`;
    const queue = queues.get(key);
    const answer = queue?.length === 1 ? queue[0] : queue?.shift();
    if (answer === undefined) throw new Error(`unexpected ${key}`);
    return Promise.resolve({
      ok: (answer.status ?? 200) < 400,
      status: answer.status ?? 200,
      json: () => Promise.resolve(answer.json)
    });
  });
  return { impl, calls };
}

const status = (
  mode: 'firebase' | 'server',
  enrolled = true,
  verifiedUntil: string | null = null
) => ({ json: { mode, enrolled, verifiedUntil } });

describe('normalizeStepUpCode', () => {
  it('accepts six digits written the ways an authenticator or a paste shows them', () => {
    for (const value of [
      '123456',
      '123 456',
      ' 123-456 ',
      '１２３４５６',
      '123\u00a0456'
    ])
      expect(normalizeStepUpCode(value)).toBe('123456');
  });

  it('refuses anything that is not exactly six digits', () => {
    for (const value of ['', '12345', '1234567', '12a456', undefined, null])
      expect(normalizeStepUpCode(value)).toBeUndefined();
  });

  it('keeps only digits, at most six, in the field as the person types or pastes', () => {
    expect(stepUpCodeInputValue('123 456')).toBe('123456');
    expect(stepUpCodeInputValue('１２３a')).toBe('123');
    expect(stepUpCodeInputValue('12345678')).toBe('123456');
  });
});

describe('parseStepUpStatus', () => {
  it('accepts only the three fields of the contract', () => {
    expect(parseStepUpStatus(status('server').json)).toEqual({
      mode: 'server',
      enrolled: true,
      verifiedUntil: null
    });
    for (const value of [
      null,
      'server',
      { mode: 'both', enrolled: true, verifiedUntil: null },
      { mode: 'server', enrolled: 'yes', verifiedUntil: null },
      { mode: 'server', enrolled: true, verifiedUntil: 'later' }
    ])
      expect(parseStepUpStatus(value)).toBeUndefined();
  });
});

describe('stepUpErrorMessage', () => {
  it('gives a plain sentence for each step-up refusal and nothing for other errors', () => {
    expect(stepUpErrorMessage({ code: 'STEP_UP_INVALID' })).toBe(
      STEP_UP_TEXT.invalid
    );
    expect(stepUpErrorMessage({ code: 'STEP_UP_LOCKED' })).toBe(
      STEP_UP_TEXT.locked
    );
    expect(stepUpErrorMessage({ code: 'STEP_UP_NOT_ENROLLED' })).toBe(
      STEP_UP_TEXT.notEnrolled
    );
    expect(stepUpErrorMessage({ status: 401 })).toBe(STEP_UP_TEXT.sessionEnded);
    expect(stepUpErrorMessage({ status: 503 })).toBe(STEP_UP_TEXT.unavailable);
    expect(stepUpErrorMessage({ code: 'CONFLICT', status: 409 })).toBe(
      undefined
    );
    // 畫面上只有「App」這個英文字（台灣慣用）；不出現工程用語或英文原文。
    for (const text of Object.values(STEP_UP_TEXT))
      expect(text.replaceAll('App', '')).not.toMatch(/[A-Za-z]{2,}/);
  });
});

describe('createStaffStepUp', () => {
  it('in the old mode never prompts and never sends a code', async () => {
    const { impl, calls } = fakeFetch({
      'GET /v1/staff-step-up': status('firebase', false)
    });
    const prompt = vi.fn();
    const stepUp = createStaffStepUp({
      fetchImpl: impl,
      storage: storage(),
      now: () => NOW,
      prompt
    });
    await stepUp.load();
    expect(stepUp.serverMode).toBe(false);
    await stepUp.ensure();
    expect(prompt).not.toHaveBeenCalled();
    expect(calls.map((call) => call.url)).toEqual(['/v1/staff-step-up']);
  });

  it('treats a status it cannot read as the old mode', async () => {
    const { impl } = fakeFetch({
      'GET /v1/staff-step-up': { status: 503, json: {} }
    });
    const prompt = vi.fn();
    const stepUp = createStaffStepUp({
      fetchImpl: impl,
      storage: storage(),
      now: () => NOW,
      prompt
    });
    await stepUp.load();
    expect(stepUp.status).toBeNull();
    expect(stepUp.serverMode).toBe(false);
    await stepUp.ensure();
    expect(prompt).not.toHaveBeenCalled();
  });

  it('takes the mode the workbench already read, and ignores an unreadable one', () => {
    const { impl, calls } = fakeFetch({});
    const stepUp = createStaffStepUp({
      fetchImpl: impl,
      storage: storage(),
      now: () => NOW,
      prompt: vi.fn()
    });
    stepUp.seed({ mode: 'firebase', enrolled: 'yes', verifiedUntil: null });
    expect(stepUp.status).toBeUndefined();
    stepUp.seed(status('server', true, null).json);
    expect(stepUp.serverMode).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('does not ask again while the server says the code is still good', async () => {
    const until = new Date(NOW + 5 * 60_000).toISOString();
    const { impl } = fakeFetch({
      'GET /v1/staff-step-up': status('server', true, until)
    });
    const prompt = vi.fn();
    const stepUp = createStaffStepUp({
      fetchImpl: impl,
      storage: storage(),
      now: () => NOW,
      prompt
    });
    await stepUp.load();
    expect(stepUp.verifiedNow()).toBe(true);
    await stepUp.ensure();
    expect(prompt).not.toHaveBeenCalled();
  });

  it('asks just before the ten minutes end rather than letting the send fail', async () => {
    const until = new Date(NOW + 10_000).toISOString();
    const { impl } = fakeFetch({
      'GET /v1/staff-step-up': status('server', true, until)
    });
    const stepUp = createStaffStepUp({
      fetchImpl: impl,
      storage: storage(),
      now: () => NOW,
      prompt: vi.fn(() => Promise.resolve())
    });
    await stepUp.load();
    expect(stepUp.verifiedNow()).toBe(false);
  });

  it('posts the code with the CSRF header and keeps only the end time', async () => {
    const until = new Date(NOW + 600_000).toISOString();
    const { impl, calls } = fakeFetch({
      'GET /v1/staff-step-up': status('server'),
      'POST /v1/staff-step-up/verify': status('server', true, until)
    });
    const prompt = vi.fn(({ verify }) => verify('654321'));
    const changes: unknown[] = [];
    const stepUp = createStaffStepUp({
      fetchImpl: impl,
      storage: storage(),
      now: () => NOW,
      prompt
    });
    stepUp.subscribe((next: unknown) => changes.push(next));
    await stepUp.load();
    await stepUp.ensure();
    expect(prompt).toHaveBeenCalledOnce();
    const verify = calls[1]!;
    expect(verify.url).toBe('/v1/staff-step-up/verify');
    expect(verify.init.method).toBe('POST');
    expect(verify.init.credentials).toBe('same-origin');
    expect(verify.init.headers).toMatchObject({ 'X-CSRF-Token': 'csrf_alpha' });
    expect(verify.init.headers).not.toHaveProperty('x-reauth-id-token');
    expect(JSON.parse(verify.init.body as string)).toEqual({ code: '654321' });
    expect(stepUp.status).toEqual({
      mode: 'server',
      enrolled: true,
      verifiedUntil: until
    });
    expect(changes.at(-1)).toEqual(stepUp.status);
  });

  it('refuses at once, without a prompt, when the person has not set up a code', async () => {
    const { impl } = fakeFetch({
      'GET /v1/staff-step-up': status('server', false)
    });
    const prompt = vi.fn();
    const stepUp = createStaffStepUp({
      fetchImpl: impl,
      storage: storage(),
      now: () => NOW,
      prompt
    });
    await stepUp.load();
    await expect(stepUp.ensure()).rejects.toMatchObject({
      code: 'STEP_UP_NOT_ENROLLED',
      message: STEP_UP_TEXT.notEnrolled
    });
    expect(prompt).not.toHaveBeenCalled();
  });

  it('asks once and sends the same operation again when the server says the code is missing', async () => {
    const until = new Date(NOW + 600_000).toISOString();
    const { impl } = fakeFetch({
      'POST /v1/staff-step-up/verify': status('server', true, until)
    });
    const prompt = vi.fn(({ verify }) => verify('111222'));
    const stepUp = createStaffStepUp({
      fetchImpl: impl,
      storage: storage(),
      now: () => NOW,
      prompt
    });
    const required = Object.assign(new Error('raw'), {
      code: 'STEP_UP_REQUIRED'
    });
    const operation = vi
      .fn()
      .mockRejectedValueOnce(required)
      .mockResolvedValueOnce({ done: true });
    await expect(stepUp.run(operation)).resolves.toEqual({ done: true });
    expect(operation).toHaveBeenCalledTimes(2);
    expect(prompt).toHaveBeenCalledOnce();
  });

  it('sends again only once, and passes every other failure straight through', async () => {
    const { impl } = fakeFetch({
      'POST /v1/staff-step-up/verify': status('server', true, null)
    });
    const stepUp = createStaffStepUp({
      fetchImpl: impl,
      storage: storage(),
      now: () => NOW,
      prompt: vi.fn(({ verify }) => verify('111222'))
    });
    const required = Object.assign(new Error('raw'), {
      code: 'STEP_UP_REQUIRED'
    });
    const twice = vi.fn().mockRejectedValue(required);
    await expect(stepUp.run(twice)).rejects.toBe(required);
    expect(twice).toHaveBeenCalledTimes(2);

    const conflict = Object.assign(new Error('raw'), { code: 'CONFLICT' });
    const other = vi.fn().mockRejectedValue(conflict);
    await expect(stepUp.run(other)).rejects.toBe(conflict);
    expect(other).toHaveBeenCalledOnce();
  });

  it('replaces the server English refusal with the plain sentence, code kept', async () => {
    const stepUp = createStaffStepUp({
      fetchImpl: fakeFetch({}).impl,
      storage: storage(),
      now: () => NOW,
      prompt: vi.fn()
    });
    const locked = Object.assign(
      new Error('Step-up verification was refused.'),
      { code: 'STEP_UP_LOCKED', status: 403 }
    );
    await expect(
      stepUp.run(vi.fn().mockRejectedValue(locked))
    ).rejects.toMatchObject({
      message: STEP_UP_TEXT.locked,
      code: 'STEP_UP_LOCKED',
      status: 403,
      cause: locked
    });
  });

  it('ends the ten minutes on the server and forgets the end time', async () => {
    const until = new Date(NOW + 600_000).toISOString();
    const { impl, calls } = fakeFetch({
      'GET /v1/staff-step-up': status('server', true, until),
      'POST /v1/staff-step-up/end': status('server', true, null)
    });
    const stepUp = createStaffStepUp({
      fetchImpl: impl,
      storage: storage(),
      now: () => NOW,
      prompt: vi.fn()
    });
    await stepUp.load();
    await stepUp.end();
    expect(calls[1]!.init.headers).toMatchObject({
      'X-CSRF-Token': 'csrf_alpha'
    });
    expect(stepUp.verifiedNow()).toBe(false);
  });

  it('sends the Google re-login only to enrollment, and never stores the permit or key', async () => {
    const { impl, calls } = fakeFetch({
      'POST /v1/staff-step-up/enrollment/start': {
        json: {
          secret: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567',
          otpauthUri: 'otpauth://totp/x',
          expiresAt: '2026-12-21T06:10:00.000Z'
        }
      },
      'POST /v1/staff-step-up/enrollment/confirm': {
        json: { enrolled: true }
      },
      'GET /v1/staff-step-up': status('firebase', true)
    });
    const store = storage();
    const stepUp = createStaffStepUp({
      fetchImpl: impl,
      storage: store,
      now: () => NOW,
      prompt: vi.fn()
    });
    await stepUp.enrollStart({
      permit: 'permitalphaalphaalpha',
      reauthToken: 'fresh_token'
    });
    await stepUp.enrollConfirm({
      permit: 'permitalphaalphaalpha',
      code: '123456',
      reauthToken: 'fresh_token'
    });
    expect(calls[0]!.init.headers).toMatchObject({
      'x-reauth-id-token': 'fresh_token'
    });
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({
      permit: 'permitalphaalphaalpha',
      code: '123456'
    });
    expect(stepUp.status).toEqual({
      mode: 'firebase',
      enrolled: true,
      verifiedUntil: null
    });
    expect(store).not.toHaveProperty('setItem');
  });

  it('turns a refused request into a plain sentence with the server code kept', async () => {
    const { impl } = fakeFetch({
      'GET /v1/staff-step-up': status('server'),
      'POST /v1/staff-step-up/verify': {
        status: 403,
        json: { error: { code: 'STEP_UP_LOCKED', message: 'refused' } }
      }
    });
    const stepUp = createStaffStepUp({
      fetchImpl: impl,
      storage: storage(),
      now: () => NOW,
      prompt: ({ verify }: { verify: (code: string) => Promise<void> }) =>
        verify('123456')
    });
    await stepUp.load();
    await expect(stepUp.ensure()).rejects.toMatchObject({
      code: 'STEP_UP_LOCKED',
      status: 403,
      message: STEP_UP_TEXT.locked
    });
  });
});

describe('卡住的連線', () => {
  it('30 秒後中止，當成連線失敗', async () => {
    const deadline = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(deadline.signal);
    const hang = vi.fn(
      (_: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(init.signal?.reason as Error)
          );
        })
    );
    const session = createStaffStepUp({
      fetchImpl: hang as never,
      storage: storage() as never
    });
    // 有外部 signal 時兩個都要算數。
    const pending = session.end({ signal: new AbortController().signal });
    deadline.abort(new DOMException('timed out', 'TimeoutError'));
    await expect(pending).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      message: STEP_UP_TEXT.network
    });
    expect(timeout).toHaveBeenCalledWith(30_000);
    timeout.mockRestore();
  });
});
