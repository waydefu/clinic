// 只有用到才載入的畫面：維護者頁（日曆來源、合成預約）、「修正格式」抽屜與
// 要人看一下的接手清單（有那種預約才載入）。審核頁平常開啟時不載入；第一次用到才 import()，共用的函式由 calendar-pilot-entry
// 以 k 傳入，這裡不複製。
import { CALENDAR_PILOT_SCHEDULE } from '../vendor/domain/calendar-sync.js';
import { TAIPEI_TIME_ZONE, planSlots } from '../vendor/domain/schedule.js';

const TAKEOVER_NOTICE_REASONS = {
  recurring_or_all_day: '日曆上那一格是整天或重複的事件，系統沒辦法改',
  event_gone: '日曆上原本那一格找不到了',
  changed_since_approval: '日曆上那一格在新增之後又被改過',
  forbidden: '系統沒有權限改日曆上那一格',
  not_ours: '日曆上那一格不是診所建立的',
  delete_blocked: '預約刪除了，但日曆上那一格沒有刪成',
  never_taken_over: '日曆上原本那一格一直沒接上'
};

/** 要人看一下的接手：誰、什麼時候、一句話說明（預約是對的，日曆要自己看）。 */
export function takeoverNoticeLines(item, displayTime) {
  const reason =
    TAKEOVER_NOTICE_REASONS[item.reason] ?? '日曆上那一格需要看一下';
  return [
    `${item.patientName ?? '已刪除或封存的客人'}・${item.startsAt ? displayTime(item.startsAt) : '時間已經查不到'}`,
    item.reason === 'delete_blocked'
      ? `${reason}，請到 Google 日曆自己刪掉。`
      : `預約是對的。${reason}，請到 Google 日曆自己看一下。`
  ];
}

export function createTools(k) {
  const {
    acknowledgeTakeoverNotice,
    activateFormPlaceholders,
    announce,
    appointmentsHeading,
    assertRenderable,
    candidateDecided,
    cancelAppointment,
    displayTime,
    empty,
    fillSlotPicker,
    getRoot,
    idempotency,
    lockButton,
    patientLabel,
    rangeParts,
    readableLabel,
    rerender,
    request,
    showInlineError,
    sourceLabels,
    timeParts,
    whenSpans,
    GENERIC_ERROR_MESSAGE,
    UNDOABLE
  } = k;
  function taipeiLocalValue(iso) {
    if (iso === null || Number.isNaN(Date.parse(iso))) return '';
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en', {
        timeZone: TAIPEI_TIME_ZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      })
        .formatToParts(new Date(iso))
        .map((part) => [part.type, part.value])
    );
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
  }

  function taipeiToday() {
    const parts = new Intl.DateTimeFormat('en', {
      timeZone: TAIPEI_TIME_ZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(new Date());
    const value = Object.fromEntries(
      parts.map((part) => [part.type, part.value])
    );
    return `${value.year}-${value.month}-${value.day}`;
  }

  function availableAppointmentSlots(availability, bookingKind, expiresAt) {
    const now = Date.now();
    const expiry = Date.parse(expiresAt);
    return planSlots(CALENDAR_PILOT_SCHEDULE, [], {
      startDate: taipeiToday(),
      dayCount: 60
    }).filter((slot) => {
      if (
        slot.kind !== bookingKind ||
        Date.parse(slot.startsAt) <= now ||
        Date.parse(slot.startsAt) >= expiry
      )
        return false;
      const slotEnd = Date.parse(slot.startsAt) + 30 * 60_000;
      return !availability.blocks.some((block) => {
        const sameCapacityLine =
          block.kind === 'busy' ||
          block.bookingKind === null ||
          block.bookingKind === bookingKind;
        return (
          sameCapacityLine &&
          Date.parse(block.startsAt) < slotEnd &&
          Date.parse(block.endsAt) > Date.parse(slot.startsAt)
        );
      });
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
      showInlineError(button.closest('li'), error);
    } finally {
      button.disabled = false;
    }
  }

  function openCorrectionDrawer(candidate, context, opener) {
    const dialog = getRoot().querySelector('[data-correction-dialog]');
    dialog.innerHTML = assertRenderable(`
    <div data-client-form class="cp-correction" data-correction-form>
      <div class="cp-row"><div><h2>修正格式</h2></div><button class="cp-button" type="button" data-close-correction>關閉</button></div>
      <label>這是哪一種<select name="kind"><option value="appointment">預約</option><option value="busy">忙碌</option></select></label>
      <fieldset data-appointment-correction><legend>預約</legend><div class="cp-form"><label>客人<select name="patientCode"></select></label><label>掛號別<select name="bookingKind"><option value="initial">初診</option><option value="follow_up">回診</option></select></label><label>項目<select name="serviceId"><option value="service_snoring">止鼾</option><option value="service_aesthetic">醫美</option></select></label><label>日期<select data-slot-day></select></label><label><span>可預約的 30 分鐘時段<span class="cp-nowrap">（台北）</span></span><select name="startsAt"></select></label></div></fieldset>
      <fieldset data-busy-correction hidden><legend>忙碌</legend><div class="cp-form"><label>原因<select name="busyReason"><option value="meeting">會議</option><option value="leave">休假</option><option value="training">教育訓練</option><option value="other">其他</option></select></label><label>時間類型<select name="timeKind"><option value="timed">指定起訖</option><option value="all_day">整天／跨日</option></select></label><label data-timed-field><span>開始時間<span class="cp-nowrap">（台北）</span></span><input name="busyStartsAt" type="datetime-local" step="60" required /></label><label data-timed-field><span>結束時間<span class="cp-nowrap">（台北）</span></span><input name="busyEndsAt" type="datetime-local" step="60" required /></label><label data-all-day-field hidden>開始日期<input name="startDate" type="date" required disabled /></label><label data-all-day-field hidden><span>結束日期<span class="cp-nowrap">（不含）</span></span><input name="endDate" type="date" required disabled /></label></div></fieldset>
      <p class="cp-alert" data-tone="error" role="alert" id="cp-correction-error" data-correction-error hidden></p>
      <button class="cp-button cp-button-primary" type="submit">確認並送出</button>
    </div>`);
    activateFormPlaceholders(dialog);
    // 寫出 Google 日曆上的原始時間，看得出要修的是哪一筆。放在固定的標題列下面：
    // 320 寬時它在標題列裡要占三行，標題列就超過對話框的四分之一。
    const original = document.createElement('p');
    original.className = 'cp-subtle';
    if (candidate.startsAt === null || candidate.endsAt === null)
      original.textContent = 'Google 日曆上的時間無法判讀';
    else
      original.append(
        'Google 日曆：',
        ...whenSpans(rangeParts(candidate.startsAt, candidate.endsAt))
      );
    dialog.querySelector('[data-correction-form] > .cp-row').after(original);
    const form = dialog.querySelector('[data-correction-form]');
    const patientSelect = form.querySelector('[name="patientCode"]');
    for (const patient of context.patients) {
      const option = document.createElement('option');
      option.value = patient.patientCode;
      option.textContent = patientLabel(patient.patientCode);
      patientSelect.append(option);
    }
    const booking = form.querySelector('[name="bookingKind"]');
    const refreshCorrectionSlots = () =>
      renderSlotOptions(
        form,
        context.availability,
        booking.value,
        context.expiresAt,
        candidate.startsAt
      );
    booking.addEventListener('change', refreshCorrectionSlots);
    refreshCorrectionSlots();
    const kind = form.querySelector('[name="kind"]');
    const appointmentFields = form.querySelector(
      '[data-appointment-correction]'
    );
    const busyFields = form.querySelector('[data-busy-correction]');
    const toggleKind = () => {
      const appointment = kind.value === 'appointment';
      appointmentFields.hidden = !appointment;
      busyFields.hidden = appointment;
      for (const control of appointmentFields.querySelectorAll('input, select'))
        control.disabled = !appointment;
      for (const control of busyFields.querySelectorAll('input, select'))
        control.disabled = appointment;
      if (!appointment) toggleTimeKind();
    };
    kind.addEventListener('change', toggleKind);
    const timeKind = form.querySelector('[name="timeKind"]');
    const toggleTimeKind = () => {
      if (kind.value !== 'busy') return;
      const allDay = timeKind.value === 'all_day';
      for (const label of form.querySelectorAll('[data-timed-field]')) {
        label.hidden = allDay;
        label.querySelector('input').disabled = allDay;
      }
      for (const label of form.querySelectorAll('[data-all-day-field]')) {
        label.hidden = !allDay;
        label.querySelector('input').disabled = !allDay;
      }
    };
    timeKind.addEventListener('change', toggleTimeKind);
    if (candidate.startsAt !== null) {
      form.querySelector('[name="busyStartsAt"]').value = taipeiLocalValue(
        candidate.startsAt
      );
      form.querySelector('[name="busyEndsAt"]').value = taipeiLocalValue(
        candidate.endsAt
      );
    }
    toggleKind();
    toggleTimeKind();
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
      const release = lockButton(submit, '正在檢查…');
      if (release === undefined) return;
      for (const field of form.querySelectorAll('[aria-invalid]')) {
        field.removeAttribute('aria-invalid');
        field.removeAttribute('aria-describedby');
      }
      errorNode.hidden = true;
      try {
        const fields = Object.fromEntries(new FormData(form));
        let correction;
        if (fields.kind === 'appointment') {
          if (!fields.startsAt)
            throw invalid('目前沒有可預約的 30 分鐘時段。', 'startsAt');
          correction = {
            kind: 'appointment',
            patientCode: fields.patientCode,
            bookingKind: fields.bookingKind,
            serviceId: fields.serviceId,
            startsAt: fields.startsAt
          };
        } else if (fields.timeKind === 'all_day') {
          if (!fields.startDate) throw invalid('請選擇開始日期。', 'startDate');
          if (!fields.endDate || fields.endDate <= fields.startDate)
            throw invalid('整天忙碌的結束日期必須晚於開始日期。', 'endDate');
          correction = {
            kind: 'busy',
            busyReason: fields.busyReason,
            timeRange: {
              kind: 'all_day',
              startDate: fields.startDate,
              endDate: fields.endDate
            }
          };
        } else {
          let busyStartsAt;
          let busyEndsAt;
          try {
            busyStartsAt = toUtc(fields.busyStartsAt);
          } catch (error) {
            throw invalid(error.message, 'busyStartsAt');
          }
          try {
            busyEndsAt = toUtc(fields.busyEndsAt);
          } catch (error) {
            throw invalid(error.message, 'busyEndsAt');
          }
          if (Date.parse(busyEndsAt) <= Date.parse(busyStartsAt))
            throw invalid('忙碌結束時間必須晚於開始時間。', 'busyEndsAt');
          correction = {
            kind: 'busy',
            busyReason: fields.busyReason,
            timeRange: {
              kind: 'timed',
              startsAt: busyStartsAt,
              endsAt: busyEndsAt
            }
          };
        }
        await request(`/calendar/candidates/${candidate.candidateId}/correct`, {
          method: 'POST',
          body: JSON.stringify({
            idempotencyKey: idempotency('candidate_correct'),
            expectedVersion: candidate.expectedVersion,
            ...correction
          })
        });
      } catch (error) {
        release();
        errorNode.textContent = error?.message ?? GENERIC_ERROR_MESSAGE;
        errorNode.hidden = false;
        if (error?.field) {
          error.field.setAttribute('aria-invalid', 'true');
          error.field.setAttribute('aria-describedby', errorNode.id);
          error.field.focus();
        } else submit.focus();
        return;
      }
      dialog.close();
      await candidateDecided(
        candidate,
        kind.value === 'busy'
          ? '格式已修正，客人不能再預約這段時間，稍後會同步到 Google 日曆。'
          : '格式已修正，稍後會同步到 Google 日曆。'
      );
    });
    dialog.addEventListener('close', () => opener?.focus(), { once: true });
    dialog.showModal();
    kind.focus();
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
        const zone = document.createElement('span');
        zone.className = 'cp-nowrap';
        zone.textContent = '（台北）';
        const timeName = document.createElement('span');
        timeName.append('新的時段', zone);
        timeLabel.append(timeName);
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
          pending: '正在取消…',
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

  function toUtc(localValue) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(localValue))
      throw new Error('請選擇完整日期與時間。');
    return new Date(`${localValue}:00+08:00`).toISOString();
  }

  /** 維護者頁：把日曆來源、合成預約表單與清單放進 shell 的主要區域。 */
  function mountMaintainer(
    shell,
    { sources, appointments, availability, patients, sync }
  ) {
    const maintainerBody = `<section class="cp-card cp-two"><h2>日曆來源</h2><p>切換前會驗證讀寫與格式；失敗時維持舊來源。</p><ul class="cp-list" data-sources></ul></section>
            <section class="cp-card cp-two"><h2>建立合成預約</h2><div data-client-form class="cp-form" data-appointment-form><label>合成患者<select name="patientCode" required></select></label><label>掛號別<select name="bookingKind"><option value="initial">初診</option><option value="follow_up">回診</option></select></label><label>項目<select name="serviceId"><option value="service_snoring">止鼾</option><option value="service_aesthetic">醫美</option></select></label><label>日期<select data-slot-day></select></label><label><span>可用時段<span class="cp-nowrap">（台北）</span></span><select name="startsAt" required></select></label><button class="cp-button cp-button-primary cp-full" type="submit">建立並同步到 Google 日曆</button></div></section>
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
    const availabilityList = shell.querySelector('[data-availability]');
    for (const block of availability.blocks)
      availabilityList.append(availabilityItem(block));
    if (availability.blocks.length === 0)
      empty(availabilityList, '目前沒有已核准的占用時段。');
    const patientSelect = shell.querySelector('[name="patientCode"]');
    for (const patient of patients) {
      const option = document.createElement('option');
      option.value = patient.patientCode;
      option.textContent = patientLabel(patient.patientCode);
      patientSelect.append(option);
    }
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
        showInlineError(appointmentForm, error);
      } finally {
        button.disabled = false;
      }
    });
  }

  /**
   * 接手後要人處理的預約，列在「還沒送到 Google 日曆」同一區的下面。按「知道了」
   * 收起一筆（onAcknowledged 讓審核頁記住）；這一區沒有東西時整區不顯示。
   */
  function mountTakeoverNotices(section, notices, onAcknowledged) {
    const block = document.createElement('div');
    block.dataset.takeoverNotices = '';
    if (section.querySelector('h2') === null) {
      const heading = document.createElement('h2');
      heading.textContent = '還沒送到 Google 日曆的預約';
      heading.tabIndex = -1;
      section.prepend(heading);
    }
    const list = document.createElement('ul');
    list.className = 'cp-list';
    for (const notice of notices.items) {
      const [who, what] = takeoverNoticeLines(notice, displayTime);
      const row = document.createElement('li');
      row.className = 'cp-list-item';
      row.dataset.takeoverNotice = notice.appointmentId;
      const name = document.createElement('strong');
      name.textContent = who;
      const detail = document.createElement('p');
      detail.className = 'cp-subtle';
      detail.textContent = what;
      const actions = document.createElement('div');
      actions.className = 'cp-actions';
      const done = document.createElement('button');
      done.className = 'cp-button';
      done.type = 'button';
      done.textContent = '知道了';
      done.addEventListener('click', async () => {
        const release = lockButton(done, '正在收起…');
        if (release === undefined) return;
        try {
          await acknowledgeTakeoverNotice({ request }, notice.appointmentId);
        } catch (error) {
          release();
          showInlineError(row, error);
          done.focus();
          return;
        }
        // 等的時候整頁已經重畫（重畫時這一筆已不在讀到的清單裡）：畫面上的不用再動。
        if (!row.isConnected) return;
        onAcknowledged(notice.appointmentId);
        const next = row.nextElementSibling ?? row.previousElementSibling;
        row.remove();
        if (block.querySelector('li') === null) block.remove();
        if (section.querySelector('li, .cp-alert') === null) {
          section.replaceChildren();
          section.hidden = true;
        }
        announce('已收起。');
        (
          next?.querySelector('button') ??
          getRoot().querySelector('[data-candidates-heading]')
        )?.focus();
      });
      actions.append(done);
      row.append(name, detail, actions);
      list.append(row);
    }
    block.append(list);
    if (notices.truncated) {
      const more = document.createElement('p');
      more.className = 'cp-subtle';
      more.textContent = '還有其他筆沒有列出來。';
      block.append(more);
    }
    section.append(block);
    section.hidden = false;
  }

  return { openCorrectionDrawer, mountMaintainer, mountTakeoverNotices };
}
