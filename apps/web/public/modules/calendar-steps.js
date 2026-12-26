// 日曆審核「這個事件要看一下」的步驟單：按了卡片上的「客人預約／忙碌／都不是」才載入。
// 共用的函式由 calendar-pilot-entry 以 k 傳入，這裡不複製。
//
// 客人預約的順序不能換：先到工作臺建立預約 → 再「不採用」這筆事件 → 最後才刪 Google 那
// 一格。先刪的話，診所這邊還沒有這位客人，日曆上也沒了。所以前一步沒做完，畫面上不
// 出現後一步的按鈕。
import { TAIPEI_TIME_ZONE } from '../vendor/domain/schedule.js';

/**
 * 走到第幾步，只記在這個分頁：{ 候選編號: 步 }。編號不透明；姓名、電話、標題與時間都不
 * 記。1＝到工作臺去了；2＝預約建好了（負數：步驟單關著，不自己跳出來）；3＝已從清單拿
 * 掉，還沒按「刪好了」。登出時一起清掉（CALENDAR_PILOT_CLIENT_AUTH_KEYS）。
 */
const KEY = 'calPilotSteps';
const TITLES = { book: '客人預約', busy: '忙碌', none: '都不是' };
const STEPS = ['到工作臺建立預約', '不採用這筆事件', '刪掉 Google 日曆那一格'];
const REASONS = {
  meeting: '會議',
  leave: '休假',
  training: '教育訓練',
  other: '其他'
};
const GONE = '這筆剛被別人處理過，已經不在清單上。';

/** 樣式和程式一起、第一次用到才載入（作法同 booking-page.js）。 */
function loadStyles() {
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = '../calendar-steps.css';
  return new Promise((resolve, reject) => {
    link.addEventListener('load', resolve);
    link.addEventListener('error', reject);
    document.head.append(link);
  });
}

export async function createSteps(k) {
  await loadStyles();
  const { assertRenderable, textNode, newButton } = k;
  let candidates = [];
  /** @type {any} */
  let context = {};
  /** 開著的步驟單：{ candidate, kind, step, node, box } */
  let sheet;
  /** 正在工作臺建立預約的是哪一筆。 */
  let awaiting;
  /** 從清單拿掉的那一筆：它的資料（只在記憶體）與排在它前面的卡，提醒才放得回原位。 */
  const taken = new Map();

  const progress = () => JSON.parse(sessionStorage.getItem(KEY) ?? '{}');
  function mark(id, step) {
    const all = progress();
    if (step) all[id] = step;
    else delete all[id];
    if (Object.keys(all).length > 0)
      sessionStorage.setItem(KEY, JSON.stringify(all));
    else sessionStorage.removeItem(KEY);
  }
  const find = (id) => candidates.find((item) => item.candidateId === id);
  const timeOf = ({ startsAt, endsAt }) =>
    startsAt && endsAt ? k.rangeParts(startsAt, endsAt) : undefined;

  function button(label, primary, onClick) {
    const node = newButton(label, primary);
    node.addEventListener('click', () => onClick(node));
    return node;
  }
  function actions(...buttons) {
    const row = textNode('div', 'cp-actions', '');
    row.append(...buttons);
    return row;
  }
  function googleLink(candidate, primary) {
    const link = k.openInGoogle(candidate, '去 Google 日曆刪');
    if (primary) link.classList.add('cp-button-primary');
    return link;
  }

  /** 說明寫在步驟單裡、按鈕下面；步驟單已經關掉就寫到那張卡片上，不會沒有人看到。 */
  function say(candidate, text) {
    const id = candidate.candidateId;
    const at =
      sheet?.candidate.candidateId === id
        ? sheet.box.querySelector('[data-now]')
        : k.candidateCard(id);
    if (!at) k.announce(text, 'error');
    else k.showInlineError(at, text).scrollIntoView({ block: 'nearest' });
  }

  // ---- 步驟單 ----

  function open(candidate, kind, step = 1) {
    const node = textNode('dialog', 'cp-dialog cp-steps', '');
    node.setAttribute('aria-labelledby', 'cp-steps-title');
    const box = textNode('div', 'cp-correction', '');
    node.append(box);
    const own = { candidate, kind, step, node, box };
    sheet = own;
    if (step === 2) mark(candidate.candidateId, 2);
    node.addEventListener('close', () => closed(own), { once: true });
    k.getRoot().append(node);
    draw();
    node.showModal();
    focusNow();
  }

  function closed(own) {
    own.node.remove();
    if (sheet !== own) return;
    sheet = undefined;
    const id = own.candidate.candidateId;
    if (progress()[id] === 2) mark(id, -2);
    remind();
    // 回到打開它的那一列；那一筆已經拿掉的，回到原位的提醒。
    (
      k.candidateCard(id)?.querySelector(`[data-ask="${own.kind}"]`) ??
      reminder(id)?.querySelector('a')
    )?.focus();
  }

  function draw() {
    const { candidate, kind, node, box } = sheet;
    const title = textNode('h2', '', TITLES[kind]);
    title.id = 'cp-steps-title';
    title.tabIndex = -1;
    const head = textNode('div', 'cp-row', '');
    head.append(
      title,
      button('關閉', false, () => node.close())
    );
    // 和清單同一種大時間；Google 上的讀不出來就寫診所那一筆的。
    const when = textNode('p', 'cp-value', '');
    const google = timeOf(candidate);
    const clinic = google ? undefined : timeOf(candidate.before ?? {});
    if (clinic) when.append('診所：');
    if (google ?? clinic) when.append(...k.whenSpans(google ?? clinic));
    else when.append('讀不到 Google 日曆上的時間');
    const body = { book: guest, busy, none }[kind];
    box.replaceChildren(head, when, body(candidate));
  }

  /** 焦點放在目前那一步的標題：報讀器接著步驟單的名稱唸它，也不會像在推薦某一顆按鈕。 */
  function focusNow() {
    const { box } = sheet;
    (box.querySelector('[aria-current] h3') ?? box.querySelector('h2')).focus();
    // 橫放的手機一次只看得到幾行：先看到要按的那一顆。
    box
      .querySelector('[data-now] .cp-button-primary')
      ?.scrollIntoView({ block: 'nearest' });
  }

  function go(step, note) {
    sheet.step = step;
    draw();
    focusNow();
    if (note) say(sheet.candidate, note);
  }

  // ---- 客人預約 ----

  function guest(candidate) {
    const { step } = sheet;
    const list = textNode('ol', 'cp-step-list', '');
    list.setAttribute('role', 'list');
    for (const [index, name] of STEPS.entries()) {
      const number = index + 1;
      const item = document.createElement('li');
      const dot = textNode('span', 'cp-dot', number < step ? '' : number);
      dot.ariaHidden = 'true';
      const box = document.createElement('div');
      const heading = textNode('h3', '', '');
      heading.append(
        textNode(
          'span',
          'cp-sr',
          number < step ? '已完成：' : `第 ${number} 步，共 3 步：`
        ),
        name
      );
      box.append(heading);
      if (number < step) item.dataset.done = '';
      if (number === step) {
        item.setAttribute('aria-current', 'step');
        heading.tabIndex = -1;
        box.dataset.now = '';
        box.append(...[toWorkbench, takeOff, deleteOld][index](candidate));
      }
      item.append(dot, box);
      list.append(item);
    }
    return list;
  }

  function toWorkbench(candidate) {
    const block = k.takeoverBlock(candidate, context.availability);
    const parts = [
      textNode(
        'p',
        '',
        block === undefined
          ? '時間會先帶好，補上客人資料就行。'
          : `${candidate.startsAt ? block.reason : ''}請自己選時間，再補上客人資料。`
      ),
      actions(
        button('已經建好了', false, () => go(2)),
        button('去建立預約', true, (node) => handOff(candidate, node))
      )
    ];
    // 只有合成測試環境讀得到測試客人：那裡可以不經過工作臺，直接把這一格補成預約。
    if (!context.busyOnly)
      parts.push(
        textNode('p', '', '測試日曆也可以直接補上資料，不用到工作臺。'),
        actions(
          button('補上資料', false, async (node) => {
            const own = sheet;
            let tools;
            try {
              tools = await k.loadTools();
            } catch (error) {
              if (sheet === own)
                k.showToolsLoadFailure(
                  own.box.querySelector('[data-now]'),
                  error
                );
              return;
            }
            if (sheet !== own || !node.isConnected) return;
            own.node.close();
            const row = k
              .candidateCard(candidate.candidateId)
              ?.querySelector('[data-ask]');
            if (row) tools.openCorrectionDrawer(candidate, context, row);
          })
        )
      );
    return parts;
  }

  const takeOff = (candidate) => [
    textNode('p', '', '從清單拿掉。剛建好的預約不受影響。'),
    actions(reject(candidate, stepTakenOff))
  ];

  const deleteOld = (candidate) => [
    textNode('p', '', '不刪的話，同一位客人會有兩格。'),
    actions(
      button('刪好了', false, () => finish(candidate.candidateId)),
      googleLink(candidate, true)
    )
  ];

  /**
   * 到工作臺：只帶時間（那個時段可以約才帶），客人資料由櫃台填。和「為某某建立預約」同
   * 一個事件，少了客人；內容只在這個分頁的記憶體，不進網址或瀏覽器儲存。
   */
  const handOff = (candidate, node) =>
    k.createFreshHandoff(
      {
        ...k.handoff,
        announce: (text) => say(candidate, text),
        setAwaitingCandidate(id) {
          awaiting = id;
          mark(candidate.candidateId, id && 1);
        },
        showError: (_, error) => say(candidate, error?.message ?? error)
      },
      'beauessence:calendar-booking-suggestion',
      (fresh) => ({
        startsAt: k.handoff.blockOf(fresh) ? undefined : fresh.startsAt
      })
    )(candidate, node);

  /** 從工作臺回來：重讀清單，再打開同一筆、停在對的那一步（sync 照記下來的步驟開）。 */
  async function back(step) {
    const id = awaiting;
    awaiting = undefined;
    // 交接時整頁先拿掉，步驟單跟著離開畫面：換一張新的。
    sheet?.node.remove();
    sheet = undefined;
    mark(id, step);
    try {
      await k.remount();
    } catch {
      k.announce(
        `${step === 2 ? '預約已建立，但' : ''}清單暫時無法重新讀取。`,
        'error'
      );
      resume();
    }
  }
  for (const [what, step] of Object.entries({ created: 2, left: 1 }))
    window.addEventListener(`beauessence:calendar-booking-${what}`, (event) => {
      const id = /** @type {CustomEvent} */ (event).detail?.candidateId;
      if (id !== undefined && id === awaiting) back(step);
    });
  // 瀏覽器的上一頁：回到還沒到工作臺之前的網址（沒有 #）。
  window.addEventListener('popstate', () => {
    if (awaiting !== undefined && location.hash === '') back(1);
  });

  /** 這一筆已經從清單拿掉：步驟單留著，換成最後一步。 */
  async function stepTakenOff(candidate) {
    const id = candidate.candidateId;
    remember(candidate);
    mark(id, 3);
    let note;
    try {
      await k.rerender();
    } catch {
      note = '已送出，但清單暫時無法重新讀取。';
    }
    if (sheet?.candidate === candidate) go(3, note);
  }

  function remember(candidate) {
    const cards = [
      ...k.getRoot().querySelectorAll('[data-candidates] > .cp-event')
    ].map((card) => card.dataset.candidateId);
    taken.set(candidate.candidateId, {
      candidate,
      before: cards.slice(0, cards.indexOf(candidate.candidateId))
    });
  }

  // ---- 原位的提醒 ----

  const reminder = (id, scope = k.getRoot()) =>
    scope.querySelector(`[data-remind="${CSS.escape(id)}"]`);

  /** 還沒按「刪好了」的：在那一筆原本的位置留一句，不會自己收掉。 */
  function remind(scope = k.getRoot()) {
    const list = scope.querySelector('[data-candidates]');
    for (const [id, step] of Object.entries(progress())) {
      if (
        step !== 3 ||
        !list ||
        find(id) ||
        sheet?.candidate.candidateId === id ||
        reminder(id, scope)
      )
        continue;
      const { candidate = { startsAt: null }, before = [] } =
        taken.get(id) ?? {};
      const time = timeOf(candidate);
      const place = textNode('li', 'cp-list-item cp-remind', '');
      place.dataset.remind = id;
      // 換到別的分類就先收起來，和「要看一下」的卡片一樣。
      place.dataset.candidateGroup = 'look';
      const { value } = scope.querySelector('[data-candidate-filter]').dataset;
      place.hidden = value !== 'all' && value !== 'look';
      const note = document.createElement('div');
      note.append(textNode('p', '', '記得到 Google 日曆刪掉原本那一格。'));
      // 重新整理後就不知道時間了：編號以外的都不記。
      if (time) note.append(textNode('p', '', time.join('')));
      place.append(
        note,
        actions(
          googleLink(candidate),
          button('刪好了', false, () => finish(id))
        )
      );
      const after = before
        .map((cardId) => k.candidateCard(cardId, scope))
        .findLast(Boolean);
      if (after) after.after(place);
      else list.prepend(place);
      // 日曆上還有一格要刪：先不說兩邊都一致。
      const heading = scope.querySelector('h1[data-candidates-heading]');
      if (heading) {
        heading.textContent = '日曆的變更都處理完了';
        document.title = `${heading.textContent}｜一森渼診所`;
      }
    }
  }

  /** 按了「刪好了」：收掉提醒，焦點到接下來的那一張。 */
  function finish(id) {
    // 從步驟單按的：先收掉它、把提醒放回原位，才知道接下來是哪一張。
    sheet?.node.remove();
    sheet = undefined;
    remind();
    const place = reminder(id);
    mark(id);
    const isCard = (node) => node?.matches('.cp-event:not([hidden])');
    const next = [
      place?.nextElementSibling,
      place?.previousElementSibling
    ].find(isCard);
    place?.remove();
    k.announce('這一筆處理好了。');
    k.focusNextCard(next ? [next.dataset.candidateId] : []);
  }

  /** 送出途中那張卡片鎖著，和卡片上的決定一樣；回傳解鎖函式。 */
  function hold(candidate) {
    const card = k.candidateCard(candidate.candidateId);
    if (card) card.ariaBusy = 'true';
    return () => card?.removeAttribute('aria-busy');
  }

  // ---- 不採用 ----

  /**
   * 和卡片上其他決定同一條路：同一個識別碼、按過就鎖住。步驟單已經寫清楚後果，不再跳一
   * 次相同的確認框。
   */
  const reviews = new Map();
  let release;
  function reject(candidate, onDecided) {
    if (!reviews.has(onDecided))
      reviews.set(
        onDecided,
        k.createCandidateReview({
          request: k.request,
          idempotency: k.idempotency,
          confirmAction: undefined,
          onSend() {
            sheet.box.querySelector('[data-inline-error]')?.remove();
            release = hold(sheet.candidate);
          },
          onDecided,
          onFailed(item, error, node) {
            release();
            return refused(item, error, '不採用這筆事件', node);
          }
        })
      );
    const time = timeOf(candidate);
    return button('不採用這筆事件', true, (node) =>
      reviews.get(onDecided)(candidate, 'reject', {}, node, {
        pending: '正在送出…',
        done: `已處理這一筆${time ? ` ${time.join('')}` : ''}。`
      })
    );
  }

  /** 從清單拿掉了：關上步驟單，結果照其他決定一樣留在清單上。 */
  function closeAndTell(candidate, message, response) {
    if (sheet?.candidate === candidate) sheet.node.close();
    return k.candidateDecided(candidate, message, response);
  }

  /** 沒有成功：說明寫在步驟單裡。被別人先處理的，重讀清單後停在合理的那一步。 */
  async function refused(candidate, error, label, node) {
    if (error?.status !== 409) {
      say(candidate, k.failureText(label, error));
      node.focus({ preventScroll: true });
      return;
    }
    const id = candidate.candidateId;
    const { step, kind } = sheet?.candidate === candidate ? sheet : {};
    if (kind === 'book') remember(candidate);
    try {
      await k.rerender();
    } catch {
      say(candidate, k.CONFLICT_UNREAD);
      return;
    }
    const mine = sheet?.candidate === candidate;
    const fresh = find(id);
    if (fresh === undefined) {
      if (!mine) k.announce(GONE, 'error');
      else if (step === 2) {
        // 預約已經建好，不管是誰拿掉的，日曆上那一格都還要看一下。
        mark(id, 3);
        go(3, `${GONE}請看 Google 日曆上那一格還在不在，在的話再刪。`);
      } else {
        const now = sheet.box.querySelector('[data-now]');
        now.replaceChildren();
        say(candidate, GONE);
        now.append(actions(button('知道了', true, () => sheet.node.close())));
        now.querySelector('button').focus();
      }
      return;
    }
    const changed =
      fresh.expectedVersion !== candidate.expectedVersion ||
      fresh.status !== candidate.status;
    if (mine) {
      sheet.candidate = fresh;
      if (changed) go(step);
    }
    say(
      fresh,
      error.reason && error.message
        ? `${error.message}資料沒有變。`
        : changed
          ? '這筆剛更新過。請看過時間再按一次。'
          : '這筆處理不了，再按也一樣。資料沒有變，請通知管理者。'
    );
  }

  // ---- 都不是 ----

  function none(candidate) {
    const box = document.createElement('div');
    box.dataset.now = '';
    box.append(
      textNode('p', '', '不會新增預約或忙碌，Google 日曆那一格會留著。'),
      actions(
        button('先不要', false, () => sheet.node.close()),
        reject(candidate, closeAndTell)
      )
    );
    return box;
  }

  // ---- 忙碌 ----

  function localValue(iso) {
    if (!iso || Number.isNaN(Date.parse(iso))) return '';
    // 瑞典寫法就是欄位要的「2030-09-09 10:00」，午夜也是 00:00。
    return new Intl.DateTimeFormat('sv', {
      timeZone: TAIPEI_TIME_ZONE,
      dateStyle: 'short',
      timeStyle: 'short'
    }).format(new Date(iso));
  }

  function busy(candidate) {
    /** @type {any} */
    const form = document.createElement('form');
    form.dataset.busyForm = '';
    form.dataset.now = '';
    form.innerHTML =
      assertRenderable(`<fieldset class="cp-why"><legend>為什麼不能約？</legend>${Object.entries(
        REASONS
      )
        .map(
          ([value, label]) =>
            `<label><input type="radio" name="busyReason" value="${value}" />${label}</label>`
        )
        .join('')}</fieldset>
      <p data-busy-note></p>
      <fieldset data-busy-time><legend>哪段時間</legend><div class="cp-form"><label>時間類型<select name="timeKind"><option value="timed">幾點到幾點</option><option value="all_day">整天／跨日</option></select></label><div class="cp-pair" data-when="timed"><label>開始日期<input name="busyStartDate" type="date" required /></label><label>開始時間<select name="busyStartTime"></select></label></div><div class="cp-pair" data-when="timed"><label>結束日期<input name="busyEndDate" type="date" required /></label><label>結束時間<select name="busyEndTime"></select></label></div><label data-when="all_day">開始日期<input name="startDate" type="date" required /></label><label data-when="all_day"><span>結束日期<span class="cp-nowrap">（不含）</span></span><input name="endDate" type="date" required /></label></div></fieldset>
      <p class="cp-alert cp-full" data-tone="error" role="alert" id="cp-busy-error" hidden></p>`);
    const field = (name) => form.querySelector(`[name="${name}"]`);
    const times = form.querySelector('[data-busy-time]');
    const known = timeOf(candidate) !== undefined;
    times.hidden = known;
    form.querySelector('[data-busy-note]').textContent = known
      ? '這段時間會設成不開放。時間不對可以改。'
      : '這段時間會設成不開放。讀不到原本的時間，請自己選。';
    const timeKind = field('timeKind');
    const toggle = () => {
      for (const part of form.querySelectorAll('[data-when]')) {
        part.hidden = part.dataset.when !== timeKind.value;
        for (const control of part.querySelectorAll('input, select'))
          control.disabled = part.hidden;
      }
    };
    timeKind.addEventListener('change', toggle);
    toggle();
    // 選單才是 24 小時制：瀏覽器自己的時間欄會寫「下午 02:00」。每 15 分鐘一格，事件
    // 原本的時間不在格子上也列進來。
    for (const [name, iso] of [
      ['busyStart', candidate.startsAt],
      ['busyEnd', candidate.endsAt]
    ]) {
      const [date, time] = localValue(iso).split(' ');
      const options = new Set(time ? [time] : []);
      for (let at = 0; at < 1440; at += 15)
        options.add(new Date(at * 60_000).toISOString().slice(11, 16));
      const select = field(`${name}Time`);
      select.append(
        ...[...options].sort().map((value) => new Option(value, value))
      );
      field(`${name}Date`).value = date;
      if (time) select.value = time;
      else {
        const unset = new Option('請選擇', '');
        unset.disabled = true;
        select.prepend(unset);
        select.value = '';
      }
    }
    const send = newButton('設成忙碌時段', true);
    send.type = 'submit';
    const foot = actions(send);
    foot.classList.add('cp-correction-send');
    if (known)
      foot.prepend(
        button('改時間', false, (node) => {
          times.hidden = false;
          node.remove();
          field('busyStartDate').focus();
        })
      );
    form.append(foot);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      sendBusy(candidate, form, send);
    });
    return form;
  }

  /** 欄位沒填好就丟出要寫在哪一格的說明；填好回傳要送的內容。 */
  function busyRequest(form) {
    const invalid = (message, name) =>
      Object.assign(new Error(message), {
        field: form.querySelector(`[name="${name}"]`)
      });
    const fields = Object.fromEntries(new FormData(form));
    const { busyReason, startDate, endDate } = fields;
    if (!busyReason) throw invalid('請選原因。', 'busyReason');
    if (fields.timeKind === 'all_day') {
      if (!startDate) throw invalid('請選擇開始日期。', 'startDate');
      if (!endDate || endDate <= startDate)
        throw invalid('整天忙碌的結束日期必須晚於開始日期。', 'endDate');
      return {
        kind: 'busy',
        busyReason,
        timeRange: { kind: 'all_day', startDate, endDate }
      };
    }
    const [startsAt, endsAt] = ['busyStart', 'busyEnd'].map((name) => {
      for (const part of [`${name}Date`, `${name}Time`])
        if (!fields[part]) throw invalid('請選擇完整日期與時間。', part);
      return new Date(
        `${fields[`${name}Date`]}T${fields[`${name}Time`]}:00+08:00`
      ).toISOString();
    });
    if (endsAt <= startsAt)
      throw invalid('忙碌結束時間必須晚於開始時間。', 'busyEndTime');
    return {
      kind: 'busy',
      busyReason,
      timeRange: { kind: 'timed', startsAt, endsAt }
    };
  }

  async function sendBusy(candidate, form, send) {
    const unlock = k.lockButton(send, '正在檢查…');
    if (unlock === undefined) return;
    const free = hold(candidate);
    const note = form.querySelector('#cp-busy-error');
    note.hidden = true;
    form.querySelector('[data-inline-error]')?.remove();
    for (const field of form.querySelectorAll('[aria-invalid]')) {
      field.removeAttribute('aria-invalid');
      field.removeAttribute('aria-describedby');
    }
    try {
      const correction = busyRequest(form);
      await k.request(`/calendar/candidates/${candidate.candidateId}/correct`, {
        method: 'POST',
        body: JSON.stringify({
          idempotencyKey: k.idempotency('candidate_correct'),
          expectedVersion: candidate.expectedVersion,
          ...correction
        })
      });
    } catch (error) {
      unlock();
      free();
      const { field, status } = error;
      if (field) {
        // 欄位沒填好：寫在那一格下面。時間欄還收著就先打開。
        const box = field.closest('fieldset');
        box.hidden = false;
        note.textContent = error.message;
        note.className = 'cp-error';
        note.hidden = false;
        (field.closest('.cp-form > *') ?? box.lastElementChild).after(note);
        field.setAttribute('aria-invalid', 'true');
        field.setAttribute('aria-describedby', note.id);
        field.focus();
        note.scrollIntoView({ block: 'nearest' });
        return;
      }
      if (status === 409 && !candidate.unsure) {
        await refused(candidate, error, '設成忙碌時段', send);
        return;
      }
      // 前一次結果不明時，後來被拒絕也不能說資料沒有變：可能就是前一次改好的。記在這
      // 張卡片的資料上：關掉再打開還記得，重讀後就是新的一份。
      candidate.unsure ||= !(status < 500 && status !== 429);
      say(
        candidate,
        candidate.unsure
          ? `不確定「設成忙碌時段」有沒有完成，請重新整理頁面看結果。${error.message}`
          : `「設成忙碌時段」沒有完成，資料沒有變。${error.message}`
      );
      send.focus({ preventScroll: true });
      return;
    }
    await closeAndTell(
      candidate,
      '格式已修正，客人不能再預約這段時間，稍後會同步到 Google 日曆。'
    );
  }

  // ---- 清單重畫 ----

  /** 清單上還有沒走完的：打開它，停在記下來的那一步。 */
  function resume() {
    if (sheet || context.expired) return;
    for (const [id, step] of Object.entries(progress())) {
      const candidate = find(id);
      if (candidate === undefined || (step !== 1 && step !== 2)) continue;
      if (step === 1) mark(id);
      open(candidate, 'book', step);
      return;
    }
  }

  return {
    /** 按了卡片上的那一列；預約已經建好的那一筆直接到第 2 步。 */
    open(candidate, kind, next) {
      // 同一筆的決定還在送：關掉步驟單再打開，也不能送出第二個。
      if (k.candidateCard(candidate.candidateId)?.ariaBusy === 'true') return;
      // 第一次按才載入，那時清單早就畫好了：這一筆與清單的狀態由卡片帶進來。
      context = next;
      if (find(candidate.candidateId) === undefined)
        candidates = [...candidates, candidate];
      open(candidate, kind, progress()[candidate.candidateId] ? 2 : 1);
    },
    /** 新的清單畫好、還沒放進頁面：放回提醒；沒走完的等放進頁面再打開。 */
    sync(shell, shown, next) {
      candidates = shown;
      context = next;
      let left = false;
      for (const [id, step] of Object.entries(progress())) {
        if (find(id) || step === 3) continue;
        // 不在清單上了：預約已經建好的，日曆上那一格還要刪；還沒建的就不用接著做。
        mark(id, step !== 1 && 3);
        left ||= step === 1;
      }
      remind(shell);
      queueMicrotask(() => {
        if (left)
          k.announce('剛才那一筆已經不在清單上，可能有人處理過了。', 'error');
        resume();
      });
    }
  };
}
