// 線上（伺服器）模式專用：預約的諮詢師、諮詢師名單、病人注意標記
// （DEMO-FOLLOWUP-2026-12-15、DEMO-REQUESTS-2026-12-14）。
// 本機合成模式沒有這些後端，所以這支只在線上模式動態載入，不進 index.html 的初始預算。
// 諮詢師不是個案管理師：不共用個管的欄位、資料、文字或權限。
//
// 清單的列由 admin-view.js 畫；這裡只提供「諮詢師」那一格的內容（consultantCell，純字串，
// 可在沒有瀏覽器的測試裡直接驗），以及選單與解除注意標記的事件。

import { appointmentTarget, patientName } from './admin-view.js';
import { auditLabels } from './settings-view.js';
import { PERMISSIONS } from './constants.js';
import { isNotHere } from './contact-view-model.js';
import { readContacts, reassignContact } from './contact-transport.js';
import { styleWhenFree } from './press.js';
import { escapeHtml, phrase } from './ui-format.js';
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

/** 諮詢師那一格的內容：還能指派的是下拉選單，其餘只顯示名字。 */
// 名字旁邊寫明這是什麼；電腦版清單上面有欄名，那裡不重複（workbench-daily.css）。
const LABEL = '<span class="consultant-label">諮詢師</span>';
export function consultantCell(state, appointment) {
  const roster = rosterOf(state);
  const current = appointment.consultant;
  const known = roster?.find(
    (item) => item.consultantId === current?.consultantId
  );
  // 伺服器沒帶名字時，名單裡也讀不到才算「名字讀不到」。
  const name = current?.displayName ?? known?.displayName;
  const shown = current === undefined ? UNASSIGNED : (name ?? NAME_UNREADABLE);
  const cell = (inner) => inner;
  // 後端規則：看診完成前（已約、已到診）都能指派或改派。
  if (
    roster === undefined ||
    !['confirmed', 'arrived'].includes(appointment.status) ||
    !mayAssign(state)
  )
    return cell(
      `${LABEL}<span class="consultant-name${current === undefined ? ' is-muted' : ''}">${escapeHtml(shown)}</span>`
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
    `${LABEL}<select class="consultant-select" aria-label="指派諮詢師" data-consultant-select="${escapeHtml(appointment.id)}" data-current="${escapeHtml(current?.consultantId ?? '')}">${options.join('')}</select><span class="consultant-status" role="status"></span>${known?.active === false ? '<span class="consultant-status">這位已停用</span>' : ''}`
  );
}

/** 建立預約表單的「諮詢師（可以不選）」；沒有任何啟用中的諮詢師就整欄不出現。 */
export function bookingFieldHtml(roster, keep = false) {
  const active = roster.filter((item) => item.active);
  return active.length === 0 && !keep
    ? ''
    : `<label id="booking-consultant-field"><span>諮詢師${phrase('（可以不選）')}</span><select id="booking-consultant">${option('', UNASSIGNED, true)}${active.map((item) => option(item.consultantId, item.displayName, false)).join('')}</select></label>`;
}

/** 主管的名單維護：新增、改名、停用／恢復。 */
export function rosterPanelHtml(roster) {
  if (roster === undefined)
    return '<h3>諮詢師</h3><p class="st-hint" role="status">名單暫時讀不到，請稍後再試。</p>';
  const rows = roster
    .map(
      (item) =>
        `<li class="consultant-row"><div data-client-form data-consultant-rename="${escapeHtml(item.consultantId)}"><label><span class="visually-hidden">諮詢師姓名</span><input name="displayName" maxlength="20" value="${escapeHtml(item.displayName)}" autocomplete="off" required><span class="roster-name" aria-hidden="true">${escapeHtml(item.displayName)}</span></label><button class="button button-secondary" type="submit">改名</button></div><span class="st-mute">${item.active ? '使用中' : '已停用'}</span><button class="button button-${item.active ? 'danger-outline' : 'secondary'}" type="button" data-consultant-toggle="${escapeHtml(item.consultantId)}" data-active="${item.active}">${item.active ? '停用' : '恢復使用'}</button></li>`
    )
    .join('');
  return `<h3>諮詢師</h3><p class="st-hint">櫃台在預約上選的諮詢師由這份名單決定；客人看不到。${DEACTIVATE_NOTE}</p><ul class="consultant-list">${rows === '' ? '<li class="consultant-row is-muted">還沒有諮詢師。</li>' : rows}</ul><div data-client-form data-consultant-add class="consultant-add"><label>新的諮詢師<input name="displayName" maxlength="20" autocomplete="off" required></label><button class="button button-secondary" type="submit">新增</button></div>`;
}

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

// 和 showFieldError 用同一個編號，改選之後由它收掉。
const GONE_ID = 'booking-consultant-error';

function syncBookingField(state, roster) {
  let field = document.getElementById('booking-consultant-field');
  // 名單這次讀不到：留著原本的欄位，已經選好的人才不會默默消失。
  if (roster === undefined && field !== null && mayAssign(state)) return;
  // 選好的人被停用：欄位留著說明，直到櫃台重選或清掉（showFieldError 收掉那一句）。
  const told = document.getElementById(GONE_ID);
  const before = field?.querySelector('select').value;
  const html = mayAssign(state)
    ? bookingFieldHtml(roster ?? [], Boolean(before) || told !== null)
    : '';
  if (html === '') return field?.remove();
  if (field?.dataset.html === html) return;
  const anchor = document.getElementById('booking-notice-channel');
  if (anchor === null) return;
  field?.remove();
  told?.remove();
  anchor.insertAdjacentHTML('beforebegin', assertRenderable(html));
  field = anchor.previousElementSibling;
  field.dataset.html = html;
  const select = field.querySelector('select');
  if (before && [...select.options].some(({ value }) => value === before))
    select.value = before;
  else if (before || told !== null) {
    field.classList.add('has-error');
    field.insertAdjacentHTML(
      'afterend',
      assertRenderable(
        `<span class="field-error" id="${GONE_ID}" role="alert">剛選的諮詢師已停用，請重新選，或留空。</span>`
      )
    );
    select.setAttribute('aria-invalid', 'true');
    select.setAttribute('aria-describedby', GONE_ID);
  }
}

function syncRosterPanel(state, roster) {
  let panel = document.getElementById('consultant-roster');
  const host = document.getElementById('accounts-section');
  if (!mayManage(state) || host === null) return panel?.remove();
  if (panel === null) {
    panel = document.createElement('div');
    panel.id = 'consultant-roster';
    panel.className = 'st-block consultant-roster';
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

/** 供 admin-bootstrap 畫清單時呼叫：同步表單與名單，並回傳畫諮詢師那一格的函式。 */
export function cellFor(state) {
  sync(state);
  return (appointment) => consultantCell(state, appointment);
}

// ---- 動作 ----

function loadStyles() {
  if (document.querySelector('link[data-consultant-style]') !== null) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = '../consultant-ui.css';
  link.dataset.consultantStyle = '';
  styleWhenFree(link);
  document.head.append(link);
}

/** ctx 是 admin-bootstrap 的 pickerContext：state 是 getter，永遠讀到最新。 */
export function mount(ctx) {
  loadStyles();
  // confirm 沿用工作臺那一個：載不到或太久會說明，不會按了沒反應。
  const { confirm, confirmWithReason, elements, message, post, runUiAction } =
    ctx;
  // 今天、找預約的列，與本週頁展開的那一筆，都有諮詢師那一格。
  const lists = [
    elements['today-list'],
    elements.appointments,
    elements['week-view']
  ];

  // 改選就儲存：存檔中停用並顯示進度；失敗還原原值並說明。
  const save = async (select) => {
    const id = select.dataset.consultantSelect;
    const wanted = select.value === '' ? null : select.value;
    const who = patientName(ctx.state, id);
    const about = appointmentTarget(ctx.state, id);
    const chosen = select.selectedOptions[0].textContent;
    const status = select.nextElementSibling;
    select.disabled = true;
    status.textContent = '儲存中…';
    const saved = await runUiAction({
      about,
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
  for (const list of lists)
    list.addEventListener('keydown', (event) => {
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
  for (const list of lists)
    list.addEventListener('pointerdown', () => {
      keyed = undefined;
    });
  for (const list of lists)
    list.addEventListener('focusout', (event) => {
      const select = consultantSelect(event);
      if (select !== null) saveChanged(select);
    });
  for (const list of lists)
    list.addEventListener('change', (event) => {
      const select = consultantSelect(event);
      if (select === null) return;
      if (keyed === select)
        select.nextElementSibling.textContent = '按 Enter 儲存';
      else void save(select);
    });

  // 解除注意標記（主管）：先用確認框說明，再送出。加上注意標記在預約卡片裡寫原因。
  for (const list of lists)
    list.addEventListener('click', async (event) => {
      const button = event.target.closest('[data-patient-flag="clear"]');
      if (button === null) return;
      const who = patientName(ctx.state, button.dataset.appointmentId);
      const confirmed = await confirm(
        `要解除${who}的注意標記嗎？解除後，櫃台不會再看到這個提醒。`,
        { confirmLabel: '解除注意標記', cancelLabel: '返回' }
      );
      if (!confirmed) return;
      await runUiAction({
        control: button,
        about: who,
        pendingLabel: '處理中…',
        action: () =>
          post(`/bookings/${button.dataset.appointmentId}/patient-flag`, {
            flagged: false
          }),
        onSuccess: () => message(`已解除${who}的注意標記。`, 'success'),
        failureMessage: (error) => `未更新注意標記：${error.message}`
      });
    });

  // 沒有在打字時看到的是會換行的那一份（輸入框只有一行，長名字會被切掉）：跟著改。
  /** @param {any} input */
  const showName = (input) => {
    if (input.matches('[data-consultant-rename] input'))
      input.nextElementSibling.textContent = input.value;
  };
  document.addEventListener('input', (event) => showName(event.target));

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
      if (rename) {
        rename.reset();
        showName(rename.querySelector('input'));
      }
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

  // 停用前：這位手上要追的客人（CONTACT-TASKS-2026-12-17）。讀不到、或清單太長沒列完，
  // 照樣可以停用，但要說出來，不能看起來像他手上沒有客人。
  // 未到與過了時間還沒處理的（overdue）轉不了：要先處理那筆預約，另外說明。
  const KEEP = '_keep';
  const LOOK = '停用後請到回診頁「要聯絡的客人」檢查。';
  const ownedContacts = async (consultantId) => {
    if (!mayManage(ctx.state)) return { following: [], unseen: '' };
    try {
      const { rows, truncated } = await readContacts(ctx.request);
      return {
        following: rows.filter(
          (row) => row.consultant?.consultantId === consultantId
        ),
        unseen: truncated ? `要聯絡的客人太多，還有沒列出來的，${LOOK}` : ''
      };
    } catch {
      return { following: [], unseen: `現在讀不到他手上要追的客人，${LOOK}` };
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
    let unseen = '';
    if (deactivate) {
      const seen = await ownedContacts(id);
      const { following } = seen;
      unseen = seen.unseen;
      const owned = following.filter((row) => row.reason !== 'overdue');
      const late = following.length - owned.length;
      const lateWord = following.every(
        (row) => row.reason !== 'overdue' || isNotHere(row)
      )
        ? '未到'
        : '過了時間還沒處理';
      const lateText = `${late === 0 ? '' : `另有 ${late} 位${lateWord}，請先處理那筆預約。`}${unseen}`;
      const others = (rosterOf(ctx.state) ?? []).filter(
        (item) => item.active && item.consultantId !== id
      );
      if (owned.length === 0 || others.length === 0) {
        if (
          !(await confirm(`要停用${who}嗎？${lateText}${DEACTIVATE_NOTE}`, {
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
          `${who}手上有 ${owned.length} 位要追的客人：${names}${owned.length > 8 ? '…' : ''}。停用後可以一次轉給另一位。${lateText}${DEACTIVATE_NOTE}`,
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
            ? `已停用${who}。${handed === undefined ? '' : `轉給${handed.to}：成功 ${handed.moved} 位${handed.failed === 0 ? '' : `，沒轉成 ${handed.failed} 位，還留在${who}名下`}。`}${unseen.replace('停用後', '')}`
            : `已恢復${who}，可以再被選。`,
          handed?.failed > 0 ? 'error' : unseen === '' ? 'success' : 'warning'
        ),
      failureMessage: (error) =>
        `未更新諮詢師：${error.message.replace(/。$/, '')}。${handed?.moved > 0 ? `已經先轉給${handed.to} ${handed.moved} 位${handed.failed === 0 ? '' : `（${handed.failed} 位沒轉成）`}，但還沒停用成功，請再按一次停用。` : ''}`
    });
  });
}
