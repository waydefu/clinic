import { expect, type Page, type TestInfo } from '@playwright/test';

/**
 * 手機矩陣閘門（PHONE-GATE）的視窗格與量測。
 *
 * 視窗格對應 docs/design/art-layout-standard.md §4.1。高度是那一格的意思，不是
 * 隨手挑的：390×664 是 Safari 工具列展開時的可見高，390×844 是整個螢幕高。
 *
 * 量測在頁面裡跑（`page.evaluate`），同一份結果拿來斷言，也附在測試結果裡
 * （attachment `phone-matrix-probe`），scripts/phone-matrix-measure.mjs 再把它
 * 整理成表。數字只跟同一組字型比：CI 的拉丁字與數字是 DejaVu Sans，本機 PRoot
 * 預設是 Noto CJK；tests/support/ci-fonts.conf 只能把拉丁字與數字換成 DejaVu，
 * 中文在本機仍是 Noto CJK（見 tests/README.md）。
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
 * 每個介面都量六項：
 * - 版面：水平捲軸、被視窗邊緣切掉的控制項、8 字以內的短標籤被拆行
 *   （mobile-layout、affordance 的判準）；
 * - 可讀性：任務文字字級（ART-T1★：預約頁 17px，工作臺與日曆審核 16px）、
 *   觸控目標 44px、控制項看得出可以按（typography、affordance 的判準）。
 */
export const CHECKS = [
  'overflow',
  'clipped',
  'labels',
  'text',
  'target44',
  'shape'
] as const;
export type Check = (typeof CHECKS)[number];

/**
 * 次要文字：可以用 14px、不必到任務文字字級的元素（自己或祖先符合即算）。
 * 依 docs/design/ui-ux-rules.md R-6「14px 只用於代碼、徽章、eyebrow、極次要
 * metadata 等不影響任務完成的短文字」，以及 art-layout-standard 對任務文字的
 * 定義（不含眉標、環境徽章、內部代碼、次要時間戳）。表單標籤、選項、時段、
 * 日期、狀態、錯誤、格式說明（`.field-hint`）、電話都是任務文字，不在這裡。
 * 要加一筆，先確定它在 R-6 的範圍內。
 */
export const SECONDARY_TEXT = [
  // 代碼
  'code',
  '.code',
  '.policy-code',
  // 徽章
  '.environment-badge',
  '.cp-badge',
  // eyebrow／kicker
  '.eyebrow',
  '.eyebrow-brand',
  '.cp-kicker',
  // 極次要 metadata：指標的名稱（數值本身是 strong，仍是任務文字）、比對清單的
  // 欄名。筆數摘要（`.result-summary`）不算：typography.spec.ts 要求它 16px；
  // 同步摘要列是 role=status，狀態屬於任務文字。
  '.cp-metric > span',
  'dt'
];

/**
 * 一項發現。`key` 是穩定的識別：元素的 tag、id 與 class（不含 is-／has- 狀態
 * class），控制項另加它的名稱，數字一律換成 0——日期與時間每天不同，不能拿來
 * 比對。`detail` 是給人看的量測值（px、文字片段），不參與比對。
 */
export type Finding = { key: string; detail: string };

export type PhoneProbe = {
  overflow: number;
  clipped: Finding[];
  labels: Finding[];
  text: Finding[];
  target44: Finding[];
  shape: Finding[];
};

/**
 * 在頁面裡量一次。只量 `rootSelector` 底下（日曆審核蓋在工作臺上）；找不到
 * root 就丟錯，不退回量整個 body——量錯地方的綠燈比紅燈更糟。
 */
function probe([rootSelector, minText, secondary]: [
  string,
  number,
  string
]): PhoneProbe {
  const root = document.querySelector<HTMLElement>(rootSelector);
  if (root === null) throw new Error(`手機矩陣找不到量測範圍 ${rootSelector}`);
  const viewportWidth = document.documentElement.clientWidth;
  const digits = (value: string) => value.replace(/\d+/g, '0');
  const keyOf = (element: Element): string => {
    // 狀態與時間相依的 class（is-／has-）不進 key：同一個元素在不同時刻跑會有
    // 不同的 class，比對就會失準。
    const classes = [...element.classList].filter(
      (name) => !/^(?:is|has)-/.test(name)
    );
    const own = `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ''}${classes.map((name) => `.${name}`).join('')}`;
    if (element.id || classes.length > 0 || element.parentElement === null)
      return own;
    return `${keyOf(element.parentElement)} > ${own}`;
  };
  // 表單控制項用它的標籤文字（不含選項文字）當名稱。
  const nameOf = (element: Element): string => {
    const aria = element.getAttribute('aria-label');
    if (aria) return aria;
    const labels = (element as HTMLInputElement).labels;
    if (labels !== undefined && labels !== null && labels.length > 0)
      return [...labels[0]!.childNodes]
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent ?? '')
        .join('')
        .replace(/\s+/g, ' ')
        .trim();
    return (element.textContent ?? '').replace(/\s+/g, ' ').trim();
  };
  const controlKey = (element: Element) =>
    `${keyOf(element)}「${digits(nameOf(element)).slice(0, 16)}」`;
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
  // 句子裡的連結跟著句子換行、用底線表示可點，不是獨立的控制項。只看連結：
  // `<label>文字<select>` 與 `<label><input>文字</label>` 的控制項照樣要量。
  const inProse = (element: Element) =>
    element.matches('a[href]') &&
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

  const clipped: Finding[] = [];
  const target44: Finding[] = [];
  const shape: Finding[] = [];
  for (const control of controls) {
    const rect = box(control);
    if (rect === null) continue;
    // 只算「跨在視窗邊上」的；整個在畫面外的是刻意藏起來的（跳至內容連結）。
    const straddles =
      (rect.left < -1 && rect.right > 0) ||
      (rect.right > viewportWidth + 1 && rect.left < viewportWidth);
    if (straddles && !inHorizontalScroller(control))
      clipped.push({
        key: controlKey(control),
        detail: `${Math.round(rect.left)}–${Math.round(rect.right)}／${viewportWidth}`
      });

    if (inProse(control)) continue;
    // 核取方塊與選項鈕的可點範圍是包住它的 label。
    const tappable =
      control instanceof HTMLInputElement &&
      ['checkbox', 'radio'].includes(control.type)
        ? (control.closest('label') ?? control)
        : control;
    const tap = tappable.getBoundingClientRect();
    if (Math.min(tap.width, tap.height) < 44)
      target44.push({
        key: controlKey(control),
        detail: `${Math.round(tap.width)}×${Math.round(tap.height)}`
      });

    const style = getComputedStyle(control);
    const rootStyle = getComputedStyle(document.documentElement);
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
    // 與 affordance.spec.ts 相同的例外：導覽列靠位置表意、<summary> 由瀏覽器畫
    // 展開標記、跳至內容連結平時藏起來、標誌就是「回首頁」。
    // 月曆裡沒有時段的日子不能按，看起來就不該像按鈕（方向鍵仍走得到）。
    const exempt =
      control.matches('[data-slot-day][aria-disabled="true"]') ||
      control.closest('nav, .workspace-nav, .patient-nav, summary') !== null ||
      control.classList.contains('skip-link') ||
      control.classList.contains('brand');
    if (!looksClickable && !exempt)
      shape.push({
        key: controlKey(control),
        detail: [
          `borderTopStyle=${style.borderTopStyle}`,
          `borderTopWidth=${style.borderTopWidth}`,
          `borderTopColor=${style.borderTopColor}`,
          `backgroundColor=${style.backgroundColor}`,
          `appearance=${style.appearance}`,
          `webkitAppearance=${(style as unknown as Record<string, string>)['webkitAppearance']}`,
          `--surface=${rootStyle.getPropertyValue('--surface').trim()}`,
          `--field-border=${rootStyle.getPropertyValue('--field-border').trim()}`,
          `styleSheets=${document.styleSheets.length}`,
          `readyState=${document.readyState}`
        ].join(' ')
      });
  }

  // 只看得見的文字：只給報讀器的隱藏文字（1px 外框）不算。
  const visibleTexts = (scope: Element) => {
    const texts: Text[] = [];
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const host = node.parentElement;
      if ((node.textContent ?? '').trim() === '' || host === null) continue;
      if (box(host) === null) continue;
      texts.push(node);
    }
    return texts;
  };

  // 短標籤（8 字以內、沒有空白）被拆成兩行以上：affordance.spec.ts 的判準，
  // 用垂直範圍而不是 rect 數（圖示與文字同一行也會有好幾個 rect）。
  const labels: Finding[] = [];
  for (const control of root.querySelectorAll<HTMLElement>(
    'a[href], button, summary, [role="tab"]'
  )) {
    if (box(control) === null || inProse(control)) continue;
    const texts = visibleTexts(control);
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
      Math.max(...rects.map((item) => item.bottom)) -
      Math.min(...rects.map((item) => item.top));
    const fontSize = Number.parseFloat(getComputedStyle(control).fontSize);
    if (extent > fontSize * 2)
      labels.push({
        key: `${keyOf(control)}「${digits(text)}」`,
        detail: `${Math.round(extent)}px／字級 ${fontSize}px`
      });
  }

  // 低於門檻的可見文字，一種元素記一筆。次要文字（SECONDARY_TEXT）的門檻是
  // 14px，其餘是這個介面的任務文字字級。
  const small = new Map<string, Finding>();
  for (const node of visibleTexts(root)) {
    const host = node.parentElement!;
    const size = Number.parseFloat(getComputedStyle(host).fontSize);
    const isSecondary = host.closest(secondary) !== null;
    if (size >= (isSecondary ? 14 : minText)) continue;
    const key = keyOf(host);
    if (!small.has(key))
      small.set(key, {
        key,
        detail: `${size}px${isSecondary ? '（次要，下限 14px）' : ''}「${(node.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 12)}」`
      });
  }

  return {
    overflow:
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
    clipped,
    labels,
    text: [...small.values()],
    target44,
    shape
  };
}

export async function measure(
  page: Page,
  rootSelector: string,
  minText: number
): Promise<PhoneProbe> {
  return page.evaluate(probe, [
    rootSelector,
    minText,
    SECONDARY_TEXT.join(', ')
  ] as [string, number, string]);
}

/**
 * 還沒通過的格（NOT_YET）。這是棘輪：涵蓋的格斷言「仍然不合格，而且沒有變得
 * 更糟」，修好一部分或全部時測試轉紅，提醒更新或移出清單。
 *
 * `known` 以視窗格為鍵：清單類是那一格登記的發現 key（涵蓋的狀態合起來），
 * overflow 是登記的最大 px。兩個引擎不同時，用 `chromium:M320` 這種鍵分開登記。
 */
export type Debt = {
  surface: string;
  check: Check;
  states: string[];
  known: Record<string, string[] | number>;
  owner: string;
  since: string;
  why: string;
};

export function knownFor(
  debt: Debt,
  viewport: string,
  project: string
): string[] | number | undefined {
  return debt.known[`${project}:${viewport}`] ?? debt.known[viewport];
}

export type ProbeRecord = {
  surface: string;
  state: string;
  viewport: string;
  project: string;
  /** 斷言合格的項目。 */
  checks: Check[];
  /** NOT_YET 的項目：斷言仍然不合格、沒有更糟（棘輪）。 */
  pending: { check: Check; owner: string; since: string }[];
  probe: PhoneProbe;
};

/** 這一項合格：水平捲軸不超過 1px，其餘項目沒有任何發現。 */
export function passes(probe: PhoneProbe, check: Check): boolean {
  return check === 'overflow' ? probe.overflow <= 1 : probe[check].length === 0;
}

const keys = (findings: Finding[]) => [
  ...new Set(findings.map((finding) => finding.key))
];

/**
 * 斷言一格。用 soft：同一個視窗下一個狀態失敗，不該讓後面的狀態沒有結果。
 * 每一格的量測都記到 `records`，測試結束時附在結果裡。
 */
export function expectCell(
  record: ProbeRecord,
  records: ProbeRecord[],
  debts: Debt[]
): void {
  records.push(record);
  const where = `${record.surface}／${record.state}＠${record.viewport}`;
  for (const check of record.checks) {
    if (check === 'overflow')
      expect
        .soft(record.probe.overflow, `${where} 水平捲軸（px）`)
        .toBeLessThanOrEqual(1);
    else expect.soft(record.probe[check], `${where} ${check}`).toEqual([]);
  }
  for (const { check } of record.pending) {
    const debt = debtFor(debts, record, check)!;
    const known = knownFor(debt, record.viewport, record.project);
    const label = `${where} ${check}（NOT_YET，${debt.owner}，${debt.since} 登記）`;
    if (check === 'overflow') {
      expect
        .soft(
          record.probe.overflow,
          `${label} 已經合格：請移出 NOT_YET、改成正式斷言`
        )
        .toBeGreaterThan(1);
      expect
        .soft(record.probe.overflow, `${label} 比登記的更寬`)
        .toBeLessThanOrEqual(known as number);
    } else {
      const extra = keys(record.probe[check]).filter(
        (key) => !(known as string[]).includes(key)
      );
      expect.soft(extra, `${label} 出現登記以外的發現`).toEqual([]);
    }
  }
}

export function debtFor(
  debts: Debt[],
  cell: { surface: string; state: string; viewport: string; project: string },
  check: Check
): Debt | undefined {
  return debts.find(
    (debt) =>
      debt.surface === cell.surface &&
      debt.check === check &&
      debt.states.includes(cell.state) &&
      knownFor(debt, cell.viewport, cell.project) !== undefined
  );
}

/**
 * 一個視窗格走完之後，每一筆清單類 NOT_YET 在這一格的發現（涵蓋的狀態合起來）
 * 必須剛好等於登記的集合：少了代表修好了一部分（或全部），要更新或移出清單。
 */
export function expectDebtsSettled(
  records: ProbeRecord[],
  debts: Debt[],
  surface: string,
  viewport: string,
  project: string
): void {
  for (const debt of debts) {
    if (debt.surface !== surface || debt.check === 'overflow') continue;
    const known = knownFor(debt, viewport, project);
    if (known === undefined) continue;
    const check = debt.check;
    const seen = new Set(
      records
        .filter(
          (record) =>
            record.viewport === viewport && debt.states.includes(record.state)
        )
        .flatMap((record) => keys(record.probe[check]))
    );
    const fixed = (known as string[]).filter((key) => !seen.has(key));
    expect
      .soft(
        fixed,
        seen.size === 0
          ? `${surface}＠${viewport} ${check} 已經合格：請把這一筆移出 NOT_YET、改成正式斷言（${debt.owner}，${debt.since} 登記）`
          : `${surface}＠${viewport} ${check} 有登記的發現已經修好：請從 NOT_YET 移除（${debt.owner}，${debt.since} 登記）`
      )
      .toEqual([]);
  }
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

/**
 * 六項以外、每個狀態都要成立的事：文件語言、時間的數字等寬、可點的範圍至少 24px
 * （WCAG 2.2 SC 2.5.8；小於 24px 的，以它為中心的 24px 圓不能碰到別的目標）。
 */
export async function measureBasics(page: Page, rootSelector: string) {
  return page.evaluate((selector) => {
    const root = document.querySelector(selector);
    if (root === null) throw new Error(`找不到量測範圍 ${selector}`);
    const shown = (element: Element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return (
        rect.width >= 2 && rect.height >= 2 && style.visibility !== 'hidden'
      );
    };
    const looseTimes: string[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const text = (walker.currentNode.textContent ?? '').trim();
      const host = walker.currentNode.parentElement;
      if (host === null || !/\d:\d\d/.test(text) || !shown(host)) continue;
      if (!getComputedStyle(host).fontVariantNumeric.includes('tabular-nums'))
        looseTimes.push(`${host.tagName}.${host.className}「${text}」`);
    }
    const targets = [
      ...root.querySelectorAll<HTMLElement>(
        'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="tab"]'
      )
    ]
      .filter(shown)
      .map((element) => {
        const label =
          element instanceof HTMLInputElement &&
          ['checkbox', 'radio'].includes(element.type)
            ? element.closest('label')
            : null;
        const inSentence =
          element.matches('a[href]') &&
          [...(element.parentElement?.childNodes ?? [])].some(
            (node) =>
              node.nodeType === Node.TEXT_NODE &&
              (node.textContent ?? '').trim() !== ''
          );
        return {
          name: `${element.tagName}#${element.id}「${(element.textContent ?? '').trim().slice(0, 12)}」`,
          rect: (label ?? element).getBoundingClientRect(),
          inSentence
        };
      });
    const smallTargets = targets
      .filter(({ rect, inSentence }, index) => {
        if (inSentence || Math.min(rect.width, rect.height) >= 24) return false;
        const x = rect.x + rect.width / 2;
        const y = rect.y + rect.height / 2;
        return targets.some(({ rect: other }, at) => {
          if (at === index) return false;
          const small = Math.min(other.width, other.height) < 24;
          const nearX = small
            ? other.x + other.width / 2
            : Math.max(other.left, Math.min(x, other.right));
          const nearY = small
            ? other.y + other.height / 2
            : Math.max(other.top, Math.min(y, other.bottom));
          return Math.hypot(x - nearX, y - nearY) < (small ? 24 : 12);
        });
      })
      .map(
        ({ name, rect }) =>
          `${name} ${Math.round(rect.width)}×${Math.round(rect.height)}`
      );
    return { lang: document.documentElement.lang, looseTimes, smallTargets };
  }, rootSelector);
}

export const GOOD_BASICS = {
  lang: 'zh-Hant-TW',
  looseTimes: [],
  smallTargets: []
};
