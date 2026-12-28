// 主題切換：自動（跟隨系統）／淺色／護眼暖色／深色。
// 必須是 <head> 內同步載入的一般 script（CSP 禁止 inline script），
// 在首次繪製前把 data-theme 蓋到 <html> 上，避免主題閃爍。
(() => {
  'use strict';
  const STORAGE_KEY = 'beauessence_theme';
  const PREFERENCES = ['light', 'warm', 'dark', 'auto'];
  const THEME_COLORS = { light: '#155c48', warm: '#1d5c48', dark: '#101714' };
  // 頁面可以在 <html data-default-theme="…"> 宣告「使用者沒選過時的預設」：預約頁
  // 宣告 light（2026-10-19 業主要求與官網同風格）。沒宣告或值不合法就是 warm，
  // 工作臺、隱私權政策與 404 因此維持原樣。使用者自己選過的偏好永遠優先。
  const declared = document.documentElement.getAttribute('data-default-theme');
  const DEFAULT_PREFERENCE = PREFERENCES.includes(declared) ? declared : 'warm';
  const media = window.matchMedia('(prefers-color-scheme: dark)');

  const storedPreference = () => {
    try {
      const value = window.localStorage.getItem(STORAGE_KEY);
      return PREFERENCES.includes(value) ? value : DEFAULT_PREFERENCE;
    } catch {
      return DEFAULT_PREFERENCE;
    }
  };

  const apply = (preference) => {
    const theme =
      preference === 'auto' ? (media.matches ? 'dark' : 'light') : preference;
    document.documentElement.dataset.theme = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta !== null) meta.setAttribute('content', THEME_COLORS[theme]);
  };

  // JS 在跑：樣式先藏「線上預約暫時無法顯示」。主模組（或它用到的檔案）載不到、
  // 或一開始就出錯，才拿掉標記讓它出現。載入失敗的事件不冒泡，要在 capture 階段聽。
  const root = document.documentElement;
  root.toggleAttribute('data-js', true);
  window.addEventListener(
    'error',
    ({ target }) => {
      if (
        target === window ||
        (target instanceof HTMLScriptElement && target.type === 'module')
      )
        root.removeAttribute('data-js');
      // Safari 把預先下載失敗的程式留在記憶體，重新整理還是拿失敗的那一份（WebKit
      // 臭蟲 270357，2026-10-10 才修）。用另一種方式讀一次，那一份就會被換掉。
      else if (
        target instanceof HTMLLinkElement &&
        target.rel === 'modulepreload'
      )
        fetch(target.href).catch(() => {});
    },
    true
  );

  apply(storedPreference());
  media.addEventListener('change', () => apply(storedPreference()));

  document.addEventListener('DOMContentLoaded', () => {
    const picker = document.getElementById('theme-picker');
    if (picker === null) return;
    picker.value = storedPreference();
    picker.addEventListener('change', () => {
      try {
        window.localStorage.setItem(STORAGE_KEY, picker.value);
      } catch {
        /* 無痕模式等情境下不持久化，仍即時套用 */
      }
      apply(picker.value);
    });
  });
})();
