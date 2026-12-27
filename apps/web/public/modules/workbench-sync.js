// 線上模式的工作臺資料同步：重讀伺服器資料，但不能在櫃台正在輸入時重畫清單
// （重畫會收掉展開中的改期、備註表單，並洗掉尚未送出的輸入）。

import { afterPress, pressing } from './press.js';
import { taipeiDate, taipeiTodayDate } from './taipei-time.js';
import { dayLabel, formatTime } from './ui-format.js';

// 預約卡片裡打開的面板（改期、取消、注意、改回）也算：重畫會把它收掉。
const OPEN_FORM = '[data-appointment-card] .appt-panel:not([hidden])';
const FIELDS =
  '#today-list, #appointments, #week-view, #follow-up-list, #contact-list, #contact-later';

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
  let pendingAt = 0;
  // 最後一次讀到的時間，和畫面上那份資料是何時讀的。讀到了但還沒換上（正在填、
  // 有勾選）時兩者不同；「資料更新於」只能寫後者。
  let lastAt = 0;
  let shownAt = 0;
  let generation = 0;
  // 正在寫入的有幾筆：讀到的可能已經含自己剛存的，先換上會被說成「別人改的」。
  let writing = 0;
  const flush = () => {
    if (pending === undefined || writing > 0 || isEditing()) return;
    const next = pending;
    pending = undefined;
    apply(next);
    shownAt = pendingAt;
    report(true);
  };
  const report = (ok) =>
    onStatus({
      ok,
      at: shownAt,
      ...(pending === undefined ? {} : { waiting: true })
    });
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
        pendingAt = lastAt = now();
        flush();
        // 等自己的寫入畫好就會換上，不用說「有新資料」。
        if (pending !== undefined && writing === 0) report(true);
      } catch {
        report(false);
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
    // 寫入開始到畫好：這期間讀到的先不換上。回傳的函式＝結束了，只能叫一次。
    hold: () => {
      writing += 1;
      return () => {
        writing -= 1;
        flush();
        if (pending !== undefined && writing === 0) report(true);
      };
    },
    // 409：別台已改過資料，立刻重讀。
    afterFailure: (error) =>
      error?.code === 'CONFLICT' ? refresh() : undefined,
    refreshIfStale: (ms) => (now() - lastAt > ms ? refresh() : undefined),
    // 本機剛寫入成功並自行套用：先前暫存的資料已過時。
    discard: () => {
      generation += 1;
      if (pending === undefined) return;
      pending = undefined;
      report(true);
    },
    markFresh: () => {
      shownAt = lastAt = now();
      report(true);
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
    '[data-appointment-card], [data-appointment-forms], [data-contact-row], form, [id]'
  );
  if (scope == null) return undefined;
  const own = `${el.localName}${marks(el)}`;
  return `${scope.id === '' ? scope.localName + marks(scope) : `#${CSS.escape(scope.id)}`} ${own}`;
}
export function keepFocus(redraw) {
  const before = document.activeElement;
  const selector = focusSelector(before);
  redraw();
  if (selector === undefined || document.activeElement === before) return;
  document.querySelector(selector)?.focus({ preventScroll: true });
}

/**
 * 同步列的字。更新不了時寫明畫面上是幾點的資料；不是今天讀的連日期一起寫，
 * 從沒讀到過就不寫時間。
 */
export function syncText({ ok, at, waiting }, today = taipeiTodayDate()) {
  const iso = new Date(at).toISOString();
  const day = at > 0 && taipeiDate(iso) !== today ? dayLabel(iso) : '';
  const time = at > 0 ? `${day}${formatTime(iso)}` : '';
  const note = waiting ? '有新資料，填完或取消勾選後會更新。' : '';
  if (ok) return `${note}${time && `資料更新於 ${time}`}`;
  return `${time && `這是 ${time} 的資料，可能不是最新的。`}${note}`;
}

/**
 * 標題列多一行或少一行時，正在看的地方留在原來的位置：標題列已經捲出畫面上緣的話，
 * 同一刻就把差的高度捲回來。iPhone 的 Safari 不會自己補；會補的 WebKit 也晚一拍，
 * 正好按下去的那一下會落空。正在平滑捲動時不插手，免得捲到一半停住。
 */
function createScrollKeeper() {
  let at = 0;
  let run = 0;
  window.addEventListener(
    'scroll',
    () => {
      run = performance.now() - at < 50 ? run + 1 : 0;
      at = performance.now();
    },
    { passive: true }
  );
  return (heading, draw) => {
    const bottom = () => heading?.getBoundingClientRect().bottom ?? 0;
    const before = bottom();
    draw();
    const top = bottom() - before;
    if (before < 0 && top && !(run > 2 && performance.now() - at < 50))
      window.scrollBy({ top, behavior: 'instant' });
  };
}

// 接上頁面事件：重新可見、每 2 分鐘、表單關閉後補畫、手動按鈕。
export function startWorkbenchSync({
  elements,
  read,
  apply,
  enabled,
  onStatus = () => {}
}) {
  let held; // 按著的時候讀完的結果，放開才寫
  const keepScroll = createScrollKeeper();
  const showStatus = (status) => {
    elements['sync-line'].hidden = false;
    elements['sync-line'].classList.toggle('is-failed', !status.ok);
    elements['sync-line'].classList.toggle('is-waiting', !!status.waiting);
    elements['sync-title'].hidden = status.ok;
    // 手機的今天頁只露出「更新於 14:05」：「資料」兩個字分開放，樣式才收得起來。
    // 更新不了時收起「可能不是最新的」：標題已經說了，紅框才只有兩行。
    const text = syncText(status);
    const part = status.ok ? '資料' : '，可能不是最新的';
    const cut = text.lastIndexOf(status.ok ? '資料更新於' : part);
    const word = document.createElement('span');
    word.className = 'sync-word';
    word.textContent = part;
    elements['sync-text'].replaceChildren(
      ...(cut < 0
        ? [text]
        : [text.slice(0, cut), word, text.slice(cut + part.length)])
    );
  };
  const report = (status) => {
    // 標題列多一行，整頁會往下移，手指底下的按鈕就跑掉了：放開再寫。
    held = pressing() ? status : undefined;
    if (pressing()) return afterPress(settle);
    keepScroll(elements['sync-line'].parentElement, () => showStatus(status));
    onStatus();
  };
  const sync = createWorkbenchSync({
    read,
    apply: (next) => keepFocus(() => apply(next)),
    enabled,
    isEditing: () => pressing() || hasUnsentEdits(document),
    onStatus: report
  });
  // 放開了：還在填的不重畫（flush 自己會看），狀態列一定寫出來。
  const settle = () => {
    sync.flush();
    if (held !== undefined) report(held);
  };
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
  // 只有自己按的更新才報讀結果；每兩分鐘的背景更新不出聲。
  elements['sync-refresh'].addEventListener('click', async () => {
    elements['sync-said'].textContent = '';
    await sync.refresh();
    // 結果回來時正按著別處：畫面放開才換，換好了再唸，不會唸到舊的。
    afterPress(() => {
      elements['sync-said'].textContent =
        `${elements['sync-title'].hidden ? '' : '現在更新不了。'}${elements['sync-text'].textContent}`;
    });
  });
  sync.markFresh();
  return sync;
}
