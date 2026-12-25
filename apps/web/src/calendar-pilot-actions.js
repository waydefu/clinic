// CAL-PILOT 按鈕動作。按鈕本身就是單一進行中的鎖：處理中再按不會重送。用
// aria-disabled 而不是 disabled，焦點才不會在送出時掉到 <body>。處理中按鈕寫出
// 正在做什麼；任何失敗都放開同一顆按鈕，交給 onFailed 把錯誤留在該張卡片內。

/**
 * 這顆按鈕現在不能動作：本身停用、已鎖住，或同一張卡已有決定在處理中。
 * 處理中的卡只用 aria-disabled／aria-busy 標示，按了仍會收到 click，要自己擋。
 */
export function isLocked(button) {
  return (
    button.disabled === true ||
    button.getAttribute('aria-disabled') === 'true' ||
    button.closest('li')?.getAttribute('aria-busy') === 'true'
  );
}

/** 按鈕上寫動作的地方：時間塊是最後一個元素（前面是來源與時間），其他就是按鈕。 */
export const actionText = (button) => button.lastElementChild ?? button;

/**
 * 鎖住按鈕並換成處理中文字；同一張卡的其他決定按鈕一起鎖住，不能在處理中
 * 再送出另一個決定。回傳解鎖函式，已鎖住（或同卡處理中）時回傳 undefined。
 */
export function lockButton(button, pendingLabel) {
  const card = button.closest('li');
  if (
    button.getAttribute('aria-disabled') === 'true' ||
    card?.getAttribute('aria-busy') === 'true'
  )
    return undefined;
  const label = actionText(button);
  const text = label.textContent;
  const others = [...(card?.querySelectorAll('button') ?? [])]
    .filter((other) => other !== button)
    .filter((other) => other.getAttribute('aria-disabled') !== 'true');
  button.setAttribute('aria-disabled', 'true');
  button.setAttribute('data-pending', '');
  label.textContent = pendingLabel;
  for (const other of others) other.setAttribute('aria-disabled', 'true');
  card?.setAttribute('aria-busy', 'true');
  return () => {
    button.removeAttribute('aria-disabled');
    button.removeAttribute('data-pending');
    label.textContent = text;
    for (const other of others) other.removeAttribute('aria-disabled');
    card?.removeAttribute('aria-busy');
  };
}

/**
 * 送出一個不可分割的動作：wording.confirm 存在時先確認，確認後才鎖按鈕並送出。
 * 成功交給 onDone(wording.done, response)，失敗交給 onFailed(error, button)。
 */
async function runAction({
  button,
  wording,
  confirmAction,
  onSend = undefined,
  send,
  onDone,
  onFailed
}) {
  // 同一張卡已有決定在處理中（或這顆已鎖住）：不再確認、不再送出。
  if (isLocked(button)) return;
  if (
    wording.confirm !== undefined &&
    !(await confirmAction(wording.confirm, button))
  )
    return;
  const release = lockButton(button, wording.pending);
  if (release === undefined) return;
  onSend?.();
  let response;
  try {
    response = await send();
  } catch (error) {
    release();
    await onFailed(error, button);
    return;
  }
  try {
    await onDone(wording.done, response);
  } finally {
    release();
  }
}

/**
 * 同一個決定重按時沿用同一個識別碼：斷線、逾時、429 與 5xx 都不知道伺服器有沒有
 * 寫入，換新的識別碼會把自己做成的事說成「被別人處理」。有明確答覆才換新的。
 */
function createStickySend({ request, idempotency }) {
  const held = new Map();
  return async (prefix, path, body) => {
    const id = JSON.stringify([path, body]);
    if (!held.has(id)) held.set(id, idempotency(prefix));
    try {
      const response = await request(path, {
        method: 'POST',
        body: JSON.stringify({ idempotencyKey: held.get(id), ...body })
      });
      held.delete(id);
      return response;
    } catch (error) {
      if (error?.status < 500 && error.status !== 429) held.delete(id);
      throw error;
    }
  };
}

/** 候選變更的審核。expectedVersion 原樣送出。 */
export function createCandidateReview({
  request,
  idempotency,
  confirmAction,
  onSend,
  onDecided,
  onFailed
}) {
  const send = createStickySend({ request, idempotency });
  return function reviewCandidate(candidate, action, extra, button, wording) {
    return runAction({
      button,
      wording,
      confirmAction,
      onSend,
      send: () =>
        send(
          `candidate_${action}`,
          `/calendar/candidates/${candidate.candidateId}/${action}`,
          { expectedVersion: candidate.expectedVersion, ...extra }
        ),
      onDone: (message, response) => onDecided(candidate, message, response),
      onFailed: (error, control) => onFailed(candidate, error, control)
    });
  };
}

/** 取消合成預約。version 原樣送出。 */
export function createAppointmentCancel({
  request,
  idempotency,
  confirmAction,
  onDone,
  onFailed
}) {
  const send = createStickySend({ request, idempotency });
  return function cancelAppointment(appointment, button, wording) {
    return runAction({
      button,
      wording,
      confirmAction,
      send: () =>
        send(
          'cancel',
          `/calendar/synthetic-appointments/${appointment.appointmentId}/cancel`,
          { expectedVersion: appointment.version }
        ),
      onDone: (message) => onDone(message, button),
      onFailed
    });
  };
}

/**
 * 離開審核頁、把一筆候選交給工作臺的建立預約頁。交接失敗（例如工作階段需重新
 * 驗證）時清掉等待中的候選並公告，不送出事件，回傳 false。內容只經過這個分頁的
 * 事件，不進網址或瀏覽器儲存。
 */
async function handOver(
  { handoffToStaffWorkbench, announce, setAwaitingCandidate, target },
  type,
  detail
) {
  setAwaitingCandidate(detail.candidateId);
  try {
    await handoffToStaffWorkbench();
  } catch (error) {
    setAwaitingCandidate(undefined);
    announce(error.message, 'error');
    return false;
  }
  target.dispatchEvent(new CustomEvent(type, { detail }));
  return true;
}

/**
 * 先向伺服器重讀這一筆（時間、客人與解析出的資料都以伺服器為準），讀的時候整張卡
 * 鎖住。detailOf 回傳要交給工作臺的內容，或 { refuse } 說明為什麼不能，留在卡片上。
 */
function createFreshHandoff(deps, type, detailOf) {
  return async function handOff(candidate, button) {
    const release = lockButton(button, '正在讀取…');
    if (release === undefined) return;
    const card = button.closest('li');
    // 交接成功後畫面會離開，按鈕留在鎖住的樣子，再按也不會多送一次。
    let handed = false;
    try {
      const fresh = await deps.readCandidate(candidate.candidateId);
      const detail =
        fresh === undefined
          ? {
              refuse: '這一筆日曆事件已經不在清單上。請按「重新讀取」更新清單。'
            }
          : detailOf(fresh);
      if (detail.refuse !== undefined) deps.showError(card, detail.refuse);
      else
        handed = await handOver(deps, type, {
          candidateId: fresh.candidateId,
          startsAt: fresh.startsAt,
          ...detail
        });
    } catch (error) {
      deps.showError(card, error);
    } finally {
      if (!handed) release();
    }
  };
}

/**
 * 建議的客人交給工作臺建立預約。伺服器會接手的那種事件帶 takeover，建立後由系統
 * 接手原本那一格；其他的照樣能約，那一格由員工自己刪。
 */
export function createBookingHandoff(deps) {
  return createFreshHandoff(
    deps,
    'beauessence:calendar-booking-suggestion',
    (fresh) =>
      fresh.suggestedPatientId === undefined || fresh.startsAt === null
        ? { refuse: '這一筆剛更新過。請按「重新讀取」更新清單。' }
        : {
            patientId: fresh.suggestedPatientId,
            patientName: fresh.suggestedPatientName,
            takeover:
              fresh.kind === 'unmatched' &&
              fresh.status === 'unmatched' &&
              deps.blockOf(fresh) === undefined
          }
  );
}

/** 把手打的事件交給工作臺變成正式預約；不能新增就留在卡片上說原因。 */
export function createTakeoverHandoff(deps) {
  return createFreshHandoff(
    deps,
    'beauessence:calendar-booking-takeover',
    (fresh) => {
      const block = deps.blockOf(fresh);
      return block === undefined
        ? { prefill: fresh.titlePrefill }
        : { refuse: block.reason + block.next };
    }
  );
}
