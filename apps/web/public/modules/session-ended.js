// 登入中途失效（401）時才由 admin-bootstrap.js 動態載入。卡片本身是 index.html 的
// #session-ended；登出未完成（calPilotOut）另有重試入口，這裡不蓋過它。
export function showSessionEnded(reason) {
  const card = document.getElementById('session-ended');
  if (!card.hidden || sessionStorage.getItem('calPilotOut') === '1') return;
  document.querySelector('.app-shell').remove();
  if (reason === 'disabled')
    card.querySelector('p').textContent = '這個帳號已停用，請聯絡主管。';
  card.querySelector('button').onclick = () => location.reload();
  card.hidden = false;
  card.querySelector('h1').focus();
}
