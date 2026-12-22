// Static content shared by enrollment, sign-in and sensitive-action prompts.
export const totpHelp = `<details class="cp-full">
  <summary>如何使用手機驗證器？</summary>
  <p>手機驗證器 App 會產生 6 位數驗證碼。請下載其中一款：</p>
  <ul>
    <li>Google Authenticator：<a href="https://apps.apple.com/app/google-authenticator/id388497605" target="_blank" rel="noopener noreferrer">iPhone</a>、<a href="https://play.google.com/store/apps/details?id=com.google.android.apps.authenticator2" target="_blank" rel="noopener noreferrer">Android</a></li>
    <li>Microsoft Authenticator：<a href="https://apps.apple.com/app/microsoft-authenticator/id983156458" target="_blank" rel="noopener noreferrer">iPhone</a>、<a href="https://play.google.com/store/apps/details?id=com.azure.authenticator" target="_blank" rel="noopener noreferrer">Android</a></li>
  </ul>
  <ol>
    <li>第一次設定時，在 App 點「＋」→「輸入設定金鑰」。</li>
    <li>帳戶名稱填「一森渼」，金鑰貼上畫面上那串字，類型選「依時間」。</li>
    <li>之後打開 App 找「一森渼」那一列，把 6 位數字填進「驗證碼」欄；數字每 30 秒更新。</li>
  </ol>
  <p>設定沒有成功、畫面又出現新金鑰時，請先刪掉 App 裡原本的「一森渼」，再加新的金鑰。</p>
  <p>換手機或刪除 App 時，請找主管重設。</p>
</details>`;
