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
  const label = button.textContent;
  const others = [...(card?.querySelectorAll('.cp-actions button') ?? [])]
    .filter((other) => other !== button)
    .filter((other) => other.getAttribute('aria-disabled') !== 'true');
  button.setAttribute('aria-disabled', 'true');
  button.setAttribute('data-pending', '');
  button.textContent = pendingLabel;
  for (const other of others) other.setAttribute('aria-disabled', 'true');
  card?.setAttribute('aria-busy', 'true');
  return () => {
    button.removeAttribute('aria-disabled');
    button.removeAttribute('data-pending');
    button.textContent = label;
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

/** 候選變更的審核。expectedVersion 原樣送出。 */
export function createCandidateReview({
  request,
  idempotency,
  confirmAction,
  onDecided,
  onFailed
}) {
  return function reviewCandidate(candidate, action, extra, button, wording) {
    return runAction({
      button,
      wording,
      confirmAction,
      send: () =>
        request(`/calendar/candidates/${candidate.candidateId}/${action}`, {
          method: 'POST',
          body: JSON.stringify({
            idempotencyKey: idempotency(`candidate_${action}`),
            expectedVersion: candidate.expectedVersion,
            ...extra
          })
        }),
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
  return function cancelAppointment(appointment, button, wording) {
    return runAction({
      button,
      wording,
      confirmAction,
      send: () =>
        request(
          `/calendar/synthetic-appointments/${appointment.appointmentId}/cancel`,
          {
            method: 'POST',
            body: JSON.stringify({
              idempotencyKey: idempotency('cancel'),
              expectedVersion: appointment.version
            })
          }
        ),
      onDone: (message) => onDone(message, button),
      onFailed
    });
  };
}

/**
 * 把候選交給工作臺建立預約。交接成功後 Calendar 介面會離開畫面，按鈕留在停用；
 * 交接失敗（例如工作階段需重新驗證）時清掉等待中的候選、放開按鈕並公告，
 * 不送出預約建議。
 */
export function createBookingHandoff({
  handoffToStaffWorkbench,
  announce,
  setAwaitingCandidate,
  target
}) {
  return async function handOffCandidate(candidate, button) {
    // 同卡的「標記已處理」還在送出時不交接，免得預約建立後候選又被處理掉。
    if (isLocked(button)) return;
    button.disabled = true;
    setAwaitingCandidate(candidate.candidateId);
    try {
      await handoffToStaffWorkbench();
    } catch (error) {
      setAwaitingCandidate(undefined);
      button.disabled = false;
      announce(error.message, 'error');
      return;
    }
    target.dispatchEvent(
      new CustomEvent('beauessence:calendar-booking-suggestion', {
        detail: {
          candidateId: candidate.candidateId,
          patientId: candidate.suggestedPatientId,
          patientName: candidate.suggestedPatientName,
          startsAt: candidate.startsAt
        }
      })
    );
  };
}

/**
 * 把手打的事件交給工作臺變成正式預約。先向伺服器重讀這一筆（時間與解析出的
 * 資料都以伺服器為準），不能新增就留在卡片上說原因；能新增才離開畫面，帶著
 * 候選編號與伺服器給的內容。內容只經過這個分頁的事件，不進網址或瀏覽器儲存。
 */
export function createTakeoverHandoff({
  readCandidate,
  blockOf,
  handoffToStaffWorkbench,
  setAwaitingCandidate,
  announce,
  showError,
  target
}) {
  return async function takeOver(candidate, button) {
    const release = lockButton(button, '正在讀取…');
    if (release === undefined) return;
    const card = button.closest('li');
    try {
      let fresh;
      try {
        fresh = await readCandidate(candidate.candidateId);
      } catch (error) {
        showError(card, error);
        return;
      }
      const block =
        fresh === undefined
          ? {
              reason: '這一筆日曆事件已經不在清單上。',
              next: '請按「重新讀取」更新清單。'
            }
          : blockOf(fresh);
      if (block !== undefined) {
        showError(card, `${block.reason}${block.next}`);
        return;
      }
      setAwaitingCandidate(fresh.candidateId);
      try {
        await handoffToStaffWorkbench();
      } catch (error) {
        setAwaitingCandidate(undefined);
        announce(error.message, 'error');
        return;
      }
      target.dispatchEvent(
        new CustomEvent('beauessence:calendar-booking-takeover', {
          detail: {
            candidateId: fresh.candidateId,
            startsAt: fresh.startsAt,
            endsAt: fresh.endsAt,
            prefill: fresh.titlePrefill
          }
        })
      );
    } finally {
      release();
    }
  };
}

/** 「知道了」：只送路徑上的預約編號，誰按的與時間由伺服器記。 */
export function acknowledgeTakeoverNotice({ request }, appointmentId) {
  return request(
    `/appointments/calendar-takeover-notices/${appointmentId}/acknowledge`,
    { method: 'POST', body: JSON.stringify({}) }
  );
}
