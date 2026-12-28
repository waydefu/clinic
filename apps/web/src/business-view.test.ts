import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createBusinessViewAccessInvalidationCleanup,
  createBusinessWriteRunner,
  createLatestGuard,
  initializeBusinessView,
  listNote,
  reviewsNote,
  clearBusinessWriteIdempotencyKey,
  clearBusinessWriteIdempotencyKeys,
  getBusinessWriteIdempotencyKey,
  finalPaymentText,
  milestoneText,
  monthAfter,
  monthNote,
  observeBusinessAccessChanges,
  requestBusinessApi,
  requestFreshIdToken,
  requestPendingDeletionPage,
  zhDates
} from '../public/modules/business-view.js';
import { createStaffStepUp } from '../public/modules/staff-step-up.js';
import { calculateFormalOperationCheckpoint } from '../public/vendor/domain/business-delivery.js';
import {
  assessMonthlyUsageCompleteness,
  resolveApprovedBusinessDeliveryPolicy
} from '../public/vendor/domain/business-delivery-policy.js';

function storage(csrf: string | null = 'csrf_test') {
  return {
    getItem: vi.fn((key: string) => (key === 'calPilotCsrf' ? csrf : null)),
    setItem: vi.fn(),
    removeItem: vi.fn()
  };
}

afterEach(() => vi.useRealTimers());

describe('formal launch preview', () => {
  it('writes the same earliest final-payment date as the server, every day of a leap and a common year', () => {
    const policy = resolveApprovedBusinessDeliveryPolicy(
      'BD-POLICY-2026-11-24',
      'internal_synthetic'
    )!.milestones;
    for (
      let day = Date.UTC(2027, 0, 1);
      day < Date.UTC(2029, 0, 1);
      day += 86_400_000
    ) {
      const launchDate = new Date(day).toISOString().slice(0, 10);
      expect(monthAfter(launchDate), launchDate).toBe(
        calculateFormalOperationCheckpoint({ launchDate, policy })
          .checkpointDate
      );
    }
    expect(monthAfter('2030-01-31')).toBe('2030-02-28');
  });

  it('尾款還不能確認時寫差什麼條件，其他狀態照舊', () => {
    const wait = { status: 'blocked' };
    expect(
      finalPaymentText({
        formalLaunch: { status: 'awaiting_acknowledgement' },
        finalPayment: wait
      })
    ).toBe('還不能確認，要先確認正式上線日。');
    expect(
      finalPaymentText({
        formalLaunch: { status: 'acknowledged', launchDate: '2030-01-31' },
        finalPayment: wait
      })
    ).toBe('還不能確認，要等正式營運滿一個月（2030-02-28）。');
    expect(
      finalPaymentText({
        formalLaunch: { status: 'acknowledged', launchDate: '2030-01-31' },
        finalPayment: { status: 'awaiting_acknowledgement' }
      })
    ).toBe('等待主管確認');
  });

  it('期間寫最後一天，日期都寫成年月日', () => {
    expect(
      zhDates(
        milestoneText({
          status: 'completed',
          startDate: '2026-11-01',
          endExclusiveDate: '2026-12-01'
        })
      )
    ).toMatch(/2026年11月1日 至 2026年11月30日$/);
    // 跨年、閏年也是前一天。
    expect(
      milestoneText({ startDate: '2027-12-01', endExclusiveDate: '2028-01-01' })
    ).toContain('至 2027-12-31');
    expect(
      milestoneText({ startDate: '2028-02-01', endExclusiveDate: '2028-03-01' })
    ).toContain('至 2028-02-29');
    // 單據編號不是日期，不改寫。
    expect(zhDates('單據 ACC-20261214')).toBe('單據 ACC-20261214');
    // 編號裡有日期、整個編號就是一個日期，都照原樣：照畫面抄才不會抄錯。
    for (const ref of ['ACC-2026-12-14', '2026-12-14', '2026-12-14-01']) {
      expect(zhDates(`尾款已確認（單據 ${ref}）。`)).toBe(
        `尾款已確認（單據 ${ref}）。`
      );
      // 同一行其他地方的日期照樣改寫。
      expect(zhDates(`正式上線日已確認：2026-12-25（單據 ${ref}）。`)).toBe(
        `正式上線日已確認：2026年12月25日（單據 ${ref}）。`
      );
      expect(zhDates(`單據 ${ref} · 匯出 2026-11-01 至 2026-11-30 3 筆`)).toBe(
        `單據 ${ref} · 匯出 2026年11月1日 至 2026年11月30日 3 筆`
      );
    }
  });
});

describe('月用量的數字算不算數', () => {
  // 用伺服器自己的規則算，字才不會和規則不一致：月底後再等幾天才可能完整。
  const note = (now: string, observedSince: string, hasCaptureGap = false) =>
    monthNote(
      {
        month: '2027-01',
        usageClassification: 'used',
        ...assessMonthlyUsageCompleteness({
          month: '2027-01',
          observedSince,
          now,
          lateEventCutoffDays: 5,
          hasCaptureGap
        })
      },
      Date.parse(now)
    );
  const early = '2026-11-30T16:00:00.000Z';

  it.each([
    // 台北 1 月 20 日，這個月還沒過完。
    [
      '2027-01-20T04:00:00.000Z',
      early,
      false,
      '數字還會增加，最快 2027年2月6日 00:00 之後才完整。'
    ],
    // 月底過了，還在等晚到的紀錄。
    [
      '2027-02-05T15:59:00.000Z',
      early,
      false,
      '數字還會增加，最快 2027年2月6日 00:00 之後才完整。'
    ],
    ['2027-02-05T16:00:00.000Z', early, false, '這個月有使用，數字完整。'],
    // 月中才開始記錄，或中間漏記：再等也不會完整。
    [
      '2027-03-01T04:00:00.000Z',
      '2027-01-10T00:00:00.000Z',
      false,
      '有些沒有記錄到，數字可能少算。'
    ],
    ['2027-03-01T04:00:00.000Z', early, true, '有些沒有記錄到，數字可能少算。'],
    [
      '2027-03-01T04:00:00.000Z',
      '2027-02-10T00:00:00.000Z',
      false,
      '這個月沒有記錄，數字不能用。'
    ]
  ])('%s（從 %s 開始記，漏記 %s）', (now, since, gap, sentence) => {
    expect(note(now, since, gap)).toBe(sentence);
  });
});

describe('business write idempotency keys', () => {
  afterEach(() => clearBusinessWriteIdempotencyKeys());

  it('reuses a pending key across mounts and clears it after success', () => {
    const payload = { format: 'csv', from: '2026-09-01', to: '2026-09-30' };
    const firstMount = getBusinessWriteIdempotencyKey(
      'export-create',
      payload,
      'csrf_test'
    );
    const reenteredView = getBusinessWriteIdempotencyKey(
      'export-create',
      payload,
      'csrf_test'
    );

    expect(reenteredView).toBe(firstMount);
    expect(
      getBusinessWriteIdempotencyKey(
        'export-create',
        { ...payload, to: '2026-10-01' },
        'csrf_test'
      )
    ).not.toBe(firstMount);

    clearBusinessWriteIdempotencyKey('export-create', payload, 'csrf_test');
    expect(
      getBusinessWriteIdempotencyKey('export-create', payload, 'csrf_test')
    ).not.toBe(firstMount);
  });

  it('does not reuse a pending key after the CSRF session changes', () => {
    const payload = { format: 'csv', from: '2026-09-01', to: '2026-09-30' };
    const priorSession = getBusinessWriteIdempotencyKey(
      'export-create',
      payload,
      'csrf_prior'
    );
    const newSession = getBusinessWriteIdempotencyKey(
      'export-create',
      payload,
      'csrf_current'
    );

    expect(newSession).not.toBe(priorSession);
    expect(
      getBusinessWriteIdempotencyKey('export-create', payload, 'csrf_current')
    ).toBe(newSession);
  });

  it('clears pending keys when an access-change event revokes authority', () => {
    const target = new EventTarget();
    observeBusinessAccessChanges(target, storage());
    const payload = { format: 'csv', from: '2026-09-01', to: '2026-09-30' };
    const priorKey = getBusinessWriteIdempotencyKey(
      'export-create',
      payload,
      'csrf_test'
    );

    target.dispatchEvent(
      new CustomEvent('beauessence:workbench-access-change', {
        detail: { authorized: false }
      })
    );

    expect(
      getBusinessWriteIdempotencyKey('export-create', payload, 'csrf_test')
    ).not.toBe(priorKey);
  });

  it('clears pending keys on an authorized event when CSRF changes', () => {
    const target = new EventTarget();
    let csrf = 'csrf_prior';
    observeBusinessAccessChanges(target, {
      getItem: vi.fn(() => csrf),
      setItem: vi.fn(),
      removeItem: vi.fn()
    });
    const payload = { format: 'csv', from: '2026-09-01', to: '2026-09-30' };
    const priorSession = getBusinessWriteIdempotencyKey(
      'export-create',
      payload,
      csrf
    );
    csrf = 'csrf_current';

    target.dispatchEvent(
      new CustomEvent('beauessence:workbench-access-change', {
        detail: { authorized: true }
      })
    );

    expect(
      getBusinessWriteIdempotencyKey('export-create', payload, csrf)
    ).not.toBe(priorSession);
  });
});

describe('pending keys after another write to the same target', () => {
  const key = (action: string, payload: object) =>
    getBusinessWriteIdempotencyKey(action, payload, 'csrf_test');
  const succeed = (action: string, payload: object) => {
    key(action, payload);
    clearBusinessWriteIdempotencyKey(action, payload, 'csrf_test');
  };
  const patient = (patientId: string, fields = {}) => ({
    patientId,
    ...fields
  });
  const on = { hold: true, reasonCode: 'other' };
  const off = { hold: false, reasonCode: 'other' };

  afterEach(() => clearBusinessWriteIdempotencyKeys());

  it.each([
    ['hold', 'retention-legal-hold', on, 'retention-legal-hold', off],
    ['archive', 'retention-archive', {}, 'retention-restore', {}],
    ['restore', 'retention-restore', {}, 'retention-archive', {}]
  ])(
    '%s: lost response, then the opposite succeeds, then again uses a new key',
    (_name, action, fields, opposite, oppositeFields) => {
      const lost = key(action, patient('patient_a', fields));
      const other = key(action, patient('patient_b', fields));
      // 單純重試（中間沒有別的成功寫入）沿用原鍵。
      expect(key(action, patient('patient_a', fields))).toBe(lost);

      succeed(opposite, patient('patient_a', oppositeFields));

      expect(key(action, patient('patient_a', fields))).not.toBe(lost);
      expect(key(action, patient('patient_b', fields))).toBe(other);
    }
  );

  it('uses a new key even when the opposite response is lost too', () => {
    const first = key('retention-legal-hold', patient('patient_a', on));
    const second = key('retention-legal-hold', patient('patient_a', off));
    const third = key('retention-legal-hold', patient('patient_a', on));
    expect(new Set([first, second, third]).size).toBe(3);
    expect(key('retention-legal-hold', patient('patient_a', on))).toBe(third);
  });

  it('treats both records of an identity confirmation as targets', () => {
    const lostA = key('retention-restore', patient('patient_a'));
    const lostB = key('retention-archive', patient('patient_b'));
    const other = key('retention-archive', patient('patient_c'));
    succeed('retention-confirm-identity', {
      provisionalPatientId: 'patient_b',
      archivedPatientId: 'patient_a',
      reasonCode: 'other'
    });
    expect(key('retention-restore', patient('patient_a'))).not.toBe(lostA);
    expect(key('retention-archive', patient('patient_b'))).not.toBe(lostB);
    expect(key('retention-archive', patient('patient_c'))).toBe(other);
  });

  it('clears the same termination case only', () => {
    const receipt = { receiptKind: 'data_return', exportId: 'exp_1' };
    const version = { expectedVersion: 1 };
    const lost = key('termination-receipt-term_a-data_return', receipt);
    const lostClose = key('termination-close-term_a', version);
    const other = key('termination-receipt-term_b-data_return', receipt);
    const open = key('termination-open', { noticeDate: '2026-12-11' });
    succeed('termination-receipt-term_a-access_revocation', {
      receiptKind: 'access_revocation',
      evidenceRef: 'ev-1'
    });
    expect(key('termination-receipt-term_a-data_return', receipt)).not.toBe(
      lost
    );
    expect(key('termination-close-term_a', version)).not.toBe(lostClose);
    expect(key('termination-receipt-term_b-data_return', receipt)).toBe(other);
    expect(key('termination-open', { noticeDate: '2026-12-11' })).toBe(open);
  });

  it('treats a cancellation as touching its case and the next notice', () => {
    const version = { expectedVersion: 1 };
    const cancel = { ...version, reasonCode: 'opened_by_mistake' };
    const notice = { noticeDate: '2026-12-11' };
    const lostOpen = key('termination-open', notice);
    const lostClose = key('termination-close-term-a', version);
    const other = key('termination-close-term-b', version);
    const cancelled = key('termination-cancel-term-a', cancel);
    // 沒收到回應時，同一個取消沿用原鍵。
    expect(key('termination-cancel-term-a', cancel)).toBe(cancelled);
    succeed('termination-cancel-term-a', cancel);
    // 同一天再開一張是新的操作；沿用舊鍵只會回放已取消的那一張。
    expect(key('termination-open', notice)).not.toBe(lostOpen);
    expect(key('termination-close-term-a', version)).not.toBe(lostClose);
    expect(key('termination-close-term-b', version)).toBe(other);
  });

  it('tells termination cases apart when their ids contain a hyphen', () => {
    const receipt = { receiptKind: 'data_return', exportId: 'exp_1' };
    const version = { expectedVersion: 1 };
    const lost = key('termination-receipt-term-a-data_return', receipt);
    key('termination-close-term-b', version);
    expect(key('termination-receipt-term-a-data_return', receipt)).toBe(lost);
    key('termination-close-term-a', version);
    expect(key('termination-receipt-term-a-data_return', receipt)).not.toBe(
      lost
    );
  });
});

describe('business view access invalidation cleanup', () => {
  it('releases only business bindings and resets the parent disposer once', () => {
    const heading = {};
    const availability = {};
    const content = {};
    const root = {
      contains: vi.fn((node: object) =>
        [heading, availability, content].includes(node)
      )
    };
    const navLink = {};
    const appointments = {};
    const otherAdminNav = {};
    const elements = {
      'business-section': root,
      'business-heading': heading,
      'business-availability': availability,
      'business-content': content,
      'appointments-section': appointments
    };
    const restrictedDom = [navLink, root, appointments, otherAdminNav];
    let generation = 4;
    const retainedDisposer = vi.fn();
    let parentDisposer = retainedDisposer;
    const cleanup = createBusinessViewAccessInvalidationCleanup({
      isCurrent: () => generation === 4,
      resetDisposer: vi.fn(() => {
        parentDisposer = () => {};
        generation += 1;
      }),
      elements,
      restrictedDom,
      root,
      navLink
    });

    expect(cleanup()).toBe(true);
    expect(cleanup()).toBe(false);
    expect(parentDisposer).not.toBe(retainedDisposer);
    expect(elements).toEqual({ 'appointments-section': appointments });
    expect(restrictedDom).toEqual([appointments, otherAdminNav]);
    expect(root.contains).toHaveBeenCalledTimes(6);
  });

  it('does not discard a newer business view from a stale callback', () => {
    const root = { contains: vi.fn(() => false) };
    const elements = { 'business-section': root };
    const restrictedDom = [root];
    const resetDisposer = vi.fn();
    const cleanup = createBusinessViewAccessInvalidationCleanup({
      isCurrent: () => false,
      resetDisposer,
      elements,
      restrictedDom,
      root,
      navLink: null
    });

    expect(cleanup()).toBe(false);
    expect(resetDisposer).not.toHaveBeenCalled();
    expect(elements).toEqual({ 'business-section': root });
    expect(restrictedDom).toEqual([root]);
    expect(root.contains).not.toHaveBeenCalled();
  });
});

describe('requestFreshIdToken', () => {
  it('dispatches synchronously and ignores another request ID', async () => {
    const target = new EventTarget();
    let requestId = '';
    target.addEventListener('beauessence:reauth-request', (event) => {
      requestId = (event as CustomEvent<{ requestId: string }>).detail
        .requestId;
      target.dispatchEvent(
        new CustomEvent('beauessence:reauth-result', {
          detail: { requestId: 'unrelated', idToken: 'wrong-token' }
        })
      );
      target.dispatchEvent(
        new CustomEvent('beauessence:reauth-result', {
          detail: { requestId, idToken: 'synthetic-fresh-token' }
        })
      );
    });

    const pending = requestFreshIdToken({ target, timeoutMs: 100 });
    expect(requestId).not.toBe('');
    await expect(pending).resolves.toBe('synthetic-fresh-token');
  });

  it('returns a safe provider error for its correlated request', async () => {
    const target = new EventTarget();
    target.addEventListener('beauessence:reauth-request', (event) => {
      const { requestId } = (event as CustomEvent<{ requestId: string }>)
        .detail;
      target.dispatchEvent(
        new CustomEvent('beauessence:reauth-result', {
          detail: { requestId, error: '重新登入未完成' }
        })
      );
    });

    await expect(
      requestFreshIdToken({ target, timeoutMs: 100 })
    ).rejects.toThrow('重新登入未完成');
  });

  it('times out and cancels the provider request', async () => {
    vi.useFakeTimers();
    const target = new EventTarget();
    const cancelled: string[] = [];
    target.addEventListener('beauessence:reauth-cancel', (event) => {
      cancelled.push(
        (event as CustomEvent<{ requestId: string }>).detail.requestId
      );
    });

    const pending = requestFreshIdToken({ target, timeoutMs: 25 });
    const assertion = expect(pending).rejects.toThrow('重新登入逾時');
    await vi.advanceTimersByTimeAsync(25);
    await assertion;
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]).not.toBe('');
  });

  it('cancels promptly when the caller aborts', async () => {
    const target = new EventTarget();
    const controller = new AbortController();
    const cancelled = vi.fn();
    target.addEventListener('beauessence:reauth-cancel', cancelled);
    const pending = requestFreshIdToken({
      target,
      signal: controller.signal,
      timeoutMs: 1000
    });

    controller.abort();
    await expect(pending).rejects.toThrow('重新登入已取消');
    expect(cancelled).toHaveBeenCalledTimes(1);
  });
});

describe('requestBusinessApi', () => {
  it('never sends without the C1 CSRF session', async () => {
    const fetchImpl = vi.fn();
    await expect(
      requestBusinessApi('/v1/business-delivery/milestones', {
        storage: storage(null),
        fetchImpl
      })
    ).rejects.toThrow('用量與匯出需連線診所測試伺服器才能使用。');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('passes caller cancellation to the same-origin request', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ accepted: true })
      })
    );
    await requestBusinessApi('/v1/business-delivery/milestones', {
      signal: controller.signal,
      storage: storage(),
      fetchImpl
    });
    const signal = fetchImpl.mock.calls[0]?.[1]?.signal as AbortSignal;
    expect(signal.aborted).toBe(false);
    controller.abort();
    expect(signal.aborted).toBe(true);
  });

  // #864 web-other-modules-5
  it('gives up on a request nobody answers after 30 seconds', async () => {
    const deadline = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(deadline.signal);
    const fetchImpl = vi.fn(
      (_path: string, options: RequestInit) =>
        new Promise((_, reject) => {
          options.signal!.addEventListener('abort', () =>
            reject(options.signal!.reason as Error)
          );
        })
    );
    const pending = requestBusinessApi('/v1/business-delivery/milestones', {
      signal: new AbortController().signal,
      storage: storage(),
      fetchImpl
    });
    expect(timeout).toHaveBeenCalledWith(30_000);
    deadline.abort(new DOMException('timed out', 'TimeoutError'));
    await expect(pending).rejects.toMatchObject({ name: 'TimeoutError' });
    timeout.mockRestore();
  });

  it('never takes an answer that broke off halfway for a finished one', async () => {
    const answer = (error: Error) =>
      requestBusinessApi('/v1/business-delivery/retention/archive', {
        method: 'POST',
        body: { patientId: 'patient_test_001' },
        storage: storage(),
        fetchImpl: vi.fn(() =>
          Promise.resolve({ ok: true, json: () => Promise.reject(error) })
        )
      });
    await expect(
      answer(new DOMException('timed out', 'TimeoutError'))
    ).rejects.toMatchObject({ name: 'TimeoutError' });
    // 沒有內容的回應照舊當成空的。
    await expect(answer(new SyntaxError('empty'))).resolves.toEqual({});
  });

  it('sends same-origin CSRF and fresh-token headers without persisting the token', async () => {
    const session = storage();
    const fetchImpl = vi.fn((_path, options) =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ accepted: true }),
        options
      })
    );
    const result = await requestBusinessApi('/v1/business-delivery/exports', {
      method: 'POST',
      body: { idempotencyKey: 'synthetic_key_1234567890', format: 'csv' },
      reauthToken: 'synthetic-fresh-id-token',
      storage: session,
      fetchImpl
    });

    expect(result).toEqual({ accepted: true });
    const options = fetchImpl.mock.calls[0]?.[1] as RequestInit;
    const headers = options.headers as Record<string, string>;
    expect(options.credentials).toBe('same-origin');
    expect(headers['X-CSRF-Token']).toBe('csrf_test');
    expect(headers['x-reauth-id-token']).toBe('synthetic-fresh-id-token');
    expect(options.body).not.toContain('synthetic-fresh-id-token');
    expect(session.setItem).not.toHaveBeenCalled();
    expect(session.removeItem).not.toHaveBeenCalled();
  });

  it('preserves server denial messages and does not retry a write', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve({
        ok: false,
        status: 409,
        json: () => Promise.resolve({ error: { message: '資料狀態已變更。' } })
      })
    );
    await expect(
      requestBusinessApi('/v1/business-delivery/retention/archive', {
        method: 'POST',
        body: { patientId: 'patient_test_001' },
        storage: storage(),
        fetchImpl
      })
    ).rejects.toThrow('資料狀態已變更。');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('requestBusinessApi reauthentication discard', () => {
  const denied = (code: string) =>
    vi.fn(() =>
      Promise.resolve({
        ok: false,
        status: 401,
        json: () => Promise.resolve({ error: { code, message: '請先登入。' } })
      })
    );

  it('tells the reauthentication bridge to drop its cached token on 401 AUTHENTICATION_REQUIRED', async () => {
    const target = new EventTarget();
    const seen = vi.fn();
    target.addEventListener('beauessence:reauth-discard', seen);
    await expect(
      requestBusinessApi('/v1/business-delivery/exports', {
        method: 'POST',
        body: {},
        storage: storage(),
        fetchImpl: denied('AUTHENTICATION_REQUIRED'),
        target: target as never
      })
    ).rejects.toThrow('請先登入。');
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('does not discard for other errors', async () => {
    const target = new EventTarget();
    const seen = vi.fn();
    target.addEventListener('beauessence:reauth-discard', seen);
    await expect(
      requestBusinessApi('/v1/business-delivery/exports', {
        method: 'POST',
        body: {},
        storage: storage(),
        fetchImpl: denied('AUTHORIZATION_DENIED'),
        target: target as never
      })
    ).rejects.toThrow();
    expect(seen).not.toHaveBeenCalled();
  });

  // 法律保全（和刪除預約）的憑證不收時回 403：沿用中的那一份也要丟，下次才會真的重新登入。
  it('discards the token a 403 refused', async () => {
    const target = new EventTarget();
    const seen = vi.fn();
    target.addEventListener('beauessence:reauth-discard', seen);
    await expect(
      requestBusinessApi('/v1/business-delivery/retention/legal-hold', {
        method: 'POST',
        body: {},
        storage: storage(),
        fetchImpl: denied('AUTHORIZATION_DENIED'),
        reauthToken: 'token',
        target: target as never
      })
    ).rejects.toThrow();
    expect(seen).toHaveBeenCalledTimes(1);
  });
});

describe('createBusinessWriteRunner offline message', () => {
  it('never shows the browser English text when the network is down', async () => {
    const setStatus = vi.fn();
    const run = createBusinessWriteRunner({
      writeLock: { controller: undefined },
      isViewActive: () => true,
      nextKey: () => 'key_1',
      clearKey: vi.fn(),
      setStatus,
      api: vi.fn().mockRejectedValue(new TypeError('Failed to fetch')),
      target: {} as never,
      loadPendingDeletion: vi.fn()
    });
    await run({ disabled: false }, 'archive', '/x', () => ({
      patientId: 'p_1'
    }));
    const message = setStatus.mock.calls.at(-1)?.[0] as string;
    expect(message).not.toMatch(/Failed to fetch/);
    expect(message).toMatch(/[一-鿿]/);
  });
});

// A03 (SOL-RETENTION): the pending-deletion list is read a page at a time; the
// next page's cursor is the x-next-cursor response header, absent on the last.
describe('requestPendingDeletionPage', () => {
  const PATH = '/v1/business-delivery/retention/pending-deletion';
  const patient = (id: string) => ({
    patientId: id,
    archivedAt: '2030-10-01T00:00:00.000Z',
    restorableUntil: '2030-10-31T00:00:00.000Z',
    legalHold: false
  });

  function readerFor(pages: Array<{ patients: unknown[]; next?: string }>) {
    const urls: string[] = [];
    const fetchImpl = vi.fn((url: string) => {
      const page = pages[urls.length];
      urls.push(url);
      return Promise.resolve(
        Response.json(
          { patients: page?.patients ?? [] },
          page?.next === undefined
            ? {}
            : { headers: { 'x-next-cursor': page.next } }
        )
      );
    });
    const api = (path: string, options = {}) =>
      requestBusinessApi(`/v1/business-delivery/${path}`, {
        ...options,
        storage: storage(),
        fetchImpl
      });
    return { api, urls };
  }

  it('returns the patients and the next cursor, then the last page without one', async () => {
    const { api, urls } = readerFor([
      { patients: [patient('patient_a'), patient('patient_b')], next: 'c1' },
      { patients: [patient('patient_c')] }
    ]);

    const first = await requestPendingDeletionPage(api, undefined);
    const second = await requestPendingDeletionPage(api, first.next);

    expect(first.patients.map((item: any) => item.patientId)).toEqual([
      'patient_a',
      'patient_b'
    ]);
    expect(first.next).toBe('c1');
    expect(second.patients).toHaveLength(1);
    expect(second.next).toBeUndefined();
    expect(urls).toEqual([PATH, `${PATH}?cursor=c1`]);
  });

  it('encodes the cursor and does not call the hook when the request fails', async () => {
    const onResponse = vi.fn();
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        Response.json({ error: { message: '失敗' } }, { status: 500 })
      )
    );
    await expect(
      requestBusinessApi(PATH, { storage: storage(), fetchImpl, onResponse })
    ).rejects.toThrow('失敗');
    expect(onResponse).not.toHaveBeenCalled();

    const { api, urls } = readerFor([{ patients: [] }]);
    await requestPendingDeletionPage(api, 'a b/c');
    expect(urls).toEqual([`${PATH}?cursor=a%20b%2Fc`]);
  });
});

describe('createBusinessWriteRunner pending line (F-1201-15)', () => {
  // #864 web-other-modules-5
  it('says why nothing happens while another write is still going', async () => {
    const setStatus = vi.fn();
    const api = vi.fn();
    const run = createBusinessWriteRunner({
      writeLock: { controller: new AbortController() },
      isViewActive: () => true,
      nextKey: () => 'key_1',
      clearKey: vi.fn(),
      setStatus,
      api,
      target: {} as never,
      loadPendingDeletion: vi.fn()
    });
    // undefined＝這次沒有開始（呼叫端靠它分辨「沒做」和「失敗」）。
    expect(
      await run({ disabled: false }, 'archive', '/x', () => ({
        patientId: 'patient_wang_1'
      }))
    ).toBeUndefined();
    expect(setStatus).toHaveBeenCalledWith('上一個動作還在送出，請稍候。');
    expect(api).not.toHaveBeenCalled();
  });

  it('clears 正在重新登入… when the re-authentication is abandoned', async () => {
    const setStatus = vi.fn();
    const run = createBusinessWriteRunner({
      writeLock: { controller: undefined },
      isViewActive: vi.fn().mockReturnValueOnce(true).mockReturnValue(false),
      nextKey: () => 'key_1',
      clearKey: vi.fn(),
      setStatus,
      api: vi.fn(),
      target: {} as never,
      loadPendingDeletion: vi.fn(),
      requestToken: () => Promise.resolve('token')
    });
    const control = { disabled: false };
    await run(
      control,
      'archive',
      '/x',
      () => ({ patientId: 'patient_wang_1' }),
      { reauthenticate: true }
    );
    expect(setStatus).toHaveBeenNthCalledWith(
      1,
      '正在重新登入…如果打開了 Google 視窗，完成後請回到「預約營運工作臺」這個分頁，輸入驗證碼。'
    );
    expect(setStatus).toHaveBeenLastCalledWith('');
    expect(control.disabled).toBe(false);
  });
});

describe('createBusinessWriteRunner focus after the code dialog closes (U8a)', () => {
  const press = async (leave: (doc: any, elsewhere: object) => void) => {
    const body = {};
    const elsewhere = {};
    const doc: any = { body, activeElement: undefined };
    const control: any = {
      disabled: false,
      isConnected: true,
      ownerDocument: doc,
      // A disabled button cannot take focus in a browser.
      focus: vi.fn(() => expect(control.disabled).toBe(false))
    };
    doc.activeElement = control;
    const run = createBusinessWriteRunner({
      isViewActive: () => true,
      writeLock: { controller: undefined },
      setStatus: vi.fn(),
      nextKey: () => 'key',
      clearKey: vi.fn(),
      api: vi.fn(),
      reportError: () => '已取消重新登入',
      loadPendingDeletion: vi.fn(),
      requestToken: () => {
        leave(doc, elsewhere);
        return Promise.reject(new Error('已取消重新登入'));
      }
    } as any);
    await run(control, 'archive', '/x', () => ({ patientId: 'patient_1' }), {
      reauthenticate: true
    });
    return control;
  };

  it('returns to the button the user pressed when focus fell back to the page', async () => {
    const control = await press((doc) => (doc.activeElement = doc.body));
    expect(control.focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('leaves focus alone when the user already moved on', async () => {
    const control = await press(
      (doc, elsewhere) => (doc.activeElement = elsewhere)
    );
    expect(control.focus).not.toHaveBeenCalled();
  });
});

describe('createBusinessWriteRunner target check after re-authentication', () => {
  const CHANGED = '對象已變更，沒有送出，請重新選擇並確認。';
  const PATH = '/v1/business-delivery/retention/permanent-delete';

  function mount() {
    const screen = { patientId: 'patient_a', confirmed: true };
    const tokens: Array<(token: string) => void> = [];
    const writeLock = { controller: undefined };
    const setStatus = vi.fn();
    const api = vi
      .fn<
        (
          path: string,
          options: { body: { idempotencyKey: string; patientId: string } }
        ) => Promise<unknown>
      >()
      .mockResolvedValue({ ok: true });
    const run = createBusinessWriteRunner({
      writeLock,
      isViewActive: () => true,
      nextKey: (action: string, payload: unknown) =>
        getBusinessWriteIdempotencyKey(action, payload, 'csrf_test'),
      clearKey: (action: string, payload: unknown) =>
        clearBusinessWriteIdempotencyKey(action, payload, 'csrf_test'),
      setStatus,
      api,
      target: {} as never,
      loadPendingDeletion: vi.fn(),
      requestToken: () => new Promise<string>((resolve) => tokens.push(resolve))
    });
    const control = { disabled: false };
    const press = (action = 'retention-permanent-delete') => {
      const { patientId } = screen;
      return run(
        control,
        action,
        PATH,
        () => ({ patientId: screen.patientId }),
        {
          reauthenticate: true,
          stillValid: () => screen.confirmed,
          responseLabel: () => `已刪除：${patientId}`
        }
      );
    };
    const login = () => tokens.shift()?.('token');
    return { screen, api, setStatus, control, writeLock, press, login };
  }

  afterEach(() => clearBusinessWriteIdempotencyKeys());

  it.each([
    ['another patient is picked', { patientId: 'patient_b' }],
    ['the selection is cleared', { patientId: '' }],
    ['the confirmation is unticked', { confirmed: false }]
  ])('sends nothing when %s while signing in', async (_name, change) => {
    const view = mount();
    const pending = view.press();
    Object.assign(view.screen, change);
    view.login();
    expect(await pending).toBe(false);
    expect(view.api).not.toHaveBeenCalled();
    expect(view.setStatus).toHaveBeenLastCalledWith(CHANGED, 'error');
    expect(view.control.disabled).toBe(false);
    expect(view.writeLock.controller).toBeUndefined();
  });

  it('says the fields changed when the same target has new content', async () => {
    let launchDate = '2026-12-14';
    const setStatus = vi.fn();
    const api = vi.fn();
    const run = createBusinessWriteRunner({
      writeLock: { controller: undefined },
      isViewActive: () => true,
      nextKey: () => 'key_1',
      clearKey: vi.fn(),
      setStatus,
      api,
      target: {} as never,
      loadPendingDeletion: vi.fn(),
      requestToken: () => {
        launchDate = '2026-12-15';
        return Promise.resolve('token');
      }
    });
    await run(
      { disabled: false },
      'formal_launch',
      '/x',
      () => ({ launchDate }),
      { reauthenticate: true }
    );
    expect(api).not.toHaveBeenCalled();
    expect(setStatus).toHaveBeenLastCalledWith(
      '欄位內容已變更，沒有送出，請核對後再按一次。',
      'error'
    );
  });

  it('sends the pressed target once when the screen is unchanged', async () => {
    const view = mount();
    const pending = view.press();
    view.login();
    expect(await pending).toEqual({ ok: true });
    expect(view.api).toHaveBeenCalledTimes(1);
    expect(view.api.mock.calls[0]?.[1].body.patientId).toBe('patient_a');
    expect(view.setStatus).toHaveBeenLastCalledWith(
      '已刪除：patient_a',
      'success'
    );
  });

  it('never carries an unsent key over to another patient, and keeps a lost attempt retryable', async () => {
    const view = mount();
    const attempt = async (during?: () => void) => {
      const pending = view.press();
      during?.();
      view.login();
      await pending;
    };
    const sent = () =>
      view.api.mock.calls.map(([, { body }]) => [
        body.patientId,
        body.idempotencyKey
      ]);
    // A was sent but the response was lost; its retry is then blocked.
    view.api.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await attempt();
    await attempt(() => (view.screen.patientId = 'patient_b'));
    expect(view.api).toHaveBeenCalledTimes(1);

    await attempt();
    view.screen.patientId = 'patient_a';
    await attempt();

    const [lostA, b, retryA] = sent();
    expect(b?.[0]).toBe('patient_b');
    expect(b?.[1]).not.toBe(lostA?.[1]);
    expect(retryA).toEqual(lostA);
  });

  it('keeps a lost attempt retryable when another action is never sent', async () => {
    const view = mount();
    const attempt = async (action?: string, during?: () => void) => {
      const pending = view.press(action);
      during?.();
      view.login();
      await pending;
    };
    view.api.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await attempt();
    await attempt('retention-restore', () => (view.screen.confirmed = false));
    expect(view.api).toHaveBeenCalledTimes(1);

    view.screen.confirmed = true;
    await attempt();
    const [lost, retry] = view.api.mock.calls.map(
      ([, { body }]) => body.idempotencyKey
    );
    expect(retry).toBe(lost);
  });
});

describe('createLatestGuard', () => {
  it('accepts only the most recent overlapping read', () => {
    const reads = createLatestGuard();
    const first = reads();
    expect(first()).toBe(true);
    const second = reads();
    expect(first()).toBe(false);
    expect(second()).toBe(true);
    expect(createLatestGuard()()()).toBe(true);
    expect(second()).toBe(true);
  });
});

describe('createBusinessWriteRunner conflict feedback', () => {
  it('shows the server reason without an HTTP code prefix and re-enables the control', async () => {
    const message = '這位患者還有未來的預約，請先取消或完成預約再封存。';
    const setStatus = vi.fn();
    const run = createBusinessWriteRunner({
      writeLock: { controller: undefined },
      isViewActive: () => true,
      nextKey: () => 'key_1',
      clearKey: vi.fn(),
      setStatus,
      api: vi
        .fn()
        .mockRejectedValue(Object.assign(new Error(message), { status: 409 })),
      target: {} as never,
      loadPendingDeletion: vi.fn()
    });
    const control = { disabled: false };
    await run(control, 'archive', '/x', () => ({
      patientId: 'patient_wang_1'
    }));
    expect(setStatus).toHaveBeenLastCalledWith(message, 'error');
    expect(control.disabled).toBe(false);
  });
});

// STAFF-STEP-UP-2026-12-17：新模式只問 6 位數驗證碼、不開 Google；舊模式完全照舊。
describe('createBusinessWriteRunner with the staff step-up', () => {
  function stepUpStub(mode: 'server' | 'firebase' | undefined) {
    const ensure = vi.fn(() => Promise.resolve());
    const serverMode = mode === 'server';
    return {
      serverMode,
      ensure,
      // Mirrors staff-step-up.js prepare(): only the new mode prompts.
      prepare: vi.fn(async ({ say }: { say?: (text: string) => void } = {}) => {
        if (!serverMode) return;
        say?.('請在跳出來的視窗輸入驗證碼。');
        await ensure();
        say?.('正在送出…');
      }),
      run: vi.fn((operation: () => Promise<unknown>) => operation())
    };
  }
  // Mirrors staff-step-up.js guard(): prepare only when asked, then run().
  function withGuard(stub: ReturnType<typeof stepUpStub>) {
    return Object.assign(stub, {
      guard: vi.fn(
        async (
          operation: () => Promise<unknown>,
          {
            ask = true,
            say
          }: { ask?: boolean; say?: (text: string) => void } = {}
        ) => {
          if (ask) await stub.prepare({ say });
          return stub.run(operation);
        }
      )
    });
  }
  function runner(stepUp: ReturnType<typeof stepUpStub>) {
    const requestToken = vi.fn(() => Promise.resolve('fresh_token'));
    const api = vi.fn(() => Promise.resolve({ ok: true }));
    const setStatus = vi.fn();
    const run = createBusinessWriteRunner({
      writeLock: { controller: undefined },
      isViewActive: () => true,
      nextKey: () => 'key_1',
      clearKey: vi.fn(),
      setStatus,
      api,
      target: {} as never,
      loadPendingDeletion: vi.fn(),
      requestToken,
      getStepUp: () => withGuard(stepUp)
    });
    return { run, requestToken, api, setStatus };
  }

  it('in the new mode asks for the code and sends no Google re-login token', async () => {
    const stepUp = stepUpStub('server');
    const { run, requestToken, api, setStatus } = runner(stepUp);
    await run(
      { disabled: false },
      'archive',
      '/x',
      () => ({
        patientId: 'p_1'
      }),
      { reauthenticate: true }
    );
    expect(requestToken).not.toHaveBeenCalled();
    expect(stepUp.ensure).toHaveBeenCalledOnce();
    expect(stepUp.run).toHaveBeenCalledOnce();
    expect(api).toHaveBeenCalledWith(
      '/x',
      expect.not.objectContaining({ reauthToken: expect.anything() })
    );
    expect(setStatus.mock.calls.some(([text]) => /驗證碼/.test(text))).toBe(
      true
    );
  });

  it('in the old mode opens the Google re-login before anything else is awaited', () => {
    const { run, requestToken } = runner(stepUpStub('firebase'));
    // No await between the click and the popup request keeps the browser's
    // user activation, so the Google window is not blocked.
    void run(
      { disabled: false },
      'archive',
      '/x',
      () => ({ patientId: 'p_1' }),
      {
        reauthenticate: true
      }
    );
    expect(requestToken).toHaveBeenCalledOnce();
  });

  it('in the old mode re-logs in with Google exactly as before', async () => {
    const stepUp = stepUpStub('firebase');
    const { run, requestToken, api } = runner(stepUp);
    await run(
      { disabled: false },
      'archive',
      '/x',
      () => ({
        patientId: 'p_1'
      }),
      { reauthenticate: true }
    );
    expect(requestToken).toHaveBeenCalledOnce();
    expect(stepUp.ensure).not.toHaveBeenCalled();
    expect(api).toHaveBeenCalledWith(
      '/x',
      expect.objectContaining({ reauthToken: 'fresh_token' })
    );
  });

  it('asks for the code on legal hold only in the new mode', async () => {
    for (const mode of ['server', 'firebase', undefined] as const) {
      const stepUp = stepUpStub(mode);
      const { run, requestToken } = runner(stepUp);
      await run(
        { disabled: false },
        'legal-hold',
        '/x',
        () => ({
          patientId: 'p_1'
        }),
        // business-view.js passes the mode it knows at click time.
        { reauthenticate: stepUp.serverMode }
      );
      expect(requestToken).not.toHaveBeenCalled();
      expect(stepUp.ensure).toHaveBeenCalledTimes(mode === 'server' ? 1 : 0);
    }
  });

  it('a cancelled code prompt sends nothing and says so plainly', async () => {
    const stepUp = stepUpStub('server');
    stepUp.ensure.mockRejectedValueOnce(
      Object.assign(new Error('已取消，沒有送出。'), {
        code: 'STEP_UP_CANCELLED'
      })
    );
    const { run, api, setStatus } = runner(stepUp);
    await run(
      { disabled: false },
      'archive',
      '/x',
      () => ({
        patientId: 'p_1'
      }),
      { reauthenticate: true }
    );
    expect(api).not.toHaveBeenCalled();
    expect(setStatus.mock.calls.at(-1)).toEqual([
      '已取消，沒有送出。',
      'error'
    ]);
  });

  it('keeps the server step-up code on a refused business request', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        Response.json(
          { error: { code: 'STEP_UP_REQUIRED', message: 'refused' } },
          { status: 403 }
        )
      )
    );
    await expect(
      requestBusinessApi('/v1/business-delivery/exports', {
        method: 'POST',
        body: {},
        storage: storage(),
        fetchImpl,
        target: new EventTarget() as never
      })
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });
  });
});

// 只做掛載「用量與匯出」用得到的 DOM 動作，讓匯出清單不開瀏覽器就能驗。
class FakeNode {
  children: FakeNode[] = [];
  parent: FakeNode | undefined;
  dataset: Record<string, string> = {};
  listeners: Record<string, ((event: unknown) => unknown)[]> = {};
  classList = { add() {}, remove() {}, toggle() {} };
  isConnected = true;
  hidden = false;
  disabled = false;
  value = '';
  own = '';
  constructor(readonly tag = 'div') {}
  /** `select.length`：選項數。 */
  get length() {
    return this.children.length;
  }
  get lastElementChild() {
    return this.children.at(-1);
  }
  get textContent(): string {
    return this.own + this.children.map((node) => node.textContent).join('');
  }
  set textContent(value: string) {
    this.children = [];
    this.own = value;
  }
  append(...nodes: (FakeNode | string)[]) {
    for (const given of nodes) {
      const node = typeof given === 'string' ? new FakeNode('#text') : given;
      if (typeof given === 'string') node.own = given;
      node.remove();
      node.parent = this;
      this.children.push(node);
      // 和瀏覽器一樣：下拉一開始停在第一個選項。
      if (this.tag === 'select') this.value ||= node.value;
    }
  }
  prepend(...nodes: FakeNode[]) {
    this.append(...nodes);
    this.children.unshift(...this.children.splice(-nodes.length));
  }
  replaceChildren(...nodes: FakeNode[]) {
    for (const node of [...this.children]) node.remove();
    this.append(...nodes);
  }
  remove() {
    this.parent?.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = undefined;
  }
  addEventListener(type: string, listener: (event: unknown) => unknown) {
    (this.listeners[type] ??= []).push(listener);
  }
  removeEventListener() {}
  contains(node: FakeNode) {
    return this.all().includes(node);
  }
  setAttribute() {}
  removeAttribute() {}
  focus() {}
  all(): FakeNode[] {
    return this.children.flatMap((node) => [node, ...node.all()]);
  }
  querySelector(selector: string): FakeNode | undefined {
    const key = selector
      .slice('[data-'.length, -1)
      .replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase());
    return this.all().find((node) => key in node.dataset);
  }
  click() {
    if (this.disabled) return;
    for (const listener of this.listeners.click ?? []) void listener({});
  }
}

describe('清單沒列完（OWNER-ANSWERS-2026-12-27）', () => {
  const patients = (count: number) => Array.from({ length: count });

  it.each([
    ['伺服器說還有', 20, true, '還有更多'],
    ['伺服器說列完了，剛好 20 筆', 20, false, ''],
    ['舊的伺服器沒說，列滿 20 筆', 20, undefined, '最多 20 筆'],
    ['舊的伺服器沒說，沒列滿', 19, undefined, '']
  ])('%s', (_name, count, hasMore, said) => {
    expect(
      listNote({ patients: patients(count), hasMore }, '還有更多', '最多 20 筆')
    ).toBe(said);
  });
  it.each([
    [0, undefined, '沒有待確認的新紀錄。'],
    [0, false, '沒有待確認的新紀錄。'],
    [0, true, '還有其他筆沒有列出來。'],
    [3, true, '還有更多，這裡只列最新的 20 筆，處理完會接著顯示。'],
    [3, false, '']
  ])('waiting records: %i rows, hasMore %s', (count, hasMore, note) => {
    expect(reviewsNote({ patients: Array(count).fill({}), hasMore })).toBe(
      note
    );
  });
});

describe('合作終止：已簽收的匯出「顯示更多」（OWNER-ANSWERS-2026-12-27）', () => {
  afterEach(() => vi.unstubAllGlobals());

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const answer = (status: number, body: unknown) => ({
    ok: status < 400,
    status,
    json: () => Promise.resolve(body)
  });
  const rows = (from: number, count: number) =>
    Array.from({ length: count }, (_, index) => ({
      exportId: `export_synthetic_${from + index}`,
      label: `合成匯出 ${from + index}`
    }));

  /** `pages`：每一次讀清單依序回什麼；沒有了就回最後一頁。 */
  async function open(pages: unknown[]) {
    vi.stubGlobal('document', {
      createElement: (tag: string) => new FakeNode(tag),
      createTextNode: (text: string) =>
        Object.assign(new FakeNode('#text'), { own: text })
    });
    vi.stubGlobal(
      'Option',
      class extends FakeNode {
        constructor(label: string, value: string) {
          super('option');
          this.own = label;
          this.value = value;
        }
      }
    );
    const content = new FakeNode();
    const parts: Record<string, FakeNode> = {
      '#business-availability': new FakeNode(),
      '#business-content': content,
      '#business-heading': new FakeNode()
    };
    const asked: string[] = [];
    initializeBusinessView({
      root: Object.assign(new FakeNode(), {
        querySelector: (selector: string) => parts[selector]
      }),
      target: Object.assign(new EventTarget(), {
        document: { querySelector: () => null },
        location: { href: 'https://clinic.test/staff' },
        history: { replaceState() {} }
      }),
      fetchImpl: (path: string) => {
        if (!/\/exports(\?|$)/.test(path))
          return Promise.resolve(answer(404, {}));
        asked.push(path.replace(/^.*\/exports/, ''));
        const page = pages.shift();
        return Promise.resolve(
          page === undefined ? answer(500, {}) : answer(200, page)
        );
      },
      storage: storage()
    } as any);
    await settle();
    const nodes = () => content.all() as any[];
    const choice = nodes().find((node) => node.name === 'recentExport')!;
    return {
      asked,
      choice,
      listed: () => choice.children.map((node: any) => node.value).slice(1),
      more: nodes().find(
        (node) => node.tag === 'button' && node.textContent === '顯示更多'
      )!,
      // 表單裡下拉後面的那一句。
      note: () => {
        const fields = choice.parent.parent.parent.children as any[];
        return fields[fields.indexOf(choice.parent.parent) + 1]!.textContent;
      },
      status: () =>
        nodes().find((node) => node.className === 'form-status')!.textContent
    };
  }
  const ids = (from: number, count: number) =>
    rows(from, count).map((row) => row.exportId);

  it('一次再列 10 筆，選好的那一筆不動，到底時按鈕消失', async () => {
    const view = await open([
      { exports: rows(0, 10), nextCursor: 'after_9' },
      { exports: rows(10, 10), nextCursor: 'after_19' },
      { exports: rows(20, 3) }
    ]);
    expect(view.listed()).toEqual(ids(0, 10));
    expect(view.more.hidden).toBe(false);
    expect(view.note()).toBe('已列出最近 10 筆，還有更早的。');
    const picked = view.choice.children[4];
    view.choice.value = picked.value;

    view.more.click();
    // 還在讀：按鈕停用，連按兩下不會多讀一次。
    expect(view.more.disabled).toBe(true);
    view.more.click();
    await settle();
    expect(view.listed()).toEqual(ids(0, 20));
    expect(view.more.disabled).toBe(false);
    view.more.click();
    await settle();
    expect(view.listed()).toEqual(ids(0, 23));
    expect(view.more.hidden).toBe(true);
    expect(view.note()).toBe('已列出最近 23 筆。');
    // 同一句不在上方的訊息框再講一次，也就不會留到別的分頁。
    expect(view.status()).toBe('');
    expect(view.asked).toEqual(['', '?cursor=after_9', '?cursor=after_19']);
    // 同一個選項還在原位，沒有被換掉。
    expect(view.choice.children[4]).toBe(picked);
    expect(view.choice.value).toBe(picked.value);
  });

  it('讀不到下一頁：說明原因，已列出的都還在，可以再按', async () => {
    const view = await open([
      { exports: rows(0, 10), nextCursor: 'after_9' },
      undefined,
      { exports: rows(10, 1) }
    ]);
    view.more.click();
    await settle();
    expect(view.status()).not.toBe('');
    expect(view.listed()).toEqual(ids(0, 10));
    expect(view.more.hidden || view.more.disabled).toBe(false);
    view.more.click();
    await settle();
    expect(view.listed()).toEqual(ids(0, 11));
    // 讀到了，上一次的錯誤就收掉。
    expect(view.status()).toBe('');
    expect(view.asked.slice(1)).toEqual(['?cursor=after_9', '?cursor=after_9']);
  });

  it.each([
    ['舊的伺服器不給游標', rows(0, 10), '已列出最近 10 筆。'],
    ['沒有匯出', [], '']
  ])('%s：不出現「顯示更多」', async (_name, exports, said) => {
    const view = await open([{ exports }]);
    expect(view.more.hidden).toBe(true);
    expect(view.note()).toBe(said);
  });
});

describe('exports made earlier', () => {
  afterEach(() => vi.unstubAllGlobals());

  const job = {
    exportId: 'export_synthetic_001',
    status: 'ready',
    from: '2026-09-01',
    to: '2026-09-30',
    rowCount: 2,
    byteLength: 100,
    sha256: 'a'.repeat(64),
    downloadExpiresAt: '2026-10-02T00:00:00.000Z',
    downloadsRemaining: 3,
    purgeAt: '2026-10-03T00:00:00.000Z'
  };
  const answer = (status: number, body: unknown) => ({
    ok: status < 400,
    status,
    json: () => Promise.resolve(body)
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('lists them, reads one only on 開啟, then offers download and revoke', async () => {
    vi.stubGlobal('document', {
      createElement: (tag: string) => new FakeNode(tag),
      createTextNode: (text: string) =>
        Object.assign(new FakeNode('#text'), { own: text })
    });
    vi.stubGlobal(
      'Option',
      class extends FakeNode {
        constructor(label: string, value: string) {
          super('option');
          this.own = label;
          this.value = value;
        }
      }
    );
    const content = new FakeNode();
    const parts: Record<string, FakeNode> = {
      '#business-availability': new FakeNode(),
      '#business-content': content,
      '#business-heading': new FakeNode()
    };
    const root = Object.assign(new FakeNode(), {
      querySelector: (selector: string) => parts[selector]
    });
    const target = Object.assign(new EventTarget(), {
      document: { querySelector: () => null },
      location: { href: 'https://clinic.test/staff' },
      history: { replaceState() {} }
    });
    let listFails = true;
    let listed = '合成匯出｜可下載';
    const reads: ((response: unknown) => void)[] = [];
    const fetchImpl = (path: string) => {
      if (path.endsWith('/exports'))
        return Promise.resolve(
          listFails
            ? answer(500, {})
            : answer(200, {
                exports: [{ exportId: job.exportId, label: listed }]
              })
        );
      if (path.endsWith(`/exports/${job.exportId}`))
        return new Promise((resolve) => reads.push(resolve));
      return Promise.resolve(answer(404, {}));
    };
    initializeBusinessView({
      root,
      target,
      fetchImpl,
      storage: storage()
    } as any);
    await settle();
    const buttons = (label: string) =>
      content
        .all()
        .filter((node) => node.tag === 'button' && node.textContent === label);

    // 日期是那一張的標題，其他（筆數、期限、讀取失敗）寫在下面。
    const part = (name: string) =>
      content.all().find((node) => name in node.dataset)?.textContent;
    const line = () => part('exportPeriod');

    const readAgain = buttons('再讀一次匯出清單')[0]!;
    expect(readAgain.hidden).toBe(false);
    // 下拉選單與匯出區各一句：匯出區自己也要說讀不到。
    const said = () =>
      content.textContent.split('最近的匯出讀不到，請再讀一次匯出清單').length -
      1;
    expect(said()).toBe(2);
    // 再讀一次又失敗：整頁唯一的狀態列也說一次，報讀聽得到。
    readAgain.click();
    await settle();
    expect(said()).toBe(3);
    listFails = false;
    readAgain.click();
    await settle();
    expect(buttons('開啟')).toHaveLength(1);
    expect(line()).toBe('合成匯出｜可下載');
    expect(readAgain.hidden).toBe(true);
    // 讀到了，狀態列也不再說讀不到。
    expect(said()).toBe(0);
    // 清單之後重讀（例如剛建立另一筆）時，列上的狀態跟著更新。
    listed = '合成匯出｜已到期';
    readAgain.click();
    await settle();
    expect(buttons('開啟')).toHaveLength(1);
    expect(line()).toBe('合成匯出｜已到期');
    expect(buttons('下載 CSV')[0]?.hidden).toBe(true);
    expect(buttons('撤銷匯出')[0]?.hidden).toBe(true);
    expect(reads).toHaveLength(0);

    const open = buttons('開啟')[0]!;
    open.click();
    open.click();
    await settle();
    expect(reads).toHaveLength(1);
    reads[0]!(answer(500, {}));
    await settle();
    expect(line()).toBe('合成匯出｜已到期');
    expect(part('exportSummary')).toBe('讀取失敗，請再按一次「開啟」。');

    open.click();
    await settle();
    reads[1]!(answer(200, job));
    await settle();
    expect(buttons('下載 CSV')[0]?.hidden).toBe(false);
    expect(buttons('撤銷匯出')[0]?.hidden).toBe(false);
    expect(buttons('開啟')).toHaveLength(0);
    expect(line()).toBe('2026年9月1日 至 2026年9月30日');
    expect(part('exportSummary')).toContain('2 筆 · 剩餘 3 次下載');
    // 開啟過的卡片在清單重讀後還在，內容不會退回只有名稱。
    readAgain.click();
    await settle();
    expect(buttons('下載 CSV')).toHaveLength(1);
    expect(line()).toBe('2026年9月1日 至 2026年9月30日');
    expect(part('exportSummary')).toContain('2 筆 · 剩餘 3 次下載');
  });
});

describe('開頁時驗證碼模組沒載到', () => {
  afterEach(() => vi.unstubAllGlobals());

  const reply = (status: number, body: unknown) => ({
    ok: status < 400,
    status,
    headers: { get: () => null },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body))
  });
  const refused = () => reply(403, { error: { code: 'STEP_UP_REQUIRED' } });
  const settle = async () => {
    for (let i = 0; i < 4; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const job = {
    exportId: 'export_synthetic_002',
    status: 'ready',
    from: '2026-09-01',
    to: '2026-09-30',
    rowCount: 2,
    byteLength: 100,
    sha256: 'a'.repeat(64),
    downloadExpiresAt: '2026-10-02T00:00:00.000Z',
    downloadsRemaining: 3,
    purgeAt: '2026-10-03T00:00:00.000Z'
  };

  const awaiting = { status: 'awaiting_acknowledgement' };
  const termination = (id: number) => ({
    terminationId: `termination_${id}`,
    state: 'termination_pending',
    version: 1,
    noticeDate: '2026-09-01',
    noticeStartedAt: '2026-09-01T00:00:00.000Z',
    noticeDueAt: '2026-10-01T00:00:00.000Z',
    receipts: [],
    closeReadiness: { ready: false, missingSteps: [] }
  });
  const milestones = {
    revision: 1,
    trial: awaiting,
    formalLaunch: awaiting,
    formalOperation: awaiting,
    finalPayment: awaiting,
    maintenance: awaiting
  };
  const LAUNCHED: [string, unknown] = [
    '/milestones',
    {
      ...milestones,
      formalLaunch: { status: 'acknowledged', launchDate: '2026-12-01' }
    }
  ];
  // 只讀的資料：路徑含這一段就回這一份。
  const GETS: [string, unknown][] = [
    ['/milestones', milestones],
    ['/terminations/termination_0', termination(0)],
    ['/terminations/termination_1', termination(1)],
    [
      '/retention/identity-reviews',
      {
        patients: [
          { patientId: 'patient_new_1', label: '合成新紀錄甲', detail: '' },
          { patientId: 'patient_new_2', label: '合成新紀錄乙', detail: '' }
        ]
      }
    ],
    [
      '/retention/identity-candidates',
      {
        candidates: ['patient_old_1', 'patient_old_2'].map((patientId) => ({
          patientId,
          archivedAt: '2026-08-01T00:00:00.000Z'
        }))
      }
    ]
  ];

  // 伺服器是新模式：沒驗證過的敏感請求一律回 STEP_UP_REQUIRED。
  function mount({
    // fail：查不到模式；reject：模組檔抓不到（瀏覽器記住失敗，之後都一樣）。
    loads = ['fail', 'ok'] as ('fail' | 'reject' | 'ok' | 'wait')[],
    terminations = 0,
    slowRefusal = false,
    // 上線日已經確認過：畫面改成「更正上線日」。
    launched = false,
    // 舊模式：伺服器不收這份重新登入，回 403。
    denied = false
  } = {}) {
    vi.stubGlobal('document', {
      createElement: (tag: string) => new FakeNode(tag),
      createTextNode: (text: string) =>
        Object.assign(new FakeNode('#text'), { own: text }),
      body: new FakeNode('body')
    });
    vi.stubGlobal(
      'Option',
      class extends FakeNode {
        constructor(label: string, value: string) {
          super('option');
          this.own = label;
          this.value = value;
        }
      }
    );
    let verified = false;
    let answer = () => {};
    // allow()：舊模式，伺服器不要求驗證碼。
    const sent: {
      path: string;
      key: string | undefined;
      token: string | undefined;
    }[] = [];
    const fetchImpl = vi.fn((path: string, init: RequestInit) => {
      if (path === '/v1/staff-step-up/verify') {
        verified = true;
        return Promise.resolve(
          reply(200, {
            mode: 'server',
            enrolled: true,
            verifiedUntil: new Date(Date.now() + 600_000).toISOString()
          })
        );
      }
      const listed = (launched ? [LAUNCHED, ...GETS] : GETS).find(([end]) =>
        path.includes(end)
      );
      if (listed && init.method !== 'POST')
        return Promise.resolve(reply(200, listed[1]));
      if (path.endsWith('/terminations') && init.method !== 'POST')
        return Promise.resolve(
          reply(200, {
            terminations: Array.from({ length: terminations }, (_, i) => ({
              terminationId: `termination_${i}`,
              state: 'cancelled',
              noticeDate: '2026-09-01',
              noticeDueAt: '2026-10-01T00:00:00.000Z',
              receipts: {}
            }))
          })
        );
      if (path.endsWith('/retention/patient-search'))
        return Promise.resolve(
          reply(200, {
            patients: [
              { patientId: 'patient_synthetic_1', label: '王小明', detail: '' },
              { patientId: 'patient_synthetic_2', label: '李小華', detail: '' }
            ]
          })
        );
      if (path.endsWith(`/exports/${job.exportId}`))
        return Promise.resolve(reply(200, job));
      if (path.endsWith('/exports') && init.method !== 'POST')
        return Promise.resolve(
          reply(200, {
            exports: [{ exportId: job.exportId, label: '合成匯出' }]
          })
        );
      if (
        init.method === 'POST' ||
        path.endsWith(`/exports/${job.exportId}/download`)
      ) {
        sent.push({
          path,
          key: init.body
            ? JSON.parse(init.body as string).idempotencyKey
            : undefined,
          token: (init.headers as Record<string, string>)['x-reauth-id-token']
        });
        if (denied)
          return Promise.resolve(
            reply(403, {
              error: {
                code: 'AUTHORIZATION_DENIED',
                message: '您沒有執行這項操作的權限。'
              }
            })
          );
        if (!verified && slowRefusal)
          return new Promise((resolve) => {
            answer = () => resolve(refused());
          });
        if (!verified) return Promise.resolve(refused());
        return Promise.resolve(
          reply(200, path.endsWith('/exports') ? job : { legalHold: true })
        );
      }
      return Promise.resolve(reply(404, {}));
    });
    const prompt = vi.fn(
      async ({ verify }: { verify: (code: string) => Promise<void> }) => {
        await verify('123456');
      }
    );
    const stepUp = createStaffStepUp({
      fetchImpl: fetchImpl as never,
      storage: storage() as never,
      prompt: prompt as never
    });
    const attach = vi.fn(() => ({ stepUp, dispose() {} }));
    let release = () => {};
    const loadStepUp = vi.fn(async () => {
      const load = loads.shift() ?? 'fail';
      if (load === 'fail') return undefined;
      if (load === 'reject') throw new TypeError('Importing a module failed.');
      if (load === 'wait')
        await new Promise<void>((resolve) => (release = resolve));
      return { attachStaffStepUp: attach };
    });
    const content = new FakeNode();
    const parts: Record<string, FakeNode> = {
      '#business-availability': new FakeNode(),
      '#business-content': content,
      '#business-heading': new FakeNode()
    };
    const root = Object.assign(new FakeNode(), {
      querySelector: (selector: string) => parts[selector]
    });
    const target = Object.assign(new EventTarget(), {
      document: { querySelector: () => null },
      location: { href: 'https://clinic.test/staff' },
      history: { replaceState() {} }
    });
    // Google 重新登入：立刻回一個合成 token。
    const finishReauth = (event: any, result: object) => {
      const done = Object.assign(new Event('beauessence:reauth-result'), {
        detail: { requestId: event.detail.requestId, ...result }
      });
      queueMicrotask(() => target.dispatchEvent(done));
    };
    const reauth = vi.fn((event: any) =>
      finishReauth(event, { idToken: 'token' })
    );
    target.addEventListener('beauessence:reauth-request', reauth);
    const dispose = initializeBusinessView({
      root,
      target,
      fetchImpl,
      storage: storage(),
      loadStepUp
    } as any);
    const nodes = () => content.all() as any[];
    const buttons = (label: string) =>
      nodes().filter(
        (node) => node.tag === 'button' && node.textContent === label
      );
    const button = (label: string) => buttons(label)[0]!;
    const submit = (label: string) => {
      const form = button(label).parent!;
      for (const listener of form.listeners.submit ?? [])
        listener({ preventDefault() {} });
    };
    const field = (name: string) => nodes().find((node) => node.name === name)!;
    const status = () =>
      nodes().find((node) => node.className === 'form-status')!.textContent;
    return {
      sent,
      prompt,
      attach,
      loadStepUp,
      button,
      buttons,
      submit,
      field,
      status,
      reauth,
      finishReauth,
      text: () => content.textContent,
      release: () => release(),
      answer: () => answer(),
      pick: (label: string) =>
        nodes()
          .find((node) => node.tag === 'strong' && node.textContent === label)!
          .parent.all()
          .find((node: any) => node.textContent === '選這位' && node.click)
          .click(),
      dispose,
      allow: () => {
        verified = true;
      }
    };
  }

  const NOT_LOADED = '驗證碼視窗載不到，這次沒有完成。請重新整理頁面再試一次。';

  const createExport = (view: ReturnType<typeof mount>) => {
    view.field('from').value = '2026-09-01';
    view.field('to').value = '2026-09-30';
    view.submit('重新登入並建立匯出');
  };

  it('匯出收到要驗證碼：再載一次、問完用同一把鍵重送', async () => {
    const view = mount();
    await settle();
    createExport(view);
    await settle();
    expect(view.loadStepUp).toHaveBeenCalledTimes(2);
    expect(view.attach).toHaveBeenCalledTimes(1);
    expect(view.prompt).toHaveBeenCalledTimes(1);
    expect(view.sent).toHaveLength(2);
    expect(view.sent[1]!.key).toBe(view.sent[0]!.key);
    expect(view.status()).toContain('匯出檔已建立');
  });

  it('下載 CSV 收到要驗證碼：再載一次、問完重下載', async () => {
    const view = mount();
    await settle();
    view.button('開啟').click();
    await settle();
    view.button('下載 CSV').click();
    await settle();
    expect(view.prompt).toHaveBeenCalledTimes(1);
    expect(view.sent).toHaveLength(2);
    expect(view.status()).toBe('CSV 已下載。');
  });

  it('法律保全收到要驗證碼：再載一次、問完用同一把鍵重送', async () => {
    const view = mount();
    await settle();
    view.field('patientSearch').value = '王小明';
    view.submit('找患者');
    await settle();
    view.button('選這位').click();
    view.field('hold').value = 'true';
    view.submit('重新登入並更新法律保全');
    await settle();
    expect(view.prompt).toHaveBeenCalledTimes(1);
    expect(view.sent).toHaveLength(2);
    expect(view.sent[1]!.key).toBe(view.sent[0]!.key);
    expect(view.status()).toContain('法律保全已設定');
  });

  // 驗證碼模組沒載入＝舊模式（或查不到）：設定與解除都要先重新登入（STAFF-STEP-UP-2026-12-17）。
  it.each(['true', 'false'])(
    '舊模式更新法律保全（%s）：先重新登入再送出，沒重新登入就不送',
    async (hold) => {
      const view = mount();
      view.allow();
      await settle();
      view.field('patientSearch').value = '王小明';
      view.submit('找患者');
      await settle();
      view.button('選這位').click();
      view.field('hold').value = hold;
      view.reauth.mockImplementationOnce((event: any) =>
        view.finishReauth(event, { error: '重新登入已取消' })
      );
      view.submit('重新登入並更新法律保全');
      expect(view.reauth).toHaveBeenCalledTimes(1);
      await settle();
      expect(view.sent).toHaveLength(0);
      expect(view.status()).toContain('重新登入已取消');
      view.submit('重新登入並更新法律保全');
      await settle();
      expect(view.reauth).toHaveBeenCalledTimes(2);
      expect(view.sent).toHaveLength(1);
      expect(view.sent[0]!.token).toBe('token');
      expect(view.prompt).not.toHaveBeenCalled();
    }
  );

  it('舊模式更新法律保全被回 403：說明重新登入沒通過，不只說沒有權限', async () => {
    const view = mount({ denied: true });
    await settle();
    view.field('patientSearch').value = '王小明';
    view.submit('找患者');
    await settle();
    view.button('選這位').click();
    view.submit('重新登入並更新法律保全');
    await settle();
    expect(view.status()).toBe('重新登入沒有通過，或沒有權限。請再試一次。');
  });

  it('第二次還是載不到：說明原因、按鈕可再按，下次再載', async () => {
    const view = mount({ loads: ['fail', 'fail', 'ok'] });
    await settle();
    createExport(view);
    await settle();
    expect(view.status()).toBe(NOT_LOADED);
    expect(view.button('重新登入並建立匯出').disabled).toBe(false);
    expect(view.sent).toHaveLength(1);
    createExport(view);
    await settle();
    expect(view.attach).toHaveBeenCalledTimes(1);
    expect(view.sent.at(-1)!.key).toBe(view.sent[0]!.key);
    expect(view.status()).toContain('匯出檔已建立');
  });

  it('模組檔一直抓不到：請使用者重新整理，按鈕可再按', async () => {
    const view = mount({ loads: ['reject', 'reject', 'reject'] });
    await settle();
    for (const presses of [1, 2]) {
      createExport(view);
      await settle();
      expect(view.sent).toHaveLength(presses);
      expect(view.status()).toBe(NOT_LOADED);
      expect(view.button('重新登入並建立匯出').disabled).toBe(false);
    }
    expect(view.prompt).not.toHaveBeenCalled();
  });

  const holdFirstPatient = async (view: ReturnType<typeof mount>) => {
    await settle();
    view.field('patientSearch').value = '合成';
    view.submit('找患者');
    await settle();
    view.pick('王小明');
    view.field('hold').value = 'true';
    view.submit('重新登入並更新法律保全');
    await settle();
    expect(view.sent).toHaveLength(1);
  };
  const CHANGED = '對象已變更，沒有送出，請重新選擇並確認。';

  it('等模組載入時換了人：不問驗證碼，也不送出原本那一位', async () => {
    const view = mount({ loads: ['fail', 'wait'] });
    await holdFirstPatient(view);
    view.pick('李小華');
    view.release();
    await settle();
    expect(view.prompt).not.toHaveBeenCalled();
    expect(view.sent).toHaveLength(1);
    expect(view.status()).toBe(CHANGED);
  });

  it('模組已載入、第一次還沒回應時換了人：不送出原本那一位', async () => {
    const view = mount({ loads: ['ok'], slowRefusal: true });
    await holdFirstPatient(view);
    view.pick('李小華');
    view.answer();
    await settle();
    expect(view.sent).toHaveLength(1);
    expect(view.status()).toBe(CHANGED);
  });

  // 每張表單的每個欄位：等待的期間改了，就不再送出按下時的那一份。
  const EDITED = '欄位內容已變更，沒有送出，請核對後再按一次。';
  type View = ReturnType<typeof mount>;
  // 同名的欄位不只一個：從送出鈕找它那張表單裡的。
  const fieldOf = (view: View, label: string, name: string) =>
    view
      .button(label)
      .parent.all()
      .find((node: any) => node.name === name);
  const press = async (
    view: View,
    label: string,
    values: Record<string, string> = {}
  ) => {
    for (const [name, value] of Object.entries(values))
      fieldOf(view, label, name).value = value;
    view.submit(label);
    await settle();
    expect(view.sent).toHaveLength(1);
  };
  const DELETE = '重新登入並永久刪除';
  const pressDelete = async (view: View) => {
    await settle();
    view.field('patientSearch').value = '合成';
    view.submit('找患者');
    await settle();
    view.pick('王小明');
    fieldOf(view, DELETE, 'confirmed').checked = true;
    await press(view, DELETE, { reasonCode: 'retention_expired' });
  };
  const pressExport = async (view: View) => {
    await settle();
    createExport(view);
    await settle();
    expect(view.sent).toHaveLength(1);
  };
  const IDENTITY = '確認為同一人並復原';
  const pressIdentity = async (view: View) => {
    await settle();
    view.buttons('找封存的資料')[0]!.click();
    await settle();
    view.buttons('選這一筆')[0]!.click();
    await press(view, IDENTITY, { reasonCode: 'patient_request' });
  };
  const pressCase =
    (label: string, values: Record<string, string>) => async (view: View) => {
      await settle();
      view.buttons('查看這一案')[0]!.click();
      await settle();
      await press(view, label, values);
    };
  const RECEIPT = '重新登入並記錄確認';
  const pressReceipt = pressCase(RECEIPT, {
    receiptKind: 'access_revocation',
    evidenceRef: 'SYN-001'
  });
  const CANCEL = '重新登入並取消通知';
  const LAUNCH = '重新登入並確認正式上線日';
  const pressLaunch = async (view: View) => {
    await settle();
    await press(view, LAUNCH, {
      launchDate: '2026-12-01',
      evidenceRef: 'SYN-001'
    });
  };
  const CORRECTION = '重新登入並更正';
  const pressCorrection = async (view: View) => {
    await settle();
    await press(view, CORRECTION, {
      launchDate: '2026-12-02',
      reasonCode: 'wrong_date'
    });
  };
  const PAYMENT = '重新登入並確認尾款';
  const NOTICE = '重新登入並開啟終止通知';
  const type = (label: string, name: string, value: string) => (view: View) =>
    (fieldOf(view, label, name).value = value);
  const EDITS: [
    string,
    (view: View) => Promise<void>,
    (view: View) => unknown,
    string,
    boolean?
  ][] = [
    [
      '法律保全：設定改成解除',
      holdFirstPatient,
      (view) => (view.field('hold').value = 'false'),
      EDITED
    ],
    [
      '法律保全：原因',
      holdFirstPatient,
      (view) => (view.field('reasonCode').value = 'other_reason'),
      EDITED
    ],
    [
      '永久刪除：原因',
      pressDelete,
      type(DELETE, 'reasonCode', 'other_reason'),
      EDITED
    ],
    [
      '永久刪除：取消勾選',
      pressDelete,
      (view) => (fieldOf(view, DELETE, 'confirmed').checked = false),
      CHANGED
    ],
    [
      '建立匯出：起始日',
      pressExport,
      (view) => (view.field('from').value = '2026-08-01'),
      EDITED
    ],
    [
      '建立匯出：結束日',
      pressExport,
      (view) => (view.field('to').value = '2026-09-29'),
      EDITED
    ],
    [
      // 只有新紀錄不同：封存資料選回同一筆。
      '確認身分：換另一筆新紀錄',
      pressIdentity,
      async (view) => {
        view.buttons('找封存的資料')[1]!.click();
        await settle();
        view.buttons('選這一筆')[0]!.click();
      },
      CHANGED
    ],
    [
      '確認身分：換另一筆封存資料',
      pressIdentity,
      (view) => view.buttons('選這一筆')[1]!.click(),
      CHANGED
    ],
    [
      '確認身分：原因',
      pressIdentity,
      type(IDENTITY, 'reasonCode', 'other_reason'),
      EDITED
    ],
    [
      '合作終止：單據編號',
      pressReceipt,
      type(RECEIPT, 'evidenceRef', 'SYN-002'),
      EDITED
    ],
    [
      '合作終止：確認項目',
      pressReceipt,
      type(RECEIPT, 'receiptKind', 'backup_disposition'),
      EDITED
    ],
    [
      '合作終止：換看另一案',
      pressReceipt,
      async (view) => {
        view.buttons('查看這一案')[1]!.click();
        await settle();
      },
      CHANGED
    ],
    [
      '合作終止：返還的匯出',
      pressCase(RECEIPT, {
        receiptKind: 'data_return',
        recentExport: 'export_1'
      }),
      type(RECEIPT, 'recentExport', 'export_2'),
      CHANGED
    ],
    [
      '取消通知：原因',
      pressCase(CANCEL, { reasonCode: 'other' }),
      type(CANCEL, 'reasonCode', 'opened_by_mistake'),
      EDITED
    ],
    [
      '開啟終止通知：通知日',
      async (view) => {
        await settle();
        await press(view, NOTICE);
      },
      type(NOTICE, 'noticeDate', '2026-09-01'),
      EDITED
    ],
    [
      '確認上線日：日期',
      pressLaunch,
      type(LAUNCH, 'launchDate', '2026-12-02'),
      EDITED
    ],
    [
      '確認上線日：單據編號',
      pressLaunch,
      type(LAUNCH, 'evidenceRef', 'SYN-002'),
      EDITED
    ],
    [
      '確認尾款：單據編號',
      async (view) => {
        await settle();
        await press(view, PAYMENT, { evidenceRef: 'SYN-001' });
      },
      type(PAYMENT, 'evidenceRef', 'SYN-002'),
      EDITED
    ],
    [
      '更正上線日：日期',
      pressCorrection,
      type(CORRECTION, 'launchDate', '2026-12-03'),
      EDITED,
      true
    ],
    [
      '更正上線日：原因',
      pressCorrection,
      type(CORRECTION, 'reasonCode', 'other'),
      EDITED,
      true
    ]
  ];
  it.each(EDITS)(
    '%s，等模組載入時改了：不問驗證碼，也不再送',
    async (_name, start, edit, said, launched) => {
      const view = mount({
        loads: ['fail', 'wait'],
        terminations: 2,
        launched
      });
      await start(view);
      await edit(view);
      view.release();
      await settle();
      expect(view.prompt).not.toHaveBeenCalled();
      expect(view.sent).toHaveLength(1);
      expect(view.status()).toBe(said);
    }
  );
  it.each(EDITS)(
    '%s，模組已載入、第一次還沒回應時改了：不再送',
    async (_name, start, edit, said, launched) => {
      const view = mount({
        loads: ['ok'],
        slowRefusal: true,
        terminations: 2,
        launched
      });
      await start(view);
      await edit(view);
      view.answer();
      await settle();
      expect(view.sent).toHaveLength(1);
      expect(view.status()).toBe(said);
    }
  );

  it('開頁那次還沒載完就按：等同一次，只掛一份', async () => {
    const view = mount({ loads: ['wait'] });
    await settle();
    createExport(view);
    await settle();
    view.release();
    await settle();
    expect(view.loadStepUp).toHaveBeenCalledTimes(1);
    expect(view.attach).toHaveBeenCalledTimes(1);
    expect(view.sent).toHaveLength(2);
  });

  it('再載一次卻卡住：30 秒後當成沒載到，按鈕可再按；晚到的模組不掛', async () => {
    const view = mount({ loads: ['fail', 'wait', 'ok'] });
    await settle();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    createExport(view);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(view.button('重新登入並建立匯出').disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    await settle();
    expect(view.status()).toBe(NOT_LOADED);
    expect(view.button('重新登入並建立匯出').disabled).toBe(false);
    view.release();
    await settle();
    expect(view.attach).not.toHaveBeenCalled();
    createExport(view);
    await settle();
    expect(view.attach).toHaveBeenCalledTimes(1);
    expect(view.sent.at(-1)!.key).toBe(view.sent[0]!.key);
  });

  it('載入途中離開頁面：不掛模組、不問、不重送', async () => {
    const view = mount({ loads: ['fail', 'wait'] });
    await settle();
    createExport(view);
    await settle();
    view.dispose();
    view.release();
    await settle();
    expect(view.attach).not.toHaveBeenCalled();
    expect(view.prompt).not.toHaveBeenCalled();
    expect(view.sent).toHaveLength(1);
  });

  it('舊模式：不重載，Google 重新登入仍在按下當下就送出', async () => {
    const view = mount();
    await settle();
    view.allow();
    createExport(view);
    // 還沒有任何 await：瀏覽器仍認得這是使用者按出來的。
    expect(view.reauth).toHaveBeenCalledTimes(1);
    await settle();
    expect(view.sent).toHaveLength(1);
    expect(view.loadStepUp).toHaveBeenCalledTimes(1);
    expect(view.prompt).not.toHaveBeenCalled();
  });

  it('終止個案剛好 20 筆只說最多列出幾筆', async () => {
    const view = mount({ terminations: 20 });
    await settle();
    expect(view.text()).toContain('最多列出最近 20 筆。');
    expect(view.text()).not.toContain('只顯示最近');
  });
});
