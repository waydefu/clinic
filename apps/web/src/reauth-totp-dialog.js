import { assertRenderable } from '../public/modules/trusted-html.js';
import { whenFree } from '../public/modules/press.js';
import { normalizeTotpCode, reauthCancelled } from './calendar-pilot-boot.js';
import { totpHelp } from './totp-help.js';

// 敏感操作的重新登入驗證碼框（F-W12-33）。沿用工作臺的 .confirm-dialog 外觀：
// 取消在前、確認在後，標題與按鈕離框邊有內距，手機上按鈕與輸入框 48px 高。

export const MAX_REAUTH_TOTP_ATTEMPTS = 3;
export const REAUTH_TOTP_TITLE = '請輸入驗證碼｜預約營運工作臺';
export const REAUTH_TOTP_MESSAGES = Object.freeze({
  empty: '請輸入 6 位數字驗證碼。',
  wrong: '驗證碼不正確或已過期，請輸入驗證器上最新的 6 位數字。',
  tooMany: '驗證碼連續輸錯三次，請再按一次按鈕重新登入。'
});

/** 只有輸錯驗證碼才在框內重試；第三次仍錯時帶 userMessage 讓橋接傳得出去。 */
export function reauthTotpFailure(error, attempt) {
  if (error?.code !== 'auth/invalid-verification-code')
    return { retry: false, error };
  if (attempt < MAX_REAUTH_TOTP_ATTEMPTS)
    return { retry: true, message: REAUTH_TOTP_MESSAGES.wrong };
  error.userMessage = REAUTH_TOTP_MESSAGES.tooMany;
  return { retry: false, error };
}

/**
 * 顯示驗證碼框；按確認時呼叫 verify(code)，成功就回傳它的結果。
 * 收到 beauessence:reauth-cancel（商務區逾時或離開）時關框並拒絕。
 */
export function promptReauthTotp({ verify }) {
  return new Promise((resolve, reject) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'confirm-dialog';
    dialog.setAttribute('aria-labelledby', 'cp-reauth-heading');
    dialog.setAttribute('aria-describedby', 'cp-reauth-lead');
    const form = document.createElement('form');
    form.noValidate = true;
    const heading = document.createElement('h2');
    heading.className = 'confirm-dialog-title';
    heading.id = 'cp-reauth-heading';
    heading.textContent = '輸入 6 位數驗證碼';
    const lead = document.createElement('p');
    lead.className = 'confirm-dialog-message';
    lead.id = 'cp-reauth-lead';
    lead.textContent =
      '請打開手機驗證器，輸入「一森渼」那一列的 6 位數字，確認是你本人操作。';
    const label = document.createElement('label');
    label.className = 'confirm-dialog-secret';
    label.append('驗證碼');
    const input = document.createElement('input');
    input.className = 'cp-otp-input';
    input.name = 'code';
    input.type = 'text';
    input.inputMode = 'numeric';
    input.autocomplete = 'one-time-code';
    const error = document.createElement('p');
    error.className = 'field-error';
    error.id = 'cp-reauth-otp-error';
    error.setAttribute('role', 'alert');
    error.hidden = true;
    input.setAttribute('aria-describedby', error.id);
    label.append(input);
    const help = document.createElement('div');
    help.className = 'cp-reauth-help';
    help.innerHTML = assertRenderable(totpHelp);
    const actions = document.createElement('div');
    actions.className = 'confirm-dialog-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'button button-secondary';
    cancel.textContent = '取消';
    const confirm = document.createElement('button');
    confirm.className = 'button button-primary';
    confirm.textContent = '確認並繼續';
    actions.append(cancel, confirm);
    form.append(heading, lead, label, error, help, actions);
    dialog.append(form);

    const previousTitle = document.title;
    let attempt = 0;
    let settled = false;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('beauessence:reauth-cancel', onCancel);
      document.title = previousTitle;
      dialog.remove();
      settle(value);
    };
    const onCancel = () => finish(reject, reauthCancelled());
    const showError = (message) => {
      error.textContent = message;
      error.hidden = false;
      input.setAttribute('aria-invalid', 'true');
      input.focus();
    };

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (confirm.disabled) return;
      const code = normalizeTotpCode(input.value);
      if (code === undefined) {
        showError(REAUTH_TOTP_MESSAGES.empty);
        return;
      }
      attempt += 1;
      confirm.disabled = true;
      try {
        finish(resolve, await whenFree(verify(code)));
      } catch (failure) {
        const step = reauthTotpFailure(failure, attempt);
        if (!step.retry) {
          finish(reject, step.error);
          return;
        }
        confirm.disabled = false;
        input.value = '';
        showError(step.message);
      }
    });
    cancel.addEventListener('click', onCancel);
    // Esc 關框
    dialog.addEventListener('close', onCancel);
    window.addEventListener('beauessence:reauth-cancel', onCancel);
    document.title = REAUTH_TOTP_TITLE;
    document.body.append(dialog);
    dialog.showModal();
    input.focus();
  });
}
