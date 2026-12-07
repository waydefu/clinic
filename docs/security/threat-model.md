# 威脅模型

**範圍：** 目前只收錄 CI/CD 與部署平面一節。應用程式、資料與身分面的威脅分析散在
[技術安全決策草稿](technical-security-decision-draft-2026-08-23.md)、
[資料分級與欄位清冊](data-classification-and-field-inventory-2026-07-29.md)與
[RBAC 矩陣](../architecture/rbac-matrix.md)，尚未整併成本文件的章節。

**寫法規則：** 本文件只寫通用的威脅類別與**已存在**的控制。尚待修補的缺口與逐項檢查結果屬
[SECURITY.md](../../SECURITY.md) 與稽核紀錄的範圍，不在此公開列出。

## CI/CD 與部署平面

### 資產

- 原始碼與歷史（GitHub repo，`main` 分支）。
- CI 工作流程與其執行身分（[`.github/workflows/`](../../.github/workflows)）。
- 驗證證據（`Verification evidence` 產出的證據、SBOM 與 attestation）。
- 建置產物（Hosting 靜態檔、容器映像）。
- 雲端部署權限與 secret（deploy 憑證、服務帳號、Terraform 狀態）。

### 信任邊界

1. 貢獻者（人或代理）的本機工作樹 ↔ GitHub：只有經 pull request 與必要檢查的變更能進 `main`。
2. 第三方 Actions／套件 ↔ 本 repo 的 CI：外部程式碼在 runner 上執行，視為不受信任的輸入。
3. CI（建置與驗證）↔ 雲端部署：CI 的結果不等於部署授權；部署是另一道人工關卡。
4. 私有 repo ↔ 公開鏡像：只有清理後的內容可出站（見 [public-mirror-sync](../runbooks/public-mirror-sync.md)）。

### 威脅類別與現有控制

| 威脅類別 | 說明 | 現有控制 |
| --- | --- | --- |
| 未經審查的變更進入 `main` | 直接 push、繞過檢查、單人誤合併 | `main` 的 branch protection 要求必要檢查 `Verification evidence`，管理員也適用（register D-013）；代理不得 commit 或 push 到 `main`（[CLAUDE.md](../../CLAUDE.md)）；[CODEOWNERS](../../.github/CODEOWNERS) 宣告歸屬 |
| 供應鏈：第三方 Action 或相依套件被竄改 | 上游被投毒、tag 被改指 | 工作流程內的 Action 以完整 commit SHA 釘版並註明版本；repo 的 Actions 設定只允許 GitHub 官方與登記的 action，且要求完整 SHA 釘版（登記簿 `PHASE1-AUDIT-GOVERNANCE-2026-12-07` 的期望值）；`pnpm` lockfile；`check:supply-chain` 與 [audit-exceptions](../../security/audit-exceptions.json) 的受控例外；SBOM 與 build attestation（[docs/INDEX.md](../INDEX.md) supply-chain 列） |
| 工作流程權限過大或被濫用 | `GITHUB_TOKEN` 權限過寬、不受信任的輸入進入 shell | 工作流程宣告明確的 `permissions` |
| Secret 洩漏 | 憑證、金鑰、測試資料被提交 | CI 內的 gitleaks 掃描與其規則自測（`scripts/run-gitleaks-fixtures.mjs`）；GitHub secret scanning 與 push protection 已開（同上期望值）；[AGENTS.md](../../AGENTS.md) Safety Floor「樹內不放 secret、不放真實資料」；secret 由雲端 secret 管理注入，不入庫 |
| 未授權部署或變更雲端狀態 | 代理或腳本自行 deploy、`terraform apply` | 部署不是 session 的決定：[`guard-commands.mjs`](../../.claude/hooks/guard-commands.mjs) 拒絕 `firebase deploy`、`terraform apply/destroy` 等；每次部署需逐 commit 的明確授權，由人工執行（Safety Floor 第 8 條） |
| 驗證結果被偽造或沿用舊證據 | 以舊綠燈代替本次 commit 的結果 | 證據綁定 exact commit（`Verification evidence`）；證據有時效，不跨 commit 沿用（[CLAUDE.md](../../CLAUDE.md) Verification） |
| 對外鏡像洩漏內部內容 | 鏡像含私人檔案或個資 | 鏡像前的清理與檢查，見 [public-mirror-sync](../runbooks/public-mirror-sync.md) |

### 殘餘風險與邊界

- 本節是控制清單，不是「已驗證有效」的宣稱；各控制的 CI 或實機證據見
  [state/current.md](../state/current.md) 與稽核紀錄。
- 平台層設定（GitHub 組織／repo 設定）的現況以讀回為準，不以本文件為準。
