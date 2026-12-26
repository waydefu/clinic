// 工作臺的線稿圖示（inline SVG 字串）。取代「把 ✓ ✚ ↻ 這類文字符號塞進圓圈」：
// 符號的墨色位置與大小隨字型而變，圓圈裡永遠偏一點；SVG 由 CSS 置中。
// 慣例同 patient-contact.js：24x24 viewBox、不填色、stroke 走 currentColor（這些屬性寫在 workbench.css 的 svg.icon，省傳輸量）。
const paths = {
  check: '<path d="m5 12.5 4.5 4.5L19 7"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M6 12h12"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.6-5.9"/><path d="M20 4v5h-5"/>',
  alert: '<path d="M12 6v7M12 18h.01"/>',
  arrowRight: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  chevronUp: '<path d="m6 15 6-6 6 6"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  chevronLeft: '<path d="m15 6-6 6 6 6"/>',
  chevronRight: '<path d="m9 6 6 6-6 6"/>',
  pencil: '<path d="M4 20l1-4L16 5l3 3L8 19zM14 7l3 3"/>',
  circle: '<circle cx="12" cy="12" r="8"/>',
  dots: '<path d="M12 5h.01M12 12h.01M12 19h.01"/>',
  calendar:
    '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4"/>',
  day: '<path d="M5 6h3M5 12h3M5 18h3M11 6h8M11 12h8M11 18h5"/>',
  week: '<rect x="3.5" y="5" width="17" height="14" rx="2"/><path d="M3.5 9.5h17M9.2 9.5V19M14.8 9.5V19"/>',
  ret: '<path d="M18.5 8.5A7.5 7.5 0 1 0 19.5 13"/><path d="M19 4v4.5h-4.5"/>',
  sync: '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4M9 14.8l2.2 2.2 3.8-3.8"/>',
  find: '<circle cx="11" cy="11" r="6"/><path d="m15.5 15.5 4 4"/>',
  care: '<path d="M12 19.5S4.5 15 4.5 9.7A4 4 0 0 1 12 7.6a4 4 0 0 1 7.5 2.1C19.5 15 12 19.5 12 19.5z"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5.3h4"/>',
  people:
    '<circle cx="9.5" cy="8.5" r="3.5"/><path d="M3.5 19c.5-3.5 2.7-5 6-5s5.5 1.5 6 5M16 5.5a3.2 3.2 0 0 1 0 6M18 14.5c1.5.7 2.3 2.2 2.5 4.5"/>',
  horn: '<path d="M5 10v4h3l8 4V6L8 10zM19 10.5v3"/>',
  log: '<path d="M6 4h12v16H6zM9 8.5h6M9 12h6M9 15.5h3.5"/>',
  box: '<path d="M12 4v10m-4-4 4 4 4-4M5 16v4h14v-4"/>',
  more: '<path d="M5 7h14M5 12h14M5 17h14"/>',
  bell: '<path d="M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 1.5H5zM10.5 20.5h3"/>',
  me: '<circle cx="12" cy="8.5" r="3.7"/><path d="M5 19.5c.6-3.8 3-5.5 7-5.5s6.4 1.7 7 5.5"/>',
  late: '<path d="M12 3.8 21 19.5H3z"/><path d="M12 10v4.2M12 16.9v.1"/>',
  can: '<circle cx="12" cy="12" r="8.5"/><path d="m9 9 6 6M15 9l-6 6"/>',
  self: '<circle cx="9.5" cy="8.5" r="3.5"/><path d="M3.5 19c.5-3.5 2.7-5 6-5 1 0 1.9.1 2.7.4M15 15l5 5M20 15l-5 5"/>',
  arrived:
    '<path d="M20.2 10.2A8.5 8.5 0 1 1 15.5 4.3"/><path d="m8.5 11.5 3.3 3.3L20.5 6"/>',
  noShow:
    '<circle cx="12" cy="12" r="8.5" stroke-dasharray="3 3.6"/><path d="M8.5 12h7"/>',
  tel: '<path d="M7 4.5h2.5L11 8.5l-2 1.5a10.5 10.5 0 0 0 5 5l1.5-2 4 1.5V17a2 2 0 0 1-2.2 2A14.5 14.5 0 0 1 5 6.7 2 2 0 0 1 7 4.5z"/>',
  print:
    '<path d="M7.5 9V4.5h9V9M7.5 16H5a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-2.5"/><path d="M7.5 13.5h9v6h-9z"/>',
  bin: '<path d="M5 7h14M9.5 7V4.5h5V7M7 7l.8 12.5h8.4L17 7M10.5 10.5v5.5M13.5 10.5v5.5"/>',
  gear: '<circle cx="12" cy="12" r="2.6"/><circle cx="12" cy="12" r="6.2"/><circle cx="12" cy="12" r="8.4" stroke-width="2.6" stroke-linecap="butt" stroke-dasharray="3.3 3.3"/>'
};

export function icon(name) {
  return `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${paths[name]}</svg>`;
}
