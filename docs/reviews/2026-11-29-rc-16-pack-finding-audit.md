# 16 包 RC finding 盤點（2026-11-29，唯讀）

> **2026-11-30 更新（Claude）**：以下正文是 11/29 的盤點原樣，只改掉未入庫的工作檔路徑。之後 E 類的進度：
>
> - E2-05：#609 統一 CLI 直接執行判定，#614 補符號連結入口。已修。
> - E2-07：#609 核對 snapshot runner 已用 argv 陣列、不經 shell。已滿足。
> - B-45：#610 做 C1 設定契約雙向盤點，#615 補有限別名與動態鍵。已合併；E2-08 依賴照 #610 內文。
> - E3-24、E3-35：#608（文件對帳）未合併。文件寫的續期上限是 2026-11-28，腳本是 2026-12-31，兩者不一致；PR 內文提到的測試也沒有提交。
> - K4、E3-19、D-33、D-41、D-11、D-17：還沒有 PR。
> - D-08：只調查、不實作，調查結果還沒交。
>
> 現況總表見 [RC 交付計畫第九節「總讀回：2026-11-30」](../plans/2026-11-08-phase1-rc-delivery-plan.md)。

- 基準：`origin/main` 於盤點時為 `ffbf34d4`（PR #607 合併）。
- finding 定義：`docs/plans/2026-10-06-sol00-finding-manifest.md`（表格 `| ID | 原 severity | disposition | provenance | 安全摘要 | ...`）。
- 包別狀態：`docs/plans/2026-11-08-phase1-rc-delivery-plan.md` 第四節（約 140～205 行）與第九節「總讀回：2026-11-25」（約 443～530 行）。
- 決定：`docs/product/phase-1-decision-register.md` 2026-11-23 節（B-25、B-20、RC-04）與 D-001～D-003 條目。
- PR：11/20 後合併清單 76 筆、全體合併清單 600 筆（`gh pr list --state merged` 匯出，未入庫）；本報告引用的 PR 皆以 `gh pr view` 驗為 MERGED（#268 為 CLOSED，未用作已修證據）。
- 讀回：`docs/reviews/2026-11-26-c1-freeze-window-readback.md`、`docs/reviews/2026-11-28-c1-window-readback.md`。兩份讀回的表格沒有 finding ID（只有 R5 一處），因此只用來判斷雲端外證狀態。

## 證據等級與限制

- 「ID 明列」：PR 標題或內文直接寫出該 finding ID。
- 「描述相近」：PR 標題沒寫 ID，但描述與 finding 的安全摘要或 11/20 盤點文字相符，未逐行核對程式。
- 「查不到」：已搜尋的地方列在證據欄，沒有找到對應 PR 或程式，不猜測。
- 本次沒有讀各 PR 的 diff，也沒有跑雲端指令。A 類結論的信心以證據欄註明。

## 分類代碼

A 已修（有合併 PR 或程式／測試證據）｜B 只差雲端外證或讀回｜C 只差負責人決定或補件｜D 已決定延 12 月｜E 仍有程式工作｜F 查不到

---

## 1. SOL-CALENDAR-CANDIDATE（1 件）

| finding | 一句話描述 | 分類 | 證據（PR 號／檔案:行） | 還缺什麼 |
|---|---|---|---|---|
| D-33 | 候選拒絕的版本守衛、SoT 恢復與審計動作需決策矩陣驗證 | E | #363（標題 D-33 決策矩陣，ID 明列）、#474（補候選拒絕未授權邊界，描述相近）；`apps/api/src/calendar/calendar-pilot.application-service.test.ts` 內字串 patient 出現 8 次，未找到「不同病患」負向案例 | 不同病患負向矩陣（E）；SCHEDULE／IAM／SESSION 外證（B） |

## 2. SOL-CALENDAR-ENVELOPE（3 件）

| finding | 一句話描述 | 分類 | 證據（PR 號／檔案:行） | 還缺什麼 |
|---|---|---|---|---|
| D-11 | 單頁同步交易缺容量界限、逐事件讀取 | E | #462、#489（避免異常同步頁面靜默遺失事件）、#502（嚴格拒絕非字串事件狀態），皆描述相近，未逐行確認是否涵蓋容量界限 | 確認容量界限；11/20 盤點列的 dead-letter／統計 |
| D-17 | parse failure 計數與交易外 appointment snapshot 時序 | E | #408（guard appointment created during sync，標題描述相近）；parse 計數查不到直接 PR | dead-letter／統計；同步收斂 |
| NEW-09 | 單頁交易 byte／時間 envelope 尚未量測 | B | 查不到量測 PR | 需實測量測值（是否需窗口，查不到定義） |

搜尋備註：`git grep -i -F dead origin/main -- apps/worker/src/calendar-sync` 只找到測試檔中的 deadline 與 deadLettered 字樣，未找到 calendar-sync 的 dead-letter 實作。若實作名稱不同可能漏找。

## 3. SOL-CALENDAR-TESTS（1 件）

| finding | 一句話描述 | 分類 | 證據（PR 號／檔案:行） | 還缺什麼 |
|---|---|---|---|---|
| D-41 | 非建檔測試以共享患者全集為空作斷言，缺隔離契約 | E | #362（標題 D-41，ID 明列）、#467、#490、#503（未匹配事件正反順序不建檔）；`tests/firestore/calendar-stage-d-inbound.test.ts:609` 已有 `['reverse', ['manual-b', 'manual-a']]` 案例 | 獨跑（單檔單獨執行）證據；最終凍結 SHA 證據（B）。11/20 盤點寫「反序」待補，但 :609 已有反序案例，需對照確認 |

## 4. SOL-CLI（3 件）

| finding | 一句話描述 | 分類 | 證據（PR 號／檔案:行） | 還缺什麼 |
|---|---|---|---|---|
| E2-04 | CLI 探測以 POSIX PATH 分隔符，Windows PATH／PATHEXT 不對 | A | #469（明確 PATHEXT 的允許與拒絕，描述相近）；`scripts/cli-on-path.mjs:4,30`（DEFAULT_PATHEXT 與 PATHEXT 讀取）；`scripts/cli-on-path.test.mjs:53,58` | 無 |
| E2-05 | 部分 CLI 以字面 file URL 比較推斷直接執行，Windows 路徑不通 | E | #493（不把目錄誤認為可執行工具，相近）；未逐入口核對 | 其餘 CLI 入口盤點（11/20 盤點列「其餘 CLI 入口」） |
| E2-07 | 舊 snapshot runner 把命令字串拆分後交給 shell | E | #372（cover empty argv preservation，標題 E2-07 ID 明列，但只寫 argv 空值，未明確寫 shell 拆分） | 確認 shell 拆分是否已改為 argv 陣列；`scripts/phase0-snapshot.mjs`、`scripts/historical-artifacts.mjs` |

## 5. SOL-CONFIG（3 件）

| finding | 一句話描述 | 分類 | 證據（PR 號／檔案:行） | 還缺什麼 |
|---|---|---|---|---|
| B-45 | C1 config 契約與 runtime env／secret 消費者需雙向覆蓋 | E | #366（標題 SOL-CONFIG env inventory，ID 明列）、#470（未知設定遮蔽及輸入不變性）、#492（用語法樹盤點環境變數讀取）、#504（盤點解構讀取的環境變數）；`apps/api/src/platform/runtime/c1-required-config.ts:29` | 動態解構與 rest binding；依賴 SOL-IAC-LIFECYCLE（E2-08 仍為 NEEDS_RUNTIME_REPRODUCTION） |
| E1-15 | 日誌遮蔽依名稱正則而非契約秘密分類 | A | #470（補未知設定遮蔽，描述相近） | 無（信心中） |
| E2-09 | 多處固定隔離環境識別值 | A | #366（one isolated project constant，描述相近） | 無（信心中） |

## 6. SOL-HTML（2 件）

| finding | 一句話描述 | 分類 | 證據（PR 號／檔案:行） | 還缺什麼 |
|---|---|---|---|---|
| B-22 | CSP 路徑規則重複與 frame-src 是否為死設定 | C | #479（SOL-HTML 導向語法裁定，相近）；未找到 B-22 的直接 PR；11/20 盤點寫「B-22 重判」 | 重判（判斷性工作，需 Claude 或負責人定案）。完整 HTML parser 淨化列第八節 12 月（D，包級，非本 ID） |
| X-C03 | sanitizer 對 HTML navigation 語法的處理範圍 | A | #485（標題「修正 X-C03 協定」，ID 明列）、#479 | 無 |

## 7. SOL-LIST（3 件）

| finding | 一句話描述 | 分類 | 證據（PR 號／檔案:行） | 還缺什麼 |
|---|---|---|---|---|
| K7 | 內部預約列表固定上限，缺截斷與續讀語義 | A | #448（清單掃描上限後帶 resume cursor，描述相近）、#437（決定）；#605（11/29）改員工清單分段與上限，未引用 K7，需確認是否影響 K7 行為 | 跨包回歸（11/20 盤點）；#605 對照 |
| C07 | UI 把受上限限制的清單數量顯示為完整總數 | A | #482（區分已載入預約與完整搜尋結果，描述相近）| 同區域 #605 回歸 |
| E4-24 | 文件以分頁稱呼固定上限清單，超出現行契約 | A | #448、#482（描述相近，信心中） | 跨包回歸 |

## 8. SOL-PRIVACY（9 件）

| finding | 一句話描述 | 分類 | 證據（PR 號／檔案:行） | 還缺什麼 |
|---|---|---|---|---|
| D-14 | Worker README 對 Calendar PII 的無範圍禁令未反映日曆用途 | A | #365（accurate calendar notice，描述相近） | 無（信心中） |
| D-16 | 候選比對讀取完整患者，只需 enabled patient IDs | A | #365（標題 D-16，ID 明列） | 無 |
| D-30 | 合成候選標籤碰撞 | A | #365（標題 D-30，ID 明列） | 無 |
| E3-05 | 用途資料清冊仍用舊集合與欄位前提 | A | #365（field inventory，描述相近） | 無（信心中） |
| B-21 | 追蹤設定／文件含不必要的環境或個人識別值 | A | #364（replace owner personal contact with role info，描述相近） | 無（信心中） |
| E3-01 | 治理材料含非必要個人聯絡識別 | A | #364（描述相近） | 無（信心中） |
| E3-02 | 隱私草稿的 intake 欄位與現行不符 | A | #365（draft intake list，描述相近） | 無（信心中） |
| E3-03 | 隱私揭露與 Calendar 投影欄位不一致 | A | #365（accurate calendar notice，描述相近） | 無（信心中） |
| E4-10 | 公開材料的個人聯絡識別需以去識別證據關帳 | C | #364、#515（隱私政策 v1.0 RC 草稿）、#517（11/19 批次核准）；決定登記 D-001 寫「登記全名與信箱地址待負責人提供；在此之前隱私政策不得發布」 | 負責人補 D-001（對外登記全名與公用信箱）與 D-002（Google 資料處理附約確認）。正式發布與法律審查列 12 月（D，包級） |

## 9. SOL-RETURN（3 件）

| finding | 一句話描述 | 分類 | 證據（PR 號／檔案:行） | 還缺什麼 |
|---|---|---|---|---|
| K4 | 限流文件鍵截斷可能碰撞，缺期限清除與爭用回應契約 | E | #481、#485（已補舊鍵碰撞測試，11/20 盤點）；#419（bound rotating lookup identities by source，為 K1 額外回歸）；`apps/api/src/firestore/rate-limit.repository.ts` 未找到期限清除契約 | 期限清除與爭用回應契約（程式與測試） |
| D-08 | 回診 lookup 識別鍵缺具金鑰的隱私保護 | E | #419（描述相近，信心低）；查不到直接 PR | 實作；若需新金鑰或設定，須負責人決定（待確認） |
| E3-19 | 限流文件缺同一身分的完整速率參數 | E | #481（文件），未見程式參數補齊 | 補參數與測試 |

## 10. SOL-SESSION-DOCS（4 件）

| finding | 一句話描述 | 分類 | 證據（PR 號／檔案:行） | 還缺什麼 |
|---|---|---|---|---|
| E3-24 | 驗收工作表仍用舊標頭描述已放寬的重新驗證 | E | #360（標題列 E3-24，但標題寫「對齊 12h staff session」，已被 7 天決定取代，**不可直接採信**） | 重新盤點 `docs/plans/2026-10-01-cp-08-regression-evidence-worksheet.md` |
| E3-35 | CAL-PILOT 手冊停在 08-31 等過期內容 | E | #360（標題列 E3-35，同上疑點） | 重新盤點 `docs/runbooks/cal-pilot-30*`（路徑在 plan 中被截斷，需查確切檔名） |
| D-38 | 現行文件的會話期限與實作不一致 | A | #579（標題列 D-38，ID 明列；內容改為 7 天會話期限）；#475、#481 | 無 |
| E3-06 | 生效文件仍記錄過時的會話時限 | A | #579（標題列 E3-06，ID 明列） | 無。C3 七天讀回 #573（11/23）已完成，plan §4 的同步前提已滿足 |

## 11. SOL-INGRESS（6 件）

| finding | 一句話描述 | 分類 | 證據（PR 號／檔案:行） | 還缺什麼 |
|---|---|---|---|---|
| K9 | 隔離測試 gate 以任意非空 emulator 設定替代環境約束 | A | #416（fence loopback emulator bypass，描述相近，信心中） | 無 |
| E1-04 | 部署前登入網域檢查用供應商後綴，非精確主機集合 | F | 查不到直接 PR；#391（pin source boundaries to the authorized fixed host）標題相近，未驗；`scripts/` 內 endsWith 搜尋無對應部署檢查 | 需讀部署腳本後判定 |
| E1-14 | 登入網域來源檢查以子字串存在推斷 | F | 同 E1-04，查不到 | 同上 |
| K6 | 來源 IP 限流未定義 IPv6 前綴等價邊界 | F | 查不到（#458「ingress 轉送位址反例」標題相近，未驗） | 需讀限流程式後判定 |
| B-03 | 公開 ingress 與 proxy header 信任邊界缺部署證明 | B | #385、#390、#391（source-only 固定主機決定）、#521（11/16 唯讀讀回與 Terraform 一致）；11/20 盤點：跨入口同身分桶實發計數與 handler／writer 增量仍為 NOT_PROVEN | 跨入口實發計數（需 C1 入口窗口） |
| X-C06 | 預覽主機判定只排除特定主站，未定義所有主域與核准預覽 | F | 查不到（#571 為 E4-07 預覽 302，不同 finding） | 需讀預覽判定程式後判定 |

## 12. SOL-MAINTENANCE（1 件）

| finding | 一句話描述 | 分類 | 證據（PR 號／檔案:行） | 還缺什麼 |
|---|---|---|---|---|
| E3-07 | runbook 要求先開維護模式，但 gate 尚非 routed control | B | #386（shared expiring admission and drain boundaries）、#405（deny calendar runtime when control is closed）、#447（接上 Firestore 維護控制 reader）、#456（來源盤點）、#523（11/16 API 停寫實測通過）、#525 | worker 端逐 writer 實測；runsheet §5 排空外證（NOT_RUN），需 C1 窗口 |

## 13. SOL-SECRETS（5 件）

| finding | 一句話描述 | 分類 | 證據（PR 號／檔案:行） | 還缺什麼 |
|---|---|---|---|---|
| B-29 | 行級秘密掃描例外的子字串模式未錨定 | A | #277（scope scanner exceptions and root secret boundaries，描述相近） | 無 |
| E1-31 | 追蹤檔掃描依 CWD 取 `git ls-files` 清單 | A | #291（exclude credential directories before content reads，描述相近，信心低） | 無 |
| B-13 | 工作區與 cloud build 排除規則未涵蓋所有憑證檔類型 | A | #291、#320（synthetic secret directory exclusions）、#459（守住日曆金鑰目錄上傳排除宣告） | runsheet §7 本機逐工具 canary 與上傳清單外證（NOT_RUN，B） |
| B-31 | agent 檔案拒絕規則未涵蓋 env 與金鑰目錄變體 | A | #330（declare cal-pilot-keys Read/Edit/Write denies，描述相近） | canary（B） |
| B-55 | 金鑰目錄版本控制排除缺口 | A | #459、#526（11/16 停用三個舊版本，讀回） | canary（B）；負責人重新登入（C，見 runsheet §7） |

## 14. SOL-NOTIFICATION（1 件）

| finding | 一句話描述 | 分類 | 證據（PR 號／檔案:行） | 還缺什麼 |
|---|---|---|---|---|
| B-08 | Pub/Sub 通知身分與 delivery IAM 正確性待 provider 確認 | B | #384（source-only publisher/subscription/DLQ pairing，ID 明列）、#404（reject cross-project publisher）、#407（align external acceptance runsheet）| C1 publisher／IAM／DLQ 外證（B）。另有 ADR 負責人核准（C），見矛盾第 4 項 |

## 15. SOL-QUERY-INDEX（1 件）

| finding | 一句話描述 | 分類 | 證據（PR 號／檔案:行） | 還缺什麼 |
|---|---|---|---|---|
| B-44 | index matrix checker 只驗已列 query，不能單獨證明 query 完整 | C | #414（scan calendar activation query）、#427–#432（characterize 系列）、#495（雙向核對索引清單與定義，ID 相近描述）| 上游 SOL-CONTRACTS／SOL-EXPORT／SOL-TTL 結案；雲端索引部署需負責人核准（Firestore 索引屬雲端狀態） |

## 16. SOL-TTL（3 件）

| finding | 一句話描述 | 分類 | 證據（PR 號／檔案:行） | 還缺什麼 |
|---|---|---|---|---|
| A05 | 回診會話期限以字串儲存，與原生 TTL 型別不一致 | A | #371（return sessions and limiter documents carry a typed purgeAt，標題列 SOL-TTL: A05，ID 明列） | 同 SHA 回歸（驗證工作，不需開窗） |
| B-04 | 限流狀態缺原生期限清除的單一設定權威 | A | #371（標題列 B-04，ID 明列）。注意：#525 的 TTL 讀回是 `bd_export_chunks.purgeAt`，不是限流集合，不能當作 B-04 的雲端證據 | 同 SHA 回歸；上游結案後再回歸 |
| NEW-05 | return-session header 缺 opaque ID 界限 | F | 查不到（#371 標題未列 NEW-05，內容也未描述 header） | 需讀 return-session header 程式後判定 |

---

## 總表

| 包 | 整體判定 | finding 數 | A | B | C | D | E | F |
|---|---|---|---|---|---|---|---|---|
| SOL-CALENDAR-CANDIDATE | 仍有程式工作 | 1 | 0 | 0 | 0 | 0 | 1 | 0 |
| SOL-CALENDAR-ENVELOPE | 混合（程式＋外證） | 3 | 0 | 1 | 0 | 0 | 2 | 0 |
| SOL-CALENDAR-TESTS | 仍有程式工作（小） | 1 | 0 | 0 | 0 | 0 | 1 | 0 |
| SOL-CLI | 混合 | 3 | 1 | 0 | 0 | 0 | 2 | 0 |
| SOL-CONFIG | 混合 | 3 | 2 | 0 | 0 | 0 | 1 | 0 |
| SOL-HTML | 只差決定（B-22 重判） | 2 | 1 | 0 | 1 | 0 | 0 | 0 |
| SOL-LIST | 可結案（待 #605 對照與跨包回歸） | 3 | 3 | 0 | 0 | 0 | 0 | 0 |
| SOL-PRIVACY | 只差決定（D-001／D-002 補件）＋回歸 | 9 | 8 | 0 | 1 | 0 | 0 | 0 |
| SOL-RETURN | 仍有程式工作 | 3 | 0 | 0 | 0 | 0 | 3 | 0 |
| SOL-SESSION-DOCS | 混合 | 4 | 2 | 0 | 0 | 0 | 2 | 0 |
| SOL-INGRESS | 混合（只差外證＋查證） | 6 | 1 | 1 | 0 | 0 | 0 | 4 |
| SOL-MAINTENANCE | 只差外證 | 1 | 0 | 1 | 0 | 0 | 0 | 0 |
| SOL-SECRETS | 只差外證（canary）＋負責人重新登入 | 5 | 5 | 0 | 0 | 0 | 0 | 0 |
| SOL-NOTIFICATION | 只差外證（另有 ADR 決定） | 1 | 0 | 1 | 0 | 0 | 0 | 0 |
| SOL-QUERY-INDEX | 只差決定（雲端索引核准＋上游） | 1 | 0 | 0 | 1 | 0 | 0 | 0 |
| SOL-TTL | 混合（查證＋同 SHA 回歸） | 3 | 2 | 0 | 0 | 0 | 0 | 1 |
| **合計** | | **49** | **25** | **4** | **3** | **0** | **12** | **5** |

注意：D 類在 finding 層為 0；延 12 月的項目屬包層（見「矛盾或疑點」與各包說明）。

分類合計：A 25、B 4、C 3、D 0、E 12、F 5，共 49 件。

## 可直接結案的包

- SOL-LIST：3 件皆有 PR 證據，但 #605（11/29）改了員工清單分段與上限，建議先對照後再結案。

## 仍有程式工作清單（E 類）

| finding | 範圍 | 預估檔案 | 不開窗、不需負責人決定可做？ |
|---|---|---|---|
| D-33 | 不同病患負向矩陣測試 | `apps/api/src/calendar/calendar-pilot.application-service.test.ts` | 可 |
| D-11／D-17 | dead-letter、統計、同步收斂（先確認 dead-letter 是否已存在） | `apps/worker/src/calendar-sync/firestore-calendar-sync.repository.ts`、`google-sync-client.ts` | 大致可；若新增持久化欄位需確認 schema |
| D-41 | 獨跑與反序證據（:609 已有反序案例，先對照） | `tests/firestore/calendar-stage-d-inbound.test.ts` | 可 |
| E2-05 | 其餘 CLI 入口的 file URL 比較 | `scripts/*.mjs`（需先盤點入口） | 可 |
| E2-07 | shell 拆分改 argv 陣列（先確認是否已改） | `scripts/phase0-snapshot.mjs`、`scripts/historical-artifacts.mjs` | 可 |
| B-45 | 動態解構與 rest binding 盤點 | `apps/api/src/platform/runtime/c1-required-config.ts`、`apps/api/src/business-delivery/business-delivery.config.ts` | 可；E2-08（依賴）仍待，需確認依賴是否阻擋 |
| K4、E3-19 | 限流期限清除、爭用回應契約、同身分完整速率參數 | `apps/api/src/firestore/rate-limit.repository.ts`、相關 docs | 可（已有 purgeAt 型別可參考） |
| D-08 | 回診 lookup 識別鍵的金鑰保護 | `apps/api/src/patients/patient-directory.ts` 及相關 | 不確定：若需新金鑰或設定，需負責人決定 |
| E3-24、E3-35 | CP-08 驗收工作表、CAL-PILOT 手冊過期內容 | `docs/plans/2026-10-01-cp-08-regression-evidence-worksheet.md`、`docs/runbooks/cal-pilot-30*` | 可（文件；先以 7 天決定為準，不採信 #360） |

F 類（需先讀程式才能判定，不能歸為 E）：E1-04、E1-14、K6、X-C06、NEW-05。

## 矛盾或疑點

1. **B-05 三處說法不一**：
   - `#586` 內文寫「already satisfied on main」，表示 `verify.yml` 已跑 Terraform mock 測試。
   - plan §4「SOL-CI-IAC」列寫「仍缺 B-05 Terraform plan-only workflow 驗證」。
   - plan §9 同一列寫「B-05 的 plan-only workflow 列 12 月」，§9 的 11/25 追加段又寫「CI B-05 已合併（#584～#586）」。
2. **B-19、B-20 ID 衝突**：`#607` 標題與內文用 B-19、B-20 作 flaky 測試的修補；manifest 中 B-19 是 SOL-SUPPLY 的供應鏈 override 下界，決定登記 2026-11-23 的 B-20 是工具鏈版本政策。同一 ID 有兩種意思。
3. **SOL-SESSION-DOCS 的 E3-24、E3-35**：`#360` 標題寫「對齊 12h staff session」並列 E3-24、E3-35、D-38。但 `#475`、`#481`、`#579` 與決定登記都採 7 天會話。#360 的結論已被取代，plan §4 仍寫 E3-24、E3-35 待盤點。
4. **SOL-NOTIFICATION ADR 路徑**：plan §4 寫「ADR `2026-10-30-sol-notification-design.md`」，實際檔案在 `docs/plans/2026-10-30-sol-notification-design.md`；`docs/adr/` 下查不到。
5. **對帳來源 #268 未合併**：plan §4 多個 DONE-MERGED 包（如 SOL-CALENDAR-WATCH、SOL-CONTRACTS、SOL-RETENTION、SOL-SAST、SOL-VISUAL-EVIDENCE）以「沿用 #268 對帳留言」作證據，但 #268 為 CLOSED 而非 MERGED。本次 16 包不受影響，但這些包的證據鏈不成立。
6. **SOL-INTEGRATION 前後不一**：plan §9 同一節先寫「不在本次 RC 窗口，列 12 月」，11/25 追加段又寫「已合併（#584～#586）」。
7. **#605 未引用 finding ID**：#605（11/29）改員工清單分段與上限，屬 SOL-LIST 相近區域，但 plan §9 寫於它之前，未覆蓋；K7、C07、E4-24 的結案需對照。
8. **SOL-SESSION-DOCS 同步前提**：plan §4 寫「C3 七天實測後同步」。#573（11/23）已有七天到期讀回，11/26 讀回也 PASS，前提已滿足，但 plan 未更新。
9. **TTL 證據混用**：plan §4 把 `#525` 的 TTL 讀回列為 SOL-TTL 的依據，但 `#525` 讀回的是 `bd_export_chunks.purgeAt`，不是限流集合（B-04 所指）。

## 沒有查到或沒有做的事

- 沒有逐行讀各 PR 的 diff 或程式，A 類大多是標題或內文比對，信心已在證據欄標註。
- 沒有讀 manifest 的機器版 JSON（`docs/plans/2026-10-06-sol00-safe-manifest.json`）。
- 沒有跑任何雲端指令（gcloud、firebase、terraform）。
- 沒有讀 11/21 與 11/23 的其他窗口讀回（只讀了 11/26、11/28）。
- dead-letter、K6、E1-04 等的程式搜尋只用 `git grep` 固定字串，可能漏掉改名後的實作。
