import { icon } from './icons.js';
import { escapeHtml } from './ui-format.js';

/**
 * 「更多」：少用的動作收在裡面，按了在原地展開。工作臺的預約卡和回診頁共用，樣式在
 * workbench-daily.css 的 .appt-more。一頁有很多顆時帶 `who`，報讀才分得出是誰的。
 */
export const moreHtml = (inner, who = '') =>
  inner === ''
    ? ''
    : `<details class="appt-more" data-card-more><summary class="button appt-card-btn"${who === '' ? '' : ` aria-label="更多，${escapeHtml(who)}"`}>更多<span class="appt-caret" aria-hidden="true">${icon('chevronDown')}</span></summary><div class="appt-more-list">${inner}</div></details>`;
