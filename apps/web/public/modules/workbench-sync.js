// 線上模式的工作臺資料同步：重讀伺服器資料，但不能在櫃台正在輸入時重畫清單
// （重畫會收掉展開中的改期、備註表單，並洗掉尚未送出的輸入）。

const OPEN_FORM = '#appointments [data-client-form]:not([hidden])';
const FIELDS = '#appointments, #follow-up-list';

export function hasUnsentEdits(doc = document) {
  if (doc.activeElement?.matches?.('input, textarea, select')) return true;
  if (doc.querySelector(OPEN_FORM) !== null) return true;
  return [...doc.querySelectorAll(FIELDS)].some((root) =>
    [...root.querySelectorAll('input, textarea, option')].some((el) => {
      if (el.tagName === 'OPTION') return el.selected !== el.defaultSelected;
      return /^(checkbox|radio)$/.test(el.type)
        ? el.checked !== el.defaultChecked
        : el.value !== el.defaultValue;
    })
  );
}

export function createWorkbenchSync({
  read,
  apply,
  isEditing,
  enabled,
  onStatus,
  now = Date.now
}) {
  let inflight;
  let pending;
  let lastAt = 0;
  let generation = 0;
  const flush = () => {
    if (pending === undefined || isEditing()) return;
    const next = pending;
    pending = undefined;
    apply(next);
  };
  const refresh = () => {
    if (!enabled()) return Promise.resolve();
    inflight ??= (async () => {
      try {
        let next;
        let seen;
        do {
          seen = generation;
          next = await read();
          // 讀的途中本機又寫入成功：這份資料可能是舊的，丟掉重讀。
        } while (seen !== generation);
        pending = next;
        lastAt = now();
        flush();
        onStatus({ ok: true, at: lastAt });
      } catch {
        onStatus({ ok: false, at: lastAt });
      } finally {
        inflight = undefined;
      }
    })();
    return inflight;
  };
  return {
    refresh,
    flush,
    // 409：別台已改過資料，立刻重讀。
    afterFailure: (error) =>
      error?.code === 'CONFLICT' ? refresh() : undefined,
    refreshIfStale: (ms) => (now() - lastAt > ms ? refresh() : undefined),
    // 本機剛寫入成功並自行套用：先前暫存的資料已過時。
    discard: () => {
      generation += 1;
      pending = undefined;
    },
    markFresh: () => {
      lastAt = now();
      onStatus({ ok: true, at: lastAt });
    }
  };
}

// 線上寫入成功後，本機只套用能從回應推得出的欄位：備註、未帶健保卡。
export function applyEditWrite(state, path, body, result, now) {
  const edit = /^\/bookings\/([^/]+)\/(notes|complete-without-card)$/.exec(
    path
  );
  if (edit === null) return false;
  const appointment = state.appointments.find((item) => item.id === edit[1]);
  if (appointment === undefined) return true;
  if (edit[2] === 'notes') {
    appointment.noteTags = result.noteTags ?? body.noteTags ?? [];
    appointment.noteText = result.noteText ?? String(body.noteText ?? '');
  } else {
    appointment.status = result.status ?? 'completed';
    appointment.nhiCardMissing = true;
  }
  appointment.updatedAt = now;
  return true;
}
