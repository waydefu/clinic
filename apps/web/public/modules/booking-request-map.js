// 把 App 的路徑與資料換成 /v1 的請求。沒有任何狀態。

export function idempotencyKey() {
  return `idem_${crypto.randomUUID().replaceAll('-', '')}`;
}

// 櫃台取消、改期要寫明是誰要改的（客人或診所）；客人自己改的路徑不帶這一欄。
function staffChange(path, body) {
  return path.startsWith('/bookings/') &&
    /^(?:patient|clinic)$/.test(body.changeRequestedBy)
    ? { changeRequestedBy: body.changeRequestedBy }
    : {};
}

// 按下去時畫面上寫的時段與狀態；畫面沒帶就不送，伺服器照舊不比。
const seenOf = (body) => (body.seen === undefined ? {} : { seen: body.seen });

function firstServiceId(body) {
  if (typeof body.serviceId === 'string') return body.serviceId;
  if (Array.isArray(body.itemIds) && typeof body.itemIds[0] === 'string') {
    return body.itemIds[0];
  }
  return undefined;
}

// 工作台代建新病患：不能把瀏覽器本機產生的 id 當 onBehalfPatientId 送出
// （伺服器的 patients 沒有那筆）。改送 intake，由伺服器建立或對應病患並回傳 id。
// 告知方式另由 noticeChannel 送出，伺服器記錄；這裡不再送 privacyConsent。
function staffIntake(body) {
  if (body.intake !== undefined && body.intake !== null)
    return { intake: body.intake };
  const patient = body.patient;
  // 回診身分只認伺服器患者 id，送 intake 會被拒絕；只有系統上線前來過、要補登的
  // 客人才帶基本資料（OWNER-ANSWERS-2026-12-17）。
  if (body.bookingKind === 'follow_up' && body.preLaunchPatient !== true)
    return undefined;
  if (body.origin !== 'staff' || patient === undefined || patient === null)
    return undefined;
  if (typeof patient !== 'object') return undefined;
  return {
    intake: {
      name: patient.name,
      phone: patient.phone,
      birthDate: patient.birthDate,
      nationality: patient.nationality
    }
  };
}

export function mapInternalTestBookingRequest(path, method, body = {}) {
  const verb = String(method ?? 'GET').toUpperCase();
  if (verb === 'POST' && path === '/bookings') {
    return {
      url: '/v1/bookings',
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        slotId: body.slotId,
        serviceId: firstServiceId(body),
        ...(Array.isArray(body.itemIds) && body.itemIds.length > 1
          ? { serviceIds: body.itemIds }
          : {}),
        bookingKind: body.bookingKind,
        ...(staffIntake(body) ?? {}),
        ...(body.preLaunchPatient === true ? { preLaunchPatient: true } : {}),
        ...(body.intake === undefined &&
        staffIntake(body) === undefined &&
        typeof body.onBehalfPatientId === 'string'
          ? { onBehalfPatientId: body.onBehalfPatientId }
          : {}),
        ...(typeof body.patientNote === 'string' &&
        body.patientNote.trim() !== ''
          ? { patientNote: body.patientNote.trim() }
          : {}),
        ...(typeof body.consultantId === 'string' && body.consultantId !== ''
          ? { consultantId: body.consultantId }
          : {}),
        ...(typeof body.noticeChannel === 'string' && body.noticeChannel !== ''
          ? { noticeChannel: body.noticeChannel }
          : {}),
        // 接手日曆上手打的事件：只送候選編號，事件編號與版本由伺服器自己讀。
        ...(typeof body.calendarCandidateId === 'string' &&
        body.calendarCandidateId !== ''
          ? { calendarCandidateId: body.calendarCandidateId }
          : {})
      }
    };
  }
  // 諮詢師與注意標記（DEMO-FOLLOWUP-2026-12-15）：名單另有一條，指派與標記掛在預約下。
  const consultant = /^\/bookings\/([A-Za-z0-9_-]+)\/consultant$/.exec(path);
  if (verb === 'POST' && consultant !== null) {
    return {
      url: `/v1/bookings/${consultant[1]}/consultant`,
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        consultantId: body.consultantId ?? null
      }
    };
  }
  // 已到診改回已約（按錯人）：只有主管與維護者、預約當天。
  const revert = /^\/bookings\/([A-Za-z0-9_-]+)\/arrival-correction$/.exec(
    path
  );
  if (verb === 'POST' && revert !== null) {
    return {
      url: `/v1/bookings/${revert[1]}/arrival-correction`,
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        reasonCode: body.reasonCode
      }
    };
  }
  // 「待櫃台確認」：不是同一人，或舊資料已刪除。
  const review = /^\/bookings\/([A-Za-z0-9_-]+)\/identity-review$/.exec(path);
  if (verb === 'POST' && review !== null) {
    return {
      url: `/v1/bookings/${review[1]}/identity-review`,
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        outcome: body.outcome,
        reasonCode: body.reasonCode
      }
    };
  }
  const flag = /^\/bookings\/([A-Za-z0-9_-]+)\/patient-flag$/.exec(path);
  if (verb === 'POST' && flag !== null) {
    return {
      url: `/v1/bookings/${flag[1]}/patient-flag`,
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        flagged: body.flagged === true,
        ...(body.flagged === true ? { reason: body.reason } : {})
      }
    };
  }
  if (verb === 'POST' && path === '/consultants') {
    return {
      url: '/v1/consultants',
      method: 'POST',
      body: { idempotencyKey: idempotencyKey(), displayName: body.displayName }
    };
  }
  const roster = /^\/consultants\/([A-Za-z0-9_-]+)$/.exec(path);
  if (verb === 'POST' && roster !== null) {
    return {
      url: `/v1/consultants/${roster[1]}`,
      method: 'PATCH',
      body: {
        idempotencyKey: idempotencyKey(),
        ...(typeof body.displayName === 'string'
          ? { displayName: body.displayName }
          : {}),
        ...(typeof body.active === 'boolean' ? { active: body.active } : {})
      }
    };
  }
  // 刪除預約前查：要重新登入，還是由伺服器要求驗證碼。
  if (verb === 'GET' && path === '/staff-step-up')
    return { url: '/v1/staff-step-up', method: 'GET' };
  // 要聯絡的客人（CONTACT-TASKS-2026-12-17）：清單與兩個寫入。
  if (verb === 'GET' && path === '/contacts')
    return { url: '/v1/contacts', method: 'GET' };
  if (verb === 'POST' && /^\/contacts\/(outcome|owner)$/.test(path))
    return {
      url: `/v1${path}`,
      method: 'POST',
      body: { idempotencyKey: idempotencyKey(), ...body }
    };
  if (verb === 'POST' && path === '/patient/bookings/lookup') {
    if (typeof body.phone !== 'string' || typeof body.birthDate !== 'string') {
      return undefined;
    }
    return {
      url: '/v1/return-lookup',
      method: 'POST',
      body: {
        phone: body.phone,
        birthDate: body.birthDate
      }
    };
  }
  const cancel =
    /^\/patient\/bookings\/([A-Za-z0-9_-]+)\/self-cancel$/.exec(path) ??
    /^\/bookings\/([A-Za-z0-9_-]+)\/cancel$/.exec(path);
  if (verb === 'POST' && cancel !== null) {
    return {
      url: `/v1/bookings/${cancel[1]}/cancel`,
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        ...staffChange(path, body),
        ...seenOf(body)
      }
    };
  }
  const reschedule =
    /^\/patient\/bookings\/([A-Za-z0-9_-]+)\/self-reschedule$/.exec(path) ??
    /^\/bookings\/([A-Za-z0-9_-]+)\/reschedule$/.exec(path);
  if (verb === 'POST' && reschedule !== null) {
    const targetSlotId =
      typeof body.targetSlotId === 'string' ? body.targetSlotId : body.slotId;
    return {
      url: `/v1/bookings/${reschedule[1]}/reschedule`,
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        targetSlotId,
        ...staffChange(path, body),
        ...seenOf(body)
      }
    };
  }
  const step =
    /^\/bookings\/([A-Za-z0-9_-]+)\/(complete|complete-without-card|arrive|no-show|correct-no-show)$/.exec(
      path
    );
  if (verb === 'POST' && step !== null) {
    return {
      url: `/v1/bookings/${step[1]}/${step[2]}`,
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        ...(step[2] === 'correct-no-show' && {
          restoreTo: body.restoreTo,
          reasonCode: body.reasonCode
        })
      }
    };
  }
  const notes = /^\/bookings\/([A-Za-z0-9_-]+)\/notes$/.exec(path);
  if (verb === 'POST' && notes !== null) {
    return {
      url: `/v1/bookings/${notes[1]}/notes`,
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        noteTags: [...new Set(body.noteTags ?? [])],
        noteText: String(body.noteText ?? '').trim(),
        // 填的時候看到的備註，原樣送：伺服器拿它看有沒有人先改過。
        ...(body.seenNotes === undefined ? {} : { seenNotes: body.seenNotes })
      }
    };
  }
  const card = /^\/bookings\/([A-Za-z0-9_-]+)\/nhi-card$/.exec(path);
  if (verb === 'POST' && card !== null) {
    return {
      url: `/v1/bookings/${card[1]}/nhi-card`,
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        nhiCardMissing: body.nhiCardMissing === true
      }
    };
  }
  const deletion = /^\/bookings\/([A-Za-z0-9_-]+)\/delete$/.exec(path);
  if (verb === 'POST' && deletion !== null) {
    return {
      url: `/v1/bookings/${deletion[1]}/delete`,
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        reasonCode: body.reasonCode
      }
    };
  }
  const query = /^\/bookings\/([A-Za-z0-9_-]+)$/.exec(path);
  if (verb === 'GET' && query !== null) {
    return { url: `/v1/bookings/${query[1]}`, method: 'GET' };
  }
  if (verb === 'GET' && path === '/slots') {
    const kind =
      typeof body.kind === 'string' && body.kind !== ''
        ? `?kind=${encodeURIComponent(body.kind)}`
        : '';
    return { url: `/v1/slots${kind}`, method: 'GET' };
  }
  if (verb === 'GET' && path === '/schedule') {
    return { url: '/v1/schedule', method: 'GET' };
  }
  if (verb === 'POST' && path === '/schedule/publish') {
    return {
      url: '/v1/schedule/publish',
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        expectedVersion: body.expectedVersion,
        schedule: body.schedule
      }
    };
  }
  const followUp = /^\/follow-ups\/([A-Za-z0-9_-]+)$/.exec(path);
  if (verb === 'POST' && followUp !== null) {
    const decision =
      typeof body.decision === 'string' ? body.decision : body.status;
    return {
      url: `/v1/bookings/${followUp[1]}/follow-up`,
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        decision,
        ...(decision === 'required' &&
        typeof body.dueDate === 'string' &&
        body.dueDate !== '' &&
        typeof body.dueTime === 'string' &&
        body.dueTime !== ''
          ? { dueDate: body.dueDate, dueTime: body.dueTime }
          : {})
      }
    };
  }
  return undefined;
}
