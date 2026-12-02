import { PERMISSIONS } from './constants.js';
import { hydrateStaff } from './hydrate-staff.js';
import { requirePermission } from './permissions.js';
import {
  cloneSchedule,
  schedulesEqual,
  validateSchedule
} from './schedule-engine.js';

import { saveState } from './state-schema.js';

export function editDraft(state, path, body, snapshotState) {
  // Bootstrap identity is for local edits only, never persisted as a login.
  // Publication remains separately authorized by the API.
  requirePermission(hydrateStaff(state), PERMISSIONS.MANAGE_SCHEDULE);
  if (path === '/schedule/draft') {
    // 線上 transport 會包成 { draft, baseVersion }，記下草稿根據的已發布版本。
    const draft = body.draft ?? body;
    validateSchedule(draft);
    state.scheduleDraft = cloneSchedule(draft);
    state.scheduleMeta.draftBaseVersion = body.baseVersion;
    state.scheduleMeta.draftDirty = !schedulesEqual(
      state.schedule,
      state.scheduleDraft
    );
    // 線上模式的 state.schedule 是本機預設，不是伺服器的已發布版本；只記
    // 「使用者編輯過」，與已發布版本的比較交給 transport 的 overlay。
    state.scheduleMeta.draftEdited = true;
  } else {
    state.scheduleDraft = cloneSchedule(state.schedule);
    state.scheduleMeta.draftDirty = false;
    state.scheduleMeta.draftEdited = false;
  }
  saveState(state);
  return hydrateStaff(snapshotState(state));
}
