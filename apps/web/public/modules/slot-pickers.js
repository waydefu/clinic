import { bookableSlots } from './admin-view.js';
import { PERMISSIONS } from './constants.js';
import { noticeMemory } from './contact-view-model.js';
import { decisionExtras } from './followup-page.js';
import { whenFree } from './press.js';
import { taipeiDate } from './taipei-time.js';
import { assertRenderable } from './trusted-html.js';
import {
  loadSlotCalendarStyles,
  mountSlotCalendar,
  slotWhen
} from './slot-calendar.js';

/**
 * 工作臺三處「選時段」的接線：建立預約、改期、約回診。
 *
 * 和月曆一樣只在用到時才動態載入，所以首頁的初始載入看不到這支。`ctx` 是
 * admin-bootstrap 交進來的工作臺狀態與動作（state 是 getter，永遠讀到最新）。
 */

let booking;

// 等樣式的期間，同一個位置可能又被要求畫一次（換掛號別、連按重試）：只畫最後那一次。
const turns = new WeakMap();
async function stylesReady(host) {
  const turn = {};
  turns.set(host, turn);
  await whenFree(loadSlotCalendarStyles());
  return turns.get(host) === turn;
}

/**
 * 月曆的資料來源。線上模式只先讀近兩個月；櫃台沒有預約上限，翻到還沒讀的月份
 * 時，`loadMonth` 才向伺服器要那一個月，併進工作臺狀態。本機合成模式沒有
 * `slotMonths`，月曆就只顯示手上的時段。
 */
function slotSource(ctx, kind) {
  const latest = () => ({
    slots: bookableSlots(ctx.state, kind),
    months: ctx.state.slotMonths
  });
  return {
    ...latest(),
    latest,
    loadMonth: (month, keep) => readSlotMonth(ctx, month, keep)
  };
}

/** 讀一個月的時段，併進工作臺狀態；`keep` 是已選時段的月份，背景更新時不能丟掉。 */
export async function readSlotMonth(ctx, month, keep) {
  const { slots } = await ctx.request('/slots', {
    body: JSON.stringify({ month, keep })
  });
  // 那個月整份換掉：讀過之後才被約走或關掉的時段，不能還留在月曆上。
  const fresh = new Set(slots.map(({ id }) => id));
  ctx.state = {
    ...ctx.state,
    slots: [
      ...ctx.state.slots.filter(
        ({ id, startsAt }) =>
          !fresh.has(id) && taipeiDate(startsAt).slice(0, 7) !== month
      ),
      ...slots
    ],
    slotMonths: [...new Set([...ctx.state.slotMonths, month])]
  };
}

/**
 * 建立預約：月曆只掛一份，之後的重畫只更新資料，翻到一半的月份與焦點留著。
 * `from` 是醫師希望回診的那一天，月曆從那裡打開。
 */
export async function bookingPicker(ctx, { kind, selectedSlotId, from }) {
  const host = ctx.elements.slots;
  if (!(await stylesReady(host))) return;
  const options = {
    ...slotSource(ctx, kind),
    selectedSlotId,
    from,
    onSelect: (slotId) => ctx.selectSlot(slotId)
  };
  // 失敗說明會蓋掉月曆；月曆不在畫面上就重新掛，不能更新已經脫離頁面的那一份。
  if (host.querySelector('.sc') === null)
    booking = mountSlotCalendar(host, options);
  else booking.update(options);
}

/** 改期：打開那一張的表單時才畫，選到的時段放進隱藏欄位交給原本的送出流程。 */
export async function reschedulePicker(ctx, form, appointmentId) {
  const before = document.activeElement;
  if (!(await stylesReady(form.querySelector('[data-slot-host]')))) return;
  mountReschedule(ctx, form, appointmentId);
  // 載得慢時，人可能已經在選是誰要改的、或去寫備註：焦點移過了就不搶走。
  const now = document.activeElement;
  if (
    !form.contains(now) &&
    (now === before || now === document.body) &&
    !now.matches('input, select, textarea')
  )
    form.querySelector('[data-slot-host] [tabindex="0"]')?.focus();
}

/** 選好的時段剛被約走：放掉它、重讀那個月，只把月曆換上最新的，其他填好的留著。 */
export async function rescheduleTaken(ctx, form, appointmentId, slotId, code) {
  await dropTaken(ctx, slotId, code);
  form.elements.slotId.value = '';
  mountReschedule(ctx, form, appointmentId);
}

function mountReschedule(ctx, form, appointmentId) {
  const host = form.querySelector('[data-slot-host]');
  const appointment = ctx.state.appointments.find(
    (item) => item.id === appointmentId
  );
  // 「確認改期」旁邊寫選了哪個時間、還缺什麼；按鈕照樣可以按。
  const hint = () => {
    const slot = ctx.state.slots.find(
      ({ id }) => id === form.elements.slotId.value
    );
    form
      .querySelector('[data-reschedule-hint]')
      .replaceChildren(
        ...[
          slot !== undefined
            ? slotWhen(slot.startsAt)
            : `還沒選${host.querySelector('[data-slot-day][aria-pressed="true"]') === null ? '日期' : '時間'}`,
          form.querySelector('input:checked') === null
            ? '，還沒選是誰要改的'
            : ''
        ].map((text) =>
          Object.assign(document.createElement('span'), { textContent: text })
        )
      );
  };
  mountSlotCalendar(host, {
    ...slotSource(ctx, appointment.bookingKind),
    original: taipeiDate(appointment.startsAt),
    onSelect: (slotId) => {
      form.elements.slotId.value = slotId;
      hint();
    }
  });
  form.onchange = hint;
  // 月曆先畫好選到的那一天，這裡才接到同一次點擊或按鍵。
  host.onclick = host.onkeydown = hint;
  hint();
}

// 回診決定存好、但時段沒約成的那幾張：重畫之後要還原選擇與說明。
const picks = new Map();
const recorded = new Map(); // 已經記下的回診決定：預約編號 → 送出的內容

/**
 * 直接約回診時段只在還沒約過、有可帶的看診項目、且角色同時能登錄回診與建立
 * 預約時提供。
 */
export function followUpAllowed(state, appointmentId) {
  const permissions = state.session?.permissions ?? [];
  return (
    state.appointments.find((item) => item.id === appointmentId)?.itemIds
      ?.length > 0 &&
    state.followUps.find((item) => item.appointmentId === appointmentId)
      ?.scheduledAppointmentId === undefined &&
    permissions.includes(PERMISSIONS.MANAGE_FOLLOW_UP) &&
    permissions.includes(PERMISSIONS.CREATE_BOOKING)
  );
}

/** 選了「需要回診」才掛月曆；不能用的（沒權限、已約過）就把空位拿掉。 */
export async function followUpPicker(ctx, form) {
  const id = form.dataset.followUpForm;
  const group = form.querySelector('[data-follow-up-slot]');
  if (!followUpAllowed(ctx.state, id)) return group.remove();
  if (!(await stylesReady(group))) return;
  group.className = 'follow-up-field follow-up-slot';
  group.innerHTML = assertRenderable(
    '<p class="field-label"><span>直接約<span class="nowrap">回診時段</span><span class="nowrap">（可以不選）</span></span></p><div class="slot-host" data-slot-host role="group" aria-label="回診時段"></div><input type="hidden" name="followUpSlotId"><p class="field-hint" data-follow-up-slot-note role="status"></p>'
  );
  group.hidden = false;
  bindForm(ctx, form, group);
  mountFollowUp(ctx, form, group);
}

/** 只掛月曆與說明；送出的接線在 bindForm，只能接一次，否則會送兩次。 */
function mountFollowUp(ctx, form, group) {
  const id = form.dataset.followUpForm;
  const host = group.querySelector('[data-slot-host]');
  const pick = picks.get(id) ?? {};
  const note = group.querySelector('[data-follow-up-slot-note]');
  form.elements.followUpSlotId.value = pick.slotId ?? '';
  form.querySelector('[data-follow-up-notice]').hidden = !pick.slotId;
  note.textContent = pick.note ?? '';
  mountSlotCalendar(host, {
    ...slotSource(ctx, 'follow_up'),
    selectedSlotId: pick.slotId,
    optional: true,
    onSelect: (slotId) => {
      form.elements.followUpSlotId.value = slotId;
      // 約了時段才問告知方式。
      form.querySelector('[data-follow-up-notice]').hidden = slotId === '';
      if (slotId === '') picks.delete(id);
      else picks.set(id, { slotId });
      note.textContent = '';
    }
  });
}

/**
 * 登錄回診決定後直接約回診時段：兩步、依序，走既有的兩個端點。
 *
 * 決定已經記下就不再重送；時段沒約成時，畫面寫明「已記錄需要回診，但時段沒有約
 * 成」，表單留著讓櫃台就地重選。
 */
// 回診決定送出的內容，與 admin-bootstrap 的「儲存回診指示」同一份：線上只送
// 決定，本機合成再加備註、診斷書、個管。兩處要一起改。
function decisionBody(state, data, extras) {
  return state.online
    ? { status: data.get('status'), ...extras }
    : {
        status: data.get('status'),
        tags: data.getAll('tags'),
        noteText: data.get('noteText'),
        certificateCopies: Number(data.get('certificateCopies') ?? 0),
        medicalRecordNumber: data.get('medicalRecordNumber') ?? '',
        managerId: data.get('managerId'),
        ...extras
      };
}

/** 確定沒約成：重讀那個月，沒約成的那一格不再列出來。讀不到或不能重讀就先標成約走。 */
async function dropTaken(ctx, slotId, code) {
  const slot = ctx.state.slots.find((item) => item.id === slotId);
  if (slot === undefined) return;
  if (ctx.state.slotMonths !== undefined)
    try {
      return await readSlotMonth(ctx, taipeiDate(slot.startsAt).slice(0, 7));
    } catch {
      // 下面先標起來。
    }
  if (code === 'CONFLICT')
    ctx.state = {
      ...ctx.state,
      slots: ctx.state.slots.map((item) =>
        item.id === slotId ? { ...item, reservationId: 'reserved' } : item
      )
    };
}

async function saveAndBook(ctx, form, slotId, extras) {
  const id = form.dataset.followUpForm;
  const decided = () =>
    ctx.state.followUps.find((item) => item.appointmentId === id)?.status ===
    'required';
  // 時段沒約成、重試時內容沒變就不再送一次；改過就要重新記下。
  const body = decisionBody(ctx.state, new FormData(form), extras);
  const sent = JSON.stringify(body);
  if (!(recorded.get(id) === sent && decided())) {
    await ctx.post(`/follow-ups/${id}`, body);
    recorded.set(id, sent);
  }
  const source = ctx.state.appointments.find((item) => item.id === id);
  const record = ctx.state.patients.find(
    (item) => item.id === source.patientId
  );
  try {
    await ctx.post('/bookings', {
      slotId,
      bookingKind: 'follow_up',
      itemIds: source.itemIds,
      noteTags: [],
      noteText: '',
      noticeChannel: form.elements.noticeChannel.value,
      // 線上模式只認伺服器的患者 id；本機合成模式要整份身分資料。
      ...(ctx.state.online
        ? {}
        : {
            patient: {
              name: record.name,
              phone: record.phone,
              birthDate: `--${String(record.birthDate ?? '').slice(-5)}`,
              nationality: record.nationality
            }
          }),
      onBehalfPatientId: source.patientId,
      origin: 'staff'
    });
  } catch (error) {
    const reason = error.message.replace(/[。.]$/, '');
    // 連線中斷或服務忙線時，伺服器可能已經約成；不能說「沒有約成」。留著同一個
    // 時段，重試會沿用同一把冪等鍵，不會多一筆。
    const unsure = error.retryable === true;
    const note = unsure
      ? `已記錄需要回診，但還不確定時段有沒有約成：${reason}。請按「重試」確認，不會重複預約。`
      : `已記錄需要回診，但時段沒有約成：${reason}。時段被約走時請重選一個，再按「儲存回診指示」；其他原因請先處理。`;
    picks.set(id, unsure ? { slotId, note } : { note });
    if (!unsure) await dropTaken(ctx, slotId, error.code);
    ctx.render();
    // 重畫時填到一半的表單原封不動搬回去，月曆要自己換上最新的。
    const group = form.querySelector('[data-follow-up-slot]');
    if (group?.querySelector('[data-slot-host]') != null)
      mountFollowUp(ctx, form, group);
    throw Object.assign(new Error(note, { cause: error }), {
      code: error.code,
      retryable: error.retryable
    });
  }
  const created = ctx.state.appointments.find(
    (item) => item.slotId === slotId && item.status === 'confirmed'
  );
  noticeMemory.set(source.patientId, form.elements.noticeChannel.value);
  picks.delete(id);
  recorded.delete(id);
  ctx.editingFollowUps.delete(id);
  ctx.render();
  return created === undefined
    ? '回診指示已登錄，回診也已預約。'
    : `回診指示已登錄，回診已預約：${slotWhen(created.startsAt)}。`;
}

// 選了時段才接手送出；沒選就放給原本的回診決定處理。第一步成功後表單要留著，
// 所以把這一張記進 editingFollowUps。改選別項時月曆收起來（月曆本身留著）。
function bindForm(ctx, form, group) {
  form.addEventListener('change', (event) => {
    if (event.target.name === 'status')
      group.hidden = event.target.value !== 'required';
  });
  form.addEventListener('submit', (event) => {
    const slotId =
      form.elements.status.value === 'required'
        ? form.elements.followUpSlotId.value
        : '';
    if (!slotId) return;
    event.stopPropagation();
    event.preventDefault();
    // 當場約要記告知方式（P22）；不選就不送出，免得約了卻沒記錄。
    const notice = form.elements.noticeChannel;
    const extras = decisionExtras(ctx, form);
    if (extras === undefined) return;
    if (notice.value === '') {
      ctx.message('請選擇告知方式。', 'error');
      notice.focus();
      return;
    }
    ctx.editingFollowUps.add(form.dataset.followUpForm);
    void ctx.runUiAction({
      control: event.submitter,
      pendingLabel: '儲存中…',
      pendingMessage: '正在儲存回診指示，請稍候。',
      action: () => saveAndBook(ctx, form, slotId, extras),
      onSuccess: (text) => ctx.message(text, 'success')
    });
  });
}
