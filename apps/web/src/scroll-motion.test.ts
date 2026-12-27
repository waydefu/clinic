import { readFileSync, readdirSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  clearCoverForFocus,
  clearDockForFocus,
  createScrollKeeper,
  holdHeight,
  keepPlace,
  motionMs,
  scrollBehavior,
  scrollToElement
} from '../public/modules/scroll-motion.js';

afterEach(() => vi.unstubAllGlobals());

/**
 * 假視窗：scrollIntoView 瞬間捲到 1,200，捲完目標上緣在 targetTop；黏住的結果訊息
 * 下緣在 60。記下每一次 scrollTo／scrollBy。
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
    matchMedia: (query: string) => ({
      matches: reduce && query === '(prefers-reduced-motion: reduce)'
    }),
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
  vi.stubGlobal('getComputedStyle', () => ({ position }));
  vi.stubGlobal('Node', { DOCUMENT_POSITION_FOLLOWING: 4 });
  const target = {
    scrollIntoView: vi.fn(() => {
      scrollY = 1200;
    }),
    getBoundingClientRect: () => ({ top: targetTop }),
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
    expect(scrolls.at(-1)?.behavior).toBe('instant');
    expect(scrolls.some((scroll) => scroll.behavior === 'smooth')).toBe(false);
  });

  it('先量終點、退回原位，再平滑捲過去', () => {
    const { target, scrolls } = harness({ position: 'static' });
    scrollToElement(target);
    expect(scrolls).toEqual([
      { top: 300, behavior: 'instant' },
      { top: 1200, behavior: 'smooth' }
    ]);
  });

  it('呼叫端可指定瞬間到位（鍵盤操作）', () => {
    const { target, scrolls } = harness();
    scrollToElement(target, 'start', undefined, 'instant');
    expect(scrolls.at(-1)).toEqual({ top: 1200, behavior: 'instant' });
  });

  it('目標上緣落在黏住的 #status 底下時讓開，並多留 8px', () => {
    const { target, cover, scrolls } = harness({ targetTop: 10 });
    scrollToElement(target, 'start', cover);
    // 60（訊息下緣）＋8 − 10（目標上緣）＝ 往回 58。
    expect(scrolls.at(-1)).toEqual({ top: 1142, behavior: 'smooth' });
  });

  it('沒有蓋住時不調整', () => {
    const { target, cover, scrolls } = harness({ targetTop: 200 });
    scrollToElement(target, 'start', cover);
    expect(scrolls.at(-1)?.top).toBe(1200);
  });

  for (const [name, options] of [
    ['訊息不是 sticky', { position: 'static' }],
    ['訊息沒有字', { text: '  ' }],
    ['目標在對話框裡', { inDialog: true }],
    ['目標在訊息之前', { following: false }]
  ] as const) {
    it(`${name}時不讓開`, () => {
      const { target, cover, scrolls } = harness(options);
      scrollToElement(target, 'start', cover);
      expect(scrolls.at(-1)?.top).toBe(1200);
    });
  }

  it('找不到目標時什麼都不做', () => {
    const { scrolls } = harness();
    expect(() => scrollToElement(null)).not.toThrow();
    expect(scrolls).toEqual([]);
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
 * 內容改變時要不要補捲動、誰來補，只由 scroll-motion.js 決定。別的檔自己 `scrollBy` 或自己關
 * 瀏覽器的補捲動，Safari 就會兩邊各補一次、或根本沒關掉。
 */
it('只有 scroll-motion.js 能自己補捲動；例外逐一列在這裡', () => {
  const root = new URL('../', import.meta.url);
  const files = ['public', 'src'].flatMap((folder) =>
    readdirSync(new URL(folder, root), { recursive: true })
      .map((name) => `${folder}/${String(name)}`)
      .filter(
        (name) => name.endsWith('.js') && !name.startsWith('public/vendor/')
      )
  );
  expect(files.length).toBeGreaterThan(80);
  const filesWith = (pattern: RegExp) =>
    files
      .filter((name) => pattern.test(readFileSync(new URL(name, root), 'utf8')))
      .sort();
  expect(filesWith(/\.scrollBy\(/)).toEqual([
    // 客人頁：整頁都不讓瀏覽器補（patient-app.js 的 browserKeepsPlace），只有它自己補。
    'public/modules/clinic-announcement.js',
    'public/modules/scroll-motion.js',
    // 樣式晚一兩個畫面才套上時補差額：先算瀏覽器補了多少（holdWhileSettling）。
    'src/calendar-pilot-entry.js'
  ]);
  expect(filesWith(/overflow-?anchor/i)).toEqual([
    'public/modules/scroll-motion.js'
  ]);
});
