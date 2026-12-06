// 自製確認彈窗，取代瀏覽器原生確認框：<dialog>.showModal() 內建
// 焦點陷阱、Esc 關閉與 inert 背景（WAI-ARIA APG dialog pattern），
// 樣式與主題跟著頁面走。回傳 Promise<boolean>。
let dialog;
let titleNode;
let messageNode;
let confirmButton;
let cancelButton;
let reasonField;
let reasonSelect;
let reasonError;
let reasonErrorText;
let secretField;
let secretInput;
// 目前這次詢問的 resolve。按鈕點擊當下就 settle，不等 close 事件——
// close 事件在背景分頁可能被延後派發；Esc 關閉仍由 close 事件補接。
let settle;

function settleOnce(value) {
  const resolve = settle;
  settle = undefined;
  resolve?.(value);
}

function ensureDialog() {
  if (dialog !== undefined) return;
  dialog = document.createElement('dialog');
  dialog.className = 'confirm-dialog';
  dialog.setAttribute('aria-labelledby', 'confirm-dialog-title');

  titleNode = document.createElement('h2');
  titleNode.className = 'confirm-dialog-title';
  titleNode.id = 'confirm-dialog-title';

  messageNode = document.createElement('p');
  messageNode.className = 'confirm-dialog-message';

  // 需要理由的動作（目前只有刪除）在此挑選。理由是封閉清單，選項由呼叫端
  // 給——彈窗本身不認識任何領域詞彙。不需要理由時整組隱藏。
  reasonField = document.createElement('label');
  reasonField.className = 'confirm-dialog-reason';
  reasonSelect = document.createElement('select');
  // 有預設空白選項時理由是必選；漏選時在框內用中文說明，不靠瀏覽器的提示（#6、#8）。
  // 說明放在 label 外、用 aria-describedby 連到 select：放在 label 裡會被併進
  // select 的名稱（N-b）。
  // ⚠ 是 aria-hidden：描述只讀「請選擇…」（styles.css 不再補 ::before）。
  reasonError = document.createElement('span');
  reasonError.className = 'field-error field-error--icon';
  reasonError.id = 'confirm-dialog-reason-error';
  reasonError.setAttribute('role', 'alert');
  const reasonErrorIcon = document.createElement('span');
  reasonErrorIcon.setAttribute('aria-hidden', 'true');
  reasonErrorIcon.textContent = '⚠ ';
  reasonErrorText = document.createTextNode('');
  reasonError.append(reasonErrorIcon, reasonErrorText);
  reasonSelect.addEventListener('change', () => showReasonError(false));
  reasonField.append(reasonSelect);
  reasonField.hidden = true;

  const actions = document.createElement('div');
  actions.className = 'confirm-dialog-actions';

  // 取消排在前面並在開啟後明確取得焦點：讓「安全的選項」拿到初始焦點，
  // 誤按 Enter 不會執行破壞性動作。理由欄位排在按鈕之前，若不明確指定，
  // showModal 會把焦點給那個 <select>。
  cancelButton = document.createElement('button');
  cancelButton.type = 'button';
  cancelButton.className = 'button button-secondary';
  cancelButton.addEventListener('click', () => {
    dialog.close('cancel');
    settleOnce(false);
  });

  confirmButton = document.createElement('button');
  confirmButton.type = 'button';
  confirmButton.addEventListener('click', (event) => {
    // 連按的第二下會落在下一個確認框同一位置的按鈕上，不能替使用者確認下一步。
    if (event.detail > 1) return;
    if (!reasonField.hidden && reasonSelect.value === '') {
      showReasonError(true);
      reasonSelect.focus();
      return;
    }
    dialog.close('confirm');
    settleOnce(true);
  });

  // Esc 或其他途徑關閉時由 close 事件收尾。close 事件是非同步派發的：按鈕路徑
  // 已先 settle，若呼叫端隨即開了下一個確認框（兩步確認），這個遲到的事件
  // 不可把下一個詢問結成取消（F-1201-07）。
  dialog.addEventListener('close', () => {
    if (!dialog.open) settleOnce(dialog.returnValue === 'confirm');
  });

  // 被委派的動作要在同一步輸入授權碼。與理由一樣的理由：事後補問等於允許
  // 未經授權的動作先發生。用 type="password" 讓現場輸入時不會被旁邊的人看到，
  // 並關掉自動填入——這是共用機台上的操作，不該被瀏覽器記住。
  secretField = document.createElement('label');
  // 與理由欄分開的 class：兩者共用外觀，但**選取器必須分得開**——共用同一個
  // class 會讓既有測試的 `.confirm-dialog-reason` 一次選到兩個元素而失效。
  secretField.className = 'confirm-dialog-secret';
  secretInput = document.createElement('input');
  secretInput.type = 'password';
  secretInput.autocomplete = 'off';
  secretField.append(secretInput);
  secretField.hidden = true;

  actions.append(cancelButton, confirmButton);
  dialog.append(
    titleNode,
    messageNode,
    reasonField,
    reasonError,
    secretField,
    actions
  );
  document.body.append(dialog);
}

// 說明藏起來時連 aria-describedby 一起拿掉：直接引用的隱藏元素仍會被讀成描述。
function showReasonError(shown) {
  reasonError.hidden = !shown;
  if (shown) {
    reasonSelect.setAttribute('aria-invalid', 'true');
    reasonSelect.setAttribute('aria-describedby', reasonError.id);
  } else {
    reasonSelect.removeAttribute('aria-invalid');
    reasonSelect.removeAttribute('aria-describedby');
  }
}

// title 與 cancelLabel 是選填（booking-2）：不給時維持舊的「操作確認」與「取消」，
// 既有呼叫端行為不變。取消預約之類的動作應傳「返回」，免得關閉鍵也叫「取消」。
function open(
  message,
  {
    danger,
    confirmLabel,
    title = '操作確認',
    cancelLabel = '取消',
    notice = false
  }
) {
  showReasonError(false);
  titleNode.textContent = title;
  cancelButton.textContent = cancelLabel;
  // 提醒框只有一顆按鈕（沒有可取消的動作）；焦點直接給它。
  cancelButton.hidden = notice;
  dialog.classList.toggle('is-notice', notice);
  messageNode.textContent = message;
  confirmButton.textContent = confirmLabel ?? (danger ? '確定執行' : '確定');
  confirmButton.className = danger
    ? 'button button-danger'
    : 'button button-primary';
  return new Promise((resolve) => {
    // 若前一次詢問尚未收尾（理論上不會發生），視為取消收掉。
    settleOnce(false);
    settle = resolve;
    dialog.returnValue = '';
    dialog.showModal();
    (notice ? confirmButton : cancelButton).focus();
  });
}

/** 只有「我知道了」一顆按鈕的提醒框；Esc 或按鈕都算看過。回傳 Promise<void>。 */
export function noticeDialog(
  message,
  { title = '提醒', confirmLabel = '我知道了' } = {}
) {
  ensureDialog();
  reasonField.hidden = secretField.hidden = true;
  secretInput.value = '';
  return open(message, { title, confirmLabel, notice: true }).then(
    () => undefined
  );
}

export function confirmDialog(message, { danger = false, ...labels } = {}) {
  ensureDialog();
  // 授權碼欄也要收、值也清掉：委派刪除後的下一個確認框不可多出它（E2b 回報）。
  reasonField.hidden = secretField.hidden = true;
  secretInput.value = '';
  return open(message, { danger, ...labels });
}

/**
 * 需要記錄理由的確認。回傳 `{ reasonCode, secret }`，取消則回傳 undefined。
 *
 * 為什麼理由必須在確認的同一步收集：它會寫進比資源本身活得更久的稽核事件。
 * 事後補問等於允許沒有理由的刪除先發生。授權碼（若這次動作需要）同理。
 */
export function confirmWithReason(
  message,
  {
    reasons,
    label = '理由',
    danger = true,
    secret,
    placeholder,
    ...labels
  } = {}
) {
  ensureDialog();
  reasonField.hidden = false;
  reasonErrorText.data = `請選擇${label}。`;
  secretField.hidden = secret === undefined;
  secretInput.value = '';
  if (secret !== undefined) {
    if (secretField.firstChild === secretInput)
      secretField.prepend(document.createTextNode(secret.label));
    else secretField.firstChild.textContent = secret.label;
  }
  // <label> 的文字節點在 <select> 之前，重複開啟時只換文字、不重建節點。
  if (reasonField.firstChild === reasonSelect)
    reasonField.prepend(document.createTextNode(label));
  else reasonField.firstChild.textContent = label;
  // placeholder 是選填：給了就不預選理由（比照 D10），沒給維持選第一項。
  reasonSelect.replaceChildren(
    ...(placeholder === undefined ? [] : [new Option(placeholder, '')]),
    ...reasons.map((reason) => {
      const option = document.createElement('option');
      option.value = reason.id;
      option.textContent = reason.label;
      return option;
    })
  );
  return open(message, { danger, ...labels }).then((confirmed) =>
    confirmed
      ? { reasonCode: reasonSelect.value, secret: secretInput.value }
      : undefined
  );
}
