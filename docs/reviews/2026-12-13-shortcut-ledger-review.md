# shortcut 台帳複查（2026-12-13）

- 狀態：提案，待負責人確認。本文件不改台帳任何期限；延期由負責人決定。
- 範圍：[shortcut 台帳](../governance/shortcut-ledger.md) 的 18 筆（複查期限 2026-12-30），依台帳順序逐筆處理。
- 起點：`331d81e0`（分支 `agent/shortcut-ledger-review-1213`，未推送）。
- 證據等級：除表中明寫的單檔 vitest 結果外，皆為 `CODE-ONLY`。瀏覽器、Playwright、Emulator、雲端指令本次皆未執行（`NOT_RUN`，夜間工作單禁止）。
- 資料：全部為合成；表中沒有真實姓名、號碼或密鑰。

決定代號：`upgraded`（限制移除、註解與台帳列一起刪、附會先失敗的測試）、`narrowed`（移除部分限制並附測試，註解改寫後保留）、`extend`（前置條件未成立，只能延期）、`closes-with-pr`（由開著的 PR 解決）、`needs-owner`（需要負責人決定或授權）。「建議期限」只是提案。

| file | decision | reason | evidence | proposed deadline |
| --- | --- | --- | --- | --- |
| `.claude/hooks/guard-commands.mjs` | extend | 守門 hook 以字串正規化比對指令，不是 shell parser：變數與 alias 展開、`xargs`／`find -exec`、`sudo -u` 等包裝選項、其他直譯器執行的程式碼都不展開，第二處註解則是不追蹤之後才被執行的已存訊息。註解寫明的升級條件是「實際觀察到這類繞過」，目前沒有紀錄；底下還有 `settings.json` 的權限規則一層。換成真正的 tokenizer 是改寫一個阻擋型關卡，需要獨立的計畫與審查，不適合在夜間無人值守時做。 | `.claude/hooks/guard-commands.mjs:45`、`:347`；`vitest run .claude/hooks/guard-commands.test.mjs` 293 passed（2026-12-13，本分支） | 2027-03-31（或觀察到繞過時立即升級） |
| `apps/web/public/modules/api-client.js` | closes-with-pr | `asApiClientError` 以 TypeError 訊息的子字串（fetch／network／load failed／connection）判斷斷線，程式錯誤的 TypeError 若訊息恰好含這些字也會被當成可重試的 SERVICE_UNAVAILABLE。PR #719 把比對收窄為整句比對各瀏覽器已知的斷線訊息，但瀏覽器沒有穩定的斷線錯誤型別，所以它保留改寫後的 `shortcut:` 註解；合併後本列仍要留在台帳，只是限制縮小，屆時改寫台帳摘要並另議期限。 | PR #719 OPEN（`gh pr view 719`，2026-12-13），改動 `apps/web/public/modules/api-client.js` 與 `apps/web/src/api-client.test.ts`；現況 `apps/web/public/modules/api-client.js:92-97` | 2027-01-31（#719 合併後複查） |
| `apps/web/public/modules/internal-test-booking-transport.js` | needs-owner | 逾時重送沿用同一把冪等 key 的記錄只放在頁面記憶體（`heldKeys`），5 分鐘內有效，重新整理後就變成新請求，若前一次其實成功可能重複預約。要跨重新整理保留，就得把以請求內容（含病患填寫的欄位）算出的指紋與 key 存進瀏覽器儲存空間，這是在患者裝置留存個資衍生資料的隱私決定，也改變預約寫入路徑的重送行為；需負責人決定是否接受（例如只存不含內容的雜湊與 key、存 sessionStorage、保留時間多長），決定後再實作與測試。PR #719 也改這個檔案，但不動這段限制。 | `apps/web/public/modules/internal-test-booking-transport.js:189-215`（`heldKeys`、`3e5` 毫秒）；PR #719 OPEN 未改此段（`gh pr view 719` 與其 diff，2026-12-13） | 2027-01-31（負責人決定後） |
| `apps/web/public/modules/policy-dialog-content.js` | upgraded | 政策彈窗取回 /privacy 後只把 main 元素送進 DOMParser（Trusted Types 接收點），原本的起始標籤比對 `<main(?:\s[^>]*)?>` 在第一個 > 就結束標籤，若加引號的屬性值含 > 與 `</main>`，取出的標記會被截斷。改為依 HTML 標籤斷詞跳過引號內文字的 `findMainMarkup`，並要求 main 後面接空白、/ 或 >，不會誤認 `<main-nav>`；未加引號的屬性值依規格不能含 >，所以起始標籤的判斷已完整。新單元測試直接讀真正的 `privacy.html`，在 Node 裡跑、不需瀏覽器。 | `apps/web/public/modules/policy-dialog-content.js:76-86`；`vitest run apps/web/src/policy-dialog-content.test.ts` 5 passed，換回舊比對式時 1 failed（引號內含 `</main>` 的案例）；performance-budget、frontend-trust-boundary 測試與 `check:ui`、`check:structure` PASS；`check:perf` NOT_RUN（需 build，交 CI）；e2e `tests/e2e/privacy-policy.spec.ts` NOT_RUN（夜間禁瀏覽器） | —（已升級） |
| `apps/web/public/modules/trusted-html.js` | needs-owner | Trusted Types 的 default policy `assertRenderable` 只做結構檢查：擋可執行標籤，並以 HTML 屬性斷詞找 on* 事件、formaction 與不允許的 URL scheme，本身不是消毒器；今天的安全靠每個插值先經 `escapeHtml`，這個檢查是第二層。註解的升級條件是「要把它當成完整消毒之前」，目前沒有任何呼叫點這樣用，所以條件未成立。真正升級需要完整 HTML parser 或引入 DOMPurify 之類的相依，CSP 與相依政策都要負責人決定，夜間也禁止新增相依；需負責人決定：是否接受這個第二層維持結構檢查（則改為長期延期），或核准引入消毒器相依。 | `apps/web/public/modules/trusted-html.js:53`；`vitest run apps/web/src/trusted-html.test.ts` 90 passed（2026-12-13，本分支） | 2027-03-31（負責人決定後） |
