// 線上（伺服器）模式專用：預約的諮詢師、諮詢師名單、病人注意標記
// （DEMO-FOLLOWUP-2026-12-15、DEMO-REQUESTS-2026-12-14）。
// 本機合成模式沒有這些後端，所以這支只在線上模式動態載入，不進 index.html 的初始預算。
// 諮詢師不是個案管理師：不共用個管的欄位、資料、文字或權限。
//
// 清單由 renderAppointments 先畫好，這裡只在畫好的表格上加一欄、一個標示與一個選單項目
// （decorateList 是純字串轉換，可在沒有瀏覽器的測試裡直接驗）。

import { auditLabels } from './settings-view.js';
import { PERMISSIONS } from './constants.js';
import { readContacts, reassignContact } from './contact-transport.js';
import { escapeHtml } from './ui-format.js';
import { icon } from './icons.js';
import { assertRenderable } from './trusted-html.js';

export const UNASSIGNED = '還沒指派';
export const NAME_UNREADABLE = '已指派，名字讀不到';
// 有原因欄以前就標記的。
export const FLAG_NOTE = '沒有寫原因';
export const FLAG_CONFIRM = '櫃台會看到提醒；客人看不到，也不影響預約。';
export const DEACTIVATE_NOTE = '停用後不能再被選，已經指派的預約不受影響。';
export const DUPLICATE_NAME = '已經有同名的諮詢師，之後會分不出是哪一位';

export const CONSULTANT_AUDIT_LABELS = Object.freeze({
  appointment_consultant_assigned: '指派諮詢師',
  consultant_created: '新增諮詢師',
  consultant_updated: '更新諮詢師名單',
  patient_flag_set: '加上注意標記',
  patient_flag_cleared: '解除注意標記'
});
Object.assign(auditLabels, CONSULTANT_AUDIT_LABELS);

// 前端沒有第二份角色表，也不新增權限名稱（constants.js 與 permissions.js 在患者頁的
// 載入路徑上，患者頁不能多一個位元組）。伺服器 rbac 的分法剛好對得上現有的兩個權限：
// 指派諮詢師＝櫃台、主管、維護者＝都能「建立預約」；名單維護與注意標記＝主管、維護者
// ＝只有他們能「刪除預約」。這只決定入口要不要出現，真正的授權在伺服器。
const held = (state, permission) =>
  (state.session?.permissions ?? []).includes(permission);
export const mayAssign = (state) => held(state, PERMISSIONS.CREATE_BOOKING);
export const mayManage = (state) => held(state, PERMISSIONS.DELETE_APPOINTMENT);
const rosterOf = (state) =>
  Array.isArray(state.consultants) ? state.consultants : undefined;
const option = (value, label, selected) =>
  `<option value="${escapeHtml(value)}"${selected ? ' selected' : ''}>${escapeHtml(label)}</option>`;

/** 諮詢師欄的一格：還能指派的是下拉選單，其餘只顯示名字。 */
export function consultantCell(state, appointment) {
  const roster = rosterOf(state);
  const current = appointment.consultant;
  const known = roster?.find(
    (item) => item.consultantId === current?.consultantId
  );
  // 伺服器沒帶名字時，名單裡也讀不到才算「名字讀不到」。
  const name = current?.displayName ?? known?.displayName;
  const shown = current === undefined ? UNASSIGNED : (name ?? NAME_UNREADABLE);
  const cell = (inner) => `<td role="cell" data-label="諮詢師">${inner}</td>`;
  // 後端規則：只有「預約成立」（還沒到診）能指派或改派。
  if (
    roster === undefined ||
    appointment.status !== 'confirmed' ||
    !mayAssign(state)
  )
    return cell(
      `<span class="consultant-name${current === undefined ? ' is-muted' : ''}">${escapeHtml(shown)}</span>`
    );
  const options = [option('', UNASSIGNED, current === undefined)];
  // 現任排第一；已停用或不在名單上也留著，才不會被默默清掉。
  if (current !== undefined)
    options.push(
      option(
        current.consultantId,
        name === undefined ? NAME_UNREADABLE : name,
        true
      )
    );
  for (const item of roster)
    if (item.active && item.consultantId !== current?.consultantId)
      options.push(option(item.consultantId, item.displayName, false));
  return cell(
    `<select class="consultant-select" aria-label="指派諮詢師" data-consultant-select="${escapeHtml(appointment.id)}" data-current="${escapeHtml(current?.consultantId ?? '')}">${options.join('')}</select><span class="consultant-status" role="status"></span>${known?.active === false ? '<span class="consultant-status">這位已停用</span>' : ''}`
  );
}

const flagBadge = (reason) =>
  `<p class="patient-flag"><span class="patient-flag-chip"><span aria-hidden="true">${icon('alert')}</span>注意</span><span class="patient-flag-note">${escapeHtml(reason ?? FLAG_NOTE)}</span></p>`;

const flagButton = (appointment, flat) => {
  const set = appointment.patientFlagged !== true;
  return `<button type="button"${flat ? ' class="button button-tertiary"' : ''} data-patient-flag="${set ? 'set' : 'clear'}" data-appointment-id="${escapeHtml(appointment.id)}">${set ? '加上注意標記' : '解除注意標記'}</button>`;
};

const ROW =
  /<tr role="row" class="appointment-row[^"]*" data-appointment-card="([^"]+)"[^>]*>[\s\S]*?<\/tr>/g;

/** 在 renderAppointments 的輸出上加欄位、標示與主管的選單項目。 */
export function decorateList(html, state) {
  const canFlag = mayManage(state);
  return html
    .replace(
      'class="data-table appointment-table"',
      'class="data-table appointment-table has-consultant"'
    )
    .replaceAll('colspan="7"', 'colspan="8"')
    .replace(
      '<th scope="col" role="columnheader">處置</th>',
      (header) => `<th scope="col" role="columnheader">諮詢師</th>${header}`
    )
    .replace(ROW, (row, id) => {
      const appointment = state.appointments.find((item) => item.id === id);
      if (appointment === undefined) return row;
      let out = row.replace(
        '<td role="cell" data-label="處置">',
        (marker) => consultantCell(state, appointment) + marker
      );
      if (appointment.patientFlagged === true)
        out = out.replace(
          /(data-label="患者">[\s\S]*?)(<\/td>)/,
          (_, head, tail) =>
            head + flagBadge(appointment.patientFlagReason) + tail
        );
      if (!canFlag) return out;
      return out.includes('<div class="action-menu-list">')
        ? out.replace(
            /(<div class="action-menu-list">[\s\S]*?)(<div class="action-menu-danger">|<\/div><\/details>)/,
            (_, head, tail) => head + flagButton(appointment, false) + tail
          )
        : out.replace(
            // 沒有選單時按鈕平鋪：紅色的刪除仍排最後。
            /(<div class="appointment-controls">[\s\S]*?)(<button class="[^"]*danger-text|<\/div><\/td>)/,
            (_, head, tail) => head + flagButton(appointment, true) + tail
          );
    });
}

/** 建立預約表單的「諮詢師（可以不選）」；沒有任何啟用中的諮詢師就整欄不出現。 */
export function bookingFieldHtml(roster) {
  const active = roster.filter((item) => item.active);
  return active.length === 0
    ? ''
    : `<label id="booking-consultant-field">諮詢師（可以不選）<select id="booking-consultant">${option('', UNASSIGNED, true)}${active.map((item) => option(item.consultantId, item.displayName, false)).join('')}</select></label>`;
}

/** 主管的名單維護：新增、改名、停用／恢復。 */
export function rosterPanelHtml(roster) {
  if (roster === undefined)
    return '<h3>諮詢師名單</h3><p class="section-description">名單暫時讀不到，請稍後再試。</p>';
  const rows = roster
    .map(
      (item) =>
        `<li class="consultant-row"><div data-client-form data-consultant-rename="${escapeHtml(item.consultantId)}"><label><span class="visually-hidden">諮詢師姓名</span><input name="displayName" maxlength="20" value="${escapeHtml(item.displayName)}" autocomplete="off" required></label><button class="button button-secondary" type="submit">改名</button></div><span class="status-chip ${item.active ? 'is-available' : 'is-reserved'}">${item.active ? '使用中' : '已停用'}</span><button class="button button-tertiary" type="button" data-consultant-toggle="${escapeHtml(item.consultantId)}" data-active="${item.active}">${item.active ? '停用' : '恢復使用'}</button></li>`
    )
    .join('');
  return `<h3>諮詢師名單</h3><p class="section-description">櫃台在預約上選的諮詢師由這份名單決定；客人看不到。${DEACTIVATE_NOTE}</p><div data-client-form data-consultant-add class="consultant-add"><label>新增諮詢師<input name="displayName" maxlength="20" autocomplete="off" required></label><button class="button button-primary" type="submit">新增</button></div><ul class="consultant-list">${rows === '' ? '<li class="consultant-row is-muted">還沒有諮詢師。</li>' : rows}</ul>`;
}

/** 這筆預約的客人姓名；沒有留姓名時用中性說法。 */
const patientName = (state, appointmentId) => {
  const patientId = state.appointments.find(
    (item) => item.id === appointmentId
  )?.patientId;
  return (
    state.patients?.find((item) => item.id === patientId)?.name ?? '這位客人'
  );
};

const sameName = (roster, name, exceptId) =>
  roster.some(
    (item) =>
      item.consultantId !== exceptId && item.displayName.trim() === name.trim()
  );

/** 建立預約時選的諮詢師；沒選或沒有這個欄位就是 undefined。 */
export function picked(doc = document) {
  return doc.getElementById('booking-consultant')?.value || undefined;
}

// ---- 畫面同步（只動 DOM；背景重讀時內容沒變就不重畫，免得清掉正在輸入的字）----

function syncBookingField(state, roster) {
  let field = document.getElementById('booking-consultant-field');
  // 名單這次讀不到：留著原本的欄位，已經選好的人才不會默默消失。
  if (roster === undefined && field !== null && mayAssign(state)) return;
  const html = mayAssign(state) ? bookingFieldHtml(roster ?? []) : '';
  if (html === '') return field?.remove();
  if (field?.dataset.html === html) return;
  const anchor = document.getElementById('booking-slot-group');
  if (anchor === null) return;
  const before = field?.querySelector('select').value;
  field?.remove();
  anchor.insertAdjacentHTML('beforebegin', assertRenderable(html));
  field = anchor.previousElementSibling;
  field.dataset.html = html;
  const select = field.querySelector('select');
  if (before && [...select.options].some(({ value }) => value === before))
    select.value = before;
}

function syncRosterPanel(state, roster) {
  let panel = document.getElementById('consultant-roster');
  const host = document.getElementById('accounts-section');
  if (!mayManage(state) || host === null) return panel?.remove();
  if (panel === null) {
    panel = document.createElement('div');
    panel.id = 'consultant-roster';
    panel.className = 'control-card consultant-roster';
    host.querySelector('.section-heading')?.after(panel);
  }
  const html = rosterPanelHtml(roster);
  if (panel.dataset.html === html) return;
  // 主管正在打字時先不重畫，下一次重讀再補上。
  const typing = document.activeElement;
  if (
    panel.contains(typing) &&
    typing.tagName === 'INPUT' &&
    typing.value !== typing.defaultValue
  )
    return;
  panel.innerHTML = assertRenderable(html);
  panel.dataset.html = html;
  // 動態標記不能直接寫 <form>：先放佔位，再用 DOM 換成真的表單（同 form-placeholders.js）。
  for (const placeholder of panel.querySelectorAll('[data-client-form]')) {
    const form = document.createElement('form');
    for (const { name, value } of placeholder.attributes)
      if (name !== 'data-client-form') form.setAttribute(name, value);
    form.append(...placeholder.childNodes);
    placeholder.replaceWith(form);
  }
}

/**
 * 同步建立預約表單的欄位與帳號頁的名單。工作臺一次只畫目前的面板，所以建立預約
 * 與帳號面板畫的時候也要呼叫它，不能只靠畫清單時順便做。
 */
export function sync(state) {
  if (typeof document === 'undefined') return;
  syncBookingField(state, rosterOf(state));
  syncRosterPanel(state, rosterOf(state));
}

/** 供 admin-bootstrap 在每次畫清單時呼叫：同步表單與名單，並回傳加好欄位的表格。 */
export function list(html, state) {
  sync(state);
  return decorateList(html, state);
}

// ---- 動作 ----

function loadStyles() {
  if (document.querySelector('link[data-consultant-style]') !== null) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = '../consultant-ui.css';
  link.dataset.consultantStyle = '';
  document.head.append(link);
}

/** ctx 是 admin-bootstrap 的 pickerContext：state 是 getter，永遠讀到最新。 */
export function mount(ctx) {
  loadStyles();
  // confirm 沿用工作臺那一個：載不到或太久會說明，不會按了沒反應。
  const {
    confirm,
    confirmWithReason,
    confirmWithText,
    elements,
    message,
    post,
    runUiAction
  } = ctx;

  // 改選就儲存：存檔中停用並顯示進度；失敗還原原值並說明。
  const save = async (select) => {
    const id = select.dataset.consultantSelect;
    const wanted = select.value === '' ? null : select.value;
    const who = patientName(ctx.state, id);
    const chosen = select.selectedOptions[0].textContent;
    const status = select.nextElementSibling;
    select.disabled = true;
    status.textContent = '儲存中…';
    const saved = await runUiAction({
      pendingMessage: '正在儲存諮詢師，請稍候。',
      action: () =>
        post(`/bookings/${id}/consultant`, { consultantId: wanted }),
      onSuccess: () => {
        message(
          wanted === null
            ? `${who}已改為還沒指派諮詢師。`
            : `${who}的諮詢師已改為${chosen}。`,
          'success'
        );
        if (document.activeElement === document.body)
          document
            .querySelector(`[data-consultant-select="${CSS.escape(id)}"]`)
            ?.focus({ preventScroll: true });
      },
      failureMessage: (error) => `未儲存諮詢師：${error.message}`
    });
    // 成功時整張表已重畫，這顆選單多半已不在文件裡；失敗則留在原處，還原原值。
    if (saved) select.dataset.current = select.value;
    else select.value = select.dataset.current;
    select.disabled = false;
    status.textContent = '';
    if (!saved && document.activeElement === document.body)
      select.focus({ preventScroll: true });
  };
  // 鍵盤在收合的選單上每按一次方向鍵就會換一個值：先不存，按 Enter 或離開才存。
  let keyed;
  const consultantSelect = (event) =>
    event.target.closest('[data-consultant-select]');
  // 存檔中的選單是停用的，不重複送。
  const saveChanged = (select) => {
    keyed = undefined;
    if (!select.disabled && select.value !== select.dataset.current)
      void save(select);
  };
  elements.appointments.addEventListener('keydown', (event) => {
    const select = consultantSelect(event);
    if (select === null) return;
    const changed = select.value !== select.dataset.current;
    if (changed && event.key === 'Enter') {
      event.preventDefault();
      saveChanged(select);
    } else if (changed && event.key === 'Escape') {
      keyed = undefined;
      select.value = select.dataset.current;
      select.nextElementSibling.textContent = '';
    } else if (
      !event.altKey &&
      (/^(Arrow|Home|End|Page)/.test(event.key) ||
        (event.key.length === 1 && event.key !== ' '))
    )
      keyed = select;
  });
  // 之後用滑鼠或手指選的，選好就存。
  elements.appointments.addEventListener('pointerdown', () => {
    keyed = undefined;
  });
  elements.appointments.addEventListener('focusout', (event) => {
    const select = consultantSelect(event);
    if (select !== null) saveChanged(select);
  });
  elements.appointments.addEventListener('change', (event) => {
    const select = consultantSelect(event);
    if (select === null) return;
    if (keyed === select)
      select.nextElementSibling.textContent = '按 Enter 儲存';
    else void save(select);
  });

  // 主管的注意標記：先用確認框說明，再送出。
  elements.appointments.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-patient-flag]');
    if (button === null) return;
    const flagged = button.dataset.patientFlag === 'set';
    const who = patientName(ctx.state, button.dataset.appointmentId);
    const reason = flagged
      ? await confirmWithText(
          `要在${who}的預約加上注意標記嗎？${FLAG_CONFIRM}`,
          {
            label: '寫一句原因（40 字以內，不要寫病情、診斷、用藥）',
            missing: '請寫一句原因。',
            maxLength: 40,
            confirmLabel: '加上注意標記',
            cancelLabel: '返回'
          }
        )
      : undefined;
    const confirmed = flagged
      ? reason !== undefined
      : await confirm(
          `要解除${who}的注意標記嗎？解除後，櫃台不會再看到這個提醒。`,
          { confirmLabel: '解除注意標記', cancelLabel: '返回' }
        );
    if (!confirmed) return;
    await runUiAction({
      control: button,
      pendingLabel: '處理中…',
      action: () =>
        post(`/bookings/${button.dataset.appointmentId}/patient-flag`, {
          flagged,
          ...(flagged ? { reason } : {})
        }),
      onSuccess: () =>
        message(
          flagged
            ? `已在${who}加上注意標記，櫃台會看到提醒。`
            : `已解除${who}的注意標記。`,
          'success'
        ),
      failureMessage: (error) => `未更新注意標記：${error.message}`
    });
  });

  // 名單維護（主管）。同名只提醒，由主管決定要不要仍然新增。
  document.addEventListener('submit', async (event) => {
    const add = event.target.closest('[data-consultant-add]');
    const rename = event.target.closest('[data-consultant-rename]');
    const form = add ?? rename;
    if (form === null) return;
    event.preventDefault();
    const displayName = new FormData(form).get('displayName').trim();
    const id = rename?.dataset.consultantRename;
    if (displayName === '') return;
    if (
      sameName(rosterOf(ctx.state) ?? [], displayName, id) &&
      !(await confirm(
        `${DUPLICATE_NAME}。仍要${add ? '新增' : '改成這個名字'}嗎？`,
        {
          confirmLabel: add ? '仍要新增' : '仍要改名',
          cancelLabel: '返回'
        }
      ))
    ) {
      // 沒有改成：名字退回原本的，免得看起來像已存檔。
      rename?.reset();
      return;
    }
    await runUiAction({
      control: event.submitter,
      pendingLabel: '儲存中…',
      action: () =>
        post(id === undefined ? '/consultants' : `/consultants/${id}`, {
          displayName
        }),
      onSuccess: () => {
        if (add) form.reset();
        // 按 Enter 送出時焦點還在輸入欄，畫面會一直等著不更新名單。
        if (form.contains(document.activeElement))
          document.activeElement.blur();
        message(add ? '已新增諮詢師。' : '已更新諮詢師姓名。', 'success');
      },
      failureMessage: (error) => `未儲存諮詢師名單：${error.message}`
    });
  });

  // 停用前：這位手上要追的客人（CONTACT-TASKS-2026-12-17）。讀不到就當作沒有，照舊確認。
  const KEEP = '_keep';
  const ownedContacts = async (consultantId) => {
    if (!mayManage(ctx.state)) return [];
    try {
      const { rows } = await readContacts(ctx.request);
      return rows.filter(
        (row) => row.consultant?.consultantId === consultantId
      );
    } catch {
      return [];
    }
  };
  // 逐筆轉交；一筆失敗不影響其他筆。
  const handOver = async (rows, to) => {
    let moved = 0;
    for (const row of rows)
      try {
        await reassignContact(ctx.request, row, to);
        moved += 1;
      } catch {
        // 版本被別人改過、或這一筆已經結束：留在原處，由總數回報。
      }
    globalThis.dispatchEvent(new Event('contacts:changed'));
    return { moved, failed: rows.length - moved };
  };

  document.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-consultant-toggle]');
    if (button === null) return;
    const deactivate = button.dataset.active === 'true';
    const id = button.dataset.consultantToggle;
    const who =
      rosterOf(ctx.state)?.find((item) => item.consultantId === id)
        ?.displayName ?? '這位諮詢師';
    let handed;
    if (deactivate) {
      const owned = await ownedContacts(id);
      const others = (rosterOf(ctx.state) ?? []).filter(
        (item) => item.active && item.consultantId !== id
      );
      if (owned.length === 0 || others.length === 0) {
        if (
          !(await confirm(`要停用${who}嗎？${DEACTIVATE_NOTE}`, {
            danger: true,
            confirmLabel: '停用',
            cancelLabel: '返回'
          }))
        )
          return;
      } else {
        const names = owned
          .slice(0, 8)
          .map((row) => row.patient?.name ?? '這位客人')
          .join('、');
        const choice = await confirmWithReason(
          `${who}手上有 ${owned.length} 位要追的客人：${names}${owned.length > 8 ? '…' : ''}。停用後可以一次轉給另一位。${DEACTIVATE_NOTE}`,
          {
            reasons: [
              ...others.map((item) => ({
                id: item.consultantId,
                label: item.displayName
              })),
              { id: KEEP, label: '先不轉，留在原處' }
            ],
            label: '轉給誰',
            placeholder: '請選擇',
            confirmLabel: '停用',
            cancelLabel: '返回'
          }
        );
        if (choice === undefined) return;
        if (choice.reasonCode !== KEEP)
          handed = {
            ...(await handOver(owned, choice.reasonCode)),
            to: others.find((item) => item.consultantId === choice.reasonCode)
              .displayName
          };
      }
    }
    await runUiAction({
      control: button,
      pendingLabel: '處理中…',
      action: () => post(`/consultants/${id}`, { active: !deactivate }),
      onSuccess: () =>
        message(
          deactivate
            ? `已停用${who}。${handed === undefined ? '' : `轉給${handed.to}：成功 ${handed.moved} 位${handed.failed === 0 ? '' : `，沒轉成 ${handed.failed} 位，還留在${who}名下`}。`}`
            : `已恢復${who}，可以再被選。`,
          handed?.failed > 0 ? 'error' : 'success'
        ),
      failureMessage: (error) => `未更新諮詢師：${error.message}`
    });
  });
}
