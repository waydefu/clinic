// 查詢視窗裡查到預約之後的事：畫卡片、改期、取消。查到或約好之後才用到，和
// patient-booking-cards.js 一起延後載入，不進首屏。`app` 是 patient-app.js 交出來的
// 目前狀態與共用動作；狀態仍只有那一份，這裡不另存。
import { httpTransportError, isSlotLost, isSlotTaken } from './api-client.js';
import { BOOKING_KIND_LABELS, CLINIC } from './constants.js';
import { managedCardHtml, returnInviteHtml } from './patient-booking-cards.js';
import { patientRescheduleTargets } from './patient-booking-management.js';
import { showNow } from './scroll-motion.js';
import { assertRenderable } from './trusted-html.js';
import { groupSlotsByDate, spriteIcon } from './ui-format.js';

const STATUS = 'booking-lookup-status';

// 不知道有沒有做成（OWNER-ANSWERS-2026-12-28）：重試送的是同一個請求，不會做兩次。
const UNSURE = {
  cancel: '取消成',
  reschedule: '改成'
};
const unsureText = (action) =>
  `還不確定有沒有${UNSURE[action]}。請按「重試」，不會重複；離開了請來電 ${CLINIC.phoneDisplay}。`;

// 暫時性錯誤與名額被搶顯示伺服器的中文訊息；「請來電」只留給其餘被拒的情況。
const managedFailure = (verb, words) => (error) =>
  // 伺服器那一句寫的是現在的時間，或已經取消。
  error.reason === 'APPOINTMENT_CHANGED'
    ? words(error)
    : error.message.includes('已取消')
      ? '這筆預約已取消。'
      : isSlotTaken(error)
        ? '這個時段不能約了，請選別的。'
        : error.retryable ||
            // shortcut: 無 reason 時（本機 staging transport）退回比對訊息「另選時段／改選對應」；
            // 其餘 CONFLICT（例如截止後）請來電。staging 也帶 reason 後移除訊息比對。
            isSlotLost(error) ||
            error.message.includes('3 個月')
          ? words(error)
          : `此預約無法線上${verb}，請來電 ${CLINIC.phoneDisplay}。`;

let styles;
// 只有查到預約才用得到的樣式，跟著這個模組一起到，不佔首屏。沒下載到就不記住，
// 下次畫卡片時再要一次。
export function loadStyles() {
  styles ??= new Promise((resolve) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '../patient-managed.css';
    link.addEventListener('load', resolve);
    link.addEventListener('error', () => {
      styles = undefined;
      link.remove();
      resolve();
    });
    document.head.append(link);
  });
  return styles;
}

export async function createManagedCards(app) {
  // 樣式卡住時先畫出來，晚一點到了再套上。
  await app.atMost3s(loadStyles());
  const { elements, message } = app;
  const dialog = elements['booking-management-dialog'];
  const box = elements['booking-lookup-results'];
  let confirming = false;
  // 送出過、還不知道結果的改期與取消：同一個請求 → 哪一筆、做什麼、最後一次送的時間。
  const lost = new Map();
  const asPatient = () => JSON.stringify(app.capturePatientContext(true));
  // 「重試」送的是這一次按的動作：不明的是另一個動作，或之後重新查詢過（看到現在的
  // 樣子了），就不能叫人按「重試」去確認它。
  const failureText = (verb, id, action) => (error) =>
    error.retryable &&
    [...lost.values()].some(
      (item) =>
        item.id === id && item.action === action && item.who === asPatient()
    )
      ? unsureText(action)
      : managedFailure(verb, app.failureWords)(error);
  // 正在挑新時段的那一筆，與看到哪個月、哪一天；重畫卡片不會跳回第一天。
  let picking;

  // 挑新時段時，視窗的標題是「改期」，左邊多一顆一直看得到的「返回」；離開就換回來。
  // 看卡片裡有沒有月曆：關掉、改好了、身分過期而清空，都是同一條路。
  const title = elements['booking-management-heading'];
  const back = document.createElement('button');
  back.className = 'booking-back';
  back.type = 'button';
  back.innerHTML = assertRenderable(
    `<span class="back-arrow">${spriteIcon('back')}</span>返回`
  );
  back.addEventListener('click', () => pick());
  let entryTitle;
  new MutationObserver(() => {
    const choosing = box.querySelector('[data-managed-reschedule-slot]');
    if (choosing === null) back.remove();
    else title.parentElement.before(back);
    // 送出中月曆先收起來，還是在改期。
    const moving =
      choosing !== null ||
      (picking !== undefined && app.managedOperationPending(picking.id));
    if (moving === (entryTitle !== undefined)) return;
    const text = moving ? '改期' : entryTitle;
    entryTitle = moving ? title.textContent : undefined;
    title.textContent = text;
    elements['booking-management-close'].setAttribute(
      'aria-label',
      `關閉${text}`
    );
  }).observe(box, { childList: true });

  // 確認句寫出原時段與項目，患者才知道動的是哪一筆。
  const original = (appointment) =>
    `${app.shortWhen(appointment.startsAt)} 的${BOOKING_KIND_LABELS[appointment.bookingKind] ?? ''}${appointment.itemLabel ? `（${appointment.itemLabel}）` : ''}`;

  function drawPicker() {
    const host = box.querySelector('[data-managed-reschedule-slot]');
    if (host === null) return;
    const [months, dates] = host.querySelectorAll('[role="tablist"]');
    Object.assign(picking, {
      months,
      dates,
      label: host.querySelector('.slot-day'),
      list: host.querySelector('.patient-slot-list'),
      attr: 'target-slot'
    });
    const view = picking;
    const appointment = app.managed.find((item) => item.id === view.id);
    const [{ key: day }] = groupSlotsByDate([appointment]);
    // 每次都從現在的時段表算：背景重讀過，點別的日期或月份就是新的清單。按下時段時
    // 以畫面上這一份為準。
    const draw = () => {
      const targets = patientRescheduleTargets(
        app.state,
        appointment,
        Date.now()
      );
      // 一格都不剩：整張卡片重畫，說沒有別的時段可改。
      if (targets.length === 0) return pick();
      view.targets = targets;
      app.drawCalendar(view, targets);
      // 原本那天還有別的時段可選時，格子上標出來。
      const cell = dates.querySelector(`[data-slot-date="${day}"]`);
      if (cell === null) return;
      cell.setAttribute(
        'aria-label',
        `${cell.getAttribute('aria-label')}，原本約的那天`
      );
      cell.append(
        Object.assign(document.createElement('small'), { textContent: '原本' })
      );
    };
    draw();
    view.draw = draw;
    app.bindCalendar(view, () => {
      draw();
      if (!host.isConnected) return;
      // 小螢幕上時段在月曆下面：換一天就把它帶進畫面，不用自己往下捲。
      showNow(host.lastElementChild);
    });
  }

  function render() {
    void loadStyles();
    // 有回診邀請時一定沒有預約卡：每次查詢都先清空兩者。
    box.innerHTML = assertRenderable(
      (app.invite !== undefined
        ? returnInviteHtml(app.invite.result)
        : app.managed
            .map((appointment) =>
              managedCardHtml(appointment, {
                when: app.whenHtml(appointment.startsAt),
                shortWhen: app.shortWhen(appointment.startsAt),
                state: app.dataReady ? app.state : undefined,
                unread: app.slotsUnread,
                canManage: !app.apiMode || Boolean(app.currentReturnSession()),
                busy: app.managedOperationPending(appointment.id),
                picking: picking?.id === appointment.id,
                nowMs: Date.now()
              })
            )
            .join('')) +
        '<button class="button button-tertiary" type="button" data-lookup-again>查詢其他預約</button>'
    );
    if (box.querySelector('[data-contact-fallback]')) void app.fillContact();
    drawPicker();
  }

  // 開始挑新時段；不給 id 就是返回，焦點回到那一筆的「改期」。
  function pick(id) {
    const from = picking?.id;
    picking = id === undefined ? undefined : { id };
    render();
    const next = /** @type {HTMLElement | null} */ (
      box.querySelector(
        id === undefined
          ? `[data-managed-reschedule="${from}"]`
          : '.booking-lookup-reschedule h3'
      )
    );
    next?.focus();
  }

  async function confirmed(context, control, text, options) {
    if (confirming) return false;
    confirming = true;
    const stillCurrent = () =>
      control.isConnected && dialog.open && app.currentPatientContext(context);
    try {
      const { confirmDialog } = await import('./confirm-dialog.js');
      if (!stillCurrent()) return false;
      const asked = confirmDialog(text, options);
      // 日期時間加粗：按下去之前最要核對的就是它。讀回來的內文已經逸出過。
      const note = document.querySelector('.confirm-dialog-message');
      note.innerHTML = assertRenderable(
        note.innerHTML.replace(
          /(\d+月\d+日（.） )(\d\d:\d\d)/g,
          '<strong>$1<span>$2</span></strong>'
        )
      );
      // WebKit 在另一個 modal 內第二次開啟時，焦點會留在對話框本身；明確放到「取消」。
      const cancel = /** @type {HTMLElement | null} */ (
        document.querySelector('.confirm-dialog .button-secondary')
      );
      cancel?.focus();
      setTimeout(() => cancel?.focus(), 0);
      return (await asked) && stillCurrent();
    } catch {
      if (!stillCurrent()) return false;
      message('無法開啟確認畫面，請稍後重試或來電診所。', 'error', STATUS);
      return false;
    } finally {
      confirming = false;
    }
  }

  // 伺服器回一筆預約（線上）或整份狀態（本機）：兩種都把卡片換成新的。
  function applied(appointment, result, patch) {
    if (app.isContractBooking(result)) {
      app.dropSlot(patch.slotId);
      app.rememberManagedAppointment({ ...appointment, ...patch });
      return;
    }
    app.state = result.state;
    app.managed = app.managed.map((item) =>
      item.id === result.appointment.id ? result.appointment : item
    );
    render();
  }

  // 完成頁那一筆以伺服器的答覆為準，查詢視窗換了人也照樣更新；只動完成頁。按過
  // 「再約一筆」，或完成頁不在畫面上，就什麼都不動。`clock` 記送出與答覆的先後：
  // 早送出、晚回來的結果，不蓋掉後來的。
  const panel = elements['booking-result'].closest('[data-booking-result]');
  let clock = 0;
  let own = {};
  function onPage(id) {
    if (id !== app.completedId || panel.hidden) return;
    if (own.id !== id)
      own = { ...app.completed, id, sent: 0, heard: 0, unsure: new Map() };
    return own;
  }
  // 結果不明的那幾次：`sent` 是什麼時候送出的，`heard` 是什麼時候知道不明的。
  const drawUnsure = (page) =>
    app.settleResult(() =>
      panel.toggleAttribute('data-unsure', page.unsure.size > 0)
    );

  // `written`：改期或取消成功；否則是查詢讀到的，和完成頁不同才換。
  // 晚送出的贏，唯一例外是取消成功：取消了就不能再改，別的一定都發生在它之前。
  async function show(id, sent, { startsAt, cancelled }, written = false) {
    const page = onPage(id);
    if (page === undefined) return;
    const final = written && cancelled;
    if (!final && sent < (written ? page.sent : page.heard)) return;
    if (written && !cancelled && page.cancelled) return;
    // 取消的答覆沒有時間：寫完成頁上最新的那個。
    startsAt ??= page.startsAt;
    const moved = startsAt !== page.startsAt;
    const same = !moved && cancelled === Boolean(page.cancelled);
    // 讀到同一個時間，要在知道不明之後才查的才算確認；換了內容的，比那一次晚送出就算。
    const settled = [...page.unsure].filter(
      ([, lost]) => final || sent > (same && !written ? lost.heard : lost.sent)
    );
    if (same && !written && settled.length === 0) return;
    for (const [key] of settled) page.unsure.delete(key);
    const turn = ++clock;
    Object.assign(page, { startsAt, cancelled, turn });
    if (written)
      Object.assign(page, { sent: Math.max(sent, page.sent), heard: turn });
    // 查詢真的換了內容：比它早送出的改期、取消晚回來，不能蓋回去。讀到同一個時間不記，
    // 那一次稍後成功還是要換上去。
    else if (!same) page.sent = sent;
    // 先把 Google 日曆的網址換成新的時間，再一次換好整張卡片。
    if (!cancelled)
      await app.atMost3s(
        app.setCalendarExports({ id, startsAt, kindLabel: page.kindLabel })
      );
    if (onPage(id) !== page || page.turn !== turn) return;
    // 步驟條收掉後卡片往上移：捲到和前兩步一樣的位置，不藏在頁首後面。
    app.settleResult(() => {
      panel.toggleAttribute('data-unsure', page.unsure.size > 0);
      if (same && !written) return;
      const when = app.whenHtml(startsAt);
      if (cancelled) {
        app.setComplete('預約已取消', '', true);
        elements['booking-complete-phone'].hidden = true;
        app.setCalendarExports();
      } else app.setComplete(moved || written ? '預約已改期' : '預約已建立');
      elements['booking-result'].innerHTML = assertRenderable(
        cancelled
          ? `<strong>${when}</strong><span>已取消</span>`
          : // data-changed：改期沒有那三步，步驟條收掉（patient-managed.css）。
            `<strong data-changed>${when}</strong>`
      );
    });
  }

  // 隔太久才重試是另一個請求，伺服器會說「時段被約走」或「不能取消」，其實擋住的是
  // 客人自己那一次。先看那一筆現在的樣子：已經做成了，就當成這一次的答覆。
  async function doneBefore(id, action, body) {
    const now = await app.client.request(`/bookings/${id}`).catch((error) => {
      // 看不到現在的樣子就還是不知道；明確說查不到的，照常送出去問。
      if (error.retryable || error.code === 'AUTHENTICATION_REQUIRED')
        throw error;
      return { status: '' };
    });
    // 回了成功、內容卻是空的或斷掉：一樣看不到，還是不知道。
    if (typeof now?.status !== 'string')
      throw httpTransportError({ status: 503 });
    const done =
      action === 'cancel'
        ? now.status === 'cancelled'
        : now.status === 'confirmed' &&
          now.slotId === JSON.parse(body).targetSlotId;
    return done ? now : undefined;
  }

  // 按下去時畫面上寫的時段與狀態。診所先改過的話伺服器不做，並說現在是什麼
  //（OWNER-ANSWERS-2026-12-28）。
  const seenOn = ({ slotId, status }) =>
    app.apiMode && slotId !== undefined && status !== undefined
      ? { seen: { slotId, status } }
      : {};

  // 剛被改過：卡片與完成頁換成現在的樣子。讀不到、或 3 秒還沒到就留著：訊息已經寫了
  // 新的時間，不讓客人等；晚到的不用，下一次按的時候會再讀。
  async function catchUp(appointment, sent) {
    const now = await app.atMost3s(
      app.client.request(`/bookings/${appointment.id}`).catch(() => undefined)
    );
    if (now?.startsAt === undefined) return;
    picking = undefined;
    const { startsAt, status, slotId = appointment.slotId } = now;
    app.rememberManagedAppointment({
      ...appointment,
      startsAt,
      status,
      slotId
    });
    await show(appointment.id, sent, {
      startsAt,
      cancelled: status === 'cancelled'
    });
  }

  // 送出改期或取消；一有答覆就先更新完成頁，不等時段重讀。
  async function send(appointment, action, body) {
    const { id } = appointment;
    const sent = ++clock;
    const at = Date.now();
    const who = asPatient();
    // 同一次身分確認底下、中間沒有對這一筆做過別的動作，同一份內容才是同一個請求
    // （booking-send-keys.js 的 forgetHeldKeys）。
    const key = JSON.stringify([
      app.capturePatientContext(true),
      action,
      id,
      body
    ]);
    // 查詢視窗裡的這一筆也一樣：再按原本那個動作會換識別碼，要先看現在的樣子。
    for (const [other, item] of [...(onPage(id)?.unsure ?? []), ...lost])
      if (other !== key && (item.id ?? id) === id) item.at = -Infinity;
    const before = lost.get(key);
    // 這一次真的送出去的時間；只看了現在的樣子就斷線，前一次的時間不動。
    let posted = before?.at;
    let result;
    try {
      if (app.apiMode && before !== undefined && !app.sameSend(at, before.at))
        result = await doneBefore(id, action, body);
      posted = at;
      result ??= await app.client.request(
        `/patient/bookings/${id}/self-${action}`,
        {
          method: 'POST',
          body
        }
      );
      for (const [other, item] of lost) if (item.id === id) lost.delete(other);
    } catch (error) {
      if (error.retryable) {
        if (!app.notReached(error))
          lost.set(key, { id, action, who, at: posted });
      } else if (error.code !== 'AUTHENTICATION_REQUIRED') lost.delete(key);
      if (error.reason === 'APPOINTMENT_CHANGED')
        await catchUp(appointment, sent);
      // 剛被約走的那一格不必等重讀，先不讓客人再選到。
      if (action === 'reschedule' && isSlotLost(error))
        app.dropSlot(JSON.parse(body).targetSlotId);
      const page = onPage(id);
      if (page === undefined) throw error;
      const earlier = page.unsure.get(key);
      const same = app.sameSend(at, earlier?.at);
      // 不知道有沒有改成：時間還不確定，先不讓客人加進自己的日曆（patient-managed.css）。
      if (error.retryable) {
        if (!app.notReached(error) && sent >= page.sent) {
          // 隔太久的重送是另一個請求：更早那一次永遠不明，不能再靠重送的答覆歸零。
          page.unsure.set(key, {
            sent,
            heard: ++clock,
            at: earlier === undefined || same ? at : -Infinity
          });
          drawUnsure(page);
        }
      } else if (
        same &&
        error.code !== 'AUTHENTICATION_REQUIRED' &&
        !(error.code === 'CONFLICT' && error.reason === undefined)
      ) {
        // 重送的是同一個請求，得到明確的拒絕：那一次就是沒有改成。沒有說原因的 CONFLICT
        // 不算：那一次可能改成了，之後又被診所改過，完成頁的時間仍然不確定。
        page.unsure.delete(key);
        drawUnsure(page);
      }
      throw error;
    }
    await show(
      id,
      sent,
      {
        startsAt: result.startsAt ?? result.appointment?.startsAt,
        cancelled: action === 'cancel'
      },
      true
    );
    return result;
  }

  async function cancel(button, appointment) {
    const context = app.capturePatientContext(app.apiMode);
    const body = JSON.stringify({
      ...(app.verification ?? {}),
      ...seenOn(appointment)
    });
    if (
      !(await confirmed(
        context,
        button,
        `確定取消 ${original(appointment)}？取消後，這個時間會開放給其他人約。`,
        {
          title: '取消這筆預約？',
          confirmLabel: '確認取消',
          cancelLabel: '保留預約',
          danger: true
        }
      ))
    )
      return;
    await app.runUiAction({
      control: button,
      pendingLabel: '取消中…',
      pendingMessage: '正在取消預約。',
      anchorId: STATUS,
      context,
      managedId: appointment.id,
      action: () => send(appointment, 'cancel', body),
      onSuccess: (result) => {
        applied(appointment, result, { status: result.status });
        app.renderSlots();
        message('預約已取消。', 'success', STATUS);
      },
      afterSuccess: () => app.refreshGridLater(context),
      failureMessage: failureText('取消', appointment.id, 'cancel')
    });
  }

  async function reschedule(button, appointment, targetSlotId) {
    const target = picking.targets.find((slot) => slot.id === targetSlotId);
    const context = app.capturePatientContext(app.apiMode);
    const body = JSON.stringify({
      ...(app.verification ?? {}),
      targetSlotId,
      ...seenOn(appointment)
    });
    // 原時段與新時段各一行，才比得出差在哪裡。
    if (
      !(await confirmed(
        context,
        button,
        `原本：${original(appointment)}\n改到：${app.shortWhen(target.startsAt)}`,
        {
          title: '改期這筆預約？',
          confirmLabel: '確認改期',
          cancelLabel: '不改期'
        }
      ))
    )
      return;
    await app.runUiAction({
      control: button,
      pendingLabel: '改期中…',
      pendingMessage: '正在改期。',
      anchorId: STATUS,
      context,
      managedId: appointment.id,
      action: () => send(appointment, 'reschedule', body),
      onSuccess: (result) => {
        picking = undefined;
        const startsAt = result.startsAt ?? result.appointment?.startsAt;
        const patch = {
          startsAt,
          status: result.status ?? 'confirmed',
          slotId: targetSlotId
        };
        applied(appointment, result, patch);
        app.renderSlots();
        message('預約已改期，請以新的時間為準。', 'success', STATUS);
      },
      afterSuccess: () => app.refreshGridLater(context),
      failureMessage: failureText('改期', appointment.id, 'reschedule')
    });
  }

  box.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (button === null) return;
    const { managedCancel, managedReschedule, targetSlot, lookupAgain } =
      button.dataset;
    if (lookupAgain !== undefined) {
      // 改期選到一半就放掉，再查到同一位時從卡片開始。
      if (picking !== undefined) {
        picking = undefined;
        render();
      }
      dialog.toggleAttribute('data-lookup', true);
      elements['booking-lookup-phone'].focus();
      return;
    }
    const id =
      managedCancel ??
      managedReschedule ??
      (targetSlot === undefined ? undefined : picking?.id);
    const appointment = app.managed.find((item) => item.id === id);
    if (
      appointment === undefined ||
      app.managedOperationPending(id) ||
      (app.apiMode && !app.currentReturnSession())
    )
      return;
    if (managedCancel !== undefined) void cancel(button, appointment);
    else if (targetSlot !== undefined)
      void reschedule(button, appointment, targetSlot);
    else pick(id);
  });
  dialog.addEventListener('close', () => {
    if (picking === undefined) return;
    picking = undefined;
    render();
  });

  // 查詢送出時記一次先後，讀到的那一筆再交回來對完成頁。
  return Object.assign(render, {
    asked: () => ++clock,
    // 時段表在背後重讀回來。正在確認或送出的那一次照畫面上看到的做完，不換。
    refreshPicker: () => {
      if (
        picking?.list?.isConnected &&
        !confirming &&
        !app.managedOperationPending(picking.id)
      )
        app.redrawInPlace(picking, picking.draw);
    },
    show
  });
}
