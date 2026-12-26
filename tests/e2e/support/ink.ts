import type { Locator, Page } from '@playwright/test';

import { paintedWords, type PaintedWords } from './painted-contrast';
import { expect } from './test';

// 淡彩漸層字（INK-TINT-2026-12-26）：淺色、深色主題的標題與重點字，三個畫面共用這幾個檢查。

/** 換主題，不等顏色慢慢變：量到的就是最後的樣子。 */
export async function setTheme(page: Page, theme: string): Promise<void> {
  await page.evaluate((name) => {
    const still = new CSSStyleSheet();
    // 「跳至主要內容」與右上角的通知平常在畫面外：不在這裡量。主區不撐滿視窗，頁尾才進得來。
    still.replaceSync(
      `*, *::before, *::after { transition: none !important }
      .skip-link, #status { display: none !important }
      main { min-height: 0 !important }`
    );
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, still];
    document.documentElement.setAttribute('data-theme', name);
  }, theme);
}

/** 畫面上看到的字色：漸層、哪一個顏色變數，或（都不是）算出來的顏色。 */
export const inkOf = (target: Locator): Promise<string> =>
  target.evaluate((node) => {
    const seen = getComputedStyle(node).webkitTextFillColor;
    if (/^rgba\(.*, 0\)$/.test(seen)) return '漸層';
    const probe = node.appendChild(document.createElement('i'));
    probe.style.webkitTextFillColor = 'currentcolor';
    const name = ['--ink', '--ink-muted'].find((token) => {
      probe.style.color = `var(${token})`;
      return getComputedStyle(probe).color === seen;
    });
    probe.remove();
    return name ?? seen;
  });

/**
 * 淺色或深色主題套了漸層、自己的顏色在哪個主題卻是灰字（--ink-muted）的字：護眼主題沒有
 * 漸層，同一個字在三個主題輕重就不同。重點字補 color: var(--ink)，次要的字不要套漸層。
 * 步驟條的「第 N 步，共 3 步」是名單裡特地列的，不算。先用 setTheme 關掉過渡再量。
 */
export const mutedInk = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const root = document.documentElement;
    const was = root.dataset['theme']!;
    const texts = [...document.querySelectorAll('body *')].filter(
      (node) =>
        node.checkVisibility() &&
        !node.closest('.booking-step-progress') &&
        [...node.childNodes].some(
          (part) => part.nodeType === 3 && part.textContent!.trim() !== ''
        )
    );
    const probe = document.body.appendChild(document.createElement('i'));
    probe.style.color = 'var(--ink-muted)';
    const tinted = new Set<Element>();
    const muted = new Map<Element, string[]>();
    for (const theme of ['light', 'dark', 'warm']) {
      root.dataset['theme'] = theme;
      const grey = getComputedStyle(probe).color;
      for (const node of texts) {
        const { color, webkitTextFillColor } = getComputedStyle(node);
        if (/^rgba\(.*, 0\)$/.test(webkitTextFillColor)) tinted.add(node);
        if (color === grey)
          muted.set(node, [...(muted.get(node) ?? []), theme]);
      }
    }
    probe.remove();
    root.dataset['theme'] = was;
    return [...tinted]
      .filter((node) => muted.has(node))
      .map((node) => {
        const [up, own] = [node.parentElement!, node].map(
          ({ localName, className }) => `${localName}.${className}`
        );
        return `${up} > ${own}（${muted.get(node)!.join('、')}）：${node.textContent.trim().slice(0, 24)}`;
      });
  });

/** 字自己是透明的（漸層）那些元素：文字與標籤。 */
export const tintedText = (page: Page): Promise<string[]> =>
  page.evaluate(() =>
    [...document.querySelectorAll('body *')]
      .filter(
        (node) =>
          node.checkVisibility() &&
          [...node.childNodes].some(
            (part) => part.nodeType === 3 && part.textContent!.trim() !== ''
          ) &&
          /^rgba\(.*, 0\)$/.test(getComputedStyle(node).webkitTextFillColor)
      )
      .map((node) => node.textContent.trim())
  );

/**
 * 三個主題都量：漸層的每一個顏色對字底下真的顏色都要達標（一般字 4.5、大字 3）；護眼主題
 * 沒有漸層。`titles` 一定要是漸層，`solid` 一定不是（紅色的「未到」、小字、內文）。
 */
export async function expectReadableInk(
  page: Page,
  { titles, solid = [] }: { titles: string[]; solid?: string[] }
): Promise<void> {
  // 一張截圖量整頁：畫面拉到和內容一樣高，不用一段一段捲。
  await setTheme(page, 'light');
  const before = page.viewportSize()!;
  const { width } = before;
  const tall = await page.evaluate(
    () =>
      Math.max(
        ...[...document.querySelectorAll('body, main')].map(
          (n) => n.scrollHeight
        )
      ) + 200
  );
  await page.setViewportSize({ width, height: Math.min(tall, 6000) });
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  for (const theme of ['light', 'dark', 'warm']) {
    await setTheme(page, theme);
    const top = page.locator('dialog[open]');
    const all = await paintedWords(
      page,
      (await top.count()) > 0 ? top.last() : page.locator('body')
    );
    const tinted = all.filter(({ gradient }) => gradient);
    const wants = ({ large }: PaintedWords) => (large ? 3 : 4.5);
    expect(
      tinted.filter((piece) => !(piece.ratio >= wants(piece))),
      `${theme}：看不清楚的漸層字`
    ).toEqual([]);
    const names = tinted.map(({ words }) => words);
    if (theme === 'warm') expect(names, '護眼主題維持實色').toEqual([]);
    else
      for (const title of titles)
        expect(names, `${theme}：${title}`).toContain(title);
    for (const words of solid) {
      expect(names, `${theme}：${words} 維持實色`).not.toContain(words);
      expect(all.map((piece) => piece.words)).toContain(words);
    }
  }
  await setTheme(page, 'light');
  await page.setViewportSize(before);
}

/** 一個畫面全部的檢查：看得清楚、只換顏色、藏起來的字沒有被畫出來。 */
export async function expectInk(
  page: Page,
  words: { titles: string[]; solid?: string[] }
): Promise<void> {
  await expectReadableInk(page, words);
  expect(await mutedInk(page), '灰字套了漸層').toEqual([]);
  for (const theme of ['light', 'dark']) {
    await setTheme(page, theme);
    expect(await changedByInk(page), `${theme}：漸層動到別的`).toEqual([]);
    expect(await paintedGhosts(page), `${theme}：藏起來的字`).toEqual([]);
    expect(await blankLabels(page), `${theme}：空白的標籤`).toEqual([]);
  }
  await setTheme(page, 'light');
}

/** 元素自己的底：漸層字多一層只畫在字上的背景，拿掉它才是底；沒有底就是 none。 */
export const ownFace = (node: Element): string => {
  const { backgroundClip, backgroundImage } = getComputedStyle(node);
  return backgroundClip.startsWith('text')
    ? backgroundImage.replace(/^linear-gradient\((?:[^()]|\([^()]*\))*\), /, '')
    : backgroundImage;
};

/** 給報讀聽、畫面上藏起來的字，不能落在漸層字的範圍裡：會被畫出來、疊在別的字上。 */
const paintedGhosts = (page: Page): Promise<string[]> =>
  page.evaluate(() =>
    [...document.querySelectorAll('.visually-hidden, .cp-sr')]
      .filter((node) => {
        if (node.textContent.trim() === '') return false;
        const own = node.getBoundingClientRect();
        for (let up = node.parentElement; up; up = up.parentElement) {
          if (!getComputedStyle(up).backgroundClip.includes('text')) continue;
          const box = up.getBoundingClientRect();
          if (
            own.right > box.left &&
            own.left < box.right &&
            own.bottom > box.top &&
            own.top < box.bottom
          )
            return true;
        }
        return false;
      })
      .map((node) => node.textContent.trim())
  );

/**
 * 漸層字裡面有自己底色的標籤：透明是繼承來的，自己的底又蓋住外層的漸層，字就整個不見。
 */
const blankLabels = (page: Page): Promise<string[]> =>
  page.evaluate(() =>
    [...document.querySelectorAll('body *')]
      .filter((node) => {
        const words = [...node.childNodes].some(
          (part) => part.nodeType === 3 && part.textContent!.trim() !== ''
        );
        if (!words || !node.checkVisibility()) return false;
        if (!/^rgba\(.*, 0\)$/.test(getComputedStyle(node).webkitTextFillColor))
          return false;
        for (let up: Element | null = node; up; up = up.parentElement) {
          const look = getComputedStyle(up);
          if (look.backgroundClip.includes('text')) return false;
          if (
            look.backgroundImage !== 'none' ||
            !/^rgba\(.*, 0\)$/.test(look.backgroundColor)
          )
            return true;
        }
        return true;
      })
      .map((node) => node.textContent.trim())
  );

/**
 * 漸層只換字的顏色：把漸層規則拿掉再比一次（瀏覽器不支援時就是這個樣子），每個元素自己的底
 * 和每段字的位置都要一樣，而且字都看得見。回傳不一樣的那幾個。
 */
const changedByInk = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const read = () =>
      [...document.querySelectorAll('body *')]
        .filter((node) => node.checkVisibility())
        .map((node) => {
          const style = getComputedStyle(node);
          const text = [...node.childNodes].find(
            (part) => part.nodeType === 3 && part.textContent!.trim() !== ''
          );
          const range = document.createRange();
          if (text) range.selectNodeContents(text);
          const { x, y, width } = range.getBoundingClientRect();
          return {
            name: `${node.tagName}.${node.getAttribute('class') ?? node.id}`,
            words: node.textContent.trim().slice(0, 20),
            hidden: node.closest('.visually-hidden') !== null,
            clear: /^rgba\(.*, 0\)$/.test(style.webkitTextFillColor),
            face: /(^|, )none$/.test(style.backgroundImage)
              ? 'none'
              : style.backgroundClip.startsWith('text')
                ? style.backgroundImage.replace(
                    /^linear-gradient\((?:[^()]|\([^()]*\))*\), /,
                    ''
                  )
                : style.backgroundImage,
            spot: text ? [x, y, width].map(Math.round).join(' ') : ''
          };
        });
    const still = new CSSStyleSheet();
    still.replaceSync('*, *::before, *::after { transition: none !important }');
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, still];
    const on = read();
    const taken: [CSSStyleSheet, number, string][] = [];
    for (const sheet of document.styleSheets)
      for (let at = sheet.cssRules.length - 1; at >= 0; at -= 1) {
        const rule = sheet.cssRules[at]!;
        if (
          rule instanceof CSSSupportsRule &&
          rule.conditionText.includes('background-clip')
        ) {
          taken.push([sheet, at, rule.cssText]);
          sheet.deleteRule(at);
        }
      }
    const off = read();
    for (const [sheet, at, css] of taken.reverse()) sheet.insertRule(css, at);
    if (taken.length === 0) return ['沒有找到漸層規則'];
    return on.flatMap((piece, at) => {
      const plain = off[at]!;
      const wrong = [
        ...(piece.face === plain.face
          ? []
          : [`底 ${plain.face} → ${piece.face}`]),
        ...(piece.hidden || piece.spot === plain.spot
          ? []
          : [`位置 ${plain.spot} → ${piece.spot}`]),
        ...(plain.clear ? ['拿掉漸層後字是透明的'] : [])
      ];
      return wrong.map((what) => `${piece.name}「${piece.words}」${what}`);
    });
  });
