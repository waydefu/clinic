// 和 src/calendar-pilot-boot.js 的 showBootFailure 同一句話；這個檔載入不到它。
function showBootFailure() {
  const status = document.getElementById?.('cal-pilot-boot-status');
  if (!status) return;
  status.textContent = '工作臺打不開，請檢查網路後重新整理';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'button button-primary';
  button.textContent = '重新整理';
  button.addEventListener('click', () => location.reload());
  status.append(button);
}

if (
  location.pathname === '/booking' ||
  location.pathname.endsWith('/patient.html')
) {
  document.documentElement.classList.add('synthetic-workbench-ready');
} else {
  const response = await fetch('/v1/calendar-session/client-config', {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' }
  }).catch(() => undefined);

  if (response?.ok === true) {
    document.documentElement.dataset.calendarSessionMode = 'server';
    window.dispatchEvent(new Event('beauessence:calendar-session-enabled'));
    const stylesheet = document.createElement('link');
    stylesheet.rel = 'stylesheet';
    stylesheet.href = './calendar-pilot.css';
    stylesheet.dataset.calendarPilotStyle = '';
    const stylesheetLoaded = new Promise((resolve, reject) => {
      stylesheet.addEventListener('load', resolve, { once: true });
      stylesheet.addEventListener(
        'error',
        () => {
          // A failed link must not satisfy later stylesheet de-duplication.
          stylesheet.remove();
          reject(new Error('CAL-PILOT stylesheet failed to load.'));
        },
        { once: true }
      );
    });
    document.head.append(stylesheet);
    try {
      await stylesheetLoaded;
      // 都確認完了的畫面：不等它，沒下載到只是少了裝飾。
      const banner = document.createElement('link');
      banner.rel = 'stylesheet';
      banner.href = './clear-banner.css';
      // 載到時正按著按鈕，放開才生效。
      const { styleWhenFree } = await import('./modules/press.js');
      styleWhenFree(banner);
      document.head.append(banner);
      await import('./calendar-pilot-client.js');
    } catch (error) {
      showBootFailure();
      throw error;
    }
  } else if (
    ['localhost', '127.0.0.1', '[::1]', '::1'].includes(location.hostname)
  ) {
    document.documentElement.classList.add('synthetic-workbench-ready');
  } else {
    showBootFailure();
  }
}
