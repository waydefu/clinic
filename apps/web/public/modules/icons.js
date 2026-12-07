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
  gear: '<circle cx="12" cy="12" r="2.6"/><circle cx="12" cy="12" r="6.2"/><circle cx="12" cy="12" r="8.4" stroke-width="2.6" stroke-linecap="butt" stroke-dasharray="3.3 3.3"/>'
};

export function icon(name) {
  return `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${paths[name]}</svg>`;
}
