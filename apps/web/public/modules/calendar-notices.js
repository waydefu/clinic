// 日曆審核頁最上面那一區：還沒送到 Google 日曆的預約，與日曆上要看一下的接手。
// 平常沒有東西，所以有一筆要列時才由 calendar-pilot-entry 載入；共用的函式以 k 傳入。

const DELIVERY_ACTIONS = {
  create: '要新增',
  update: '要更新',
  remove: '要移除'
};

const TAKEOVER_REASONS = {
  recurring_or_all_day: '日曆上那一格是整天或重複的事件，系統沒辦法改',
  event_gone: '日曆上原本那一格找不到了',
  changed_since_approval: '日曆上那一格在新增之後又被改過',
  forbidden: '系統沒有權限改日曆上那一格',
  not_ours: '日曆上那一格不是診所建立的',
  delete_blocked: '預約已經刪除或封存，但日曆上那一格沒有刪成',
  never_taken_over: '日曆上原本那一格一直沒接上'
};

const whose = (item, displayTime) =>
  `${item.patientName ?? '已刪除或封存的客人'}・${item.startsAt ? displayTime(item.startsAt) : '時間已經查不到'}`;

/** 還沒送到 Google 日曆的一筆：誰、哪個時間、要做什麼、最後一次試的時間。 */
export function deliveryFailureLines(item, displayTime) {
  return [
    whose(item, displayTime),
    `${DELIVERY_ACTIONS[item.action]}，最後一次試是 ${displayTime(item.lastAttemptAt)}`
  ];
}

/** 要人看一下的接手：誰、什麼時候、一句話說明（預約是對的，日曆要自己看）。 */
export function takeoverNoticeLines(item, displayTime) {
  const reason = TAKEOVER_REASONS[item.reason] ?? '日曆上那一格需要看一下';
  let next;
  if (item.reason === 'delete_blocked')
    next = `${reason}，請到 Google 日曆自己刪掉。`;
  else if (item.startsAt)
    next = `預約是對的。${reason}，請到 Google 日曆看一下那個時間。`;
  // 預約與日曆兩邊都沒有了：沒有東西要看，直接說不用處理。
  else if (item.reason === 'event_gone')
    next = `${reason}，預約也已經刪除或封存。不用處理，按「知道了」就好。`;
  else next = `${reason}。預約已經刪除或封存，日曆上還看得到的話請自己刪掉。`;
  return [whose(item, displayTime), next];
}

/** 「知道了」：只送路徑上的預約編號，誰按的與時間由伺服器記。 */
export function acknowledgeTakeoverNotice({ request }, appointmentId) {
  return request(
    `/appointments/calendar-takeover-notices/${appointmentId}/acknowledge`,
    { method: 'POST', body: JSON.stringify({}) }
  );
}

const make = (tag, className = '', text = '') => {
  const element = document.createElement(tag);
  if (className !== '') element.className = className;
  element.textContent = text;
  return element;
};

/** 一列：姓名與說明只當文字放進畫面，不進網址、log 或屬性。 */
function row(lines, phrases) {
  const item = make('li', 'cp-list-item');
  const [who, what] = [make('strong'), make('p', 'cp-subtle')];
  who.append(...phrases(lines[0]));
  what.append(...phrases(lines[1]));
  item.append(who, what);
  return item;
}

function listOf(rows) {
  const list = make('ul', 'cp-list');
  list.append(...rows);
  return list;
}

function heading(text) {
  const title = make('h2', '', text);
  title.tabIndex = -1;
  return title;
}

// 處理完上面幾筆，其他的不一定接著出現：伺服器一次只看前 200 筆，收下的也算在內。
const MORE = '還有其他筆沒有列出來，請通知維護者。';

function moreLine(phrases) {
  const line = make('p', 'cp-subtle');
  line.append(...phrases(MORE));
  return line;
}

function drawUnsent(section, { items, truncated }, { displayTime, phrases }) {
  const rows = items.map((item) =>
    row(deliveryFailureLines(item, displayTime), phrases)
  );
  // 先列兩筆，其餘收起來：Google 出狀況時可能有幾十筆，不能把要確認的卡推到很下面。
  const lead = make('p', 'cp-subtle');
  lead.append(
    ...phrases('診所的預約是對的，日曆上的不一樣。一直都在的話，請通知維護者。')
  );
  section.append(heading('還沒送到 Google 日曆的預約'), lead);
  if (rows.length > 0) section.append(listOf(rows.slice(0, 2)));
  if (rows.length > 2) {
    const more = document.createElement('details');
    const fold = make('summary');
    fold.append(...phrases(`看其他 ${rows.length - 2} 筆`));
    more.append(fold, listOf(rows.slice(2)));
    section.append(more);
  }
  if (truncated) section.append(moreLine(phrases));
}

// 按過「知道了」的，和每一筆現在畫在哪裡。同一筆之後再出事，時間不同，照樣列。
const putAway = new Set();
const latest = new Map();
const keyOf = (notice) => `${notice.appointmentId} ${notice.recordedAt}`;

function drawTakeovers(section, { items, truncated }, k) {
  const { announce, displayTime, lockButton, phrases, showInlineError } = k;
  const block = make('div');
  block.dataset.takeoverNotices = '';
  const rows = items.map((notice) => {
    const item = row(takeoverNoticeLines(notice, displayTime), phrases);
    // 「誰」與「要做什麼」包成一塊：兩行一組，按鈕對齊這塊的中線。
    const text = make('div', 'cp-grow');
    text.append(...item.children);
    item.append(text);
    item.dataset.takeoverNotice = notice.appointmentId;
    latest.set(keyOf(notice), { item, block, section });
    const done = make('button', 'cp-button', '知道了');
    done.type = 'button';
    done.addEventListener('click', async () => {
      const release = lockButton(done, '正在收起…');
      if (release === undefined) return;
      try {
        await acknowledgeTakeoverNotice(k, notice.appointmentId);
      } catch (error) {
        release();
        // 錯誤獨佔這一列最下面一行（calendar-pilot.css）：按鈕留在原處，原地再按就能重試。
        showInlineError(item, error);
        done.focus();
        return;
      }
      putAway.add(keyOf(notice));
      // 等的時候整頁重畫過，讀到的又是收下以前的：拿掉現在畫面上的那一列。
      const shown = latest.get(keyOf(notice));
      if (!shown.item.isConnected) return;
      // 重畫以後人可能已經在別的地方：焦點還在這一列才移。
      const focused =
        shown.item === item || shown.item.contains(document.activeElement);
      k.onAcknowledged(notice.appointmentId);
      const next =
        shown.item.nextElementSibling ?? shown.item.previousElementSibling;
      if (next !== null) shown.item.remove();
      else if (truncated) shown.item.parentElement.remove();
      else shown.block.remove();
      shown.section.hidden = shown.section.childElementCount === 0;
      announce('已收起。');
      if (focused)
        (next?.querySelector('button') ?? k.fallbackFocus())?.focus();
    });
    const actions = make('div', 'cp-actions');
    actions.append(done);
    item.append(actions);
    return item;
  });
  // 這些預約已經送到了，只是日曆那一格要看，所以自己一個標題。
  block.append(heading('Google 日曆上沒跟著改的'));
  if (rows.length > 0) block.append(listOf(rows));
  if (truncated) block.append(moreLine(phrases));
  section.append(block);
}

/** 畫在 section 現有內容的後面；沒有東西、也沒有漏列的，就什麼都不加。 */
export function drawNotices(section, { unsent, takeovers }, k) {
  if (unsent?.items.length > 0 || unsent?.truncated)
    drawUnsent(section, unsent, k);
  // 收下以前讀到的清單，畫的時候已經收下了：不再列出來。
  const items = takeovers?.items.filter((item) => !putAway.has(keyOf(item)));
  if (items?.length > 0 || takeovers?.truncated)
    drawTakeovers(section, { ...takeovers, items }, k);
}
