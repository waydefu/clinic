import { describe, expect, it, vi } from 'vitest';

import {
  REAUTH_PENDING,
  REAUTH_REFUSED,
  requestFreshIdToken
} from '../public/modules/business-view.js';
import { prepareDeletion } from '../public/modules/deletion-identity.js';

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** 工作臺視窗的替身：記下誰要求重新登入，並照指定的結果回答。 */
function bench(answer: Record<string, unknown> = { idToken: 'token' }) {
  const target = new EventTarget();
  const events: string[] = [];
  target.addEventListener('beauessence:reauth-request', (event) => {
    events.push('request');
    const { requestId } = (event as CustomEvent<{ requestId: string }>).detail;
    queueMicrotask(() =>
      target.dispatchEvent(
        new CustomEvent('beauessence:reauth-result', {
          detail: { requestId, ...answer }
        })
      )
    );
  });
  target.addEventListener('beauessence:reauth-discard', () =>
    events.push('discard')
  );
  // 打包後才有登入程式；這裡只要「準備好了」。
  const shared = { REAUTH_PENDING, REAUTH_REFUSED, requestFreshIdToken };
  const prepare = vi.fn(() => Promise.resolve(shared));
  return {
    events,
    prepare,
    say: vi.fn(),
    deletion: (readStatus: () => Promise<unknown>) =>
      prepareDeletion(readStatus, { target, prepare })
  };
}

const denied = () =>
  Object.assign(new Error('您沒有執行這項操作的權限。'), {
    code: 'AUTHORIZATION_DENIED'
  });

describe('prepareDeletion (STAFF-STEP-UP-2026-12-17)', () => {
  it('舊模式：按確認前不開視窗，按下的同一口氣就要求開，再帶憑證送出', async () => {
    const { deletion, events, prepare, say } = bench();
    const prove = deletion(() => Promise.resolve({ mode: 'firebase' }));
    await settle();
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
    const remove = vi.fn(() => Promise.resolve('deleted'));

    const done = prove(remove, say);

    // 同步：瀏覽器只在按下的當下准許開視窗。
    expect(events).toEqual(['request']);
    expect(say).toHaveBeenLastCalledWith(REAUTH_PENDING);
    expect(remove).not.toHaveBeenCalled();
    await expect(done).resolves.toBe('deleted');
    expect(remove).toHaveBeenCalledExactlyOnceWith('token');
    expect(say).toHaveBeenLastCalledWith();
  });

  it('舊模式：還沒查到就按了確認，等查到再要求，不會先送出', async () => {
    const { deletion, events, say } = bench();
    let answer = (_status: unknown) => {};
    const prove = deletion(() => new Promise((resolve) => (answer = resolve)));
    const remove = vi.fn(() => Promise.resolve('deleted'));
    const done = prove(remove, say);
    await settle();
    expect(events).toEqual([]);
    expect(remove).not.toHaveBeenCalled();
    answer({ mode: 'firebase' });
    await expect(done).resolves.toBe('deleted');
    expect(events).toEqual(['request']);
  });

  it('舊模式：登入畫面準備不好就不送出', async () => {
    const { deletion, events, prepare, say } = bench();
    prepare.mockRejectedValueOnce(new Error('現在開不了重新登入的畫面'));
    const prove = deletion(() => Promise.resolve({ mode: 'firebase' }));
    await settle();
    const remove = vi.fn();
    await expect(prove(remove, say)).rejects.toThrow(
      '現在開不了重新登入的畫面'
    );
    expect(remove).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it('舊模式：取消重新登入就不送出', async () => {
    const { deletion, say } = bench({ error: '重新登入已取消' });
    const prove = deletion(() => Promise.resolve({ mode: 'firebase' }));
    const remove = vi.fn();
    await expect(prove(remove, say)).rejects.toThrow('重新登入已取消');
    expect(remove).not.toHaveBeenCalled();
  });

  it('舊模式：伺服器回 403 就丟掉那份重新登入，並說明', async () => {
    const { deletion, events, say } = bench();
    const prove = deletion(() => Promise.resolve({ mode: 'firebase' }));
    await expect(prove(() => Promise.reject(denied()), say)).rejects.toThrow(
      REAUTH_REFUSED
    );
    expect(events).toEqual(['request', 'discard']);
  });

  it('舊模式：其他錯誤照原樣往外丟', async () => {
    const { deletion, events, say } = bench();
    const prove = deletion(() => Promise.resolve({ mode: 'firebase' }));
    const conflict = Object.assign(new Error('資料狀態已變更。'), {
      code: 'CONFLICT'
    });
    await expect(prove(() => Promise.reject(conflict), say)).rejects.toBe(
      conflict
    );
    expect(events).toEqual(['request']);
  });

  it('新模式：不重新登入，直接送出；要不要驗證碼由伺服器回答', async () => {
    const { deletion, events, prepare, say } = bench();
    const prove = deletion(() => Promise.resolve({ mode: 'server' }));
    const required = Object.assign(new Error('refused'), {
      code: 'STEP_UP_REQUIRED'
    });
    const remove = vi.fn(() => Promise.reject(required));
    await expect(prove(remove, say)).rejects.toBe(required);
    expect(remove).toHaveBeenCalledExactlyOnceWith();
    expect(events).toEqual([]);
    expect(prepare).not.toHaveBeenCalled();
  });

  it.each([
    ['讀取失敗', () => Promise.reject(new Error('Failed to fetch'))],
    ['舊版 API 沒有回模式', () => Promise.resolve({})],
    ['沒有內容', () => Promise.resolve(undefined)]
  ])('查不到模式（%s）：不送出，並說明', async (_label, readStatus) => {
    const { deletion, events, say } = bench();
    const prove = deletion(readStatus);
    await settle();
    const remove = vi.fn();
    await expect(prove(remove, say)).rejects.toThrow(
      '現在查不到要怎麼確認是你本人。請稍後再試一次。'
    );
    expect(remove).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });
});
