// 線上模式的工作臺資料同步：重讀伺服器資料，但不能在櫃台正在輸入時重畫清單
// （重畫會收掉展開中的改期、備註表單，並洗掉尚未送出的輸入）。

import { formatTime } from './ui-format.js';

// 展開中的「更多處置」也算：重畫會把剛打開的選單收掉。
const OPEN_FORM =
  '#appointments [data-client-form]:not([hidden]), #appointments details[open]';
const FIELDS = '#appointments, #follow-up-list, #contact-list';

export function hasUnsentEdits(doc = document) {
  if (doc.activeElement?.matches?.('input, textarea, select')) return true;
  if (doc.querySelector(OPEN_FORM) !== null) return true;
  return [...doc.querySelectorAll(FIELDS)].some((root) =>
    [...root.querySelectorAll('input, textarea, select')].some((el) => {
      // 單選的 <select> 沒有 selected 屬性時，瀏覽器會自動選第一項；那不是使用者
      // 改的，所以拿「預設選項（沒有就第一項）」來比，而不是逐項比 defaultSelected。
      if (el.tagName === 'SELECT')
        return (
          el.selectedIndex !==
          Math.max(
            [...el.options].findIndex((option) => option.defaultSelected),
            0
          )
        );
      return /^(checkbox|radio)$/.test(el.type)
        ? el.checked !== el.defaultChecked
        : el.value !== el.defaultValue;
    })
  );
}

export function createWorkbenchSync({
  read,
  apply,
  isEditing,
  enabled,
  onStatus,
  now = Date.now
}) {
  let inflight;
  let pending;
  let lastAt = 0;
  let generation = 0;
  const flush = () => {
    if (pending === undefined || isEditing()) return;
    const next = pending;
    pending = undefined;
    apply(next);
  };
  const refresh = () => {
    if (!enabled()) return Promise.resolve();
    inflight ??= (async () => {
      try {
        let next;
        let seen;
        do {
          seen = generation;
          next = await read();
          // 讀的途中本機又寫入成功：這份資料可能是舊的，丟掉重讀。
        } while (seen !== generation);
        pending = next;
        lastAt = now();
        flush();
        onStatus({ ok: true, at: lastAt });
      } catch {
        onStatus({ ok: false, at: lastAt });
      }
    })().finally(() => {
      // 不能放在 async 內的 finally：read() 同步丟錯時它會先於 `??=` 賦值執行。
      inflight = undefined;
    });
    return inflight;
  };
  return {
    refresh,
    flush,
    // 409：別台已改過資料，立刻重讀。
    afterFailure: (error) =>
      error?.code === 'CONFLICT' ? refresh() : undefined,
    refreshIfStale: (ms) => (now() - lastAt > ms ? refresh() : undefined),
    // 本機剛寫入成功並自行套用：先前暫存的資料已過時。
    discard: () => {
      generation += 1;
      pending = undefined;
    },
    markFresh: () => {
      lastAt = now();
      onStatus({ ok: true, at: lastAt });
    }
  };
}

// 重畫後同一個控制項的新節點：用所在的列、表單或區塊加上自己的 data-* 找。
const VOLATILE = /^data-(html|current|active|patient-flag|label|pending)/;
const marks = (node) =>
  [...node.attributes]
    .filter(({ name }) => name.startsWith('data-') && !VOLATILE.test(name))
    .map(({ name, value }) => `[${name}="${CSS.escape(value)}"]`)
    .join('');
function focusSelector(el) {
  if (el === null || el === document.body) return undefined;
  if (el.id !== '') return `#${CSS.escape(el.id)}`;
  const scope = el.parentElement?.closest(
    '[data-appointment-card], [data-appointment-forms], form, [id]'
  );
  if (scope == null) return undefined;
  const own = `${el.localName}${marks(el)}`;
  return `${scope.id === '' ? scope.localName + marks(scope) : `#${CSS.escape(scope.id)}`} ${own}`;
}
function keepFocus(redraw) {
  const before = document.activeElement;
  const selector = focusSelector(before);
  redraw();
  if (selector === undefined || before.isConnected) return;
  document.querySelector(selector)?.focus({ preventScroll: true });
}

// 接上頁面事件：重新可見、每 2 分鐘、表單關閉後補畫、手動按鈕。
export function startWorkbenchSync({ elements, read, apply, enabled }) {
  // 按下到放開之間不重畫：按鈕被換掉，瀏覽器就不會送出 click（點了沒反應）。
  let pressing = false;
  const sync = createWorkbenchSync({
    read,
    apply: (next) => keepFocus(() => apply(next)),
    enabled,
    isEditing: () => pressing || hasUnsentEdits(document),
    onStatus: ({ ok, at }) => {
      elements['sync-line'].hidden = false;
      const when =
        at > 0 ? `資料更新於 ${formatTime(new Date(at).toISOString())}` : '';
      elements['sync-text'].textContent = ok
        ? when
        : `暫時無法更新資料。${when}`;
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') sync.refreshIfStale(30_000);
  });
  window.setInterval(() => {
    if (document.visibilityState === 'visible') sync.refresh();
  }, 120_000);
  for (const type of ['click', 'focusout'])
    document.addEventListener(type, () => window.setTimeout(sync.flush, 0));
  // toggle 不冒泡，要在捕獲階段聽：選單收起來就補畫。
  document.addEventListener(
    'toggle',
    () => window.setTimeout(sync.flush, 0),
    true
  );
  document.addEventListener('pointerdown', () => (pressing = true), true);
  for (const type of ['pointerup', 'pointercancel'])
    document.addEventListener(
      type,
      () =>
        window.setTimeout(() => {
          pressing = false;
          sync.flush();
        }, 0),
      true
    );
  // 放開的事件被系統吃掉（右鍵選單、切到別的程式）時，離開視窗就算放開。
  window.addEventListener('blur', () => (pressing = false));
  elements['sync-refresh'].addEventListener('click', () => sync.refresh());
  sync.markFresh();
  return sync;
}
