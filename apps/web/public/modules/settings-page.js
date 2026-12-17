import { PERMISSIONS, WEEKDAY_LABELS } from './constants.js';
import {
  renderAccounts,
  renderAudit,
  renderDelegations,
  renderOutbox,
  renderReleases,
  renderSchedule
} from './settings-view.js';
import { taipeiTodayDate } from './taipei-time.js';
import { assertRenderable } from './trusted-html.js';
import { formatFullDate } from './ui-format.js';

// 營業時間、員工權限、公告與稽核頁的事件與重畫；admin-bootstrap 在打開這幾頁時才載入。
// ctx 同 slot-pickers：state 是 getter，永遠讀到最新；confirm 是確認框。

/**
 * 設定頁專用樣式，載入完成才畫畫面（同 slot-calendar 的做法）。失敗不快取：
 * 連線恢復後按「重試」要能重抓。
 */
let styles;
export function loadSettingsStyles(documentRef = globalThis.document) {
  styles ??= requestStyles(documentRef).catch((error) => {
    styles = undefined;
    throw error;
  });
  return styles;
}

function requestStyles(documentRef) {
  const stylesheet = documentRef.createElement('link');
  stylesheet.rel = 'stylesheet';
  stylesheet.href = '../workbench-settings.css';
  return new Promise((resolve, reject) => {
    stylesheet.addEventListener('load', resolve, { once: true });
    stylesheet.addEventListener(
      'error',
      () => {
        stylesheet.remove();
        reject(new Error('設定頁的樣式目前無法載入'));
      },
      { once: true }
    );
    documentRef.head.append(stylesheet);
  });
}

function renderBlockedTimesForm({ elements, state }) {
  const blocked = state.scheduleDraft.blockedTimes ?? {
    initial: [],
    follow_up: []
  };
  if (document.activeElement !== elements['blocked-initial'])
    elements['blocked-initial'].value = (blocked.initial ?? []).join('、');
  if (document.activeElement !== elements['blocked-follow-up'])
    elements['blocked-follow-up'].value = (blocked.follow_up ?? []).join('、');
}

/** 主管登入時把設定頁的資料畫上去；其他帳號不動。 */
export function renderSettingsPages(ctx) {
  const { elements, state } = ctx;
  if (!ctx.isAdminSession()) return;
  const a = state.workspace.announcement;
  elements['announcement-status'].value = a.status;
  elements['announcement-title'].value = a.title;
  elements['announcement-body'].value = a.body;
  const m = state.workspace.maintenance;
  elements['maintenance-enabled'].checked = m.enabled;
  elements['maintenance-title'].value = m.title;
  elements['maintenance-body'].value = m.body;
  elements['maintenance-starts-at'].value = m.startsAt ?? '';
  elements['maintenance-resume-at'].value = m.resumeAt ?? '';
  elements['release-list'].innerHTML = assertRenderable(
    renderReleases(state.workspace)
  );
  ctx.countSummary(
    'release-list-summary',
    'release-list',
    '.release-row',
    '筆發布紀錄'
  );
  elements['published-schedule'].innerHTML = assertRenderable(
    renderSchedule(state.schedule, false)
  );
  elements['draft-schedule'].innerHTML = assertRenderable(
    renderSchedule(state.scheduleDraft, true)
  );
  renderBlockedTimesForm(ctx);
  // 另一位主管發布了新版：草稿已改為新版，晶片顯示 transport 給的提示句，
  // 並用既有的琥珀提示色（N-3），不新增色碼。
  elements['schedule-draft-status'].textContent =
    state.scheduleMeta.draftConflict ??
    (state.scheduleMeta.draftDirty ? '有未發布變更' : '草稿與發布版本一致');
  elements['schedule-draft-status'].className =
    `status-chip ${state.scheduleMeta.draftConflict ? 'status-cancellation_requested' : state.scheduleMeta.draftDirty ? 'is-reserved' : 'is-available'}`;
  elements['publish-schedule'].disabled = !state.scheduleMeta.draftDirty;
  elements['discard-schedule'].disabled = !state.scheduleMeta.draftDirty;
  elements['account-list'].innerHTML = assertRenderable(
    renderAccounts(state.workspace)
  );
  ctx.countSummary(
    'account-summary',
    'account-list',
    '[data-account-row]',
    '個帳號'
  );
  elements['delegation-list'].innerHTML = assertRenderable(
    renderDelegations(state.workspace)
  );
  ctx.countSummary(
    'delegation-summary',
    'delegation-list',
    '[data-authorization-row]',
    '組授權碼'
  );
  elements['audit-events'].innerHTML = assertRenderable(
    renderAudit(state, elements['audit-filter'].value)
  );
  elements['outbox-jobs'].innerHTML = assertRenderable(renderOutbox(state));
}

export function bindSettingsPages(ctx) {
  const { elements, post, runUiAction, message } = ctx;
  const confirmDialog = ctx.confirm;
  async function updateDraft(
    mutator,
    text,
    anchorId,
    control,
    failurePrefix = '未套用'
  ) {
    const draft = structuredClone(ctx.state.scheduleDraft);
    mutator(draft);
    return runUiAction({
      control,
      pendingLabel: '儲存中…',
      anchorId,
      // 一併送畫面草稿所根據的已發布版本：背景重讀看到的新版本可能還沒套用到
      // 畫面（N-d）。有未發布變更時沿用草稿原本的根據，否則就是畫面上的已發布版本。
      action: () =>
        post('/schedule/draft', {
          draft,
          baseVersion: ctx.state.scheduleMeta.draftDirty
            ? ctx.state.scheduleMeta.draftBaseVersion
            : ctx.state.scheduleMeta.publishedVersion
        }),
      onSuccess: () => message(text, 'success', anchorId),
      failureMessage: (error) => `${failurePrefix}：${error.message}`
    });
  }

  function parseTimeList(value) {
    return value
      .split(/[、,，\s]+/)
      .map((item) => item.trim())
      .filter((item) => item !== '');
  }

  elements['weekly-form'].addEventListener('submit', async (event) => {
    event.preventDefault();
    const weekdays = [
      ...document.querySelectorAll('.weekday-picker input:checked')
    ].map((item) => Number(item.value));
    if (weekdays.length === 0)
      return message(
        '未加入草稿：至少選擇一個星期。',
        'error',
        'weekly-form-status'
      );
    await updateDraft(
      (draft) => {
        for (const weekday of weekdays) {
          let entry = draft.weeklyAvailability.find(
            (item) => item.weekday === weekday
          );
          if (entry === undefined) {
            entry = { weekday, intervals: [] };
            draft.weeklyAvailability.push(entry);
          }
          entry.intervals.push({
            startLocalTime: elements['weekly-start'].value,
            endLocalTime: elements['weekly-end'].value
          });
          entry.intervals.sort((a, b) =>
            a.startLocalTime.localeCompare(b.startLocalTime)
          );
        }
        draft.weeklyAvailability.sort((a, b) => a.weekday - b.weekday);
      },
      `已為 ${weekdays.length} 個星期加入營業時間草稿。`,
      'weekly-form-status',
      event.submitter,
      '未加入草稿'
    );
  });

  // 休診是整天，沒有開始與結束可填。
  const syncExceptionHours = () => {
    elements['exception-hours'].hidden =
      elements['exception-kind'].value !== 'extra_open';
  };
  elements['exception-kind'].addEventListener('change', syncExceptionHours);
  syncExceptionHours();

  elements['date-exception-form'].addEventListener('submit', async (event) => {
    event.preventDefault();
    await updateDraft(
      (draft) => {
        const kind = elements['exception-kind'].value;
        const entry = {
          date: elements['exception-date'].value,
          kind,
          intervals:
            kind === 'extra_open'
              ? [
                  {
                    startLocalTime: elements['exception-start'].value,
                    endLocalTime: elements['exception-end'].value
                  }
                ]
              : []
        };
        draft.dateExceptions = [
          ...draft.dateExceptions.filter((item) => item.date !== entry.date),
          entry
        ].sort((a, b) => a.date.localeCompare(b.date));
      },
      '日期例外已加入營業時間草稿。',
      'date-exception-form-status',
      event.submitter,
      '未加入草稿'
    );
  });

  const sameClosure = (a, b) =>
    a.date === b.date &&
    a.startLocalTime === b.startLocalTime &&
    a.endLocalTime === b.endLocalTime;

  elements['closure-form'].addEventListener('submit', async (event) => {
    event.preventDefault();
    const entry = {
      date: elements['closure-date'].value,
      startLocalTime: elements['closure-start'].value,
      endLocalTime: elements['closure-end'].value,
      reason: elements['closure-reason'].value
    };
    if (entry.startLocalTime >= entry.endLocalTime)
      return message(
        '未加入草稿：結束時間要晚於開始時間。',
        'error',
        'closure-form-status'
      );
    await updateDraft(
      (draft) => {
        // 同一天同起訖的舊筆以新的取代；已過去的順手清掉，才不會撞到 366 筆上限。
        const today = taipeiTodayDate();
        draft.closures = [
          ...(draft.closures ?? []).filter(
            (item) => item.date >= today && !sameClosure(item, entry)
          ),
          entry
        ].sort(
          (a, b) =>
            a.date.localeCompare(b.date) ||
            a.startLocalTime.localeCompare(b.startLocalTime)
        );
      },
      '已加入草稿，發布後才生效。',
      'closure-form-status',
      event.submitter,
      '未加入草稿'
    );
  });

  elements['blocked-times-form'].addEventListener('submit', async (event) => {
    event.preventDefault();
    await updateDraft(
      (draft) => {
        draft.blockedTimes = {
          initial: parseTimeList(elements['blocked-initial'].value),
          follow_up: parseTimeList(elements['blocked-follow-up'].value)
        };
      },
      '固定不開放時間已加入營業時間草稿。',
      'blocked-times-form-status',
      event.submitter,
      '未套用'
    );
  });

  elements['draft-schedule'].addEventListener('click', async (event) => {
    const weekly = event.target.closest('[data-remove-weekly]');
    const exception = event.target.closest('[data-remove-exception]');
    const closure = event.target.closest('[data-remove-closure]');
    if (weekly === null && exception === null && closure === null) return;
    const closed =
      closure === null
        ? undefined
        : ctx.state.scheduleDraft.closures[
            Number(closure.dataset.removeClosure)
          ];
    // 確認句寫出要刪的是哪一天（P3），不是籠統的「此設定」；日期自己一行，不會斷在詞中間。
    const [what, when] =
      closure !== null
        ? [
            '這段不開放時間',
            `${formatFullDate(`${closed.date}T00:00:00+08:00`)} ${closed.startLocalTime}–${closed.endLocalTime}`
          ]
        : weekly === null
          ? [
              '這天的日期例外',
              formatFullDate(
                `${exception.dataset.removeException}T00:00:00+08:00`
              )
            ]
          : [
              '這個每週時段',
              `${WEEKDAY_LABELS[Number(weekly.dataset.removeWeekly.split(':')[0])]} ${weekly.closest('tr').querySelector('.code').textContent}`
            ];
    if (
      !(await confirmDialog(`確定刪除${what}？\n${when}\n發布後才生效。`, {
        danger: true,
        confirmLabel: '刪除'
      }))
    )
      return;
    await updateDraft(
      (draft) => {
        if (weekly !== null) {
          const [weekdayText, indexText] =
            weekly.dataset.removeWeekly.split(':');
          const entry = draft.weeklyAvailability.find(
            (item) => item.weekday === Number(weekdayText)
          );
          entry.intervals.splice(Number(indexText), 1);
          draft.weeklyAvailability = draft.weeklyAvailability.filter(
            (item) => item.intervals.length > 0
          );
        } else if (closure !== null)
          // 用內容比對：確認框開著時背景可能換了草稿，舊的索引會刪到別筆。
          draft.closures = (draft.closures ?? []).filter(
            (item) => !sameClosure(item, closed)
          );
        else
          draft.dateExceptions = draft.dateExceptions.filter(
            (item) => item.date !== exception.dataset.removeException
          );
      },
      '營業時間草稿項目已刪除。',
      'schedule-toolbar-status',
      weekly ?? exception ?? closure,
      '未刪除'
    );
  });

  elements['publish-schedule'].addEventListener('click', async () => {
    if (
      !(await confirmDialog(
        '發布後將重新產生患者可預約時段。系統會阻擋影響既有預約的變更，是否繼續？',
        { confirmLabel: '發布營業時間' }
      ))
    )
      return;
    await runUiAction({
      control: elements['publish-schedule'],
      pendingLabel: '發布中…',
      pendingMessage: '正在發布營業時間，請稍候。',
      anchorId: 'schedule-toolbar-status',
      // 送出畫面所根據的版本；若另一分頁已發布，store 會擋下而不靜默覆蓋。
      action: () =>
        post('/schedule/publish', {
          expectedVersion: ctx.state.scheduleMeta.publishedVersion,
          schedule: ctx.state.scheduleDraft
        }),
      onSuccess: () =>
        message(
          '營業時間已發布，患者端可預約時段已同步更新。',
          'success',
          'schedule-toolbar-status'
        ),
      failureMessage: (error) => `未發布：${error.message}`
    });
  });

  elements['discard-schedule'].addEventListener('click', async () => {
    if (
      !(await confirmDialog('確定捨棄所有未發布的營業時間變更？', {
        danger: true,
        confirmLabel: '捨棄草稿'
      }))
    )
      return;
    await runUiAction({
      control: elements['discard-schedule'],
      pendingLabel: '捨棄中…',
      anchorId: 'schedule-toolbar-status',
      action: () => post('/schedule/discard'),
      onSuccess: () =>
        message(
          '未發布營業時間變更已捨棄。',
          'success',
          'schedule-toolbar-status'
        ),
      failureMessage: (error) => `未能捨棄：${error.message}`
    });
  });

  elements['account-form'].addEventListener('submit', async (event) => {
    event.preventDefault();
    const label = elements['account-label'].value;
    await runUiAction({
      control: event.submitter,
      pendingLabel: '建立中…',
      anchorId: 'account-form-status',
      action: () =>
        post('/workspace/accounts', {
          label,
          role: elements['account-role'].value
        }),
      onSuccess: () => {
        // 成功即清空輸入，避免殘留的標籤被再按一次送出。
        elements['account-form'].reset();
        message(
          `帳號「${label.trim()}」已建立。`,
          'success',
          'account-form-status'
        );
      },
      failureMessage: (error) => `未建立帳號：${error.message}`
    });
  });

  elements['account-list'].addEventListener('click', async (event) => {
    const button = event.target.closest('[data-account-toggle]');
    if (button === null) return;
    if (
      !(await confirmDialog('確定變更此帳號的啟用狀態？', {
        confirmLabel: '變更狀態'
      }))
    )
      return;
    await runUiAction({
      control: button,
      pendingLabel: '更新中…',
      action: () =>
        post(`/workspace/accounts/${button.dataset.accountToggle}/toggle`),
      onSuccess: () => message('帳號狀態已更新。', 'success')
    });
  });

  elements['delegation-form'].addEventListener('submit', async (event) => {
    event.preventDefault();
    const label = elements['delegation-label'].value;
    await runUiAction({
      control: event.submitter,
      pendingLabel: '新增中…',
      anchorId: 'delegation-form-status',
      action: () =>
        post('/workspace/delegations', {
          permission: PERMISSIONS.DELETE_APPOINTMENT,
          label,
          secret: elements['delegation-secret'].value
        }),
      onSuccess: () => {
        // 一定要清空：授權碼留在輸入框裡，下一個走過來的人就看得到（即使是
        // password 欄位，複製貼上與開發者工具都拿得到）。
        elements['delegation-form'].reset();
        message(
          `授權碼「${label.trim()}」已新增並啟用。`,
          'success',
          'delegation-form-status'
        );
      },
      failureMessage: (error) => `未新增授權碼：${error.message}`
    });
  });

  elements['delegation-list'].addEventListener('click', async (event) => {
    const delegationToggle = event.target.closest('[data-delegation-toggle]');
    if (delegationToggle !== null) {
      const permission = delegationToggle.dataset.delegationToggle;
      if (
        !(await confirmDialog(
          '確定變更這項委派的開關？關閉後櫃台將無法刪除預約，已設定的授權碼會保留。',
          { confirmLabel: '變更委派' }
        ))
      )
        return;
      await runUiAction({
        control: delegationToggle,
        pendingLabel: '更新中…',
        action: () => post(`/workspace/delegations/${permission}/toggle`),
        onSuccess: () => message('委派設定已更新。', 'success')
      });
      return;
    }

    const authorizationToggle = event.target.closest(
      '[data-authorization-toggle]'
    );
    if (authorizationToggle === null) return;
    if (
      !(await confirmDialog(
        '確定變更這組授權碼的啟用狀態？停用後，使用這組授權碼的人會立即無法刪除預約。',
        { confirmLabel: '變更狀態' }
      ))
    )
      return;
    await runUiAction({
      control: authorizationToggle,
      pendingLabel: '更新中…',
      action: () =>
        post(
          `/workspace/delegations/${authorizationToggle.dataset.delegation}/authorizations/${authorizationToggle.dataset.authorizationToggle}/toggle`
        ),
      onSuccess: () => message('授權碼狀態已更新。', 'success')
    });
  });

  elements['announcement-form'].addEventListener('submit', async (event) => {
    event.preventDefault();
    await runUiAction({
      control: event.submitter,
      pendingLabel: '儲存中…',
      anchorId: 'announcement-form-status',
      action: () =>
        post('/workspace/announcement', {
          status: elements['announcement-status'].value,
          title: elements['announcement-title'].value,
          body: elements['announcement-body'].value
        }),
      onSuccess: () =>
        message('患者公告已儲存。', 'success', 'announcement-form-status'),
      failureMessage: (error) => `未儲存：${error.message}`
    });
  });

  elements['maintenance-form'].addEventListener('submit', async (event) => {
    event.preventDefault();
    if (
      elements['maintenance-enabled'].checked &&
      !(await confirmDialog(
        '啟用後，生效時間內患者端將無法建立預約。確定套用？',
        { danger: true, confirmLabel: '套用維護模式' }
      ))
    )
      return;
    await runUiAction({
      control: event.submitter,
      pendingLabel: '套用中…',
      anchorId: 'maintenance-form-status',
      action: () =>
        post('/workspace/maintenance', {
          enabled: elements['maintenance-enabled'].checked,
          title: elements['maintenance-title'].value,
          body: elements['maintenance-body'].value,
          startsAt: elements['maintenance-starts-at'].value,
          resumeAt: elements['maintenance-resume-at'].value
        }),
      onSuccess: () =>
        message(
          ctx.state.maintenanceActive
            ? '患者端維護模式目前生效中。'
            : '維護排程已儲存，目前尚未生效或已自動恢復。',
          'success',
          'maintenance-form-status'
        ),
      failureMessage: (error) => `未套用：${error.message}`
    });
  });

  elements['release-form'].addEventListener('submit', async (event) => {
    event.preventDefault();
    await runUiAction({
      control: event.submitter,
      pendingLabel: '新增中…',
      anchorId: 'release-form-status',
      action: () =>
        post('/workspace/releases', {
          version: elements['release-version'].value,
          summary: elements['release-summary'].value
        }),
      onSuccess: () =>
        message(
          '發布紀錄已新增；未觸發真實部署。',
          'success',
          'release-form-status'
        ),
      failureMessage: (error) => `未新增：${error.message}`
    });
  });

  elements['audit-filter'].addEventListener('change', () => {
    elements['audit-events'].innerHTML = assertRenderable(
      renderAudit(ctx.state, elements['audit-filter'].value)
    );
  });

  // 日曆投影的合成示範：模擬一次同步（可設為失敗以產生死信）。
  elements['outbox-simulate'].addEventListener('click', async () => {
    const fail = elements['outbox-fail-next'].checked;
    await runUiAction({
      control: elements['outbox-simulate'],
      pendingLabel: '模擬中…',
      anchorId: 'outbox-form-status',
      action: () => post('/outbox/simulate', { fail }),
      onSuccess: () => {
        elements['outbox-fail-next'].checked = false;
        message(
          fail
            ? '已模擬同步失敗，工作進入死信，可在下方重新排入。'
            : '已模擬同步成功。',
          'success',
          'outbox-form-status'
        );
      },
      failureMessage: (error) => `未能模擬同步：${error.message}`
    });
  });

  // 死信補回入口：對映 apps/worker 的 requeue，只作用於死信。
  elements['outbox-jobs'].addEventListener('click', async (event) => {
    const button = event.target.closest('[data-outbox-requeue]');
    if (button === null) return;
    await runUiAction({
      control: button,
      pendingLabel: '排入中…',
      anchorId: 'outbox-form-status',
      action: () =>
        post('/outbox/requeue', { jobId: button.dataset.outboxRequeue }),
      onSuccess: () =>
        message(
          '死信已重新排入，狀態回到待同步。',
          'success',
          'outbox-form-status'
        ),
      failureMessage: (error) => `未能重新排入：${error.message}`
    });
  });
}
