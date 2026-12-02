import { expect, type Page, type TestInfo } from '@playwright/test';

/**
 * 手機矩陣閘門（PHONE-GATE）的視窗格與量測。
 *
 * 視窗格對應 docs/design/art-layout-standard.md §4.1。高度是那一格的意思，不是
 * 隨手挑的：390×664 是 Safari 工具列展開時的可見高，390×844 是整個螢幕高。
 *
 * 量測在頁面裡跑（`page.evaluate`），同一份結果拿來斷言，也附在測試結果裡
 * （attachment `phone-matrix-probe`），scripts/phone-matrix-measure.mjs 再把它
 * 整理成表。數字只跟同一組字型比：本機 PRoot 預設 Noto CJK，CI 是 DejaVu Sans，
 * 數字寬度不同，用 tests/support/ci-fonts.conf 重現 CI（見 tests/README.md）。
 */
export const VIEWPORTS = [
  { name: 'M320', width: 320, height: 568 },
  { name: 'M390s', width: 390, height: 664 },
  { name: 'M390', width: 390, height: 844 },
  { name: 'W600', width: 600, height: 900 },
  { name: 'T1024', width: 1024, height: 768 },
  { name: 'LS667', width: 667, height: 375 }
] as const;

export type Viewport = (typeof VIEWPORTS)[number];

/**
 * 版面類（每個介面都量）：水平捲軸、被視窗邊緣切掉的控制項、被逐字斷行的
 * 短標籤（mobile-layout 與 affordance 兩支 spec 的同一組判準）。
 * 可讀性類（日曆審核另外量）：任務文字 16px、觸控目標 44px、控制項看得出可以按
 * （typography 與 affordance 的判準）。
 */
export const LAYOUT_CHECKS = ['overflow', 'clipped', 'labels'] as const;
export const READABILITY_CHECKS = ['text16', 'target44', 'shape'] as const;
export type Check =
  (typeof LAYOUT_CHECKS)[number] | (typeof READABILITY_CHECKS)[number];

export type PhoneProbe = {
  overflow: number;
  clipped: string[];
  labels: string[];
  text16: string[];
  target44: string[];
  shape: string[];
};

/** 在頁面裡量一次。`rootSelector` 之外的節點不算（日曆審核蓋在工作臺上）。 */
function probe(rootSelector: string): PhoneProbe {
  const root =
    document.querySelector<HTMLElement>(rootSelector) ?? document.body;
  const viewportWidth = document.documentElement.clientWidth;
  const name = (element: Element) => {
    const text = (element.textContent ?? '').replace(/\s+/g, ' ').trim();
    const label =
      text ||
      element.getAttribute('aria-label') ||
      element.getAttribute('name') ||
      element.id;
    return `${element.tagName.toLowerCase()}「${label.slice(0, 16)}」`;
  };
  const box = (element: Element) => {
    const rect = element.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return null;
    const style = getComputedStyle(element);
    if (style.visibility === 'hidden' || Number(style.opacity) === 0)
      return null;
    return rect;
  };
  // 水平捲動容器（例如寬表格）裡的控制項本來就可以超出視窗。
  const inHorizontalScroller = (element: Element) => {
    for (
      let node = element.parentElement;
      node !== null && node !== document.documentElement;
      node = node.parentElement
    ) {
      const overflowX = getComputedStyle(node).overflowX;
      if (
        (overflowX === 'auto' || overflowX === 'scroll') &&
        node.scrollWidth > node.clientWidth + 1
      )
        return true;
    }
    return false;
  };
  // 句子裡的連結跟著句子換行、用底線表示可點，不是獨立的控制項。
  const inProse = (element: Element) =>
    [...(element.parentElement?.childNodes ?? [])].some(
      (node) =>
        node !== element &&
        node.nodeType === Node.TEXT_NODE &&
        (node.textContent ?? '').trim().length > 0
    );
  const controls = [
    ...root.querySelectorAll<HTMLElement>(
      'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="tab"]'
    )
  ];

  const clipped: string[] = [];
  const target44: string[] = [];
  const shape: string[] = [];
  for (const control of controls) {
    const rect = box(control);
    if (rect === null) continue;
    // 只算「跨在視窗邊上」的；整個在畫面外的是刻意藏起來的（跳至內容連結）。
    const straddles =
      (rect.left < -1 && rect.right > 0) ||
      (rect.right > viewportWidth + 1 && rect.left < viewportWidth);
    if (straddles && !inHorizontalScroller(control))
      clipped.push(
        `${name(control)} ${Math.round(rect.left)}–${Math.round(rect.right)}／${viewportWidth}`
      );

    if (inProse(control)) continue;
    const tappable =
      control instanceof HTMLInputElement &&
      ['checkbox', 'radio'].includes(control.type)
        ? (control.closest('label') ?? control)
        : control;
    const tap = tappable.getBoundingClientRect();
    if (Math.min(tap.width, tap.height) < 44)
      target44.push(
        `${name(control)} ${Math.round(tap.width)}×${Math.round(tap.height)}`
      );

    const style = getComputedStyle(control);
    const painted = (color: string) =>
      color !== 'transparent' && !/rgba\(.*,\s*0\)$/.test(color);
    const looksClickable =
      (Number.parseFloat(style.borderTopWidth) > 0 &&
        painted(style.borderTopColor)) ||
      (Number.parseFloat(style.borderBottomWidth) > 0 &&
        painted(style.borderBottomColor)) ||
      painted(style.backgroundColor) ||
      style.textDecorationLine.includes('underline') ||
      control instanceof HTMLInputElement;
    if (!looksClickable) shape.push(name(control));
  }

  // 短標籤（8 字以內、沒有空白）被拆成兩行以上：affordance.spec.ts 的判準，
  // 用垂直範圍而不是 rect 數（圖示與文字同一行也會有好幾個 rect）。
  const labels: string[] = [];
  for (const control of root.querySelectorAll<HTMLElement>(
    'a[href], button, summary, [role="tab"]'
  )) {
    if (box(control) === null || inProse(control)) continue;
    const texts: Text[] = [];
    const walker = document.createTreeWalker(control, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const host = node.parentElement;
      if ((node.textContent ?? '').trim() === '' || host === null) continue;
      if (host.clientWidth <= 1 || host.clientHeight <= 1) continue;
      texts.push(node);
    }
    const text = texts
      .map((node) => (node.textContent ?? '').trim())
      .join(' ')
      .trim();
    if (text.length === 0 || text.length > 8 || /\s/.test(text)) continue;
    const rects = texts.flatMap((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return [...range.getClientRects()];
    });
    if (rects.length === 0) continue;
    const extent =
      Math.max(...rects.map((rect) => rect.bottom)) -
      Math.min(...rects.map((rect) => rect.top));
    const fontSize = Number.parseFloat(getComputedStyle(control).fontSize);
    if (extent > fontSize * 2)
      labels.push(`「${text}」${Math.round(extent)}px／字級 ${fontSize}px`);
  }

  // 看得見的文字低於 16px（只給報讀器的隱藏文字不算）。
  const small = new Set<string>();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const host = node.parentElement;
    if (host === null || (node.textContent ?? '').trim() === '') continue;
    if (host.clientWidth <= 1 || host.clientHeight <= 1) continue;
    if (box(host) === null) continue;
    const size = Number.parseFloat(getComputedStyle(host).fontSize);
    if (size < 16)
      small.add(
        `${size}px ${host.tagName.toLowerCase()}「${(node.textContent ?? '').trim().slice(0, 12)}」`
      );
  }

  return {
    overflow:
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
    clipped,
    labels,
    text16: [...small],
    target44,
    shape
  };
}

export async function measure(
  page: Page,
  rootSelector = 'body'
): Promise<PhoneProbe> {
  return page.evaluate(probe, rootSelector);
}

/** 還沒通過的格：哪幾個狀態、哪一項、哪幾個視窗格，誰負責修、哪天登記。 */
export type Debt = {
  surface: string;
  states: string[];
  check: Check;
  viewports: string[];
  owner: 'E3' | 'W2' | '#675';
  since: string;
  why: string;
};

export type ProbeRecord = {
  surface: string;
  state: string;
  viewport: string;
  project: string;
  /** 斷言合格的項目。 */
  checks: Check[];
  /** NOT_YET 的項目：斷言仍然不合格（棘輪）。 */
  pending: { check: Check; owner: string; since: string }[];
  probe: PhoneProbe;
};

/** 這一項合格：水平捲軸不超過 1px，其餘項目沒有任何發現。 */
export function passes(probe: PhoneProbe, check: Check): boolean {
  return check === 'overflow' ? probe.overflow <= 1 : probe[check].length === 0;
}

/**
 * 斷言一格。用 soft：同一個視窗下一個狀態失敗，不該讓後面的狀態沒有結果。
 * 每一格的量測都記到 `records`，測試結束時附在結果裡。
 */
export function expectCell(record: ProbeRecord, records: ProbeRecord[]): void {
  records.push(record);
  const where = `${record.surface}／${record.state}＠${record.viewport}`;
  for (const check of record.checks) {
    if (check === 'overflow')
      expect
        .soft(record.probe.overflow, `${where} 水平捲軸（px）`)
        .toBeLessThanOrEqual(1);
    else expect.soft(record.probe[check], `${where} ${check}`).toEqual([]);
  }
  for (const { check, owner, since } of record.pending)
    expect
      .soft(
        passes(record.probe, check),
        `${where} ${check} 已經合格：請把這一格移出 NOT_YET、改成正式斷言（${owner}，${since} 登記）`
      )
      .toBe(false);
}

export async function attachProbes(
  testInfo: TestInfo,
  records: ProbeRecord[]
): Promise<void> {
  await testInfo.attach('phone-matrix-probe', {
    body: JSON.stringify(records, null, 1),
    contentType: 'application/json'
  });
}
