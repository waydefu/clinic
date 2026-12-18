// 登入中途失效（401）時才由 admin-bootstrap.js 動態載入。卡片本身是 index.html 的
// #session-ended；登出未完成（calPilotOut）另有重試入口，這裡不蓋過它。
export function showSessionEnded(reason) {
  const card = document.getElementById('session-ended');
  if (!card.hidden || sessionStorage.getItem('calPilotOut') === '1') return;
  if (reason)
    document.getElementById('session-ended-text').textContent = reason;
  // 過期後重新登入是接著做事，不播登入動畫（calendar-pilot-boot.js 讀這個值）。
  sessionStorage.setItem('signinMotion', 'quiet');
  document.querySelector('.app-shell')?.remove();
  // 開著的確認框掛在 body，會蓋住卡片，裡面也可能有患者姓名。
  for (const dialog of document.querySelectorAll('dialog[open]')) {
    dialog.close();
    dialog.remove();
  }
  card.querySelector('button').onclick = () => location.reload();
  card.hidden = false;
  card.querySelector('h1').focus();
}
