import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (event: Record<string, unknown>) => void;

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
  const layout = vi.fn();
  vi.stubGlobal('document', {
    addEventListener: add,
    body: { getBoundingClientRect: () => layout() }
  });
  const reported = vi.fn();
  vi.stubGlobal('reportError', reported);
  const press = await import('../public/modules/press.js');
  const fire = (type: string) => {
    for (const run of listeners.get(type) ?? [])
      run({ pointerId: 1, pointerType: 'mouse', target: {} });
  };
  return { ...press, fire, reported, layout };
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

  const lateSheet = (styleWhenFree: (link: object) => void) => {
    let loaded = () => {};
    const rules = ['.a {}', '.b {}'];
    const media = { mediaText: 'not all' };
    const link = {
      media: '',
      sheet: {
        media,
        cssRules: rules,
        insertRule: (rule: string, at: number) => rules.splice(at, 0, rule),
        deleteRule: (at: number) => rules.splice(at, 1)
      },
      addEventListener: (_type: string, run: () => void) => (loaded = run)
    };
    styleWhenFree(link);
    expect(link.media).toBe('not all');
    return { media, rules, loaded: () => loaded() };
  };

  it('樣式檔載到先不生效，放開才打開；沒有按著就馬上打開', async () => {
    const { styleWhenFree, fire } = await load();
    const first = lateSheet(styleWhenFree);
    first.loaded();
    expect(first.media.mediaText).toBe('all');
    const second = lateSheet(styleWhenFree);
    fire('pointerdown');
    second.loaded();
    expect(second.media.mediaText).toBe('not all');
    fire('pointerup');
    vi.runAllTimers();
    expect(second.media.mediaText).toBe('all');
  });

  it('打開 → 停掉過渡算一次 → 樣式表變回原本的 → 再算一次 → 才輪到呼叫的人換內容', async () => {
    const { styleWhenFree, layout } = await load();
    const { media, rules, loaded } = lateSheet(styleWhenFree);
    const still = expect.stringMatching(
      /prefers-reduced-motion: reduce.*transition: none !important/
    );
    const seen: unknown[] = [];
    const look = (who: string) => seen.push([who, media.mediaText, [...rules]]);
    layout.mockImplementation(() => look('算一次'));
    loaded();
    look('換內容');
    expect(seen).toEqual([
      ['算一次', 'all', ['.a {}', '.b {}', still]],
      ['算一次', 'all', ['.a {}', '.b {}']],
      ['換內容', 'all', ['.a {}', '.b {}']]
    ]);
  });
});
