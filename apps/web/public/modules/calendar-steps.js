// 日曆審核「這個事件要看一下」的步驟單：按了卡片上的「客人預約／忙碌／都不是」才載入。
// 共用的函式由 calendar-pilot-entry 以 k 傳入，這裡不複製。
//
// 客人預約的順序不能換：先到工作臺建立預約 → 再「不採用」這筆事件 → 最後才刪 Google 那
// 一格。先刪的話，診所這邊還沒有這位客人，日曆上也沒了。所以前一步沒做完，畫面上不
// 出現後一步的按鈕。
import { TAIPEI_TIME_ZONE } from '../vendor/domain/schedule.js';
import { scrollToElement, showNow } from './scroll-motion.js';

/**
 * 走到第幾步，只記在這個分頁：{ 候選編號: 步 }。編號不透明；姓名、電話、標題與時間都不
 * 記。1＝到工作臺去了；2＝預約建好了；3＝已從清單拿掉，還沒按「刪好了」；4＝建立預約送
 * 出去了，還不知道有沒有建好。再加 8＝可能已經設成忙碌（maybeBusy）。負數：步驟單關著，
 * 不自己跳出來。登出時一起清掉（CALENDAR_PILOT_CLIENT_AUTH_KEYS）。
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
const UNSURE = '不確定預約有沒有建好，請先到工作臺的「找預約」看一下。';
const SET_BUSY = '設成忙碌時段';
const GONE = '這筆剛被別人處理過，已經不在清單上。';

/** 樣式和程式一起、第一次用到才載入；手按著按鈕時，載到也等放開才生效。 */
const loadStyles = (styleWhenFree) => (resolve, reject) => {
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = '../calendar-steps.css';
  styleWhenFree(link);
  link.onload = resolve;
  link.onerror = reject;
  document.head.append(link);
};

export async function createSteps(k) {
  await new Promise(loadStyles(k.styleWhenFree));
  const { assertRenderable, textNode, newButton } = k;
  let candidates = [];
  /** @type {any} */
  let context = {};
  /** 開著的步驟單：{ candidate, kind, step, node, box } */
  let sheet;
  /** 正在工作臺建立預約的是哪一筆。 */
  let awaiting;
  /**
   * 從這裡交出去過的每一筆：工作臺可能留著前一筆的草稿，之後才送出。值是送出前就不確定
   * 有沒有建好（true），後來被拒絕也還是不確定：很可能就是被自己那一筆佔走。
   */
  const handed = new Map();
  /** 建立預約送出去、還沒有回答的那幾筆：離開工作臺以後，晚到的結果還是要接。 */
  const sending = new Set();
  /** 剛被約走的時間：事件自己就是那個時間才不再帶；改選別的時間被約走不算。 */
  const full = new Set();
  const isFull = ({ startsAt }) => full.has(Date.parse(startsAt));
  /**
   * 每一筆送出去、還不知道結果的決定：{ 候選編號: [{ label, at, since }] }。at＝什麼時候
   * 知道收不到回答，還在等的沒有；since＝之後重讀，第一次看到它還在清單上是什麼時候。只記
   * 在這裡，不記在卡片的資料上：清單一重畫，那一份就換掉了。
   */
  const lost = new Map();
  /** 正在回來、清單還沒重讀好：這時到的結果等它畫好再說。 */
  let returning;
  /** 從清單拿掉的那一筆：它的資料（只在記憶體）與排在它前面的卡，提醒才放得回原位。 */
  const taken = new Map();

  const lostOf = (id) => lost.get(id) ?? [];
  const flying = (id) => lostOf(id).find(({ at }) => at === undefined);
  /**
   * 那一格可能已經是忙碌，不能叫人去刪。重讀過還在、人又按了「不採用」的，以「不採用」為
   * 準；「不採用」被擋下就又算數。
   */
  const maybeBusy = (id) =>
    lostOf(id).some(
      ({ label, since }) =>
        label === SET_BUSY && !(since && flying(id)?.label === STEPS[1])
    );

  const progress = () => JSON.parse(sessionStorage.getItem(KEY) ?? '{}');
  function mark(id, step = 0) {
    const kept = Math.abs(step) + (maybeBusy(id) ? 8 : 0);
    // undefined 的不會寫進去；一筆都沒有就整個拿掉。
    const all = JSON.stringify({
      ...progress(),
      [id]: (step > 0 ? kept : -kept) || undefined
    });
    if (all === '{}') sessionStorage.removeItem(KEY);
    else sessionStorage.setItem(KEY, all);
  }
  /** 記下來的那一步；步驟單關著的是負的。 */
  const signed = (id) => (progress()[id] ?? 0) % 8;
  const stepOf = (id) => Math.abs(signed(id));
  // 改版前存的 6 是「建好以後改設成忙碌，還不知道有沒有設成」。
  for (const [id, step] of Object.entries(progress()))
    if (Math.abs(step) > 5) lost.set(id, [{ label: SET_BUSY, at: 0 }]);
  const find = (id) => candidates.find((item) => item.candidateId === id);

  function button(label, primary, onClick) {
    const node = newButton(label, primary);
    // 送出中同一排淡掉的，按了沒有作用。
    node.onclick = () => node.ariaDisabled || onClick(node);
    return node;
  }
  function actions(...buttons) {
    const row = textNode('div', 'cp-actions', '');
    row.append(...buttons);
    return row;
  }
  /** 步驟單第 3 步和清單上的提醒同一排：「刪好了」在前，「去 Google 日曆刪」是主要的。 */
  function deleteOld(candidate) {
    const link = k.openInGoogle(candidate, '去 Google 日曆刪');
    link.classList.add('cp-button-primary');
    return actions(
      button('刪好了', false, () => finish(candidate.candidateId)),
      link
    );
  }

  const unsureText = (label, why) =>
    `不確定「${label}」有沒有完成，請重新整理頁面看結果。${why || ''}`;

  /** 說明寫在步驟單裡、按鈕下面；步驟單已經關掉就寫到那張卡片上，不會沒有人看到。 */
  function say(candidate, text) {
    const id = candidate.candidateId;
    const at =
      sheet?.candidate.candidateId === id
        ? sheet.box.querySelector('[data-now]')
        : k.candidateCard(id);
    if (!at) k.announce(text, 'error');
    else showNow(k.showInlineError(at, text));
  }

  // ---- 步驟單 ----

  /** 自己收起來的：重新整理不再跳出來。 */
  function rest(id) {
    if (stepOf(id) % 2 === 0) mark(id, -stepOf(id));
  }
  /** 按下去就記好，不等 close 事件：它晚一拍，馬上重新整理就來不及記。 */
  function shut() {
    rest(sheet.candidate.candidateId);
    sheet.node.close();
  }

  /** 三種步驟單的內容：客人預約（三步）、忙碌、都不是。 */
  const BODY = /** @type {any} */ ({});

  function open(candidate, kind, step = 1) {
    const node = textNode('dialog', 'cp-dialog cp-steps', '');
    node.setAttribute('aria-labelledby', 'cp-steps-title');
    const box = textNode('div', 'cp-correction', '');
    node.append(box);
    const own = { candidate, kind, step, node, box };
    sheet = own;
    const id = candidate.candidateId;
    if (step === 2) mark(id, 2);
    else if (kind === 'book' && stepOf(id) === 4) mark(id, 4);
    node.oncancel = () => rest(id);
    node.onclose = () => closed(own);
    k.getRoot().append(node);
    draw();
    node.showModal();
    focusNow();
    // WebKit 晚一點才捲到打開視窗時的焦點，會蓋掉上面捲好的位置：等它捲完再放一次。
    setTimeout(() => sheet === own && focusNow());
  }

  function closed(own) {
    own.node.remove();
    if (sheet !== own) return;
    sheet = undefined;
    const id = own.candidate.candidateId;
    rest(id);
    if (!find(id) && !flying(id)) gone(id);
    remind();
    // 回到打開它的那一列；那一筆已經拿掉的，回到原位的提醒。
    (
      k.candidateCard(id)?.querySelector(`[data-ask="${own.kind}"]`) ??
      reminder(id)?.querySelector('a')
    )?.focus();
  }

  function draw() {
    const { candidate, kind, box } = sheet;
    const title = textNode('h2', '', TITLES[kind]);
    title.id = 'cp-steps-title';
    title.tabIndex = -1;
    const head = textNode('div', 'cp-row', '');
    head.append(title, button('關閉', false, shut));
    // 和清單同一種大時間；Google 上的讀不出來就寫診所那一筆的。
    const when = textNode('p', 'cp-value', '');
    const google = k.timed(candidate);
    const clinic = google ? undefined : k.timed(candidate.before);
    if (clinic) when.append('診所：');
    if (google ?? clinic) when.append(...k.whenSpans(google ?? clinic));
    else when.append('讀不到時間');
    box.replaceChildren(head, when, BODY[kind](candidate));
  }

  /** 焦點放在目前那一步的標題：報讀器接著步驟單的名稱唸它，也不會像在推薦某一顆按鈕。 */
  function focusNow() {
    const { box, node } = sheet;
    (box.querySelector('[aria-current] h3') ?? box.querySelector('h2')).focus({
      preventScroll: true
    });
    // 橫放的手機一次只看得到幾行：先看到要按的那一顆。從頭量，差多少就捲多少：放大字
    // 時底部那一列還沒黏住，WebKit 的 scrollIntoView 捲不夠。
    const bottom = (at) => at?.getBoundingClientRect().bottom;
    node.scrollTop = 0;
    node.scrollTop = Math.ceil(
      bottom(box.querySelector('[data-now] .cp-button-primary')) - bottom(node)
    );
  }

  function go(step, note) {
    sheet.step = step;
    draw();
    focusNow();
    if (note) say(sheet.candidate, note);
  }

  // ---- 客人預約 ----

  BODY.book = (candidate) => {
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
        box.append(...NOW[index](candidate));
      }
      item.append(dot, box);
      list.append(item);
    }
    return list;
  };

  function toWorkbench(candidate) {
    const id = candidate.candidateId;
    if (sending.has(id))
      return [textNode('p', '', '正在建立預約，請等一下。結果會寫在這裡。')];
    const unknown = stepOf(id) === 4;
    const block = isFull(candidate)
      ? { reason: '' }
      : k.takeoverBlock(candidate, context.availability);
    // 讀不到哪些時段已經約了：原本的時間可能沒問題，不叫人選「別的」。
    const other = candidate.startsAt && !block?.unread ? '別的' : '';
    const parts = [
      textNode(
        'p',
        '',
        unknown
          ? `${UNSURE}有的話按「已經建好了」，沒有再去建立。`
          : block === undefined
            ? '時間會先帶好，補上客人資料就行。'
            : `${candidate.startsAt ? block.reason : ''}請自己選${other}時間，再補上客人資料。`
      ),
      k.seeTitle(candidate),
      actions(
        button('已經建好了', false, () => go(2)),
        button('去建立預約', !unknown, (node) => handOff(candidate, node))
      )
    ];
    // 只有合成測試環境讀得到測試客人：那裡可以不經過工作臺，直接把這一格補成預約。
    if (!context.busyOnly)
      parts.push(
        textNode('p', '', '測試日曆也可以直接補上資料。'),
        actions(
          button('補上資料', false, async (node) => {
            const unlock = k.lockButton(node, '正在打開…');
            if (unlock === undefined) return;
            try {
              const tools = await k.loadTools().finally(unlock);
              if (!node.isConnected) return;
              shut();
              const row = k.candidateCard(id)?.querySelector('[data-ask]');
              if (row) tools.openCorrectionDrawer(candidate, context, row);
            } catch (error) {
              if (node.isConnected)
                k.showToolsLoadFailure(node.closest('[data-now]'), error);
            }
          })
        )
      );
    return parts;
  }

  /** 三步各自的說明與按鈕。 */
  const NOW = [
    toWorkbench,
    (candidate) => [
      textNode('p', '', '把這一筆從待確認清單拿掉，不影響剛建好的預約。'),
      textNode('p', '', `還沒建好預約的先不要按，${k.UNDOABLE}`),
      actions(reject(candidate))
    ],
    (candidate) => [
      textNode('p', '', '刪掉 Google 日曆上舊的那一格，避免重複。'),
      deleteOld(candidate)
    ]
  ];

  /**
   * 到工作臺：只帶時間（那個時段可以約才帶），客人資料由櫃台填。和「為某某建立預約」同
   * 一個事件，少了客人；內容只在這個分頁的記憶體，不進網址或瀏覽器儲存。
   */
  const handOff = (candidate, node) =>
    k.createFreshHandoff(
      {
        ...k.handoff,
        announce(text) {
          say(candidate, text);
        },
        setAwaitingCandidate(id) {
          awaiting = id;
          if (id) handed.set(id);
          // 不確定有沒有建好的，回來還是不確定。
          if (stepOf(candidate.candidateId) !== 4)
            mark(candidate.candidateId, id && 1);
        },
        showError(_, error) {
          say(candidate, error?.message ?? error);
        }
      },
      'beauessence:calendar-booking-suggestion',
      (fresh) => ({
        look: k.seeTitle(fresh).href,
        startsAt:
          isFull(fresh) || k.handoff.blockOf(fresh) ? undefined : fresh.startsAt
      })
    )(candidate, node);

  /** 從工作臺回來：重讀清單，再打開同一筆、停在對的那一步（sync 照記下來的步驟開）。 */
  async function back(step) {
    const id = awaiting;
    awaiting = undefined;
    // 交接時整頁先拿掉，步驟單跟著離開畫面：換一張新的。
    sheet?.node.remove();
    sheet = undefined;
    if (step === 2 || stepOf(id) !== 4) mark(id, step);
    try {
      await (returning = k.remount());
    } catch {
      k.announce(
        `${step === 2 ? '預約已建立，但' : ''}清單暫時無法重新讀取。`,
        'error'
      );
      resume();
    }
  }
  /** 人已經先回來（或去建別筆）了，建立的結果才到。 */
  async function settled(
    id,
    created,
    { unknown, reason } = /** @type {any} */ ({})
  ) {
    await k.whenFree(returning?.catch(() => {}));
    sending.delete(id);
    const open = sheet?.kind === 'book' && sheet.candidate.candidateId === id;
    if (created) {
      mark(id, open ? 2 : -2);
      if (!open && !find(id) && !flying(id)) gone(id);
    } else if (!unknown) mark(id);
    const failure = `預約沒有建立：${reason}`;
    if (open) return go(created ? 2 : 1, !created && !unknown && failure);
    remind();
    if (created)
      k.announce(
        `預約已建立。${find(id) ? '請按「客人預約」接著做第 2 步。' : ''}`
      );
    else k.announce(unknown ? UNSURE : failure, 'error');
  }
  /** 工作臺現在做的是這一筆；換掉的那一筆還沒送出過，就不用接著做。 */
  function take(id) {
    if (awaiting !== id && stepOf(awaiting) === 1) mark(awaiting);
    awaiting = id;
  }
  const on = (what, act) =>
    window.addEventListener(`beauessence:calendar-booking-${what}`, (event) => {
      const { detail } = /** @type {CustomEvent} */ (event);
      const id = detail?.candidateId;
      if (handed.has(id)) act(id, detail);
    });
  on('left', (id) => {
    take(id);
    back(1);
  });
  on('sending', (id) => {
    take(id);
    handed.set(id, stepOf(id) === 4);
    sending.add(id);
    mark(id, 4);
  });
  on('created', (id) => {
    if (id !== awaiting) return settled(id, true);
    sending.delete(id);
    return back(2);
  });
  on('failed', (id, detail) => {
    detail.unknown ||= handed.get(id);
    if (detail.taken) full.add(Date.parse(detail.taken));
    if (id !== awaiting) return settled(id, false, detail);
    sending.delete(id);
    if (!detail.unknown) mark(id, 1);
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
      const { candidate = { candidateId: id }, before = [] } =
        taken.get(id) ?? {};
      const time = k.timed(candidate);
      const place = textNode('li', 'cp-list-item cp-remind', '');
      place.dataset.remind = id;
      // 換到別的分類就先收起來，和「要看一下」的卡片一樣。
      place.dataset.candidateGroup = 'look';
      const { value } = scope.querySelector('[data-candidate-filter]').dataset;
      place.hidden = !['all', 'look'].includes(value);
      const note = document.createElement('div');
      note.append(textNode('p', '', '記得到 Google 日曆刪掉原本那一格。'));
      // 重新整理後就不知道時間了：編號以外的都不記。
      if (time) note.append(textNode('p', '', time.join('')));
      place.append(note, deleteOld(candidate));
      const after = before
        .map((cardId) => k.candidateCard(cardId, scope))
        .findLast(Boolean);
      if (after) after.after(place);
      else list.prepend(place);
    }
    // 日曆上還有一格要刪：不說兩邊都一致。
    k.setDeletionLeft(
      Object.entries(progress()).some(([id, step]) => step === 3 && !find(id)),
      scope
    );
  }

  /** 按了「刪好了」：收掉提醒，焦點到接下來的那一張。 */
  function finish(id) {
    // 從步驟單按的：先收掉它、把提醒放回原位，才知道接下來是哪一張。
    sheet?.node.remove();
    sheet = undefined;
    remind();
    const place = reminder(id);
    mark(id);
    remind();
    const next = [
      place?.nextElementSibling,
      place?.previousElementSibling
    ].find((node) => node?.matches('.cp-event:not([hidden])'));
    place?.remove();
    k.announce('這一筆處理好了。');
    k.focusNextCard(next ? [next.dataset.candidateId] : []);
  }

  // ---- 送出決定 ----

  /** 送出途中那張卡片鎖著，和卡片上的決定一樣；送完傳 null 解開。 */
  function hold(id, busy, scope) {
    const card = k.candidateCard(id, scope);
    if (card) card.ariaBusy = busy;
  }

  /**
   * 送出以前先記下來：回答收不到、馬上重新整理，都還知道送過。只有「客人預約」重新整理後
   * 自己打開。
   */
  function deciding({ candidateId: id }, label) {
    lost.set(id, [...lostOf(id), { label }]);
    mark(id, sheet.kind === 'book' ? 2 : -stepOf(id));
    hold(id, 'true');
  }

  /**
   * 有回答了。做好了，前面不知道結果的就都沒有做成；被擋下的確定沒做，只拿掉這一次，其他
   * 照舊；還是不知道結果的才留著。回傳最近一個不知道結果的是什麼：有的話，不能說資料沒
   * 有變。
   */
  function answered({ candidateId: id }, error) {
    const own = flying(id);
    let left = error ? lostOf(id).filter((one) => one !== own) : [];
    if (error && !k.isRefusal(error)) {
      own.at = Date.now();
      // 不知道有沒有拿掉：之前重讀過還在的，當作沒有做成。
      if (own.label !== SET_BUSY) left = left.filter(({ since }) => !since);
      left.push(own);
    }
    lost.set(id, left);
    mark(id, signed(id));
    if (!error) return undefined;
    hold(id, null);
    // 等回答的時候，清單上已經沒有它了。
    if (!find(id)) {
      gone(id);
      remind();
    }
    return left.at(-1)?.label;
  }

  /**
   * 不在清單上了：預約已經建好的，日曆上那一格還要刪；可能是忙碌的不叫人刪。步驟單還開
   * 著就還能再按，建立預約也可能還沒有結果：不知道結果的留著，之後才對得起來。這時才按的
   * 「不採用」，不會是它把這一筆拿掉的，所以不算重讀過還在。預約建好了也先記著：再按的
   * 「不採用」成功了，就知道不是忙碌，那一格還是要刪。
   */
  function gone(id) {
    const built = stepOf(id) % 4 > 1;
    const left = built && !maybeBusy(id);
    const again = sending.has(id) || sheet?.candidate.candidateId === id;
    if (again) for (const one of lostOf(id)) one.since = undefined;
    else lost.delete(id);
    mark(id, left ? 3 : built && again ? -2 : 0);
  }

  // ---- 不採用 ----

  /**
   * 和卡片上其他決定同一條路：同一個識別碼、按過就鎖住。步驟單已經寫清楚後果，不再跳一
   * 次相同的確認框。
   */
  const review = (onDecided) =>
    k.createCandidateReview({
      request: k.request,
      idempotency: k.idempotency,
      confirmAction: undefined,
      onSend() {
        sheet.box.querySelector('[data-inline-error]')?.remove();
        deciding(sheet.candidate, STEPS[1]);
      },
      onDecided(candidate, ...said) {
        answered(candidate);
        return onDecided(candidate, ...said);
      },
      onFailed(candidate, error, node) {
        const unknown = answered(candidate, error);
        return refused(candidate, error, STEPS[1], node, unknown);
      }
    });
  const reviews = { book: review(stepTakenOff), none: review(closeAndTell) };
  function reject(candidate) {
    const time = k.timed(candidate);
    const send = reviews[sheet.kind];
    return button(STEPS[1], true, (node) =>
      send(candidate, 'reject', {}, node, {
        done: `已處理這一筆${time ? ` ${time.join('')}` : ''}。`
      })
    );
  }

  /** 從清單拿掉了：關上步驟單，結果照其他決定一樣留在清單上。 */
  function closeAndTell(candidate, message, response) {
    if (sheet?.candidate === candidate) shut();
    return k.candidateDecided(candidate, message, response);
  }

  /** 沒有成功：說明寫在步驟單裡。被別人先處理的，重讀清單後停在合理的那一步。 */
  async function refused(
    candidate,
    error,
    label,
    node,
    unknown = candidate.unknown
  ) {
    const id = candidate.candidateId;
    if (error?.status !== 409) {
      say(candidate, k.failureText(label, error, { unknown }));
      return node.focus({ preventScroll: true });
    }
    const { step, kind } = sheet?.candidate === candidate ? sheet : {};
    if (kind === 'book') remember(candidate);
    try {
      await k.rerender();
    } catch {
      return say(candidate, k.CONFLICT_UNREAD);
    }
    const mine = sheet?.candidate === candidate;
    const fresh = find(id);
    // 伺服器說了為什麼就照說。前一次不知道有沒有做好的，不能說資料沒有變。
    const why = error.reason && error.message;
    const told =
      why && (unknown ? unsureText(unknown, why) : `${why}資料沒有變。`);
    if (fresh === undefined) {
      if (!mine) return k.announce(told || GONE, 'error');
      // 預約已經建好，不管是誰拿掉的，日曆上那一格都還要看一下。
      const left = stepOf(id) === 3;
      const text =
        told ||
        (left ? `${GONE}請看 Google 日曆上那一格還在不在，在的話再刪。` : GONE);
      // 只有「客人預約」有第 3 步；別的留一顆「知道了」，關掉後清單上有提醒。
      if (left && kind === 'book') return go(3, text);
      const now = sheet.box.querySelector('[data-now]');
      now.replaceChildren();
      say(candidate, text);
      now.append(actions(button('知道了', true, shut)));
      return now.querySelector('button').focus();
    }
    const changed =
      fresh.expectedVersion !== candidate.expectedVersion ||
      fresh.status !== candidate.status;
    // 沒有變的留著原本的那一份：按鈕送的就是它。
    if (mine && changed) {
      sheet.candidate = fresh;
      go(step);
    }
    say(
      fresh,
      !changed && unknown
        ? unsureText(unknown, why)
        : why
          ? `${why}資料沒有變。`
          : changed
            ? '這筆剛更新過。請看過時間再按一次。'
            : '這筆處理不了，再按也一樣。資料沒有變，請通知維護者。'
    );
  }

  // ---- 都不是 ----

  BODY.none = (candidate) => {
    const box = document.createElement('div');
    box.dataset.now = '';
    box.append(
      textNode('p', '', '不會新增預約或忙碌，Google 日曆那一格會留著。'),
      textNode('p', '', k.UNDOABLE),
      actions(button('先不要', false, shut), reject(candidate))
    );
    return box;
  };

  // ---- 忙碌 ----

  BODY.busy = (candidate) => {
    /** @type {any} */
    const form = document.createElement('form');
    form.dataset.busyForm = '';
    form.dataset.now = '';
    form.innerHTML =
      assertRenderable(`<fieldset class="cp-why"><legend>為什麼不能約？</legend><div>${Object.entries(
        REASONS
      )
        .map(
          ([value, label]) =>
            `<label><input type="radio" name="busyReason" value="${value}" />${label}</label>`
        )
        .join('')}</div></fieldset>
      <p data-busy-note></p>
      <fieldset data-busy-time><legend>哪段時間</legend><div class="cp-form"><label>時間類型<select name="timeKind"><option value="timed">幾點到幾點</option><option value="all_day">整天／跨日</option></select></label><div class="cp-pair" data-when="timed"><label>開始日期<input name="busyStartDate" type="date" required /></label><label>開始時間<select name="busyStartTime"></select></label></div><div class="cp-pair" data-when="timed"><label>結束日期<input name="busyEndDate" type="date" required /></label><label>結束時間<select name="busyEndTime"></select></label></div><label data-when="all_day">開始日期<input name="startDate" type="date" required /></label><label data-when="all_day"><span>結束日期<span class="cp-nowrap">（不含）</span></span><input name="endDate" type="date" required /></label></div></fieldset>
      <p class="cp-alert cp-full" data-tone="error" role="alert" id="cp-busy-error" hidden></p>`);
    const field = (name) => form.querySelector(`[name="${name}"]`);
    const times = form.querySelector('[data-busy-time]');
    // 整天的沒有幾點可以帶，一樣請人選。
    const known = Boolean(candidate.startsAt && candidate.endsAt);
    times.hidden = known;
    form.querySelector('[data-busy-note]').textContent =
      '這段時間會設成不開放。' +
      (known
        ? '時間不對可以改。'
        : candidate.allDay
          ? '這一格是整天的，請選要擋的時間。要擋整天就選「整天／跨日」，結束日期選最後一天的隔天。'
          : '讀不到原本的時間，請自己選。');
    const timeKind = field('timeKind');
    const toggle = () => {
      for (const part of form.querySelectorAll('[data-when]')) {
        part.hidden = part.dataset.when !== timeKind.value;
        for (const control of part.querySelectorAll('input, select'))
          control.disabled = part.hidden;
      }
    };
    timeKind.onchange = toggle;
    toggle();
    // 選單才是 24 小時制：瀏覽器自己的時間欄會寫「下午 02:00」。每 15 分鐘一格，事件
    // 原本的時間不在格子上也列進來。
    for (const [name, iso] of [
      ['busyStart', candidate.startsAt],
      ['busyEnd', candidate.endsAt]
    ]) {
      // 瑞典寫法就是欄位要的「2030-09-09 10:00」，午夜也是 00:00。
      const [date, time] = Date.parse(iso)
        ? new Date(iso)
            .toLocaleString('sv', {
              timeZone: TAIPEI_TIME_ZONE,
              dateStyle: 'short',
              timeStyle: 'short'
            })
            .split(' ')
        : [''];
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
    const send = newButton(SET_BUSY, true);
    send.type = 'submit';
    const foot = actions(send);
    foot.classList.add('cp-correction-send');
    if (known)
      foot.prepend(
        button('改時間', false, (node) => {
          node.remove();
          times.hidden = false;
          field('busyStartDate').focus();
        })
      );
    form.append(foot);
    form.onsubmit = (event) => {
      event.preventDefault();
      sendBusy(candidate, form, send);
    };
    return form;
  };

  /** 欄位沒填好就丟出要寫在哪一格的說明；填好回傳要送的內容。 */
  function busyRequest(form) {
    const invalid = (message, name) =>
      Object.assign(new Error(message), {
        field: form.querySelector(`[name="${name}"]`)
      });
    const fields = Object.fromEntries(new FormData(form));
    const { busyReason, startDate, endDate } = fields;
    if (!busyReason) throw invalid('請選原因。', 'busyReason');
    // 日期欄收得下五、六位數的年份。
    const longYear = (name) => /^\d{5}/u.test(String(fields[name]));
    if (fields.timeKind === 'all_day') {
      if (!startDate || longYear('startDate'))
        throw invalid('請選擇開始日期。', 'startDate');
      if (!endDate || longYear('endDate') || endDate <= startDate)
        throw invalid('整天忙碌的結束日期必須晚於開始日期。', 'endDate');
      return {
        kind: 'busy',
        busyReason,
        timeRange: { kind: 'all_day', startDate, endDate }
      };
    }
    const [startsAt, endsAt] = ['busyStart', 'busyEnd'].map((name) => {
      for (const part of [`${name}Date`, `${name}Time`])
        if (!fields[part] || longYear(part))
          throw invalid('請選擇完整日期與時間。', part);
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
    const id = candidate.candidateId;
    const unlock = k.lockButton(send);
    if (unlock === undefined) return;
    const note = form.querySelector('#cp-busy-error');
    note.hidden = true;
    form.querySelector('[data-inline-error]')?.remove();
    for (const field of form.querySelectorAll('[aria-invalid]')) {
      field.removeAttribute('aria-invalid');
      field.removeAttribute('aria-describedby');
    }
    let correction;
    try {
      correction = busyRequest(form);
    } catch ({ field, message }) {
      // 欄位沒填好：寫在那一格下面。時間欄還收著就先打開。
      unlock();
      const box = field.closest('fieldset');
      box.hidden = false;
      note.replaceChildren(...k.phrases(message));
      note.className = 'cp-error';
      note.hidden = false;
      (field.closest('.cp-form > *') ?? box.lastElementChild).after(note);
      field.setAttribute('aria-invalid', 'true');
      field.setAttribute('aria-describedby', note.id);
      field.focus({ preventScroll: true });
      // 從問題看到紅字；放不下時以紅字為準。
      scrollToElement(box, 'start', undefined, 'instant');
      showNow(note);
      return;
    }
    deciding(candidate, SET_BUSY);
    try {
      await k.request(`/calendar/candidates/${id}/correct`, {
        method: 'POST',
        body: JSON.stringify({
          idempotencyKey: k.idempotency('candidate_correct'),
          expectedVersion: candidate.expectedVersion,
          ...correction
        })
      });
    } catch (error) {
      unlock();
      // 之前送過、不知道結果的，這次被擋下也不能說資料沒有變：可能就是前一次改好的。
      const unknown = answered(candidate, error);
      if (!maybeBusy(id))
        return refused(candidate, error, SET_BUSY, send, unknown);
      say(candidate, unsureText(unknown, error.message));
      return send.focus({ preventScroll: true });
    }
    answered(candidate);
    // 這一格現在是忙碌：之前建過預約的，也不能再叫人去刪它。
    mark(id);
    await closeAndTell(
      candidate,
      '格式已修正，客人不能再預約這段時間，稍後會同步到 Google 日曆。'
    );
  }

  // ---- 清單重畫 ----

  /** 清單上還有沒走完的：打開它，停在記下來的那一步。 */
  function resume() {
    if (sheet || context.expired) return;
    for (const id of Object.keys(progress())) {
      const step = signed(id);
      const candidate = find(id);
      if (candidate === undefined || step <= 0 || step === 3) continue;
      if (step === 1) mark(id);
      open(candidate, 'book', step === 2 ? 2 : 1);
      return;
    }
  }

  return {
    /** 按了卡片上的那一列；預約已經建好的那一筆直接到第 2 步。 */
    open(candidate, kind, next) {
      // 同一筆的決定還在送：關掉步驟單再打開，也不能送出第二個。
      if (flying(candidate.candidateId)) return;
      // 第一次按才載入，那時清單早就畫好了：這一筆與清單的狀態由卡片帶進來。
      context = next;
      if (find(candidate.candidateId) === undefined)
        candidates = [...candidates, candidate];
      const id = candidate.candidateId;
      open(
        candidate,
        // 還在建立：先看結果，不能同時把它設成忙碌或拿掉。
        sending.has(id) ? 'book' : kind,
        stepOf(id) % 4 > 1 ? 2 : 1
      );
    },
    /** 新的清單畫好、還沒放進頁面：放回提醒；沒走完的等放進頁面再打開。 */
    sync(shell, shown, next) {
      candidates = shown;
      context = next;
      let left;
      for (const id of new Set([...lost.keys(), ...Object.keys(progress())])) {
        const step = signed(id);
        if (find(id)) {
          // 還在清單上，可能只是還沒寫完：過了一分鐘還在，才當作沒有做成。太早當作沒做，寫
          // 完以後會叫人刪掉剛設好的忙碌。斷線以前就開始讀的清單是舊的，不算看到。
          const now = Date.now();
          for (const one of lostOf(id))
            if (one.at < next.readAt) one.since ??= now;
          lost.set(
            id,
            lostOf(id).filter(({ since = now }) => now - since <= 60_000)
          );
          mark(id, step);
          if (flying(id)) hold(id, 'true', shell);
        } else if (!flying(id)) {
          // 還在等回答的，有了回答再說。
          gone(id);
          left ||= step === 1 || step === 4;
        }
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
