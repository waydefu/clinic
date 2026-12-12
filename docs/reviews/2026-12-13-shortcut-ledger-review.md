# shortcut 台帳複查（2026-12-13）

- 狀態：提案，待負責人確認。本文件不改台帳任何期限；延期由負責人決定。
- 範圍：[shortcut 台帳](../governance/shortcut-ledger.md) 的 18 筆（複查期限 2026-12-30），依台帳順序逐筆處理。
- 起點：`331d81e0`（分支 `agent/shortcut-ledger-review-1213`，未推送）。
- 證據等級：除表中明寫的單檔 vitest 結果外，皆為 `CODE-ONLY`。瀏覽器、Playwright、Emulator、雲端指令本次皆未執行（`NOT_RUN`，夜間工作單禁止）。
- 資料：全部為合成；表中沒有真實姓名、號碼或密鑰。

決定代號：`upgraded`（限制移除、註解與台帳列一起刪、附會先失敗的測試）、`narrowed`（移除部分限制並附測試，註解改寫後保留）、`extend`（前置條件未成立，只能延期）、`closes-with-pr`（由開著的 PR 解決）、`needs-owner`（需要負責人決定或授權）。「建議期限」只是提案。

| file | decision | reason | evidence | proposed deadline |
| --- | --- | --- | --- | --- |
