// CAL-PILOT 按鈕動作。按鈕本身就是單一進行中的鎖：處理中再按不會重送。用
// aria-disabled 而不是 disabled，焦點才不會在送出時掉到 <body>。處理中按鈕寫出
// 正在做什麼；任何失敗都放開同一顆按鈕，交給 onFailed 把錯誤留在該張卡片內。

/**
 * 鎖住按鈕並換成處理中文字；回傳解鎖函式，已鎖住時回傳 undefined。
 */
export function lockButton(button, pendingLabel) {
  if (button.getAttribute('aria-disabled') === 'true') return undefined;
  const label = button.textContent;
  const card = button.closest('li');
  button.setAttribute('aria-disabled', 'true');
  button.textContent = pendingLabel;
  card?.setAttribute('aria-busy', 'true');
  return () => {
    button.removeAttribute('aria-disabled');
    button.textContent = label;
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
  if (button.getAttribute('aria-disabled') === 'true') return;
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
    if (button.disabled) return;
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
