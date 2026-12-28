import { describe, expect, it, vi } from 'vitest';

import {
  ApiClientError,
  asApiClientError,
  createApiClient,
  httpTransportError,
  isSlotLost,
  isSlotTaken,
  INTERNAL_TEST_HTTP_TIMEOUT_MS,
  resolveApiClient,
  userErrorMessage
} from '../public/modules/api-client.js';
import { runPendingAction } from '../public/modules/async-action.js';

function fakeControl() {
  const attributes = new Map<string, string>();
  return {
    disabled: false,
    dataset: {} as Record<string, string>,
    textContent: '儲存',
    get childNodes() {
      return [this.textContent];
    },
    replaceChildren(...nodes: string[]) {
      this.textContent = nodes.join('');
    },
    setAttribute(name: string, value: string) {
      attributes.set(name, value);
    },
    removeAttribute(name: string) {
      attributes.delete(name);
    },
    attribute(name: string) {
      return attributes.get(name);
    }
  };
}

describe('browser API client seam', () => {
  it('delegates through the injected transport', async () => {
    const transport = vi.fn(() => Promise.resolve({ version: 2 }));
    const client = createApiClient(transport);

    await expect(client.request('/state')).resolves.toEqual({ version: 2 });
    expect(transport).toHaveBeenCalledWith('/state', {});
  });

  it('normalizes transport failures without losing safe metadata', () => {
    const source = Object.assign(new Error('服務暫時忙碌。'), {
      code: 'SERVICE_UNAVAILABLE',
      retryable: true,
      correlationId: 'corr_test_001'
    });
    const error = asApiClientError(source);

    expect(error).toMatchObject({
      name: 'ApiClientError',
      message: '服務暫時忙碌。',
      code: 'SERVICE_UNAVAILABLE',
      retryable: true,
      correlationId: 'corr_test_001'
    });
  });

  it('retries a retryable GET once but never automatically replays POST', async () => {
    const readTransport = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiClientError('暫時失敗。', { retryable: true })
      )
      .mockResolvedValueOnce({ ok: true });
    const readClient = createApiClient(readTransport, { readRetries: 1 });

    await expect(readClient.request('/state')).resolves.toEqual({ ok: true });
    expect(readTransport).toHaveBeenCalledTimes(2);

    const writeTransport = vi.fn().mockRejectedValue(
      new ApiClientError('結果未知，必須由使用者重試。', {
        retryable: true
      })
    );
    const writeClient = createApiClient(writeTransport, { readRetries: 3 });

    await expect(
      writeClient.request('/bookings', { method: 'POST' })
    ).rejects.toMatchObject({ retryable: true });
    expect(writeTransport).toHaveBeenCalledTimes(1);
  });
});

describe('HTTP transport error mapping', () => {
  it('maps statuses to the v1 envelope with correct retryability', () => {
    expect(httpTransportError({ status: 409 })).toMatchObject({
      code: 'CONFLICT',
      retryable: false
    });
    expect(httpTransportError({ status: 429 })).toMatchObject({
      code: 'RATE_LIMITED',
      retryable: true
    });
    expect(httpTransportError({ status: 503 })).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      retryable: true
    });
    expect(httpTransportError({ status: 400 })).toMatchObject({
      code: 'VALIDATION_FAILED',
      retryable: false
    });
  });

  it('prefers a parsed body code and keeps the message resource-free', () => {
    const error = httpTransportError({
      status: 409,
      code: 'IDEMPOTENCY_MISMATCH',
      correlationId: 'corr_x1'
    });
    expect(error.code).toBe('IDEMPOTENCY_MISMATCH');
    expect(error.correlationId).toBe('corr_x1');
    // A safe message never carries a long identifier.
    expect(error.message).not.toMatch(/[0-9]{6,}/);
  });

  it('auto-retries a 503 GET but surfaces a 503 POST for the user to retry', async () => {
    const readTransport = vi
      .fn()
      .mockRejectedValueOnce(httpTransportError({ status: 503 }))
      .mockResolvedValueOnce({ ok: true });
    const readClient = createApiClient(readTransport, { readRetries: 1 });
    await expect(readClient.request('/state')).resolves.toEqual({ ok: true });
    expect(readTransport).toHaveBeenCalledTimes(2);

    const writeTransport = vi
      .fn()
      .mockRejectedValue(httpTransportError({ status: 503 }));
    const writeClient = createApiClient(writeTransport);
    await expect(
      writeClient.request('/bookings', { method: 'POST' })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', retryable: true });
    expect(writeTransport).toHaveBeenCalledTimes(1);
  });

  it('surfaces offline as a retryable failure without calling the transport', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    try {
      const transport = vi.fn();
      const client = createApiClient(transport, { readRetries: 0 });
      await expect(
        client.request('/bookings', { method: 'POST' })
      ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', retryable: true });
      expect(transport).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('turns a hung transport into a retryable timeout', async () => {
    const transport = vi.fn(() => new Promise(() => {}));
    const client = createApiClient(transport, {
      readRetries: 0,
      timeoutMs: 10
    });
    await expect(
      client.request('/bookings', { method: 'POST' })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', retryable: true });
  });

  // 逾時要真的**取消**請求，不能只是不再等它。合成 transport 在本機所以看不出
  // 差別，但換成 fetch 之後，掛住的請求會一直佔著瀏覽器對同一來源的連線額度
  // （HTTP/1.1 只有 6 條），幾個卡住就整站停擺。
  it('hands the transport a signal that aborts when the deadline passes', async () => {
    let observed: AbortSignal | undefined;
    const transport = vi.fn(
      (_path: string, options?: { signal?: AbortSignal }) => {
        observed = options?.signal;
        return new Promise(() => {});
      }
    );
    const client = createApiClient(transport, {
      readRetries: 0,
      timeoutMs: 10
    });

    await expect(client.request('/slots')).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE'
    });
    expect(observed).toBeInstanceOf(AbortSignal);
    expect(observed?.aborted).toBe(true);
  });

  // 使用者主動取消不是失敗：不要包成可重試的錯誤，更不要自動重打。
  it('lets a caller cancellation through instead of retrying it', async () => {
    const controller = new AbortController();
    const transport = vi.fn(() => new Promise(() => {}));
    const client = createApiClient(transport, {
      readRetries: 3,
      timeoutMs: 0
    });

    const pending = client.request('/slots', { signal: controller.signal });
    controller.abort();

    await expect(pending).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  // 每次嘗試都要新的 signal。AbortSignal.timeout() 一旦觸發就永遠是 aborted，
  // 沿用同一個會讓第二次重試在送出前就被中止。
  it('gives every retry a fresh deadline', async () => {
    let calls = 0;
    // 這個替身要在**呼叫當下**檢查 signal，所以必須是真的函式，
    // 不能用 mockRejectedValueOnce。
    const transport = vi.fn(
      async (_path: string, options?: { signal?: AbortSignal }) => {
        calls += 1;
        expect(options?.signal?.aborted).toBe(false);
        await Promise.resolve();
        if (calls === 1) throw httpTransportError({ status: 503 });
        return { ok: true };
      }
    );
    const client = createApiClient(transport, {
      readRetries: 1,
      timeoutMs: 5_000
    });

    await expect(client.request('/slots')).resolves.toEqual({ ok: true });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('uses INTERNAL_TEST_HTTP_TIMEOUT_MS on the C1 internal-test host', async () => {
    expect(INTERNAL_TEST_HTTP_TIMEOUT_MS).toBe(30_000);
    vi.stubGlobal('location', {
      protocol: 'https:',
      hostname: 'beauessence-clinic-stg-c1a01.web.app',
      pathname: '/staff',
      port: '',
      search: ''
    });
    vi.stubGlobal('sessionStorage', {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ slots: [] })
        })
      )
    );
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    try {
      const client = await resolveApiClient();
      await expect(client.request('/slots')).resolves.toEqual({ slots: [] });
      expect(timeoutSpy).toHaveBeenCalledWith(INTERNAL_TEST_HTTP_TIMEOUT_MS);
    } finally {
      timeoutSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe('pending UI action', () => {
  it('disables and labels the control until the action settles', async () => {
    const control = fakeControl();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });

    const resultPromise = runPendingAction({
      control,
      pendingLabel: '儲存中…',
      action: () => pending
    });

    expect(control).toMatchObject({
      disabled: true,
      textContent: '儲存中…',
      dataset: { busy: 'true' }
    });
    // 按鈕上**不該**有 aria-busy：那個屬性是給 live region、複合元件與 feed 的，
    // 它的語意是「這一塊正在改，先別唸」，會把元素自己的子內容對輔助技術隱藏
    // ——設在按鈕上等於在忙碌期間讓按鈕失去名稱。公告由 role="status" 的狀態列
    // 負責。
    expect(control.attribute('aria-busy')).toBeUndefined();

    release();
    await expect(resultPromise).resolves.toMatchObject({ ok: true });
    expect(control).toMatchObject({
      disabled: false,
      textContent: '儲存',
      dataset: {}
    });
  });

  it('offers explicit retry only when the client marks the failure retryable', async () => {
    const control = fakeControl();
    const retryableError = Object.assign(new Error('暫時失敗。'), {
      retryable: true
    });
    const retryable = await runPendingAction({
      control,
      action: () => Promise.reject(retryableError)
    });
    const denied = await runPendingAction({
      control,
      action: () => Promise.reject(new Error('不允許此操作。'))
    });

    expect(retryable).toMatchObject({
      ok: false,
      error: { retryable: true },
      retry: expect.any(Function)
    });
    expect(denied).toMatchObject({
      ok: false,
      error: { retryable: false }
    });
    expect(denied).not.toHaveProperty('retry');
  });
});

describe('fetch network failures', () => {
  it('become a retryable Chinese SERVICE_UNAVAILABLE, not a rejected request', () => {
    for (const message of ['Failed to fetch', 'Load failed']) {
      const error = asApiClientError(new TypeError(message));
      expect(error).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        retryable: true,
        message: '目前無法連線'
      });
    }
    // 訊息含 fetch／connection 字樣的程式 TypeError 也不是斷線。
    for (const message of [
      "Cannot read properties of undefined (reading 'connection')",
      'this.fetchImpl is not a function'
    ]) {
      expect(asApiClientError(new TypeError(message)).code).not.toBe(
        'SERVICE_UNAVAILABLE'
      );
    }
    // 程式錯誤的 TypeError 不是斷線。
    expect(
      asApiClientError(new TypeError('x is not a function')).retryable
    ).toBe(false);
  });

  it('are not retried automatically; the user presses retry', async () => {
    const transport = vi
      .fn()
      .mockRejectedValue(new TypeError('Failed to fetch'));
    const client = createApiClient(transport);
    await expect(client.request('/slots')).rejects.toMatchObject({
      retryable: true
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });
});

describe('userErrorMessage', () => {
  it('gives plain Chinese for offline, timeout, 5xx, 429 and CONFLICT', () => {
    expect(userErrorMessage(new TypeError('Failed to fetch'))).toBe(
      '目前無法連線'
    );
    expect(
      userErrorMessage(new DOMException('signal timed out', 'TimeoutError'))
    ).toBe('服務暫時無法使用，請稍後再試。');
    expect(userErrorMessage(httpTransportError({ status: 500 }))).toBe(
      '系統發生非預期錯誤，請稍後再試。'
    );
    expect(userErrorMessage(httpTransportError({ status: 503 }))).toBe(
      '服務暫時無法使用，請稍後再試。'
    );
    expect(userErrorMessage(httpTransportError({ status: 429 }))).toBe(
      '操作過於頻繁，請稍後再試。'
    );
    expect(userErrorMessage(httpTransportError({ status: 409 }))).toBe(
      '資料狀態已變更，請重新整理後再試。'
    );
  });

  // PATIENT-COPY-2026-12-26：預約頁自己說「這個時段不能約了」；沒帶原因的回應也認得。
  it('tells a taken slot from the other slot conflicts, with or without a reason', () => {
    const taken = '這個時段剛被預約走或已無法預約，請另選時段。';
    expect(isSlotTaken({ reason: 'SLOT_TAKEN', message: '' })).toBe(true);
    expect(isSlotTaken(new Error(taken))).toBe(true);
    expect(
      isSlotTaken(new Error('這個時段已過或距現在不足 2 小時，請另選時段。'))
    ).toBe(false);
    expect(isSlotTaken(undefined)).toBe(false);
  });

  it('keeps a Chinese server message and replaces any English one', () => {
    const taken = '這個時段剛被預約走或已無法預約，請另選時段。';
    expect(
      userErrorMessage(
        httpTransportError({ status: 409, code: 'CONFLICT', message: taken })
      )
    ).toBe(taken);
    expect(
      userErrorMessage(
        new ApiClientError('Rate exceeded', { code: 'RATE_LIMITED' })
      )
    ).toBe('操作過於頻繁，請稍後再試。');
    for (const error of [new Error('boom'), undefined, 'x'])
      expect(userErrorMessage(error)).toBe('目前無法完成操作，請稍後再試。');
  });
});

describe('reason and isSlotLost', () => {
  const slotMessage = '這個時段已被預約，請另選時段。';
  it('carries reason from httpTransportError, undefined when absent', () => {
    expect(
      httpTransportError({ status: 409, reason: 'SLOT_TAKEN' }).reason
    ).toBe('SLOT_TAKEN');
    expect(httpTransportError({ status: 409 }).reason).toBeUndefined();
  });
  // API 先部署、網頁還是舊的：舊網頁不認得新的原因代碼，照樣顯示伺服器寫的那一句。
  it('shows the sentence of the server for a reason the page does not know', () => {
    const error = httpTransportError({
      status: 409,
      code: 'CONFLICT',
      reason: 'A_REASON_FROM_A_NEWER_API',
      message: '這位客人已封存，請主管先復原。'
    });
    expect(userErrorMessage(error)).toBe('這位客人已封存，請主管先復原。');
    expect(isSlotLost(error)).toBe(false);
    expect(error.retryable).toBe(false);
  });

  it('detects a taken slot by reason even if the message changed', () => {
    for (const reason of ['SLOT_TAKEN', 'SLOT_TOO_SOON', 'SLOT_KIND_MISMATCH'])
      expect(
        isSlotLost(httpTransportError({ status: 409, reason }), '改過的文字')
      ).toBe(true);
  });
  it('falls back to message text only when reason is absent', () => {
    expect(isSlotLost(httpTransportError({ status: 409 }), slotMessage)).toBe(
      true
    );
  });
  it('does not treat an unrelated reason as a taken slot', () => {
    expect(
      isSlotLost(
        httpTransportError({ status: 409, reason: 'CUTOFF_PASSED' }),
        slotMessage
      )
    ).toBe(false);
  });
});
