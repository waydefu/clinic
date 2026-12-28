// 預約頁的訊息：狀態列、行內說明、重試與打電話的按鈕。
import { elements } from './shared.js';
import { assertRenderable } from '../trusted-html.js';
import { CLINIC } from '../constants.js';
import { escapeHtml } from '../ui-format.js';
import { PATIENT_LOOKUP_ERROR } from '../api-client.js';

// 主流程 status 唯一播報；modal 內改由 lookup status 播報。
let inlineStatus;
// 成功與進度只給報讀器；只有第一步的錯誤，和旁邊有「重試」的，才佔版面。
function syncStatusVisibility() {
  const status = elements['patient-status'];
  const hidden =
    status.dataset.state !== 'error' ||
    (document.body.dataset.bookingFlowStep !== '1' &&
      !status.hasAttribute('data-retry'));
  status.classList.toggle('visually-hidden', hidden);
  // 手機版 .status-message 的 position: static 會蓋掉 .visually-hidden 的 absolute，
  // 隱藏區就佔回 54px；用 CSSOM（CSP 允許）直接指定。
  status.style.position = hidden ? 'absolute' : '';
}
// 整句不拆字（keep-all）時，差一點放不下會剛好斷在標點前面：最後兩個字和標點不分開。
const hold = (html) =>
  html.replace(
    /\p{Script=Han}{2}[，。；：？！]/gu,
    '<span class="hold">$&</span>'
  );
// 訊息裡的診所電話一律做成可撥的連結（年長者在手機上直接點）；後面的標點跟著它走。標點後面
// 放 <wbr>：WebKit 的 keep-all 連標點後面也不換行，會折成「…生日／。還是…」。
const sentence = (text) =>
  hold(escapeHtml(text))
    .replace(
      new RegExp(`${CLINIC.phoneDisplay}([，。；]?)`, 'g'),
      `<span class="phone"><a href="${CLINIC.phoneHref}">${CLINIC.phoneDisplay}</a>$1</span>`
    )
    .replace(/[，。；](<\/span>)?/g, '$&<wbr>');
function setText(element, text) {
  // 包一層：#patient-status 是 flex，散著的字和連結會各佔一格。沒有字就全空（樣式看 :empty）。
  element.innerHTML = assertRenderable(
    text && `<span>${sentence(text)}</span>`
  );
}
// 測試版本那兩句只在詞與詞之間換行（曾折成「填／寫的資料」「健／康資料」）；字一個都不改。
const phrases = (element, text) => {
  element.innerHTML = assertRenderable(
    sentence(text).replace(
      /([｜、]|勿填|患者或|虛構的|電話與|本機|資料|會送到|保存在|診所的|我這台)(?![，。；])/g,
      '$&<wbr>'
    )
  );
};

function message(text, tone = 'info', anchorId, retry) {
  const dialog = elements['booking-management-dialog'];
  const status = elements['patient-status'];
  const inLookup = dialog.open && anchorId === 'booking-lookup-status';
  // 視窗關掉以後才失敗的：句子在頁面上，「重試」也要在旁邊。
  const outside =
    !inLookup && retry !== undefined && anchorId === 'booking-lookup-status';
  if (!inLookup) {
    setText(status, text);
    status.dataset.state = tone;
    status.toggleAttribute('data-retry', outside);
    if (outside) addRetry(status, retry);
    syncStatusVisibility();
  }
  const target = anchorId === undefined ? undefined : elements[anchorId];
  if (inlineStatus !== undefined && inlineStatus !== target) {
    inlineStatus.hidden = true;
    inlineStatus.textContent = '';
  }
  inlineStatus = target;
  if (target !== undefined) {
    setText(target, text);
    // 找不到預約：號碼做成按鈕，不用回頭找。
    if (text === PATIENT_LOOKUP_ERROR)
      target.innerHTML = assertRenderable(
        sentence(text) + callButton('secondary')
      );
    target.dataset.state = tone;
    target.removeAttribute('data-unsure');
    target.hidden = false;
  }
  if (retry !== undefined) addRetry(target ?? status, retry);
}

// 問題處理好了，就把說明收掉；看不到的主狀態留著同一句，回到第一步會再出現。
function clearMessage(id) {
  elements[id].toggleAttribute('hidden', true);
  elements[id].textContent = '';
  elements['patient-status'].textContent = '';
}

function addRetry(box, retry) {
  const button = document.createElement('button');
  // 送出沒成功時，下一步就是重試：自己一整行、最醒目，「送出預約」由樣式退成次要（G1）。
  button.className = `button ${box === elements['patient-submit-status'] ? 'button-primary' : 'button-tertiary'} inline-retry`;
  button.type = 'button';
  button.textContent = '重試';
  button.addEventListener('click', () => retry());
  box.append(' ', button);
}

const callButton = (tone) =>
  `<a class="button button-${tone}" href="${CLINIC.phoneHref}">打電話 <span class="hold">${CLINIC.phoneDisplay}</span></a>`;

// 讀不到時段、沒有時段：一句標題、怎麼辦，再來是整行的按鈕（PATIENT-BOOKING-2026-12-25）。
function notice(box, title, text = '', retry) {
  box.innerHTML = assertRenderable(
    `<strong>${hold(title)}</strong>${text && `<p>${sentence(text)}</p>`}${retry ? '<button class="button button-primary inline-retry" type="button">重試</button>' : ''}${callButton(retry ? 'secondary' : 'primary')}`
  );
  box.querySelector('button')?.addEventListener('click', () => retry());
}
const UNREAD = [
  '現在讀不到<wbr>可以約的<wbr>時間',
  '請按「重試」，或直接打電話給我們。'
];

export {
  message,
  notice,
  callButton,
  syncStatusVisibility,
  UNREAD,
  setText,
  clearMessage,
  phrases
};
