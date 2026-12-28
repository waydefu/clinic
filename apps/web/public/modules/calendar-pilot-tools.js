// 只有按了才用到的畫面：維護者頁（日曆來源、合成預約）與「補上資料」視窗（只有
// 合成測試環境用得到；忙碌與其他的在 calendar-steps.js）。
// 審核頁開啟時不載入；第一次用到才 import()，共用的函式由 calendar-pilot-entry
// 以 k 傳入，這裡不複製。
import { CALENDAR_PILOT_SCHEDULE } from '../vendor/domain/calendar-sync.js';
import { TAIPEI_TIME_ZONE, planSlots } from '../vendor/domain/schedule.js';

/** 日曆來源名稱是設定時寫入的英文時，改用中文說明（不改存的資料）。 */
export function sourceLabel(source) {
  if (/[\u4e00-\u9fff]/.test(String(source.displayName ?? '')))
    return source.displayName;
  return source.active
    ? '診所測試日曆'
    : source.previous
      ? '上一個測試日曆'
      : '備用測試日曆';
}

/** 整份清單的來源名稱：同名的依清單順序加序號（「備用測試日曆 1」），切換時分得出來。 */
export function sourceLabels(sources) {
  const labels = sources.map(sourceLabel);
  const seen = new Map();
  return labels.map((label) => {
    if (labels.filter((item) => item === label).length < 2) return label;
    seen.set(label, (seen.get(label) ?? 0) + 1);
    return `${label} ${seen.get(label)}`;
  });
}

/** 時段依台北日期分天，每天再分上午、下午、晚上。 */
export function slotDays(slots, { taipeiDay, taipeiClock }) {
  const days = new Map();
  for (const slot of slots) {
    const day = taipeiDay(slot.startsAt);
    if (!days.has(day.key)) days.set(day.key, { ...day, slots: [] });
    const clock = taipeiClock(slot.startsAt);
    const hour = Number(clock.slice(0, 2));
    days.get(day.key).slots.push({
      startsAt: slot.startsAt,
      clock,
      period: hour < 12 ? '上午' : hour < 18 ? '下午' : '晚上'
    });
  }
  return [...days.values()];
}

// 整組填好才一次放進選單：WebKit 只在選單自己的子節點變動時重算 required，先放空的
// 組再補選項，只有一組時會一直記成「沒選」，按送出沒有反應。
function grouped(select, items, groupOf, fill) {
  const groups = [];
  for (const item of items) {
    if (groups.at(-1)?.label !== groupOf(item))
      groups.push(
        Object.assign(document.createElement('optgroup'), {
          label: groupOf(item)
        })
      );
    const option = document.createElement('option');
    fill(option, item);
    groups.at(-1).append(option);
  }
  select.append(...groups);
}

export function createTools(k) {
  const {
    activateFormPlaceholders,
    announce,
    appointmentsHeading,
    assertRenderable,
    takesSlot,
    candidateDecided,
    cancelAppointment,
    displayTime,
    empty,
    getRoot,
    idempotency,
    lockButton,
    openInGoogle,
    patientLabel,
    rangeParts,
    readableLabel,
    rerender,
    request,
    showInlineError,
    timed,
    timeParts,
    phrases,
    whenSpans,
    GENERIC_ERROR_MESSAGE,
    isRefusal,
    UNDOABLE
  } = k;
  /**
   * 先選日期、再選當天時段，取代一個 200 多項的下拉。preferredIso 所在那天
   * 有時段就預設選它（例如候選原本的日期）。
   */
  function fillSlotPicker(daySelect, timeSelect, slots, preferredIso) {
    const days = slotDays(slots, k);
    daySelect.replaceChildren();
    grouped(
      daySelect,
      days,
      (day) => `${day.month} 月`,
      (option, day) => {
        option.value = day.key;
        option.textContent = day.label;
      }
    );
    const preferred = preferredIso ? k.taipeiDay(preferredIso).key : undefined;
    // 原本的那一天不能約時，退到離它最近的一天，不退到最早的一天。
    const nearest = (items, distance) =>
      items.reduce(
        (best, item) =>
          best === undefined || distance(item) < distance(best) ? item : best,
        undefined
      );
    daySelect.value =
      (
        days.find((day) => day.key === preferred) ??
        (preferred === undefined
          ? days[0]
          : nearest(days, (day) =>
              Math.abs(Date.parse(day.key) - Date.parse(preferred))
            ))
      )?.key ?? '';
    const renderTimes = () => {
      timeSelect.replaceChildren();
      const day = days.find((item) => item.key === daySelect.value);
      if (day === undefined) {
        const option = document.createElement('option');
        option.value = '';
        option.textContent = '目前沒有可預約時段';
        timeSelect.append(option);
      } else
        grouped(
          timeSelect,
          day.slots,
          (slot) => slot.period,
          (option, slot) => {
            option.value = slot.startsAt;
            option.textContent = slot.clock;
          }
        );
      // 預設選離原本那個時間最近的一格，不是當天最早的一格。
      if (day !== undefined && preferredIso) {
        const wanted = Date.parse(preferredIso);
        timeSelect.value =
          nearest(day.slots, (slot) =>
            Math.abs(Date.parse(slot.startsAt) - wanted)
          )?.startsAt ?? '';
      }
      timeSelect.disabled = day === undefined;
      daySelect.disabled = day === undefined;
    };
    daySelect.onchange = renderTimes;
    renderTimes();
  }

  function taipeiLocalValue(iso) {
    if (iso === null || Number.isNaN(Date.parse(iso))) return '';
    // 瑞典寫法就是欄位要的「2030-09-09 10:00」，午夜也是 00:00。
    return new Intl.DateTimeFormat('sv', {
      timeZone: TAIPEI_TIME_ZONE,
      dateStyle: 'short',
      timeStyle: 'short'
    })
      .format(new Date(iso))
      .replace(' ', 'T');
  }

  const taipeiToday = () =>
    taipeiLocalValue(new Date().toISOString()).slice(0, 10);

  function availableAppointmentSlots(availability, bookingKind, expiresAt) {
    // 讀不到哪些時段被占用，就一格也不說「可約」。
    if (availability === undefined) return [];
    const now = Date.now();
    const expiry = Date.parse(expiresAt);
    return planSlots(CALENDAR_PILOT_SCHEDULE, [], {
      startDate: taipeiToday(),
      dayCount: 60
    }).filter(({ kind, startsAt }) => {
      const start = Date.parse(startsAt);
      const endsAt = new Date(start + 30 * 60_000).toISOString();
      return (
        kind === bookingKind &&
        start > now &&
        start < expiry &&
        !availability.blocks.some((block) =>
          takesSlot(block, { startsAt, endsAt, bookingKind })
        )
      );
    });
  }

  function renderSlotOptions(
    form,
    availability,
    bookingKind,
    expiresAt,
    preferredIso
  ) {
    fillSlotPicker(
      form.querySelector('[data-slot-day]'),
      form.querySelector('[name="startsAt"]'),
      availableAppointmentSlots(availability, bookingKind, expiresAt),
      preferredIso
    );
  }

  function sourceItem(source, label) {
    const item = document.createElement('li');
    item.className = 'cp-list-item';
    item.innerHTML = assertRenderable(
      `<div class="cp-row"><div><strong></strong><p class="cp-subtle"></p></div><div class="cp-actions"></div></div>`
    );
    item.querySelector('strong').textContent = label;
    item.querySelector('p').textContent = source.active
      ? '目前使用中的來源'
      : source.previous
        ? '上一個來源・可驗證後回滾'
        : '備用來源';
    if (!source.active) {
      const button = document.createElement('button');
      button.className = 'cp-button';
      button.textContent = source.previous ? '驗證並回滾' : '驗證並切換';
      button.addEventListener('click', () => switchSource(source, button));
      item.querySelector('.cp-actions').append(button);
    }
    return item;
  }

  async function waitForPreflight(preflightId) {
    for (let attempt = 0; attempt < 220; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const result = await request(
        `/calendar/sources/preflights/${preflightId}`
      );
      if (result.status !== 'queued') return result;
    }
    throw new Error('日曆驗證仍在排程中，請稍後再試。');
  }

  async function switchSource(source, button) {
    button.disabled = true;
    // 送出切換之後才失敗（斷線、重讀失敗）：不知道換了沒有，不能說還是原本的。
    let sent = false;
    try {
      announce('正在驗證日曆讀寫權限與格式…');
      const preflight = await request(
        `/calendar/sources/${source.sourceId}/preflight`,
        {
          method: 'POST',
          body: JSON.stringify({
            idempotencyKey: idempotency('preflight'),
            expectedVersion: source.version
          })
        }
      );
      const verified = await waitForPreflight(preflight.preflightId);
      if (verified.status !== 'passed')
        throw new Error('新日曆未通過讀寫驗證。');
      const path = source.previous
        ? '/calendar/sources/rollback'
        : `/calendar/sources/${source.sourceId}/activate`;
      sent = true;
      await request(path, {
        method: 'POST',
        body: JSON.stringify({
          idempotencyKey: idempotency(
            source.previous ? 'rollback' : 'activate'
          ),
          expectedVersion: source.version,
          preflightId: verified.preflightId
        })
      });
      await rerender();
      announce(
        source.previous ? '已回滾到上一個日曆。' : '已切換日曆來源。',
        'info',
        getRoot().querySelector('[data-sources]')?.previousElementSibling
      );
    } catch (error) {
      button.disabled = false;
      showInlineError(button.closest('li'), error);
      announce(
        sent
          ? '不確定有沒有換成功，請重新整理頁面，看現在用的是哪一個日曆。'
          : '沒有切換，仍使用原本的日曆。',
        'error'
      );
      if (button.isConnected) button.focus();
    }
  }

  const addPatients = (select, patients) =>
    select.append(
      ...patients.map(
        ({ patientCode }) => new Option(patientLabel(patientCode), patientCode)
      )
    );

  function openCorrectionDrawer(candidate, context, opener) {
    const dialog = document.createElement('dialog');
    dialog.className = 'cp-dialog';
    dialog.dataset.correctionDialog = '';
    getRoot().append(dialog);
    const title = '補上資料';
    dialog.setAttribute('aria-label', title);
    dialog.innerHTML = assertRenderable(`
    <div data-client-form class="cp-correction" data-correction-form>
      <div class="cp-row"><h2>${title}</h2><button class="cp-button" type="button" data-close-correction>關閉</button></div>
      <fieldset data-appointment-correction><legend>哪位客人、<wbr>什麼時候</legend><div class="cp-form"><label>客人<select name="patientCode"><option value="">請選客人</option></select></label><label class="cp-half">初診或回診<select name="bookingKind"><option value="">請選擇</option><option value="initial">初診</option><option value="follow_up">回診</option></select></label><label class="cp-half">看什麼<select name="serviceId"><option value="">請選擇</option><option value="service_snoring">止鼾</option><option value="service_aesthetic">醫美</option></select></label><label>日期<select name="day" data-slot-day></select></label><label><span>時間<span class="cp-when">（只列可約的）</span></span><select name="startsAt"></select></label></div></fieldset>
      <p class="cp-alert cp-full" data-tone="error" role="alert" id="cp-correction-error" data-correction-error hidden></p>
      <div class="cp-correction-send"><button class="cp-button cp-button-primary" type="submit">建立這筆預約</button></div>
    </div>`);
    activateFormPlaceholders(dialog);
    // 寫出原本的日期與時間，和清單同一種大時間，看得出要修的是哪一筆；Google 上的
    // 讀不出來就寫診所那一筆的。放在固定的標題列下面：320 寬時它在標題列裡要占三行，
    // 標題列就超過對話框的四分之一。
    const original = document.createElement('p');
    original.className = 'cp-subtle';
    const known = [candidate, candidate.before].find((item) => timed(item));
    if (known) {
      const value = document.createElement('span');
      value.className = 'cp-value';
      value.append(...whenSpans(timed(known)));
      original.append(known === candidate ? 'Google 日曆：' : '診所：', value);
    } else original.append('讀不到時間');
    original.append(' ', openInGoogle(candidate));
    dialog.querySelector('[data-correction-form] > .cp-row').after(original);
    /** @type {any} */
    const form = dialog.querySelector('[data-correction-form]');
    const patientSelect = form.querySelector('[name="patientCode"]');
    addPatients(patientSelect, context.patients);
    const booking = form.querySelector('[name="bookingKind"]');
    // 日期與時間也從「請選擇」開始：預先選好的，沒看就送出會約錯。
    const day = form.querySelector('[data-slot-day]');
    const time = form.querySelector('[name="startsAt"]');
    const unset = (select, text = '請選擇') => {
      const option = new Option(text, '');
      option.disabled = true;
      select.prepend(option);
      select.value = '';
    };
    const refreshCorrectionSlots = () => {
      renderSlotOptions(
        form,
        context.availability,
        booking.value,
        context.expiresAt
      );
      if (day.disabled) return;
      const showTimes = day.onchange;
      day.onchange = () => {
        showTimes();
        unset(time);
        gate();
      };
      unset(day);
      time.replaceChildren();
      unset(time, '請先選日期');
      gate();
    };
    // 前一格還沒選，後一格就選不了：真的停用，看起來才和能選的不一樣。
    const gate = () => {
      day.disabled = !booking.value || day.length === 0;
      time.disabled = !day.value;
    };
    booking.addEventListener('change', refreshCorrectionSlots);
    unset(day, '請先選初診或回診');
    unset(time, '請先選日期');
    gate();
    dialog
      .querySelector('[data-close-correction]')
      .addEventListener('click', () => dialog.close());
    const errorNode = form.querySelector('[data-correction-error]');
    // 錯誤寫在對話框裡、指向要改的欄位；對話框外的內容在 modal 開啟時看不到。
    const invalid = (message, name) =>
      Object.assign(new Error(message), {
        field: form.querySelector(`[name="${name}"]`)
      });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const submit = form.querySelector('[type="submit"]');
      const release = lockButton(submit);
      if (release === undefined) return;
      for (const field of form.querySelectorAll('[aria-invalid]')) {
        field.removeAttribute('aria-invalid');
        field.removeAttribute('aria-describedby');
      }
      errorNode.hidden = true;
      announce();
      try {
        const fields = Object.fromEntries(new FormData(form));
        // 都不預先選：沒改就送出會約到別人、別的時間。
        for (const [name, text] of [
          ['patientCode', '請選客人。'],
          ['bookingKind', '請選初診或回診。'],
          ['serviceId', '請選看什麼。'],
          ['day', day.disabled ? '目前沒有可預約的時段。' : '請選日期。'],
          ['startsAt', '請選時間。']
        ])
          if (!fields[name]) throw invalid(text, name);
        await request(`/calendar/candidates/${candidate.candidateId}/correct`, {
          method: 'POST',
          body: JSON.stringify({
            idempotencyKey: idempotency('candidate_correct'),
            expectedVersion: candidate.expectedVersion,
            kind: 'appointment',
            patientCode: fields.patientCode,
            bookingKind: fields.bookingKind,
            serviceId: fields.serviceId,
            startsAt: fields.startsAt
          })
        });
      } catch (error) {
        release();
        const reason = error?.message ?? GENERIC_ERROR_MESSAGE;
        // 欄位沒填好的不用多說；送出去的要寫出資料有沒有變。
        const field = error?.field;
        // 前一次結果不明時，後來被拒絕也不能說資料沒有變：可能就是前一次改好的。
        // 記在這張卡片的資料上，和卡片上其他決定同一個欄位：關掉視窗、改按別的都還記得，
        // 重讀後就是新的一份。
        if (!field && !isRefusal(error)) candidate.unknown = title;
        const message = field
          ? reason
          : candidate.unknown
            ? `不確定「${candidate.unknown}」有沒有完成，請重新整理頁面看結果。${reason}`
            : `「${title}」沒有完成，資料沒有變。${reason}`;
        // 送出途中關掉視窗：寫在視窗裡看不到，寫到那張卡片上。
        if (!form.isConnected || !dialog.open) {
          showInlineError(opener.closest('li'), message);
          return;
        }
        errorNode.replaceChildren(...phrases(message));
        errorNode.hidden = false;
        errorNode.className = field ? 'cp-error' : 'cp-alert cp-full';
        // 欄位沒填好：寫在那一格下面；其餘寫在送出鈕上面。
        if (field) field.closest('.cp-form > *').after(errorNode);
        else submit.parentElement.before(errorNode);
        if (field) {
          field.setAttribute('aria-invalid', 'true');
          field.setAttribute('aria-describedby', errorNode.id);
          field.focus();
        } else submit.focus();
        return;
      }
      // 這時開著的可能已經是別張卡片的視窗。
      if (form.isConnected) dialog.close();
      await candidateDecided(
        candidate,
        '格式已修正，稍後會同步到 Google 日曆。'
      );
    });
    dialog.addEventListener('close', () => {
      dialog.remove();
      opener.focus();
    });
    dialog.showModal();
    patientSelect.focus();
  }

  function appointmentItem(appointment, context) {
    const item = document.createElement('li');
    item.className = 'cp-list-item cp-event';
    item.innerHTML = assertRenderable(
      `<div class="cp-row"><div><strong></strong><p class="cp-subtle"></p></div><div class="cp-actions"></div></div>`
    );
    item.querySelector('strong').textContent =
      `${patientLabel(appointment.patientCode)}・${appointment.bookingKind === 'initial' ? '初診' : '回診'}・${appointment.serviceId === 'service_snoring' ? '止鼾' : '醫美'}`;
    item
      .querySelector('p')
      .append(
        ...whenSpans(timeParts(appointment.startsAt)),
        `・${appointment.status === 'confirmed' ? '已成立' : '已取消'}`
      );
    if (appointment.status === 'confirmed') {
      const reschedule = document.createElement('button');
      reschedule.className = 'cp-button';
      reschedule.textContent = '改期';
      reschedule.addEventListener('click', () => {
        const actions = item.querySelector('.cp-actions');
        if (actions.querySelector('[data-reschedule-picker]') !== null) return;
        // 和修正對話框同一套：先選日期、再選當天可預約的時段，看得到的標籤。
        const picker = document.createElement('div');
        picker.className = 'cp-inline-field';
        picker.dataset.reschedulePicker = '';
        const dayLabel = document.createElement('label');
        dayLabel.textContent = '新的日期';
        const day = document.createElement('select');
        day.dataset.slotDay = '';
        dayLabel.append(day);
        const timeLabel = document.createElement('label');
        timeLabel.textContent = '新的時段';
        const time = document.createElement('select');
        time.name = 'startsAt';
        timeLabel.append(time);
        picker.append(dayLabel, timeLabel);
        renderSlotOptions(
          picker,
          context.availability,
          appointment.bookingKind,
          context.expiresAt,
          appointment.startsAt
        );
        const confirm = document.createElement('button');
        confirm.className = 'cp-button cp-button-primary';
        confirm.textContent = '確認改期';
        confirm.addEventListener('click', async () => {
          const release = lockButton(confirm, '正在改期…');
          if (release === undefined) return;
          try {
            if (!time.value) throw new Error('目前沒有可預約的時段。');
            await request(
              `/calendar/synthetic-appointments/${appointment.appointmentId}/reschedule`,
              {
                method: 'POST',
                body: JSON.stringify({
                  idempotencyKey: idempotency('reschedule'),
                  expectedVersion: appointment.version,
                  startsAt: time.value
                })
              }
            );
            await rerender();
            announce(
              '合成預約已改期，稍後會同步到 Google 日曆。',
              'info',
              appointmentsHeading()
            );
          } catch (error) {
            release();
            showInlineError(item, error);
            confirm.focus();
          }
        });
        actions.append(picker, confirm);
        day.focus();
      });
      const cancel = document.createElement('button');
      cancel.className = 'cp-button cp-button-danger';
      cancel.textContent = '取消預約';
      const label = item.querySelector('strong').textContent;
      cancel.addEventListener('click', () =>
        cancelAppointment(appointment, cancel, {
          done: '合成預約已取消，Google 日曆上會留著並標示取消。',
          confirm: {
            title: '取消這筆合成預約？',
            detail: `「${label}」${displayTime(appointment.startsAt)} 的預約會被取消，時段會釋出。${UNDOABLE}`,
            confirmLabel: '確認取消預約'
          }
        })
      );
      item.querySelector('.cp-actions').append(reschedule, cancel);
    }
    return item;
  }

  function availabilityItem(block) {
    const item = document.createElement('li');
    item.className = 'cp-list-item cp-event';
    item.dataset.kind = block.kind;
    const strong = document.createElement('strong');
    strong.textContent = readableLabel(block.displayLabel);
    const time = document.createElement('p');
    time.className = 'cp-subtle';
    const kind =
      block.kind === 'busy'
        ? '忙碌・全線'
        : block.bookingKind === 'follow_up'
          ? '預約・回診線'
          : '預約・初診線';
    time.append(
      `${kind}・`,
      ...whenSpans(rangeParts(block.startsAt, block.endsAt))
    );
    item.append(strong, time);
    return item;
  }

  /** 維護者頁：把日曆來源、合成預約表單與清單放進 shell 的主要區域。 */
  function mountMaintainer(
    shell,
    { sources, appointments, availability, patients, sync }
  ) {
    const maintainerBody = `<section class="cp-card cp-two"><h2>日曆來源</h2><p>切換前會驗證讀寫與格式；失敗時維持舊來源。</p><ul class="cp-list" data-sources></ul></section>
            <section class="cp-card cp-two"><h2>建立合成預約</h2><div data-client-form class="cp-form" data-appointment-form><label>合成患者<select name="patientCode" required></select></label><label>掛號別<select name="bookingKind"><option value="initial">初診</option><option value="follow_up">回診</option></select></label><label>項目<select name="serviceId"><option value="service_snoring">止鼾</option><option value="service_aesthetic">醫美</option></select></label><label>日期<select data-slot-day></select></label><label>可用時段<select name="startsAt" required></select></label><button class="cp-button cp-button-primary cp-full" type="submit">建立並同步到 Google 日曆</button></div></section>
            <section class="cp-card cp-two"><h2>合成預約</h2><ul class="cp-list" data-appointments></ul></section>
            <section class="cp-card cp-two"><h2>已核准的時段</h2><ul class="cp-list" data-availability></ul></section>`;
    shell
      .querySelector('#cp-main')
      .insertAdjacentHTML('beforeend', assertRenderable(maintainerBody));
    activateFormPlaceholders(shell);
    const sourceList = shell.querySelector('[data-sources]');
    const labels = sourceLabels(sources);
    sources.forEach((source, index) =>
      sourceList.append(sourceItem(source, labels[index]))
    );
    if (sources.length === 0)
      empty(sourceList, '還沒有設定日曆來源，請通知管理者。');
    const appointmentList = shell.querySelector('[data-appointments]');
    for (const appointment of appointments)
      appointmentList.append(
        appointmentItem(appointment, {
          availability,
          expiresAt: sync.expiresAt
        })
      );
    if (appointments.length === 0) empty(appointmentList, '尚未建立合成預約。');
    const blocks = availability?.blocks ?? [];
    const availabilityList = shell.querySelector('[data-availability]');
    for (const block of blocks)
      availabilityList.append(availabilityItem(block));
    if (blocks.length === 0)
      empty(
        availabilityList,
        availability === undefined
          ? '現在讀不到已占用的時段，請稍後重新整理頁面。'
          : '目前沒有已核准的占用時段。'
      );
    const patientSelect = shell.querySelector('[name="patientCode"]');
    addPatients(patientSelect, patients);
    const appointmentForm = shell.querySelector('[data-appointment-form]');
    const bookingKindSelect = appointmentForm.querySelector(
      '[name="bookingKind"]'
    );
    const refreshSlots = () =>
      renderSlotOptions(
        appointmentForm,
        availability,
        bookingKindSelect.value,
        sync.expiresAt
      );
    bookingKindSelect.addEventListener('change', refreshSlots);
    refreshSlots();
    appointmentForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const button = event.currentTarget.querySelector('button');
      button.disabled = true;
      try {
        const form = Object.fromEntries(new FormData(event.currentTarget));
        await request('/calendar/synthetic-appointments', {
          method: 'POST',
          body: JSON.stringify({
            idempotencyKey: idempotency('appointment'),
            expectedVersion: 0,
            patientCode: form.patientCode,
            bookingKind: form.bookingKind,
            serviceId: form.serviceId,
            startsAt: form.startsAt
          })
        });
        await rerender();
        announce(
          '合成預約已建立，稍後會同步到 Google 日曆。',
          'info',
          getRoot().querySelector('[data-appointment-form]')
        );
      } catch (error) {
        // 等的時候整頁可能重畫過：寫在現在看得到的那一張表單。
        showInlineError(
          getRoot().querySelector('[data-appointment-form]') ?? appointmentForm,
          error
        );
      } finally {
        button.disabled = false;
      }
    });
  }

  return { openCorrectionDrawer, mountMaintainer };
}
