// 線上寫入成功後，怎麼更新本機的畫面資料。

export function applyFollowUpContractWrite(state, path, body, result) {
  const followUp = /^\/follow-ups\/([^/]+)$/.exec(path);
  if (followUp === null) return state;
  const decision = result?.decision;
  if (decision !== 'required' && decision !== 'not_required') return state;
  const appointmentId = followUp[1];
  const appointment = Array.isArray(state?.appointments)
    ? state.appointments.find((item) => item.id === appointmentId)
    : undefined;
  const now = new Date().toISOString();
  /** @type {Record<string, any>} */
  const next = {
    appointmentId,
    ...(appointment === undefined ? {} : { patientId: appointment.patientId }),
    status: decision,
    followUpDecisionBy: 'doctor_instruction',
    decidedAt: now,
    followUpRecordedAt: now,
    ...(decision === 'required' &&
    typeof body?.dueDate === 'string' &&
    body.dueDate !== '' &&
    typeof body?.dueTime === 'string' &&
    body.dueTime !== ''
      ? { dueDate: body.dueDate, dueTime: body.dueTime }
      : {})
  };
  const followUps = Array.isArray(state.followUps) ? state.followUps : [];
  const existing = followUps.find(
    (item) => item.appointmentId === appointmentId
  );
  if (state.online) {
    // The mutation response has no current source/active pointer. Keep the
    // affected patient's historical decisions, but do not offer a guessed
    // entitlement while the authoritative list refresh is pending.
    for (const entry of followUps) {
      if (
        entry.appointmentId === appointmentId ||
        (appointment?.patientId !== undefined &&
          entry.patientId === appointment.patientId)
      ) {
        entry.current = false;
        delete entry.scheduledAppointmentId;
      }
    }
    next.current = false;
  }

  if (existing === undefined) followUps.push(next);
  else {
    Object.assign(existing, next);
    if (decision === 'not_required' || next.dueDate === undefined) {
      delete existing.dueDate;
      delete existing.dueTime;
    }
  }
  state.followUps = followUps;
  return state;
}

export function applyDeleteContractWrite(state, path, result) {
  const deletion = /^\/bookings\/([^/]+)\/delete$/.exec(path);
  if (deletion === null || result?.deleted !== true) return state;
  const appointmentId = deletion[1];
  if (Array.isArray(state?.appointments)) {
    state.appointments = state.appointments.filter(
      (item) => item.id !== appointmentId
    );
  }
  return state;
}

// 線上寫入成功後，本機只套用能從回應推得出的欄位：備註、未帶健保卡。
export function applyEditWrite(state, path, body, result, now) {
  // 名單由 /state 帶回；指派只改這一筆，標記與「待櫃台確認」是整個人，同一位患者的預約一起改。
  if (/^\/consultants(\/|$)/.test(path)) return true;
  const mark =
    /^\/bookings\/([^/]+)\/(consultant|patient-flag|identity-review)$/.exec(
      path
    );
  if (mark !== null) {
    const row = state.appointments.find((item) => item.id === mark[1]);
    if (mark[2] === 'consultant') {
      if (row === undefined) return true;
      if (result.consultantId === null) delete row.consultant;
      else row.consultant = { consultantId: result.consultantId };
    } else if (mark[2] === 'identity-review') {
      for (const item of state.appointments)
        if (item.patientId === row?.patientId)
          delete item.identityReviewRequired;
    } else {
      for (const item of state.appointments)
        if (item.patientId === row?.patientId) {
          if (result.flagged) item.patientFlagged = true;
          else delete item.patientFlagged;
          if (result.flagged) item.patientFlagReason = body.reason;
          else delete item.patientFlagReason;
        }
    }
    return true;
  }
  const edit =
    /^\/bookings\/([^/]+)\/(notes|complete-without-card|arrival-correction|nhi-card)$/.exec(
      path
    );
  if (edit === null) return false;
  const appointment = state.appointments.find((item) => item.id === edit[1]);
  if (appointment === undefined) return true;
  if (edit[2] === 'arrival-correction') {
    appointment.status = 'confirmed';
    appointment.updatedAt = now;
    return true;
  }
  if (edit[2] === 'nhi-card') {
    if (result.nhiCardMissing) appointment.nhiCardMissing = true;
    else delete appointment.nhiCardMissing;
  } else if (edit[2] === 'notes') {
    appointment.noteTags = result.noteTags ?? body.noteTags ?? [];
    appointment.noteText = result.noteText ?? String(body.noteText ?? '');
  } else {
    appointment.status = result.status ?? 'completed';
    appointment.nhiCardMissing = true;
  }
  appointment.updatedAt = now;
  return true;
}
