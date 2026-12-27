import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (event: Record<string, unknown>) => void;

class CssTransition {
  finish = vi.fn();
}

// 一個只收事件的假頁面：按下、放開、click 由測試自己送。
async function load() {
  vi.resetModules();
  const listeners = new Map<string, Listener[]>();
  const add = (type: string, run: Listener) =>
    listeners.set(type, [...(listeners.get(type) ?? []), run]);
  vi.stubGlobal('window', {
    addEventListener: add,
    setTimeout: (run: () => void, ms: number) => setTimeout(run, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id)
  });
  // 頁面上正在動的，每一個記著自己有沒有被走完。
  const animations: { finish: () => void }[] = [];
  vi.stubGlobal('document', {
    addEventListener: add,
    getAnimations: () => [...animations]
  });
  vi.stubGlobal('CSSTransition', CssTransition);
  const reported = vi.fn();
  vi.stubGlobal('reportError', reported);
  const press = await import('../public/modules/press.js');
  const fire = (type: string) => {
    for (const run of listeners.get(type) ?? [])
      run({ pointerId: 1, pointerType: 'mouse', target: {} });
  };
  return { ...press, fire, reported, animations };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('按著的時候不換畫面', () => {
  it('放開之後一件出錯，後面的照樣做，錯誤也報出來', async () => {
    const { afterPress, released, fire, reported } = await load();
    const wrong = new Error('合成的錯誤');
    const later = vi.fn();
    fire('pointerdown');
    afterPress(() => {
      throw wrong;
    });
    afterPress(later);
    const waited = vi.fn();
    void released().then(waited);
    expect(later).not.toHaveBeenCalled();
    fire('pointerup');
    await vi.runAllTimersAsync();
    expect(later).toHaveBeenCalledTimes(1);
    expect(waited).toHaveBeenCalledTimes(1);
    expect(reported.mock.calls).toEqual([[wrong]]);
    // 出過錯以後，下一次按著一樣會等、會放行。
    fire('pointerdown');
    afterPress(later);
    expect(later).toHaveBeenCalledTimes(1);
    fire('pointerup');
    await vi.runAllTimersAsync();
    expect(later).toHaveBeenCalledTimes(2);
  });

  it('whenFree：等到結果以後正按著，放開才交出去；失敗也一樣', async () => {
    const { whenFree, fire } = await load();
    let answer = (_: string) => {};
    let refuse = (_: Error) => {};
    const good = vi.fn();
    const bad = vi.fn();
    void whenFree(new Promise<string>((resolve) => (answer = resolve))).then(
      good
    );
    void whenFree(new Promise((_, reject) => (refuse = reject))).catch(bad);
    // 前面等過一次不算：結果回來的當下又按著，就再等。
    fire('pointerdown');
    fire('pointerup');
    await vi.runAllTimersAsync();
    fire('pointerdown');
    answer('好了');
    refuse(new Error('不行'));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(good).not.toHaveBeenCalled();
    expect(bad).not.toHaveBeenCalled();
    fire('pointerup');
    await vi.runAllTimersAsync();
    expect(good).toHaveBeenCalledWith('好了');
    expect(bad).toHaveBeenCalledTimes(1);
  });

  it('沒有按著就不等', async () => {
    const { whenFree } = await load();
    await expect(whenFree(Promise.resolve(1))).resolves.toBe(1);
  });

  it('樣式檔載到先不生效，放開才打開；沒有按著就馬上打開', async () => {
    const { styleWhenFree, fire } = await load();
    const sheet = () => {
      let loaded = () => {};
      const media = { mediaText: 'not all' };
      const link = {
        media: '',
        sheet: { media },
        addEventListener: (_type: string, run: () => void) => (loaded = run)
      };
      styleWhenFree(link);
      expect(link.media).toBe('not all');
      return { media, loaded: () => loaded() };
    };
    const first = sheet();
    first.loaded();
    expect(first.media.mediaText).toBe('all');
    const second = sheet();
    fire('pointerdown');
    second.loaded();
    expect(second.media.mediaText).toBe('not all');
    fire('pointerup');
    vi.runAllTimers();
    expect(second.media.mediaText).toBe('all');
  });

  it('打開樣式檔引起的過渡當場走完；本來就在動的、不是過渡的動畫不碰', async () => {
    const { styleWhenFree, animations } = await load();
    const before = new CssTransition();
    const caused = new CssTransition();
    const keyframes = { finish: vi.fn() };
    animations.push(before);
    let loaded = () => {};
    styleWhenFree({
      media: '',
      sheet: {
        media: {
          set mediaText(_: string) {
            animations.push(caused, keyframes);
          }
        }
      },
      addEventListener: (_type: string, run: () => void) => (loaded = run)
    });
    expect(caused.finish).not.toHaveBeenCalled();
    loaded();
    expect(caused.finish).toHaveBeenCalledTimes(1);
    expect(before.finish).not.toHaveBeenCalled();
    expect(keyframes.finish).not.toHaveBeenCalled();
  });
});
