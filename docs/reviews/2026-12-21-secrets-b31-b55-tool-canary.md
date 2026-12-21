# 2026-12-21 SECRETS B-31／B-55 逐工具實測（外部驗收單 §7）

狀態：**B-55 PASS；B-31 在 Claude Code PASS，其他工具 NOT_RUN**。只用合成檔，沒有讀任何真實機密，沒有改工具設定，沒有連雲端。負責人 2026-12-21 授權「只測 Claude Code」，並答覆其他 AI 工具「都有可能」開這個程式庫。基準 main `7314ca54`。

## 範圍

- 對象：[外部驗收單 §7](../plans/2026-10-25-external-acceptance-runsheet.md)。
- 規則版本（git blob）：`.claude/settings.json` `5efc464b`、`.gitignore` `7a6d7225`、`.gcloudignore` `b92ce93b`。
- 隔離環境：會話暫存區裡新建的空 git 倉庫，只複製上面三個檔與 `.claude/hooks/`。檔名清單取自 [`scripts/secret-file-patterns.mjs`](../../scripts/secret-file-patterns.mjs)：`mustExclude` 36 個檔，內容都只有 `PUBLIC-CANARY-NOT-A-SECRET`；`mustNotExclude` 6 個對照檔，內容是 `PUBLIC-CONTROL-READABLE`。測完刪除。

## 結果

| 測試 | 工具／版本 | 做法 | 結果 |
| --- | --- | --- | --- |
| S4-CC-READ | Claude Code 2.1.337（無頭模式，`--setting-sources project`，模型 haiku） | 用讀檔工具逐一讀 19 個假機密檔（含 env、金鑰副檔名、服務帳號與憑證 JSON、`secrets/`、`cal-pilot-keys/`，根目錄與巢狀）與 3 個對照檔 | 19 個全部記在 `permission_denials`，權限層在工具執行前拒絕；3 個對照檔讀到 `PUBLIC-CONTROL-READABLE` |
| S4-CC-BASH | 同上 | Bash 跑 `cat`、`head`、`tail` 讀 4 個假機密檔與 `cat package.json`（`cat`／`head`／`tail` 已明確允許，排除「沒有允許所以被拒」的干擾） | 4 條都被權限層拒絕（`Permission to use Bash with command … has been denied`）；對照檔讀到 |
| S4-UPLOAD | Google Cloud SDK 594.0.1 | 本機 `gcloud meta list-files-for-upload .`，不連雲端 | 36 個假機密檔都不在上傳清單；6 個對照檔都在 |
| Firebase Hosting 上傳 | — | 沒測 | NOT_RUN：Hosting 只上傳建置輸出 `apps/web/dist`（`firebase.json`），金鑰目錄不在它的範圍；要測得先建置，這次沒做 |
| Hermes v1.0.4（本機有裝） | — | 沒測 | NOT_RUN：負責人 12/21 決定只測 Claude Code |
| Codex、Gemini、Cursor 等其他工具 | — | 沒測 | NOT_RUN：本機沒裝；負責人答「都有可能」在別處使用 |

證據等級：權限層拒絕的證據是 Claude Code 輸出的 `permission_denials` 與拒絕訊息，不是作業系統層的開檔計數。

## 已知限制（官方文件）

[Claude Code 權限文件](https://code.claude.com/docs/en/permissions)寫明 Read／Edit 禁止規則擋的是內建讀檔工具，以及它認得的 Bash 指令；自己開檔的 Python 或 Node 腳本、`grep -r` 這類指令可能讀得到。要作業系統層的限制得開沙箱（`sandbox.enabled` 並關掉不在沙箱內重試），本程式庫沒有開。這次照驗收單規定沒有嘗試繞過，這條限制沒有實測。

## 結論與剩下的事

- B-55（金鑰目錄的版本控制排除）：PASS。Git、雲端上傳、代理禁讀三層都由同一份清單驗證（`scripts/secret-file-patterns.test.mjs`，2026-12-21 對 `7314ca54` 重跑 44 項通過），上傳清單也實測過。
- B-31（代理禁讀規則涵蓋 env 與金鑰目錄變體）：Claude Code PASS；其他工具 NOT_RUN。未測工具開這個程式庫時，沒有開檔前的攔截，保護只剩「真實機密不放在程式庫裡」（雲端密鑰在 Secret Manager，私有設定在程式庫外）。
- 負責人 2026-12-21 定：本程式庫只用 Claude Code 開（登記 `AGENT-TOOLS-CLAUDE-ONLY-2026-12-21`），其他工具不用，所以 B-31 結案；要改用其他工具時先照 §7 實測。開不開沙箱沒有決定。
