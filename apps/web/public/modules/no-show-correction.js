import { confirmWithReason } from './confirm-dialog.js';
import { APPOINTMENT_STATUS_LABELS } from './constants.js';

// C-03: closed lists; `id` is the contract value the server expects.
const RESTORE_TARGETS = [
  { id: 'confirmed', label: APPOINTMENT_STATUS_LABELS.confirmed },
  { id: 'arrived', label: APPOINTMENT_STATUS_LABELS.arrived }
];
const REASONS = [
  { id: 'no_show_staff_error', label: '誤按' },
  { id: 'no_show_patient_arrived_late', label: '患者遲到但已到' }
];

// A manager restores today's no-show. Two closed-list prompts, then the
// server decides (role, same day, slot still free).
export async function correctNoShow({
  id,
  button,
  who,
  post,
  runUiAction,
  message
}) {
  const target = await confirmWithReason('把這筆爽約恢復為哪個狀態？', {
    reasons: RESTORE_TARGETS,
    label: '恢復為',
    danger: false,
    confirmLabel: '下一步'
  });
  if (target === undefined) return;
  const answer = await confirmWithReason(
    '確定更正這筆爽約？原本的時段還空著才能更正，更正後會重新占用。這次更正會留下操作紀錄。',
    {
      reasons: REASONS,
      label: '更正理由',
      danger: false,
      confirmLabel: '更正爽約'
    }
  );
  if (answer === undefined) return;
  const { label } = RESTORE_TARGETS.find(({ id }) => id === target.reasonCode);
  await runUiAction({
    control: button,
    about: who,
    pendingLabel: '處理中…',
    pendingMessage: `正在把爽約改成${label}，請稍候。`,
    action: () =>
      post(`/bookings/${id}/correct-no-show`, {
        restoreTo: target.reasonCode,
        reasonCode: answer.reasonCode
      }),
    onSuccess: () =>
      message(`${who} 已從爽約改成${label}，並留下操作紀錄。`, 'success'),
    failureMessage: (error) => `沒有從爽約改成${label}：${error.message}`
  });
}
