import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  HOLD_MS,
  HOLD_TEXT,
  holdSession
} from '../public/modules/session-hold.js';
import {
  releaseStickyKey,
  stickyKey
} from '../public/modules/booking-send-keys.js';

// 說明卡只用到建立節點、掛事件與幾個屬性；登入元件、伺服器與工作臺都由外面給。
class Fake extends EventTarget {
  [key: string]: unknown;
  children: Fake[] = [];
  textContent = '';
  className = '';
  hidden = false;
  disabled = false;
  focus = vi.fn();
  constructor(readonly tag = '') {
    super();
  }
  append(...nodes: Fake[]) {
    this.children.push(...nodes);
  }
  prepend(...nodes: Fake[]) {
    this.children.unshift(...nodes);
  }
  setAttribute() {}
  closest() {
    return null;
  }
  remove() {
    this.removed = true;
  }
}

const START = Date.UTC(2026, 11, 28, 2, 0, 0);
const failure = (code: string, more = {}) =>
  Object.assign(new Error(code), { code, ...more });

function hold(
  options: {
    check?: Array<() => Promise<unknown>>;
    signIn?: Array<() => Promise<unknown>>;
    putBack?: Array<() => Promise<void>>;
    loadClient?: () => Promise<unknown>;
    kept?: boolean;
  } = {}
) {
  const next =
    (list: Array<() => Promise<unknown>> = []) =>
    () =>
      (list.length > 1
        ? list.shift()!
        : (list[0] ?? (() => Promise.resolve())))();
  const check = next(options.check);
  let gone = () => {};
  const unwatch = vi.fn();
  const client = {
    watchCalendarPilotSignOut: vi.fn(
      async (_id: string, onGone: () => void) => {
        gone = onGone;
        await check();
        return unwatch;
      }
    ),
    resumeCalendarPilotSignIn: vi.fn(next(options.signIn)),
    signOutCalendarPilotFirebase: vi.fn(() => Promise.resolve())
  };
  const putBack = vi.fn(
    next(options.putBack) as (
      open: () => boolean,
      uncover: () => void
    ) => Promise<void>
  );
  const forget = vi.fn();
  holdSession({
    id: 'synthetic_actor',
    role: 'manager',
    at: START,
    ran: performance.now(),
    kept: options.kept ?? true,
    loadClient: options.loadClient ?? (() => Promise.resolve(client)),
    putBack,
    forget
  });
  const all = (node: Fake): Fake[] => [node, ...node.children.flatMap(all)];
  const nodes = all(document.body as unknown as Fake);
  const button = (text: string) =>
    nodes.find((node) => node.tag === 'button' && node.textContent === text)!;
  const card = nodes.find((node) => node.id === 'session-hold')!;
  return {
    client,
    putBack,
    forget,
    unwatch,
    card,
    gone: () => gone(),
    heading: nodes.find((node) => node.tag === 'h1')!,
    status: nodes.filter((node) => node.tag === 'p')[1]!,
    signIn: nodes.find((node) => node.className === 'button button-primary')!,
    leave: nodes.find((node) => node.className === 'button button-tertiary')!,
    words: () => nodes.map((node) => node.textContent).join('\n'),
    retry: button(HOLD_TEXT.retry),
    press: (target: Fake) => target.dispatchEvent(new Event('click'))
  };
}
const settle = () => vi.advanceTimersByTimeAsync(0);

describe('同一個人 10 分鐘內接著填', () => {
  let values: Record<string, string>;
  let reload: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.useFakeTimers({ now: START });
    values = {};
    reload = vi.fn();
    vi.stubGlobal('location', { reload });
    vi.stubGlobal(
      'window',
      Object.assign(new EventTarget(), {
        setTimeout: (run: () => void, ms: number) => setTimeout(run, ms),
        clearTimeout: (id: number) => clearTimeout(id)
      })
    );
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => values[key] ?? null,
      setItem: (key: string, value: string) => {
        values[key] = value;
      },
      removeItem: (key: string) => {
        delete values[key];
      }
    });
    vi.stubGlobal(
      'document',
      Object.assign(new EventTarget(), {
        createElement: (tag: string) => new Fake(tag),
        body: new Fake('body')
      })
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  const cleared = (run: ReturnType<typeof hold>, ask = true) => {
    expect(run.forget).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
    // 不含個資的旗標：下一次開機先停在登入畫面。
    expect(values).toEqual(ask ? { calPilotAsk: '1' } : {});
  };
  const stays = (run: ReturnType<typeof hold>) => {
    expect(run.forget).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(run.card.removed).toBeUndefined();
  };

  it('先確認沒有被停用或登出，登入鈕才可以按；接回後收起說明卡，不清掉、不重載', async () => {
    const run = hold();
    expect(run.heading.focus).toHaveBeenCalledOnce();
    expect(run.signIn.disabled).toBe(true);
    expect(run.status.textContent).toBe(HOLD_TEXT.checking);
    await settle();
    expect(run.signIn.disabled).toBe(false);
    run.press(run.signIn);
    // 視窗要在這一下點擊裡就開。
    expect(run.client.resumeCalendarPilotSignIn).toHaveBeenCalledWith({
      actorId: 'synthetic_actor',
      role: 'manager',
      open: expect.any(Function) as () => boolean
    });
    expect(run.status.textContent).toBe(HOLD_TEXT.checking);
    await settle();
    expect(run.putBack).toHaveBeenCalledOnce();
    expect(run.forget).not.toHaveBeenCalled();
    expect(run.unwatch).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    run.gone();
    expect(reload).not.toHaveBeenCalled();
    expect(values).toEqual({});
  });

  it.each([
    ['選到別的帳號', 'auth/user-mismatch'],
    ['伺服器說不是同一個人或角色變了', 'SESSION_CHANGED']
  ])('%s：清掉，連這台電腦上的 Google 登入一起清', async (_name, code) => {
    const run = hold({ signIn: [() => Promise.reject(failure(code))] });
    await settle();
    run.press(run.signIn);
    await settle();
    expect(run.client.signOutCalendarPilotFirebase).toHaveBeenCalledOnce();
    expect(run.putBack).not.toHaveBeenCalled();
    cleared(run);
  });

  it('讀完資料再核對時不是同一個人：清掉', async () => {
    const run = hold({
      putBack: [() => Promise.reject(failure('SESSION_CHANGED'))]
    });
    await settle();
    run.press(run.signIn);
    await settle();
    cleared(run);
  });

  it('9 分 59 秒還可以接，滿 10 分鐘就清掉', async () => {
    const run = hold();
    await vi.advanceTimersByTimeAsync(HOLD_MS - 1_000);
    stays(run);
    run.press(run.signIn);
    await settle();
    expect(run.putBack).toHaveBeenCalledOnce();

    const late = hold();
    await vi.advanceTimersByTimeAsync(0);
    expect(late.forget).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    cleared(late);
  });

  it.each([
    ['往回走', -1],
    ['過了 10 分鐘（電腦睡過去，計時器沒有跑）', HOLD_MS]
  ])('時鐘%s：回到這一頁或按登入鈕時清掉', async (_name, moved) => {
    for (const wake of [
      () => document.dispatchEvent(new Event('visibilitychange')),
      () => window.dispatchEvent(new Event('focus')),
      (run: ReturnType<typeof hold>) => run.press(run.signIn)
    ]) {
      vi.setSystemTime(START);
      values = {};
      reload.mockClear();
      const run = hold();
      await settle();
      vi.setSystemTime(START + moved);
      wake(run);
      expect(run.client.resumeCalendarPilotSignIn).not.toHaveBeenCalled();
      cleared(run);
    }
  });

  it('時鐘先走了 5 分鐘再倒退 1 分鐘，也算逾時', async () => {
    const run = hold();
    await settle();
    vi.setSystemTime(START + 5 * 60_000);
    window.dispatchEvent(new Event('focus'));
    stays(run);
    vi.setSystemTime(START + 4 * 60_000);
    window.dispatchEvent(new Event('focus'));
    cleared(run);
  });

  it('時鐘在中間往回調，沒有人碰這一頁：照樣滿 10 分鐘就清掉', async () => {
    const run = hold();
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    vi.setSystemTime(START + 60_000);
    await vi.advanceTimersByTimeAsync(4 * 60_000 - 1);
    stays(run);
    await vi.advanceTimersByTimeAsync(1);
    cleared(run);
  });

  it('接回來之後，過期時還沒有結果的那一筆從現在起再等 5 分鐘：再按一次還是同一筆', async () => {
    const send = () => {
      const body = { idempotencyKey: `key_${Date.now()}`, note: '合成' };
      const url = '/v1/bookings/synthetic_hold/notes';
      return {
        body,
        held: stickyKey({ method: 'POST', url, body }, undefined)
      };
    };
    const first = send();
    const run = hold();
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    run.press(run.signIn);
    await settle();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    const again = send();
    expect(again.body.idempotencyKey).toBe(`key_${START}`);
    releaseStickyKey(again.held ?? first.held);
  });

  it('過期時在不保留內容的那一頁：說明卡不說可以接著填', async () => {
    const run = hold({ kept: false });
    await settle();
    expect(run.words()).not.toContain('接著填');
    expect(run.words()).toContain('這一頁剛才填的不會保留');
    expect(run.signIn.textContent).toBe('重新登入');
    run.press(run.signIn);
    await settle();
    expect(run.putBack).toHaveBeenCalledOnce();
    expect(hold().words()).toContain('接著填剛才的內容');
  });

  it.each([
    ['登入回來時', 'signIn'],
    ['讀完資料時', 'putBack']
  ] as const)('%s已經超過 10 分鐘：不放回去', async (_name, step) => {
    const shown = vi.fn();
    const slow = () => {
      vi.setSystemTime(START + HOLD_MS);
      return Promise.resolve();
    };
    const run = hold({ [step]: [slow] });
    if (step === 'putBack')
      run.putBack.mockImplementation(async (open: () => boolean) => {
        await slow();
        if (open()) shown();
      });
    await settle();
    run.press(run.signIn);
    await settle();
    expect(shown).not.toHaveBeenCalled();
    if (step === 'signIn') expect(run.putBack).not.toHaveBeenCalled();
    cleared(run);
  });

  it.each(['auth/user-disabled', 'auth/user-token-expired', 'auth/anything'])(
    '換新憑證時得到 %s：清掉，登入鈕從頭到尾不能按',
    async (code) => {
      const run = hold({ check: [() => Promise.reject(failure(code))] });
      await settle();
      expect(run.signIn.disabled).toBe(true);
      cleared(run);
    }
  );

  it('別的分頁登出或換了帳號：當場清掉', async () => {
    const run = hold();
    await settle();
    run.gone();
    cleared(run);
  });

  it.each([
    ['auth/network-request-failed', HOLD_TEXT.offline],
    ['auth/internal-error', HOLD_TEXT.busy]
  ])('確認時連不上（%s）：留在卡片，可以再試', async (code, text) => {
    const run = hold({
      check: [() => Promise.reject(failure(code)), () => Promise.resolve()]
    });
    await settle();
    stays(run);
    expect(run.signIn.disabled).toBe(true);
    expect(run.status.textContent).toBe(text);
    expect(run.retry.hidden).toBe(false);
    run.press(run.signIn);
    expect(run.client.resumeCalendarPilotSignIn).not.toHaveBeenCalled();
    run.press(run.retry);
    await settle();
    expect(run.signIn.disabled).toBe(false);
    expect(run.retry.hidden).toBe(true);
  });

  it.each([
    ['被瀏覽器擋住', 'auth/popup-blocked'],
    ['環境不支援', 'auth/operation-not-supported-in-this-environment'],
    ['登入元件載不到', 'auth/internal-error']
  ])('登入視窗%s：清掉', async (_name, code) => {
    const run = hold({ signIn: [() => Promise.reject(failure(code))] });
    await settle();
    run.press(run.signIn);
    await settle();
    cleared(run);
  });

  it('登入程式下載不到：清掉', async () => {
    const run = hold({
      loadClient: () => Promise.reject(new TypeError('Failed to fetch'))
    });
    await settle();
    cleared(run);
  });

  it.each([
    [
      '自己關掉視窗',
      failure('auth/popup-closed-by-user'),
      HOLD_TEXT.unfinished
    ],
    ['取消驗證碼', failure('auth/user-cancelled'), HOLD_TEXT.unfinished],
    [
      '驗證碼錯三次',
      failure('auth/invalid-verification-code', { userMessage: '輸錯三次。' }),
      '輸錯三次。'
    ],
    ['斷線', failure('NETWORK_ERROR'), HOLD_TEXT.offline],
    ['伺服器 503', failure('REQUEST_FAILED', { status: 503 }), HOLD_TEXT.busy],
    [
      '預約頁暫停中',
      Object.assign(failure('SERVICE_UNAVAILABLE', { status: 503 }), {
        paused: true,
        message: '預約頁暫停中，現在不能登入。'
      }),
      '預約頁暫停中，現在不能登入。'
    ],
    ['伺服器 429', failure('RATE_LIMITED', { status: 429 }), HOLD_TEXT.busy]
  ])('%s：留在卡片，期限內可以再按', async (_name, error, text) => {
    const run = hold({
      signIn: [() => Promise.reject(error), () => Promise.resolve()]
    });
    await settle();
    run.press(run.signIn);
    await settle();
    stays(run);
    expect(run.status.textContent).toBe(text);
    expect(run.signIn.disabled).toBe(false);
    run.press(run.signIn);
    await settle();
    expect(run.putBack).toHaveBeenCalledOnce();
  });

  it.each([401, 403])('伺服器回 %s：清掉', async (status) => {
    const run = hold({
      signIn: [() => Promise.reject(failure('REFUSED', { status }))]
    });
    await settle();
    run.press(run.signIn);
    await settle();
    cleared(run);
  });

  it('登入成功但讀不到資料：不放回，再按一次只重讀、不再開視窗；逾時照樣清掉', async () => {
    const down = () =>
      Promise.reject(failure('SERVICE_UNAVAILABLE', { retryable: true }));
    const run = hold({ putBack: [down] });
    await settle();
    run.press(run.signIn);
    await settle();
    stays(run);
    expect(run.status.textContent).toBe(HOLD_TEXT.busy);
    run.press(run.signIn);
    await settle();
    expect(run.putBack).toHaveBeenCalledTimes(2);
    expect(run.client.resumeCalendarPilotSignIn).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    cleared(run);
  });

  it('按「不接著填」：清掉，照現在的登入流程', async () => {
    const run = hold();
    await settle();
    run.press(run.leave);
    cleared(run, false);
  });

  it('離開這一頁當場清空；整頁被瀏覽器放回來時重新載入', async () => {
    const run = hold();
    await settle();
    window.dispatchEvent(new Event('pagehide'));
    expect(run.forget).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
    const shown = (persisted: boolean) =>
      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }));
    shown(false);
    expect(reload).not.toHaveBeenCalled();
    shown(true);
    cleared(run);
  });

  it('工作臺的快捷鍵與 Esc 不會動到收起來的內容，驗證碼框裡的照常', async () => {
    const run = hold();
    const heard = vi.fn();
    window.addEventListener('keydown', heard);
    const key = (inside: boolean) => {
      const event = new Event('keydown', { cancelable: true });
      Object.defineProperty(event, 'target', {
        value: { closest: () => (inside ? {} : null) }
      });
      window.dispatchEvent(event);
      return event;
    };
    // 預設動作（Tab、Enter）沒有被擋。
    expect(key(false).defaultPrevented).toBe(false);
    expect(heard).not.toHaveBeenCalled();
    key(true);
    expect(heard).toHaveBeenCalledOnce();
    await settle();
    run.press(run.signIn);
    await settle();
    key(false);
    expect(heard).toHaveBeenCalledTimes(2);
  });
});
