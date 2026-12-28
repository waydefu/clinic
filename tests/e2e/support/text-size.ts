import { expect, type Locator, type Page } from '@playwright/test';

/**
 * 把文字放大到 200%（或 `percent`），等整頁都放大完才回來。有過渡的話，字級與間距一層一層
 * 往內傳，WebKit 忙的時候最裡面的按鈕晚很多格才變大，測試就在它移動的途中按下去，按空了。
 * 放大的那一刻先關掉過渡，整頁一次到位（「減少動態」時頁面自己已經關掉，這裡不靠它）。
 */
export async function doubleText(page: Page, percent = 200): Promise<void> {
  await page.evaluate(async (size) => {
    const still = new CSSStyleSheet();
    still.replaceSync('*, *::before, *::after { transition: none !important }');
    const sheets = [...document.adoptedStyleSheets];
    document.adoptedStyleSheets = [...sheets, still];
    document.documentElement.style.fontSize = `${size}%`;
    // 有的留白跟著別人的高度走（底部選單），下一格才改寫：等那一格過完。用 ResizeObserver
    // 等，不用計時器：測試常把時鐘停住。
    await new Promise<void>((done) => {
      const frame = new ResizeObserver(() => {
        frame.disconnect();
        done();
      });
      frame.observe(document.documentElement);
    });
    // 趁過渡關著，讀每個元素的字級，讓整頁現在就算完。收合的 <details> 裡面平常不算，
    // 只讀版面會漏掉，之後才開始變大。
    for (const node of document.querySelectorAll('*'))
      void getComputedStyle(node).fontSize;
    // 放回原本的樣式表，過渡照舊。上面存的是複本：adoptedStyleSheets 本身會跟著變。
    document.adoptedStyleSheets = sheets;
  }, percent);
  // 比數字，不比字串：WebKit 把 20.8px 存成 20.799999px。
  await expect
    .poll(() =>
      page.evaluate(() =>
        parseFloat(getComputedStyle(document.documentElement).fontSize)
      )
    )
    .toBeCloseTo((16 * percent) / 100, 3);
}

/**
 * 等畫面停好才量。有的留白跟著別人的高度走（底部選單），下一格才改寫：先等一格。再把還在跑的
 * 過渡走完；外層走完，內層可能才開始，所以走到沒有為止（「減少動態」時頁面自己已經關掉過渡）。
 */
export const settle = (page: Page) =>
  page.evaluate(async () => {
    // 用 ResizeObserver 等，不用計時器：測試常把時鐘停住。
    await new Promise<void>((done) => {
      const frame = new ResizeObserver(() => {
        frame.disconnect();
        done();
      });
      frame.observe(document.documentElement);
    });
    const moving = () =>
      document
        .getAnimations()
        .filter(
          (move) =>
            move instanceof CSSTransition && move.playState !== 'finished'
        );
    for (let moves = moving(); moves.length > 0; moves = moving())
      for (const move of moves) move.finish();
  });

/**
 * 只放大文字、間距不變：iPhone Safari 的「aA」就是這樣。要在 `isMobile` 的頁面用，桌面的瀏覽器
 * 不理會 `text-size-adjust`。Playwright 的 WebKit 沒有做這一項，改成把字級的 token 和 body 的字級放大
 * （按鈕常常沒有自己的字級，跟著 body）。
 * `probe` 是畫面上要跟著變大的一顆按鈕，用它確認真的放大了。
 */
export async function onlyText(probe: Locator, percent: number): Promise<void> {
  await expect(probe).toBeVisible();
  const grown = await probe.evaluate((button, size) => {
    const root = document.documentElement;
    const px = () => parseFloat(getComputedStyle(button).fontSize);
    const still = new CSSStyleSheet();
    still.replaceSync('*, *::before, *::after { transition: none !important }');
    const sheets = [...document.adoptedStyleSheets];
    document.adoptedStyleSheets = [...sheets, still];
    const before = px();
    root.style.setProperty('text-size-adjust', `${size}%`);
    if (px() === before) {
      const { body } = document;
      const inherited = parseFloat(getComputedStyle(body).fontSize);
      for (const name of ['--text-body', '--text-md', '--text-lg']) {
        const rem = parseFloat(getComputedStyle(root).getPropertyValue(name));
        root.style.setProperty(name, `${(rem * size) / 100}rem`);
      }
      body.style.fontSize = `${(inherited * size) / 100}px`;
    }
    for (const node of document.querySelectorAll('*'))
      void getComputedStyle(node).fontSize;
    document.adoptedStyleSheets = sheets;
    return px() / before;
  }, percent);
  // 真的放大了才算數。
  expect(grown).toBeCloseTo(percent / 100, 1);
}

/**
 * 捲到最底時，手機底部選單上緣下面還有多少內容（0 以下才對）。黏在底部的條也算在內。
 */
export const hiddenByMenu = async (page: Page, shell: string) => {
  // 頁尾的留白要到下一格才跟上選單的新高度。
  await settle(page);
  return page.evaluate((scope) => {
    window.scrollTo({
      top: document.documentElement.scrollHeight,
      behavior: 'instant'
    });
    const menu = document
      .querySelector('#workspace-navigation')!
      .getBoundingClientRect();
    if (menu.height === 0) throw new Error('底部選單沒有出現');
    const lowest = Math.max(
      ...[...document.querySelectorAll<HTMLElement>(`${scope} *`)]
        .filter((node) => node.checkVisibility() && node.offsetHeight > 0)
        .map((node) => node.getBoundingClientRect().bottom)
    );
    return Math.round(lowest - menu.top);
  }, shell);
};

/**
 * 短詞從中間斷成兩行的地方：日期、星期、時間、「回診 10」這種帶數字的詞，以及欄位名、按鈕、標題等
 * 八個字以內、中間沒有標點和空白的字。`sentence` 是整句話的地方，一般句子不管。
 */
export const splitWords = (page: Page, scope: string, sentence: string) =>
  page.evaluate(
    ([root, skip]) => {
      const lines = (range: Range) => {
        const tops: number[] = [];
        for (const box of range.getClientRects())
          if (
            box.width > 1 &&
            !tops.some((top) => Math.abs(top - box.top) < box.height / 2)
          )
            tops.push(box.top);
        return tops.length;
      };
      const words =
        /\d+月\d+日|（[一二三四五六日]）|[週星期]+[一二三四五六日]|\d{1,2}:\d{2}(?:–\d{1,2}:\d{2})?|(?:初診|回診) \d+|\d+ (?:位|筆|個時段|分鐘)|(?<![^，。、；：？！（）「」\s])[^，。、；：？！（）「」\s]{2,8}(?![^，。、；：？！（）「」\s])/g;
      const split = new Set<string>();
      for (const part of document.querySelectorAll(root)) {
        const walk = document.createTreeWalker(part, NodeFilter.SHOW_TEXT);
        while (walk.nextNode()) {
          const node = walk.currentNode as Text;
          const holder = node.parentElement!;
          if (!holder.checkVisibility() || holder.closest(skip)) continue;
          for (const found of node.data.matchAll(words)) {
            const range = document.createRange();
            range.setStart(node, found.index);
            range.setEnd(node, found.index + found[0].length);
            if (lines(range) > 1) split.add(found[0]);
          }
        }
      }
      return [...split];
    },
    [scope, sentence] as const
  );

/**
 * 標題、欄位名、按鈕，還有說明裡「數字＋單位」和引號裡的按鈕名：一行放得下卻拆成兩行的那一段。
 * 括號那一段、標點隔開的每一段各自算一段；比整行還寬的才准在裡面斷。
 */
export const partedNames = (page: Page, scope: string) =>
  page.evaluate((root) => {
    const NAMES = 'h2, h3, h4, legend, label, summary, button, .button, b, dt';
    const found = new Set<string>();
    const lines = (range: Range) => {
      const tops: number[] = [];
      let wide = 0;
      for (const box of range.getClientRects()) {
        if (box.width <= 1) continue;
        wide += box.width;
        if (!tops.some((top) => Math.abs(top - box.top) < box.height / 2))
          tops.push(box.top);
      }
      return { count: tops.length, wide };
    };
    for (const part of document.querySelectorAll(root)) {
      const walk = document.createTreeWalker(part, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) {
        const node = walk.currentNode as Text;
        const holder = node.parentElement!;
        if (!holder.checkVisibility() || holder.closest('option, select'))
          continue;
        const name = holder.closest(NAMES) !== null;
        const words = name
          ? /（[^（）]+）|「[^「」]+」|[^\s，。、；：？！（）「」]+/g
          : /「[^「」]+」|\d+ ?(?:月|日|分|位|筆|項|天|個月|小時|分鐘|個字|字)/g;
        let block = holder;
        while (getComputedStyle(block).display.startsWith('inline'))
          block = block.parentElement!;
        const style = getComputedStyle(block);
        const room =
          block.clientWidth -
          parseFloat(style.paddingLeft) -
          parseFloat(style.paddingRight);
        for (const word of node.data.matchAll(words)) {
          const range = document.createRange();
          range.setStart(node, word.index);
          range.setEnd(node, word.index + word[0].length);
          const { count, wide } = lines(range);
          if (count > 1 && wide <= room) found.add(word[0]);
        }
      }
      // 整個欄位名放得進一行，就要是一行：外層是格線時，中間多一個標記就會各佔一格。
      for (const name of part.querySelectorAll('label, legend')) {
        if (!name.checkVisibility()) continue;
        const range = document.createRange();
        const texts = document.createTreeWalker(name, NodeFilter.SHOW_TEXT);
        const tops: number[] = [];
        let wide = 0;
        let whole = '';
        while (texts.nextNode()) {
          const node = texts.currentNode as Text;
          const holder = node.parentElement!;
          if (
            holder.closest('select, output, .visually-hidden, .sr-only') ||
            !holder.checkVisibility() ||
            node.data.trim() === ''
          )
            continue;
          range.selectNodeContents(node);
          for (const box of range.getClientRects()) {
            if (box.width <= 1) continue;
            wide += box.width;
            if (!tops.some((top) => Math.abs(top - box.top) < box.height / 2))
              tops.push(box.top);
          }
          whole += node.data.trim();
        }
        const style = getComputedStyle(name);
        const room =
          name.clientWidth -
          parseFloat(style.paddingLeft) -
          parseFloat(style.paddingRight);
        if (tops.length > 1 && wide <= room) found.add(whole);
      }
    }
    return [...found];
  }, scope);

/**
 * 放錯位置的標點：每一段文字逐字看，換行後第一個字是逗號、句號或右括號、右引號，或上一行最後
 * 一個字是左括號、左引號，就記下那一段。
 */
export const strays = (page: Page, scope: string) =>
  page.evaluate((root) => {
    const found = new Set<string>();
    const range = document.createRange();
    for (const block of document.querySelectorAll(root)) {
      const walk = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      let last: DOMRect | undefined;
      let before = '';
      while (walk.nextNode()) {
        const text = walk.currentNode as Text;
        for (let index = 0; index < text.length; index += 1) {
          range.setStart(text, index);
          range.setEnd(text, index + 1);
          // 行首的字在 WebKit 會多一個寬度 0 的框，留在上一行。
          const box = [...range.getClientRects()].find(
            ({ width }) => width > 1
          );
          const letter = text.data[index]!;
          if (!box || letter.trim() === '') continue;
          if (
            last !== undefined &&
            box.top + box.height / 2 > last.bottom &&
            (/[，。、；：）」]/.test(letter) || /[（「]/.test(before))
          )
            found.add(block.textContent.trim());
          last = box;
          before = letter;
        }
      }
    }
    return [...found];
  }, scope);

/**
 * 下拉選單裡看不完整的字，每一個選項都量。用同樣的字、同樣的寬排一次：一行放不下又不換行，或
 * 換行後比選單高，就是被切掉。
 */
export const cutOptions = async (scope: Locator) => {
  await settle(scope.page());
  return scope.locator('select').evaluateAll((all) => {
    return (all as HTMLSelectElement[])
      .filter((select) => select.checkVisibility())
      .flatMap((select) => {
        const kept = select.selectedIndex;
        const cut = [...select.options].flatMap((option) => {
          select.selectedIndex = option.index;
          const style = getComputedStyle(select);
          const room = (sides: string[], size: number) =>
            sides.reduce(
              (left, side) =>
                left - parseFloat(style.getPropertyValue(`padding-${side}`)),
              size
            );
          const copy = document.createElement('div');
          copy.textContent = option.text;
          copy.style.cssText = `position:absolute;font:${style.font};font-size:${style.fontSize};line-height:normal;text-size-adjust:none;white-space:${style.whiteSpace};width:${room(['left', 'right'], select.clientWidth)}px`;
          document.body.append(copy);
          const wide = copy.scrollWidth > copy.clientWidth + 1;
          const tall = copy.scrollHeight;
          // 字本身的高度：扣掉行高多出來的空白。
          copy.style.whiteSpace = 'nowrap';
          const ink = tall - copy.scrollHeight + parseFloat(style.fontSize);
          const fits =
            !wide && ink <= room(['top', 'bottom'], select.clientHeight) + 1;
          copy.remove();
          return fits ? [] : [option.text];
        });
        select.selectedIndex = kept;
        return cut;
      });
  });
};
