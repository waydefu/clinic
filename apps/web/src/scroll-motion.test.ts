import { readFileSync, readdirSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  clearCoverForFocus,
  clearDockForFocus,
  createScrollKeeper,
  gliding,
  holdHeight,
  keepPlace,
  motionMs,
  moveTo,
  scrollBehavior,
  scrollToElement
} from '../public/modules/scroll-motion.js';

afterEach(() => {
  // 還沒停的捲動是整個模組共用的：不留給下一個測試。
  if (gliding()) moveTo(0);
  vi.unstubAllGlobals();
});

/**
 * 假視窗，現在捲到 300：瞬間捲（scrollIntoView）捲完目標上緣在 targetTop；平滑捲用算的，
 * 目標放在捲到 1,200 時上緣也剛好是 targetTop 的地方。黏住的結果訊息高 60。
 * 記下每一次 scrollTo／scrollBy。
 */
function harness({
  reduce = false,
  position = 'sticky',
  text = '已記錄到診。',
  inDialog = false,
  following = true,
  targetTop = 10,
  targetHeight = 44,
  coverHeight = 60
} = {}) {
  let scrollY = 300;
  const scrolls: Array<{
    top: number;
    behavior?: string | undefined;
    by?: boolean;
  }> = [];
  const frames: Array<() => void> = [];
  vi.stubGlobal('window', {
    get scrollY() {
      return scrollY;
    },
    innerHeight: 800,
    matchMedia: (query: string) => ({
      matches: reduce && query === '(prefers-reduced-motion: reduce)'
    }),
    addEventListener: () => {},
    scrollTo: ({ top, behavior }: { top: number; behavior?: string }) => {
      scrollY = top;
      scrolls.push({ top, behavior });
    },
    scrollBy: ({ top, behavior }: { top: number; behavior?: string }) => {
      scrollY += top;
      scrolls.push({ top, behavior, by: true });
    },
    requestAnimationFrame: (callback: () => void) => frames.push(callback)
  });
  const style = { setProperty: () => {}, removeProperty: () => {} };
  vi.stubGlobal('document', {
    documentElement: { style, scrollHeight: 9000 },
    body: { style }
  });
  vi.stubGlobal('getComputedStyle', () => ({ position, top: '0px' }));
  vi.stubGlobal('Node', { DOCUMENT_POSITION_FOLLOWING: 4 });
  const target = {
    isConnected: true,
    getAttributeNames: () => [],
    scrollIntoView: vi.fn(() => {
      scrollY = 1200;
    }),
    getBoundingClientRect: () => ({
      top: targetTop,
      bottom: targetTop + targetHeight
    }),
    offsetHeight: targetHeight,
    closest: () => (inDialog ? {} : null)
  };
  const cover = {
    textContent: text,
    contains: () => false,
    compareDocumentPosition: () => (following ? 4 : 2),
    getBoundingClientRect: () => ({ bottom: coverHeight }),
    offsetHeight: coverHeight
  };
  return { target, cover, scrolls, frames, scrollY: () => scrollY };
}

describe('scrollBehavior', () => {
  it('減少動態時瞬間到位，其他時候平滑', () => {
    harness({ reduce: true });
    expect(scrollBehavior()).toBe('instant');
    harness({ reduce: false });
    expect(scrollBehavior()).toBe('smooth');
  });
});

describe('scrollToElement', () => {
  it('減少動態時最後一次捲動不平滑', () => {
    const { target, scrolls } = harness({ reduce: true });
    scrollToElement(target, 'center');
    expect(target.scrollIntoView).toHaveBeenCalledWith({
      block: 'center',
      behavior: 'instant'
    });
    expect(scrolls).toEqual([]);
  });

  it('平滑捲動先算出終點，不先瞬間捲過去再退回來', () => {
    const { target, scrolls } = harness({ position: 'static', targetTop: 900 });
    scrollToElement(target);
    expect(scrolls).toEqual([{ top: 1200, behavior: 'smooth' }]);
    expect(target.scrollIntoView).not.toHaveBeenCalled();
  });

  it.each([
    // 視窗高 800，目標高 44，現在在畫面外：對齊上緣、放中間、剛好看得到。
    ['start', 900, 1200],
    ['center', 900, 822],
    ['nearest', 900, 444],
    ['nearest', -100, 200],
    // 已經看得到：不動。
    ['nearest', 400, 300]
  ])('%s、目標在 %i：停在 %i', (block, targetTop, top) => {
    const { target, scrolls } = harness({ position: 'static', targetTop });
    scrollToElement(target, block);
    expect(scrolls).toEqual([{ top, behavior: 'smooth' }]);
  });

  it('呼叫端可指定瞬間到位（鍵盤操作）', () => {
    const { target, scrolls } = harness();
    scrollToElement(target, 'start', undefined, 'instant');
    expect(target.scrollIntoView).toHaveBeenCalledWith({
      block: 'start',
      behavior: 'instant'
    });
    expect(scrolls).toEqual([]);
  });

  it('目標上緣落在黏住的 #status 底下時讓開，並多留 8px', () => {
    const { target, cover, scrolls } = harness({ targetTop: 900 });
    scrollToElement(target, 'start', cover);
    // 停下來時目標上緣在 60（訊息的高）＋8 的地方。
    expect(scrolls.at(-1)).toEqual({ top: 1132, behavior: 'smooth' });
    // 瞬間到位的捲完再量：60＋8 − 10（目標上緣）＝ 往回 58。
    const now = harness({ targetTop: 10 });
    scrollToElement(now.target, 'start', now.cover, 'instant');
    expect(now.scrolls.at(-1)).toEqual({
      top: -58,
      behavior: 'instant',
      by: true
    });
  });

  it('沒有蓋住時不調整', () => {
    const { target, cover, scrolls } = harness({ targetTop: 200 });
    scrollToElement(target, 'center', cover, 'instant');
    expect(scrolls).toEqual([]);
  });

  for (const [name, options] of [
    ['訊息不是 sticky', { position: 'static' }],
    ['訊息沒有字', { text: '  ' }],
    ['目標在對話框裡', { inDialog: true }],
    ['目標在訊息之前', { following: false }]
  ] as const) {
    it(`${name}時不讓開`, () => {
      const { target, cover, scrolls } = harness(options);
      scrollToElement(target, 'start', cover, 'instant');
      expect(scrolls).toEqual([]);
    });
  }

  it('找不到目標時什麼都不做', () => {
    const { scrolls } = harness();
    expect(() => scrollToElement(null)).not.toThrow();
    expect(scrolls).toEqual([]);
  });

  it.each(['start', 'center', 'nearest'])(
    '目標藏著、量不到：%s 也不捲',
    (block) => {
      const { target, cover, scrolls } = harness({
        targetTop: 0,
        targetHeight: 0
      });
      scrollToElement(target, block, cover);
      scrollToElement(target, block, cover, 'instant');
      expect(scrolls).toEqual([]);
      expect(gliding()).toBe(false);
    }
  );
});

/**
 * 會動的假頁面：平滑捲動每個畫面走一半，瞬間捲動和重新開始會取消它，跟瀏覽器一樣。
 * 目標在整頁的 `at`，標題列（黏住的 cover）高 `bar`。
 */
function road({ at = 2000, bar = 0 } = {}) {
  const place = {
    at,
    bar,
    y: 100,
    height: 44,
    position: 'sticky',
    stuck: false,
    frames: 0,
    to: undefined as number | undefined,
    /** 下了幾次平滑捲動的指令。 */
    asked: 0
  };
  const due: Array<() => void> = [];
  const hands = new Map<string, Set<(event: unknown) => void>>();
  const anchor: string[] = [];
  const jump = (top: number) => {
    place.to = undefined;
    place.y = top;
  };
  const style = {
    setProperty: () => anchor.push('關'),
    removeProperty: () => anchor.push('開')
  };
  const root = { style, scrollHeight: 9000 };
  vi.stubGlobal('document', { documentElement: root, body: { style } });
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  vi.stubGlobal('Node', { DOCUMENT_POSITION_FOLLOWING: 4 });
  vi.stubGlobal('getComputedStyle', () => ({
    position: place.position,
    top: '0px'
  }));
  const next = (run: () => void) => due.push(run);
  vi.stubGlobal('requestAnimationFrame', next);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('window', {
    get scrollY() {
      return place.y;
    },
    innerHeight: 800,
    matchMedia: () => ({ matches: false }),
    addEventListener: (
      type: string,
      run: (event: unknown) => void,
      { signal }: { signal?: AbortSignal } = {}
    ) => {
      const all = hands.get(type) ?? new Set();
      hands.set(type, all.add(run));
      signal?.addEventListener('abort', () => all.delete(run));
    },
    scrollTo: ({ top, behavior }: { top: number; behavior?: string }) => {
      if (behavior === 'smooth') {
        place.to = top;
        place.asked += 1;
      } else jump(top);
    },
    scrollBy: ({ top }: { top: number }) => jump(place.y + top),
    requestAnimationFrame: next
  });
  const element = () => ({
    isConnected: true,
    get offsetHeight() {
      return place.height;
    },
    getAttributeNames: () => ['class', 'data-row'],
    getAttribute: () => '7',
    closest: (query: string) => (query === 'dialog' ? null : panel),
    getBoundingClientRect: () => ({
      top: place.at - place.y,
      bottom: place.at - place.y + place.height
    })
  });
  const target = element();
  const panel = {
    found: target,
    querySelector: vi.fn(() => panel.found)
  };
  const cover = {
    textContent: '標題列',
    compareDocumentPosition: () => 4,
    get offsetHeight() {
      return place.bar;
    },
    getBoundingClientRect: () => ({ bottom: place.bar })
  };
  const frame = (count = 1) => {
    for (let turn = 0; turn < count; turn += 1) {
      place.frames += 1;
      if (place.to !== undefined && !place.stuck) {
        place.y += (place.to - place.y) / 2;
        if (Math.abs(place.to - place.y) < 1) jump(place.to);
      }
      for (const run of due.splice(0)) run();
    }
  };
  return {
    place,
    target,
    panel,
    cover,
    anchor,
    element,
    frame,
    listening: () =>
      [...hands.values()].reduce((sum, all) => sum + all.size, 0),
    fire: (type: string, event: object = {}) =>
      hands.get(type)?.forEach((run) => run({ type, ...event })),
    /** 停下來時目標上緣離畫面上緣多遠。 */
    landed: () => {
      for (let turn = 0; turn < 400 && gliding(); turn += 1) frame();
      expect(gliding()).toBe(false);
      return Math.round(place.at - place.y);
    }
  };
}

describe('程式自己開始的平滑捲動，停下來之前別的程式不能打斷', () => {
  it('從呼叫那一刻到停下來都認得出來；瀏覽器自己的補位同時關掉，停了才還', () => {
    const { target, frame, landed, anchor, listening } = road();
    scrollToElement(target);
    expect(gliding()).toBe(true);
    expect(anchor).toEqual(['關', '關']);
    frame(2);
    expect(gliding()).toBe(true);
    expect(landed()).toBe(0);
    expect(anchor).toEqual(['關', '關', '開', '開']);
    expect(listening()).toBe(0);
  });

  it.each([
    ['keepPlace', () => keepPlace],
    ['createScrollKeeper', () => createScrollKeeper()]
  ])('%s：途中上面多一段，不瞬間補，改捲去新的地方', (_name, make) => {
    const { place, target, frame, landed } = road();
    const keep = make();
    scrollToElement(target);
    frame(2);
    const midway = place.y;
    keep(
      () => -10,
      () => {
        place.at += 66;
      }
    );
    expect(place.y).toBe(midway);
    expect(place.to).toBe(2066);
    expect(landed()).toBe(0);
  });

  it('捲動剛開始、還沒動就有人補位置：一樣停在目標', () => {
    const { place, target, landed } = road();
    scrollToElement(target);
    keepPlace(
      () => place.bar,
      () => {
        place.bar = 60;
        place.at += 60;
      }
    );
    expect(place.y).toBe(100);
    expect(landed()).toBe(0);
  });

  it.each([
    ['標題列多一行', 60, 68],
    ['標題列收起來', 0, 0]
  ])('途中%s，沒有人通知：停下來時照樣讓開', (_name, bar, top) => {
    const { place, target, cover, frame, landed } = road({ bar: 30 });
    scrollToElement(target, 'start', cover);
    frame(3);
    place.bar = bar;
    expect(landed()).toBe(top);
  });

  it('途中訊息從不黏變成黏、高度沒變：停下來時照樣讓開，只重新捲一次', () => {
    const { place, target, cover, frame, landed } = road({ bar: 60 });
    place.position = 'static';
    scrollToElement(target, 'start', cover);
    frame(3);
    expect(place.to).toBe(2000);
    place.position = 'sticky';
    expect(landed()).toBe(68);
    expect(place.asked).toBe(2);
  });

  it('途中清單重畫，目標換成新的一份：用它的標記找回來', () => {
    const { place, target, panel, element, frame, landed } = road();
    scrollToElement(target);
    frame(2);
    target.isConnected = false;
    panel.found = element();
    place.at += 90;
    expect(landed()).toBe(0);
    expect(panel.querySelector).toHaveBeenCalledWith('[data-row="7"]');
  });

  it('途中目標整個不見了：就此結束，不留著', () => {
    const { place, target, frame } = road();
    scrollToElement(target);
    frame(2);
    place.height = 0;
    frame();
    expect(gliding()).toBe(false);
  });

  it.each([
    ['滾輪', 'wheel', {}],
    ['觸控', 'touchmove', {}],
    ['鍵盤', 'keydown', { key: 'PageUp', target: { matches: () => false } }]
  ])(
    '人自己動手捲（%s）：立刻算結束，之後照平常補位置',
    (_name, type, event) => {
      const { place, target, frame, fire, listening } = road();
      scrollToElement(target);
      frame(2);
      fire(type, event);
      expect(gliding()).toBe(false);
      expect(listening()).toBe(0);
      const at = place.y;
      let edge = -40;
      keepPlace(
        () => edge,
        () => {
          edge += 52;
        }
      );
      expect(place.y).toBe(at + 52);
    }
  );

  it('拉捲軸算人在捲；點畫面、打字、在欄位裡移游標不算', () => {
    const { target, frame, fire } = road();
    scrollToElement(target);
    frame();
    const field = { matches: () => true };
    fire('keydown', { key: 'a', target: field });
    fire('keydown', { key: 'ArrowDown', target: field });
    fire('pointerdown', { target: field });
    expect(gliding()).toBe(true);
    fire('pointerdown', { target: document.documentElement });
    expect(gliding()).toBe(false);
  });

  it.each([
    ['還沒動', 0],
    ['捲到一半', 3]
  ])('%s時別的程式往反方向捲：不跟它搶', (_name, before) => {
    const { place, target, frame } = road();
    scrollToElement(target);
    frame(before);
    window.scrollTo({ top: 0, behavior: 'instant' });
    frame(40);
    expect(gliding()).toBe(false);
    expect(place.y).toBe(0);
  });

  it('途中下面的內容變短，被瀏覽器拉回來：不當成別人捲的，照樣停在目標', () => {
    const { place, target, frame, landed } = road();
    scrollToElement(target);
    frame(4);
    place.at = 700;
    document.documentElement.scrollHeight = 1900;
    place.to = undefined;
    place.y = 1100;
    expect(landed()).toBe(0);
  });

  // 較舊的 Safari 沒有 scrollend；這裡從頭到尾沒有發過任何捲動事件。
  it('瀏覽器自己停在半路：等不到事件也會結束，並且捲到位', () => {
    const { place, target, frame, landed } = road();
    scrollToElement(target);
    frame(2);
    place.stuck = true;
    const from = place.frames;
    expect(landed()).toBe(0);
    expect(place.frames - from).toBeLessThan(40);
  });

  it('手指按著讓它停下來：就停在那裡，不在手指下移動', () => {
    const { place, target, frame, fire } = road();
    scrollToElement(target);
    frame(2);
    fire('touchstart');
    // 只是點一下、瀏覽器沒有停：照樣算在捲。
    expect(gliding()).toBe(true);
    place.stuck = true;
    const at = place.y;
    frame(60);
    expect(gliding()).toBe(false);
    expect(place.y).toBe(at);
  });

  it('手指按停之後上面的內容變高：不再捲回原本的目標', () => {
    const { place, target, frame, fire } = road();
    scrollToElement(target);
    frame(2);
    fire('touchstart');
    place.to = undefined;
    frame(2);
    const at = place.y;
    place.at += 90;
    frame(40);
    expect(gliding()).toBe(false);
    expect(place.y).toBe(at);
  });

  it('途中手指只是點一下、捲動沒有停，自己會補位置的內容變高：照樣停在目標', () => {
    const { place, target, frame, landed, fire } = road();
    scrollToElement(target);
    frame(2);
    fire('touchstart');
    frame();
    keepPlace(
      () => place.at - place.y,
      () => (place.at += 90)
    );
    expect(landed()).toBe(0);
  });

  it('手指按停之後，自己會補位置的內容變高：手指下的東西留在原來的位置', () => {
    const { place, target, frame, fire } = road();
    scrollToElement(target);
    frame(2);
    fire('touchstart');
    place.to = undefined;
    frame(2);
    const at = place.y;
    let edge = -40;
    keepPlace(
      () => edge - (place.y - at),
      () => {
        edge += 90;
        place.at += 90;
      }
    );
    frame(40);
    expect(gliding()).toBe(false);
    expect(place.y).toBe(at + 90);
  });

  it('手指只是點一下、捲動沒有停：途中內容變高照樣停在目標', () => {
    const { place, target, frame, fire, landed } = road();
    scrollToElement(target);
    frame(2);
    fire('touchstart');
    frame();
    place.at += 90;
    expect(landed()).toBe(0);
  });

  it('目標一直在動也不會沒完沒了', () => {
    const { place, target, frame } = road();
    scrollToElement(target);
    for (let turn = 0; turn < 400 && gliding(); turn += 1) {
      place.at += 3;
      frame();
    }
    expect(gliding()).toBe(false);
  });

  it('聚焦後讓開訊息，等捲動停了才量，不取消它', () => {
    const { place, target, cover, frame, landed } = road({ bar: 60 });
    // 呼叫端沒給 cover：停下來時被蓋住。
    scrollToElement(target);
    clearCoverForFocus(target, cover);
    frame(2);
    expect(place.to).toBe(2000);
    expect(landed()).toBe(68);
  });

  it('新的捲動接手，前一次等著要做的事作廢', () => {
    const { target, cover, frame, landed } = road({ bar: 60 });
    scrollToElement(target);
    clearCoverForFocus(target, cover);
    frame(2);
    scrollToElement(target, 'center');
    expect(landed()).toBe(378);
  });
});

describe('clearCoverForFocus', () => {
  it('等下一個 frame 才量，蓋住時瞬間讓開 8px', () => {
    const { target, cover, scrolls, frames } = harness({ targetTop: 10 });
    clearCoverForFocus(target, cover);
    expect(scrolls).toEqual([]);
    for (const frame of frames) frame();
    expect(scrolls).toEqual([{ top: -58, behavior: 'instant', by: true }]);
  });

  it('沒有蓋住、或訊息沒有字時不捲', () => {
    for (const options of [{ targetTop: 200 }, { text: '' }]) {
      const { target, cover, scrolls, frames } = harness(options);
      clearCoverForFocus(target, cover);
      for (const frame of frames) frame();
      expect(scrolls).toEqual([]);
    }
  });

  // 位置全是 0：0＋8−0 會讓頁面自己往上捲 8px，下面的卡跟著跑到手指下。
  it.each([
    ['按鈕在量之前就被換掉', { targetTop: 0, targetHeight: 0 }],
    ['訊息藏著', { targetTop: 0, coverHeight: 0 }],
    ['兩邊都量不到', { targetTop: 0, targetHeight: 0, coverHeight: 0 }]
  ])('%s時不捲', (_name, options) => {
    const { target, cover, scrolls, frames } = harness(options);
    clearCoverForFocus(target, cover);
    for (const frame of frames) frame();
    expect(scrolls).toEqual([]);
  });

  it('目標還在視窗上方時不讓開，不打斷正在平滑捲過去的 scrollToElement', () => {
    // focus({ preventScroll: true }) 之後才平滑捲動：下一個 frame 目標仍在上方。
    const { target, cover, scrolls, frames } = harness({ targetTop: -500 });
    clearCoverForFocus(target, cover);
    for (const frame of frames) frame();
    expect(scrolls).toEqual([]);
  });
});

describe('clearDockForFocus', () => {
  const setup = ({
    bottom = 700,
    position = 'sticky',
    inside = false
  } = {}) => {
    const { scrolls, frames } = harness({ position });
    const field = {
      closest: () => null,
      getBoundingClientRect: () => ({ bottom }),
      offsetHeight: 44
    };
    const dock = {
      contains: () => inside,
      getBoundingClientRect: () => ({ top: 650 }),
      offsetHeight: 44
    };
    clearDockForFocus(field, dock);
    for (const frame of frames) frame();
    return scrolls;
  };

  it('欄位被底部的條蓋住時往上讓開 8px（WebKit 聚焦不理會 scroll-padding）', () => {
    expect(setup()).toEqual([{ top: 58, behavior: 'instant', by: true }]);
    // 固定在畫面底部的條也一樣。
    expect(setup({ position: 'fixed' })).toEqual([
      { top: 58, behavior: 'instant', by: true }
    ]);
  });

  it('沒蓋住、焦點就在條裡、條跟著內容走、或沒有條時不捲', () => {
    expect(setup({ bottom: 600 })).toEqual([]);
    expect(setup({ inside: true })).toEqual([]);
    expect(setup({ position: 'static' })).toEqual([]);
    expect(() => clearDockForFocus({}, undefined)).not.toThrow();
  });
});

describe('clearDockForFocus，量之前整頁換掉', () => {
  it('欄位和底部的條都量不到時不捲', () => {
    const { scrolls, frames } = harness();
    const gone = {
      closest: () => null,
      contains: () => false,
      getBoundingClientRect: () => ({ top: 0, bottom: 0 }),
      offsetHeight: 0
    };
    clearDockForFocus(gone, { ...gone });
    for (const frame of frames) frame();
    expect(scrolls).toEqual([]);
  });
});

describe('motionMs', () => {
  // 建置時樣式壓縮會把 1600ms 改寫成 1.6s；只取數字的話動畫會剩 1.6 毫秒。
  it.each([
    ['1600ms', 1600],
    [' 1.6s', 1600],
    ['.64s', 640],
    ['0s', 0]
  ])('reads %j as milliseconds', (value, expected) => {
    const node = {} as Element;
    vi.stubGlobal('getComputedStyle', (target: unknown) => ({
      getPropertyValue: (name: string) =>
        target === node && name === '--motion-attention' ? value : ''
    }));
    expect(motionMs('--motion-attention', node)).toBeCloseTo(expected);
  });
});

/** 假頁面：`edge` 是正在看的地方，`scrollBy` 會把它往上帶。 */
function page(edge = -40) {
  const log: string[] = [];
  const frames = new Map<number, () => void>();
  let id = 0;
  const node = (name: string) => ({
    style: {
      setProperty: (key: string, value: string) =>
        log.push(`${name} ${key}: ${value}`),
      removeProperty: (key: string) => log.push(`${name} ${key} 還原`)
    }
  });
  vi.stubGlobal('document', {
    documentElement: node('html'),
    body: node('body')
  });
  const listeners: Array<() => void> = [];
  vi.stubGlobal('window', {
    addEventListener: (_type: string, listener: () => void) =>
      listeners.push(listener),
    scrollBy: ({ top, behavior }: { top: number; behavior: string }) => {
      place.edge -= top;
      log.push(`捲 ${top} ${behavior}`);
    }
  });
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => {
    frames.set((id += 1), run);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (key: number) => frames.delete(key));
  const place = { edge };
  return {
    log,
    place,
    scroll: () => listeners.forEach((listener) => listener()),
    frame: () => {
      const due = [...frames.values()];
      frames.clear();
      due.forEach((run) => run());
    }
  };
}
const OFF = ['html overflow-anchor: none', 'body overflow-anchor: none'];
const ON = ['html overflow-anchor 還原', 'body overflow-anchor 還原'];

describe('keepPlace', () => {
  it('移動多少就捲多少；補的時候瀏覽器先別補，兩個畫面之後才還給它', () => {
    const { log, place, frame } = page();
    keepPlace(
      () => place.edge,
      () => {
        log.push('改內容');
        place.edge += 52;
      }
    );
    expect(log).toEqual([...OFF, '改內容', '捲 52 instant']);
    expect(place.edge).toBe(-40);
    log.length = 0;
    frame();
    expect(log).toEqual([]);
    frame();
    expect(log).toEqual(ON);
  });

  it('沒有移動就不捲；接連兩次，等最後一次過了兩個畫面才還給瀏覽器', () => {
    const { log, place, frame } = page();
    const still = () =>
      keepPlace(
        () => place.edge,
        () => {}
      );
    still();
    frame();
    still();
    frame();
    expect(log).toEqual([...OFF, ...OFF]);
    frame();
    expect(log.slice(4)).toEqual(ON);
  });
});

it('keepPlace：換內容時出錯，照樣把補位置的事還給瀏覽器', () => {
  const { log, place, frame } = page();
  expect(() =>
    keepPlace(
      () => place.edge,
      () => {
        throw new Error('畫到一半');
      }
    )
  ).toThrow('畫到一半');
  expect(log).toEqual(OFF);
  frame();
  frame();
  expect(log.slice(2)).toEqual(ON);
});

describe('createScrollKeeper', () => {
  const grow = (place: { edge: number }) => () => {
    place.edge += 52;
  };
  it('那一塊還看得到就不補；捲出上緣了才補', () => {
    for (const [edge, scrolls] of [
      [10, 0],
      [-10, 1]
    ] as const) {
      const { log, place } = page(edge);
      createScrollKeeper()(() => place.edge, grow(place));
      expect(log.filter((line) => line.startsWith('捲'))).toHaveLength(scrolls);
    }
  });

  it('正在平滑捲動時不插手', () => {
    const { log, place, scroll } = page();
    const keep = createScrollKeeper();
    for (let turn = 0; turn < 5; turn += 1) scroll();
    keep(() => place.edge, grow(place));
    expect(log).toEqual([]);
  });
});

it('holdHeight：換內容之前就撐住那一塊和整頁（量過一次才算數），排好才放掉，原本的高度還回去', () => {
  const log: string[] = [];
  const tall = (name: string, height: number, was: string) => ({
    offsetHeight: height,
    get scrollHeight() {
      log.push(`${name} 排版`);
      return height;
    },
    style: {
      get minHeight() {
        return was;
      },
      set minHeight(value: string) {
        log.push(`${name} ${value}`);
      }
    }
  });
  const box = {
    __proto__: tall('清單', 420, '3rem'),
    ownerDocument: { documentElement: tall('整頁', 2000, '') }
  };
  const held = [
    '整頁 排版',
    '清單 420px',
    '整頁 2000px',
    '清單 排版',
    '換內容',
    '清單 排版',
    '清單 3rem',
    '整頁 '
  ];
  holdHeight(box, () => log.push('換內容'));
  expect(log).toEqual(held);
  log.length = 0;
  // 中途出錯也放掉，不留著空白。
  expect(() =>
    holdHeight(box, () => {
      log.push('換內容');
      throw new Error('畫到一半');
    })
  ).toThrow('畫到一半');
  expect(log).toEqual(held);
});

/**
 * 整頁捲到哪裡、內容改變時要不要補、誰來補，只由 scroll-motion.js 決定：別的檔自己捲整頁，就會
 * 取消正在跑的平滑捲動，或和瀏覽器各補一次。換一種寫法（`scrollTo`、`scrollTop`、解構出來的
 * `scrollBy`、樣式檔裡的 `overflow-anchor`）也一樣。
 */
describe('只有 scroll-motion.js 能自己捲整頁', () => {
  const root = new URL('../', import.meta.url);
  const files = ['public', 'src'].flatMap((folder) =>
    readdirSync(new URL(folder, root), { recursive: true })
      .map((name) => `${folder}/${String(name)}`)
      .filter(
        (name) =>
          /\.(?:js|css|html)$/.test(name) && !name.startsWith('public/vendor/')
      )
  );
  /** 註解不算。 */
  const code = (text: string) =>
    text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const linesWith = (pattern: RegExp, only = /\.js$/) =>
    files
      .filter((name) => only.test(name))
      .flatMap((name) =>
        code(readFileSync(new URL(name, root), 'utf8'))
          .split('\n')
          .filter((line) => pattern.test(line))
          .map((line) => `${name}：${line.trim()}`)
      )
      .filter((line) => !line.startsWith('public/modules/scroll-motion.js'))
      .sort();
  // 名字本身就不准出現，解構、改名、可選呼叫都躲不掉。
  // `scroll` 也是事件名和選項名，只認呼叫、取用與從 window 解構。
  const CALLS =
    /\bscroll(?:By|To|IntoView(?:IfNeeded)?)\b|\bscroll(?:\?\.)?\(|\.scroll\b(?!-)|\[['"`]scroll['"`]\]|\{[^}]*\bscroll\b[^}]*\}\s*=\s*(?:window|document|globalThis|self)\b/;
  const SETS =
    /\bscroll(?:Top|Left)\b\s*(?:[-+*/]?=(?!=)|\+\+|--)|(?:\+\+|--)[\w.]*\bscrollTop\b|['"`]scrollTop['"`]|\{[^}]*\bscrollTop\s*[:,}]/;
  const ANCHOR = /overflow-?anchor/i;

  it.each([
    'window.scrollTo({ top: window.scrollY + moved })',
    'window.scrollBy(0, moved)',
    'window.scroll(0, moved)',
    'window.scroll?.({ top: 0 })',
    'scroll(0, moved);',
    "window['scroll'](0, 0)",
    'const { scroll } = window;',
    'const { scroll: move } = window;',
    'const { scrollBy } = window;',
    'const { scrollBy: move } = window;',
    "window['scrollTo'](0, 0)",
    'node?.scrollIntoView?.()',
    'document.documentElement.scrollTop += moved;',
    'root.scrollTop = 0;',
    'Object.assign(root, { scrollTop: 0 });',
    "root['scrollTop'] = 0;"
  ])('抓得到：%s', (line) => {
    expect(CALLS.test(line) || SETS.test(line)).toBe(true);
  });
  it.each([
    'const at = root.scrollTop;',
    'if (root.scrollTop === 0) return;',
    "window.addEventListener('scroll', follow);",
    'showStep(1, { scroll: false });',
    "import { moveTo } from './scroll-motion.js';"
  ])('只是讀不算：%s', (line) =>
    expect(CALLS.test(line) || SETS.test(line)).toBe(false)
  );

  it('程式：例外逐一列在這裡', () => {
    expect(files.length).toBeGreaterThan(80);
    expect(linesWith(CALLS)).toEqual([]);
    // 對話框、日期列、頂端訊息、營業時間底部那一塊自己的內容，不是整頁。
    expect(linesWith(SETS)).toEqual([
      'public/admin-bootstrap.js：elements.status.scrollTop = 0; // 新的一句從頭看',
      'public/modules/calendar-steps.js：node.scrollTop = 0;',
      'public/modules/calendar-steps.js：node.scrollTop = Math.ceil(',
      'public/modules/policy-dialog-content.js：bodyNode.scrollTop = 0;',
      "public/modules/settings-page.js：elements['schedule-dock'].scrollTop = 0; // 原因從頭看",
      'public/patient-app.js：view.dates.scrollLeft = 0;',
      'src/calendar-pilot-entry.js：const top = () => (dialog.scrollTop = 0);'
    ]);
  });
  it('關掉瀏覽器自己的補位：程式、樣式、頁面都沒有別人', () => {
    expect(linesWith(ANCHOR, /./)).toEqual([]);
  });
});

describe('留在原來的位置', () => {
  // 每次少捲不到 1px，看不出來；連著改好幾次就會一路往下掉。
  it.each([
    ['直接捨去小數（Safari）', Math.trunc],
    ['四捨五入（Chromium）', Math.round]
  ])('捲動%s：連著改好幾次，看著的地方都不超過半格', (_name, whole) => {
    let y = 1000;
    let above = 1400;
    vi.stubGlobal('window', {
      scrollBy: ({ top }: { top: number }) => {
        y = whole(y + top);
      }
    });
    vi.stubGlobal('document', {
      documentElement: { style: { setProperty() {}, removeProperty() {} } },
      body: { style: { setProperty() {}, removeProperty() {} } }
    });
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const start = above - y;
    for (const more of [-833.1875, 43.921875, 21.96875, 43.921875]) {
      const was = above - y;
      keepPlace(
        () => above - y,
        () => {
          above += more;
        }
      );
      expect(Math.abs(above - y - was)).toBeLessThanOrEqual(0.5);
    }
    expect(Math.abs(above - y - start)).toBeLessThan(1);
  });
});
