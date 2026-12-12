// 在預約表單裡就地展開隱私權政策全文。
//
// 為什麼用「按需取回」而不是把全文寫進 patient.html：
//
//   1. **不能有兩份。** 全文的權威版本是 /privacy（它要有固定網址才能被官網
//      連結、收藏、列印、標版本號）。把同一段文字再抄一份進預約頁，兩邊遲早
//      不一致——而不一致的法律文件比沒有更糟。
//   2. **不該讓每個人都付這個成本。** 政策全文約 3 KiB，但真正點開來看的是
//      少數；預約頁的 document 預算是 8 KiB，把全文塞進去會直接撞穿，而那是
//      每一位患者、每一次載入都要付的。
//
// 取回的是同源的靜態頁面，不是外部服務、也不送出任何資料。CSP 的
// `connect-src 'self'` 允許這一條，且失敗時會退回「另開 /privacy」的連結，
// 不會讓人卡在一個空的視窗裡。

let dialog;
let bodyNode;
let fallbackNode;
let closeButton;
let cached;
let readCallback;
let returnFocusTo;

function ensureDialog() {
  if (dialog !== undefined) return;

  dialog = document.createElement('dialog');
  dialog.className = 'policy-dialog';
  dialog.setAttribute('aria-labelledby', 'policy-dialog-title');

  const heading = document.createElement('h2');
  heading.id = 'policy-dialog-title';
  heading.className = 'policy-dialog-title';
  heading.textContent = '隱私權政策與個人資料蒐集告知草稿';

  bodyNode = document.createElement('div');
  bodyNode.className = 'policy-dialog-body';
  // 長文要能捲動，而可捲動的區塊必須能被鍵盤聚焦後捲動（WCAG 2.1.1）。
  bodyNode.tabIndex = 0;
  bodyNode.setAttribute('role', 'document');

  fallbackNode = document.createElement('p');
  fallbackNode.className = 'policy-dialog-fallback';
  fallbackNode.hidden = true;

  const actions = document.createElement('div');
  actions.className = 'policy-dialog-actions';
  closeButton = document.createElement('button');
  closeButton.type = 'button';
  closeButton.className = 'button button-secondary';
  closeButton.textContent = '關閉';
  closeButton.addEventListener('click', () => dialog.close());
  actions.append(closeButton);

  dialog.append(heading, bodyNode, fallbackNode, actions);
  dialog.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const returnLink = event.target.closest(
      'a[href="/booking"], a[href="/booking?notice-read=1"]'
    );
    if (returnLink === null) return;
    event.preventDefault();
    if (returnLink.getAttribute('href') === '/booking?notice-read=1')
      readCallback?.();
    dialog.close();
  });
  dialog.addEventListener('close', () => {
    const target = returnFocusTo;
    returnFocusTo = undefined;
    readCallback = undefined;
    target?.focus({ preventScroll: true });
  });
  document.body.append(dialog);
}

// main 起始標籤依 HTML 的標籤斷詞：屬性值加引號時可以含 >，未加引號的值不能含
// >（規格上 > 就結束標籤）。所以引號內一律跳過，引號外第一個 > 才是標籤結尾。
const MAIN_MARKUP =
  /<main(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/main\s*>/i;

/** 從整份政策頁取出第一個 main 元素的標記；沒有時回傳 undefined。 */
export function findMainMarkup(html) {
  return html.match(MAIN_MARKUP)?.[0];
}

/** 只取政策頁的主要內容，捨棄它自己的頁首頁尾——那些在彈窗裡是重複的。 */
function extractPolicyBody(html) {
  // parseFromString 也是 Trusted Types 接收點；只檢查實際要匯入的 main，
  // 不把靜態頁面 head 的 meta 標記送進政策檢查。
  const mainMarkup = findMainMarkup(html);
  if (mainMarkup === undefined) return undefined;
  const parsed = new DOMParser().parseFromString(mainMarkup, 'text/html');
  const main = parsed.querySelector('main');
  if (main === null) return undefined;
  // 彈窗自己有標題，內文的 h1 拿掉避免重複報讀。
  main.querySelector('h1')?.remove();
  return document.importNode(main, true);
}

export async function openPolicyDialog({ onRead } = {}) {
  ensureDialog();
  readCallback = onRead;
  returnFocusTo =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : undefined;
  fallbackNode.hidden = true;
  dialog.showModal();
  closeButton.focus();

  if (cached === undefined) {
    bodyNode.replaceChildren(
      Object.assign(document.createElement('p'), { textContent: '載入中…' })
    );
    try {
      const response = await fetch('/privacy', {
        headers: { accept: 'text/html' }
      });
      if (!response.ok) throw new Error(String(response.status));
      cached = extractPolicyBody(await response.text());
      if (cached === undefined) throw new Error('no main');
    } catch {
      cached = undefined;
      bodyNode.replaceChildren();
      // 退路要是「看得到全文」，不是一句抱歉。
      fallbackNode.replaceChildren(
        document.createTextNode('目前無法在此顯示全文，請改開 '),
        Object.assign(document.createElement('a'), {
          href: '/privacy',
          textContent: '隱私權政策頁',
          target: '_blank',
          rel: 'noopener'
        }),
        document.createTextNode('。')
      );
      fallbackNode.hidden = false;
      return;
    }
  }
  bodyNode.replaceChildren(cached.cloneNode(true));
  bodyNode.scrollTop = 0;
}
