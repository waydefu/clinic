# 決策登記簿索引（自動產生）

由 `scripts/generate-decision-register-index.mjs` 依 [決策登記簿](phase-1-decision-register.md) 的 `## ` 段落產生，不要手改；登記簿改了就重跑 `node scripts/generate-decision-register-index.mjs`。政策內容與效力只以登記簿本文為準，本表只是查找用。

依登記簿順序。「Status」取段落內第一個 `- Status:` 行；含 `### ` 子條目的段落標「見子條目」；沒有的照實標未標。

| 段落 | 日期 | Status |
| --- | --- | --- |
| CALENDAR-ARCHIVED-DELETE-2026-12-28：封存客人之後，日曆上被刪掉的預約不再問員工 | 2026-12-28 | approved |
| RETENTION-DELETE-MERGED-2026-12-27：永久刪除的範圍包含合併過的紀錄 | 2026-12-27 | approved |
| CALENDAR-REMINDER-TITLE-2026-12-27：回診提醒標題加「待約」、設為空閒 | 2026-12-27 | approved |
| NHI-CARD-CORRECTION-2026-12-27：完成看診之後可以補記或拿掉「未帶健保卡」 | 2026-12-27 | approved |
| FIX-RECORDED-FLAWS-2026-12-27：已記錄的瑕疵不留到下次 | 2026-12-27 | approved |
| UI-RESCORE-WORKBENCH-2026-12-25：重新評分後的修正（工作臺） | 2026-12-25 | approved |
| UI-RESCORE-FIXES-2026-12-25：三個畫面重新評分後的修正（日曆審核） | 2026-12-25 | approved |
| PUBLISH-MERGE-2026-12-25：三個大的網頁程式檔分小檔寫，發布時併回一個檔 | 2026-12-25 | approved |
| NO-SHOW-SPLIT-2026-12-23：「未到」由系統看時間顯示，「爽約」由櫃台確認 | 2026-12-23 | approved |
| IDENTITY-REVIEW-EXITS-2026-12-23：「待櫃台確認」加「不是同一人」「舊資料已刪除」 | 2026-12-23 | approved |
| CALENDAR-EXPIRY-2026-12-23：C1 日曆同步的使用期限延到 2027-03-31 | 2026-12-23 | approved |
| FOLLOW-UP-ENDS-WITH-VISIT-2026-12-23：刪掉「醫師說要回診」的就診，回診資格一起取消 | 2026-12-23 | approved |
| OWNER-CONFIRM-2026-12-23：現行規則頁同步檢查，與五項確認 | 2026-12-23 | approved（標「待確認」的一項是代理補的理解） |
| INTAKE-GUESS-GUARD-2026-12-21：匿名初診不能拿來猜生日 | 2026-12-21 | approved |
| AGENT-TOOLS-CLAUDE-ONLY-2026-12-21：本程式庫只用 Claude Code 開 | 2026-12-21 | approved |
| SIGNOUT-CLEAR-ON-FAILURE-2026-12-21：伺服器結束登入失敗時，照樣清掉這台的登入 | 2026-12-21 | approved |
| OWNER-ANSWERS-2026-12-17：工作臺改版要用到的八條規則 | 2026-12-17 | approved（標「待確認」的細節尚未逐項確認） |
| SCHEDULE-CLOSURE-2026-12-17：某天某段不開放預約 | 2026-12-17 | approved（標「待確認」的細節：合併本條時由負責人確認） |
| CONTACT-TASKS-2026-12-17：要聯絡的客人清單 | 2026-12-17 | approved（標「待確認」的細節：合併本條時由負責人確認） |
| SURGERY-RULES-2026-12-14：手術排程的已定規則（補登，尚未動工） | 2026-12-14 | approved（規則；實作：deferred） |
| BOOKING-HORIZON-2026-12-17：客人自己約最遠 3 個月，櫃台不限 | 2026-12-17 | approved（標「待確認」的細節：合併本條時由負責人確認） |
| STAFF-STEP-UP-2026-12-17：登入只用 Google，敏感操作由後端檢查驗證碼 | 2026-12-17 | approved（負責人 2026-12-17 同意合併；標「待確認」的細節尚未逐項確認） |
| PHONE-FORMAT-2026-12-14：本國手機格式 | 2026-12-14 | approved（負責人 2026-12-17 同意合併；標「待確認」的細節尚未逐項確認） |
| CALENDAR-KEEP-EVENTS-2026-12-15：日曆事件不刪之後，各文件的字面對齊 | 2026-12-15 | approved（負責人 2026-12-17 同意合併；標「待確認」的細節尚未逐項確認） |
| MAINTAINER-USAGE-2026-12-15：維護帳號建立的預約不計入診所用量 | 2026-12-15 | approved |
| MAINTAINER-ROLE-2026-12-15：維護者角色、維護者頁與它的權限 | 2026-12-15 | approved |
| SCOPE-GOVERNANCE-2026-12-15：衝突時的先後、範圍加減同一本帳、交付前的攻擊者檢查 | 2026-12-15 | approved |
| DELIVERY-DATE-2026-12-15：交付日由 12/19 改為 12/25 | 2026-12-15 | approved |
| PRODUCT-DIRECTION-2026-12-15：第一期的定位、設計標準與文件瘦身 | 2026-12-15 | approved |
| DEMO-FOLLOWUP-2026-12-15：演示需求的後續答覆（諮詢師、Google 日曆 App、到診確認框、敏感操作驗證） | 2026-12-15 | approved |
| PERF-W12-FIXES-BUDGET-2026-12-14：W12 修復合併後 /index.html 的 script 預算 | 2026-12-14 | approved |
| DEMO-RESULT-2026-12-14：演示驗收記 DEFER；12/19 前完成產品，hold PR 審查通過即合併 | 2026-12-14 | approved |
| DEMO-REQUESTS-2026-12-14：演示提出的預約頁、工作臺、日曆需求與五項決定 | 2026-12-14 | approved |
| HANDMADE-TITLE-2026-12-14：手建事件轉預約的標題格式（A＋B） | 2026-12-14 | approved |
| SHORTCUT-LEDGER-2026-12-13：shortcut 台帳全部在 2026-12-30 前結清 | 2026-12-13 | approved |
| W12-FIX-DEFAULTS-2026-12-11：W12 修復中的三個預設（負責人 12/14 確認） | 2026-12-11 | approved |
| ACCEPT-DEMO-2026-12-14：業主驗收改為 12/14 在 C1 演示，內部試用延後 | 2026-12-14 | approved |
| OWNER-S1S4-2026-12-09：驗收後工程 S1～S4 的待決事項 O1～O13 | 2026-12-09 | approved |
| POSTACCEPT-EARLY-2026-12-09：驗收後的工程提前開工，驗收後才合併 | 2026-12-09 | approved |
| RATIFY-727-2026-12-09：追認 #727 在凍結前合併 | 2026-12-09 | approved |
| LEGAL-BASIS-2026-12-08：預約資料定性與蒐集依據（依法規原文） | 2026-12-08 | approved |
| LAUNCH-SIMPLIFY-2026-12-08：法律審查、網域、委託契約與簽核方式 | 2026-12-08 | approved |
| SHADOW-TRIAL-2026-12-08：副本試營運（真實資料、診所內部、日曆單向唯讀複製）與 AI 去識別讀取界線 | 2026-12-08 | approved（範圍與 12/14 開始日，負責人 2026-12-09「確定為內部試用 12/14 日啟用」；開始日已由 `ACCEPT-DEMO-2026-12-14` 撤回，改為 12/14 演示後再定）。第 5 節的 Canon 治理修訂仍須另開 PR；修訂合併、第 7 節其餘前置條件成立前，不得匯入真實資料。 |
| SCHEDULE-EARLIEST-2026-12-08：計畫上的日期是最晚期限，可以提前做 | 2026-12-08 | approved |
| E2E-WEBKIT-GOTO-ALLOWANCE-2026-12-08：WebKit 首次導覽逾時、重試通過時不擋 CI | 2026-12-08 | approved |
| WEB-BUILD-PROFILE-2026-12-08：網頁建置加 `WEB_BUILD_PROFILE`，production 產物不得含合成模式 | 2026-12-08 | approved |
| SCORECARD-STANDARD-V2-2026-12-07：六體系評估標準 v2.0 取代 v1 | 2026-12-07 | approved（負責人 2026-12-08 審閱 #714 後核准合併，含附錄 B 三個基線值） |
| PERF-W12-POLISH-BUDGET-2026-12-07：W12 外觀修補後重評 /patient.html 與 /index.html 的 stylesheet／total | 2026-12-07 | approved |
| PHASE1-AUDIT-GOVERNANCE-2026-12-07：全面稽核後的負責人決定（自行合併、GitHub 身分、交付範圍） | 2026-12-07 | approved |
| PHASE1-PRICE-TWO-PAYMENTS-2026-12-07：第一期不含官網，總價 75,000 元、改兩期 | 2026-12-07 | approved（外部合約待雙方簽署） |
| PHASE1-DOMAIN-DIRECTION-2026-12-06：網域走「新網域、診所名義註冊」 | 2026-12-06 | approved（網域名稱：pending） |
| PHASE1-FIX-PLAN-DECISIONS-2026-12-02：12/2 修補規劃 D1–D13 | 2026-12-02 | approved（D2：前提已實作，#669 合併起生效） |
| PHASE1-DELIVERY-2026-12-02：交接完成日 12/10、窗口就緒即開 | 2026-12-02 | approved |
| VISIT-TRANSITION-TIMING-2026-12-02：爽約、到診的時間規則與月報維護費 | 2026-12-02 | approved（實作隨 H 的 PR） |
| PERF-E2B-BUDGET-2026-12-03：E2b 後重評 /index.html script／total 與 /patient.html stylesheet | 2026-12-03 | approved（數字隨 E2b 的 PR） |
| PERF-W2-WORKBENCH-BUDGET-2026-12-03：W2 工作臺鍵盤與版面後重評 /index.html script／total | 2026-12-03 | approved（數字隨 W2 的 PR） |
| PERF-M-MOTION-BUDGET-2026-12-03：M 動效一致後重評 /index.html script／total | 2026-12-03 | approved（數字隨 M 的 PR） |
| PERF-E3-BUDGET-2026-12-03：E3 預約頁收尾後重評 /patient.html stylesheet／total 與 /index.html script／total | 2026-12-03 | approved（數字隨 E3 的 PR） |
| PERF-E3-W2-MERGE-BUDGET-2026-12-03：E3 合併 W2 之後重評 /index.html script／total | 2026-12-03 | approved（數字隨 E3 的 PR） |
| PERF-DEFERRED-BUDGET-2026-12-02：延後載入預算拆成日曆 session 與商務分頁兩桶 | 2026-12-02 | （未標 Status） |
| PERF-CALENDAR-ON-DEMAND-2026-12-17：日曆審核「用到才載入」的部分另立一桶 | 2026-12-17 | （未標 Status） |
| PERF-SIGN-IN-2026-12-18：登入頁的標誌與描繪動畫另立一桶 | 2026-12-18 | （未標 Status） |
| PERF-CALENDAR-NOTICES-2026-12-18：日曆審核頁的通知區另立一桶 | 2026-12-18 | （未標 Status） |
| PERF-STAFF-STEP-UP-2026-12-21：員工驗證碼的對話框與設定區塊另立一桶 | 2026-12-21 | （未標 Status） |
| PERF-CALENDAR-SESSION-2026-12-21：日曆 session 桶放寬到 68 KiB | 2026-12-21 | approved |
| PERF-BUSINESS-TAB-2026-12-23：商務桶放寬到 15 KiB | 2026-12-23 | approved |
| PHASE1-ART-STANDARD-2026-12-02：美術與版面標準重訂、舊美術技能刪除、手機版細項 | 2026-12-02 | approved（D7、D9、D10、D12 為負責人 2026-12-02 逐項核准；768 寬依已核准的修補規劃 v3.1；標準本身與刪除範圍依標準裁決，隨本 PR 經 repo 審查採用） |
| 2026-11-23 RC 剩餘項目負責人決定（B-35／B-25／B-20／RC-04） | 2026-11-23 | （未標 Status） |
| PATIENT-LOOKUP-RESULT-DISPLAY-2026-12-09：患者查詢結果先顯示遮罩姓名與回診指示 | 2026-12-09 | （未標 Status） |
| STAFF-LIST-PATIENT-DISPLAY-2026-11-23：員工清單顯示全名與完整手機 | 2026-11-23 | （未標 Status） |
| 2026-11-15 官網六項評分修正（第一、二批） | 2026-11-15 | （未標 Status） |
| APPROVAL-RC-2026-11-15B：RC 第二批（11/19 前）其餘 4 題 | 2026-11-15 | （未標 Status） |
| BACKUP-B-2026-11-15：備份保留層級 | 2026-11-15 | （未標 Status） |
| APPROVAL-RC-2026-11-15：RC 第二批（11/19 前）已決部分 | 2026-11-15 | （未標 Status） |
| APPROVAL-RC-2026-11-14：RC 第一批 9 項決定 | 2026-11-14 | （未標 Status） |
| IDENTITY-PRINT-FULL-ID-2026-11-10 | 2026-11-10 | （未標 Status） |
| 2026-11-09 W3 保守工程裁定（待負責人知悉） | 2026-11-09 | （未標 Status） |
| 2026-11-06：合併授權與逐批核准邊界 | 2026-11-06 | （未標 Status） |
| 2026-11-09 SOL-HTML 導向語法工程裁定 | 2026-11-09 | （未標 Status） |
| 2026-11-08 第一階段 11/30 目標定義 | 2026-11-08 | （未標 Status） |
| 2026-11-06：合成日曆 reconciler 正本與刪除邊界 | 2026-11-06 | （未標 Status） |
| 2026-11-04 官網按鈕改淺綠框白底 | 2026-11-04 | （未標 Status） |
| 2026-11-04 官網背景不用單色（療程頁內文鋪背景圖、首頁 FAQ 改漸層） | 2026-11-04 | （未標 Status） |
| 2026-11-03 療程頁「先評估，再選擇」提醒卡配色與預覽頻道部署紀錄 | 2026-11-03 | （未標 Status） |
| 2026-11-02 官網淺色系加中間色帶（首頁與療程頁底色） | 2026-11-02 | （未標 Status） |
| 2026-11-04：INGRESS K6 與 LIST 清單契約 | 2026-11-04 | （未標 Status） |
| 2026-11-04：SOL-CALENDAR-LEASE Gate 2 核准 | 2026-11-04 | （未標 Status） |
| 2026-11-04：D-42 排班發布預約日期界線 | 2026-11-04 | （未標 Status） |
| 2026-11-02：C1 固定前端 host（僅來源修改） | 2026-11-02 | （未標 Status） |
| 2026-11-02 Sol：INGRESS 方案 A 的來源驗收單更正 | 2026-11-02 | （未標 Status） |
| 2026-10-31 Sol：四項來源決定及剩餘等待邊界 | 2026-10-31 | （未標 Status） |
| 2026-10-30 Sol：既有答案更正、滿兩年封存與法條自行查核 | 2026-10-30 | （見子條目） |
| 2026-10-29 Sol：負責人授權 Claude 的工程代決（LEASE gate 1／PRIVACY 準備） | 2026-10-29 | （見子條目） |
| 2026-10-25 官網卡片質感、換頁接續、圖片淡入、每頁獨立標題與官方社群配色 | 2026-10-25 | （未標 Status） |
| 2026-10-24 Sol v2：43 包來源收尾與外部驗收分離 | 2026-10-24 | （見子條目） |
| 2026-10-22 Sol 全局 closeout 與純合成實作範圍核准 | 2026-10-22 | （見子條目） |
| 2026-10-22 Sol 保守版方向與 SUPPLY-ORDER 補登 | 2026-10-22 | （見子條目） |
| 2026-10-20 官網 `/clinic` 改版（#249）不等 C1，準備合併 | 2026-10-20 | （未標 Status） |
| 2026-10-19 預約頁換膚：與官網同風格（共用品牌 token） | 2026-10-19 | （見子條目） |
| 2026-10-19 Phase 0 業主回答與來源凍結候選界線 | 2026-10-19 | （見子條目） |
| 2026-10-18 交付節奏與 Sol／Luna 執行方式 | 2026-10-18 | （未標 Status） |
| 2026-10-12 官網視覺方向 A+B 與「點了才載入」的 Google 地圖 | 2026-10-12 | （未標 Status） |
| 2026-10-12 官網療程插圖替換與素材權利確認 | 2026-10-12 | （未標 Status） |
| 2026-10-11 官網 `/clinic` 改版提前開發與解凍 | 2026-10-11 | （未標 Status） |
| 2026-10-10 官網動效與醫療文案審閱（UI 技能） | 2026-10-10 | （未標 Status） |
| 2026-10-10 開發工具 braces 例外延期 | 2026-10-10 | （未標 Status） |
| 2026-10-10～11 Sol 開工前問答的其餘業主決定（2026-10-14 補登） | 2026-10-10 | （未標 Status） |
| 2026-10-10 身份邊界相關業主決定（Sol 開工前問答） | 2026-10-10 | （未標 Status） |
| 2026-10-05 AUD-01 預約身分上下文隔離 | 2026-10-05 | （未標 Status） |
| 2026-10-04 內部測試路由的隱私告知例外 | 2026-10-04 | （未標 Status） |
| PRIVACY-TEST-URL-WORDING-2026-12-23：測試網址的例外句改成白話 | 2026-12-23 | approved |
| 2026-11-09 員工 session 時效 | 2026-11-09 | （未標 Status） |
| 2026-10-03 員工登入時效（六位驗證方向的對應） | 2026-10-03 | （未標 Status） |
| 2026-11-09 員工登入與七天 session 決定 | 2026-11-09 | （未標 Status） |
| 2026-10-03 重新登入彈窗的瀏覽器隔離設定 | 2026-10-03 | （未標 Status） |
| 2026-10-03 owner verification direction（先記錄，適用範圍待對應） | 2026-10-03 | （未標 Status） |
| 2026-10-03 開發工具 braces 弱點暫時例外 | 2026-10-03 | （未標 Status） |
| 2026-09-22 owner scope overlay（不修改既有 D-series 狀態） | 2026-09-22 | （未標 Status） |
| Recorded inputs | — | （見子條目） |
| 2026-11-07 醫師照片同意紀錄 | 2026-11-07 | 待補同意紀錄 |
| 2026-11-24 商務交付政策對齊外部合約（A-10） | 2026-11-24 | approved |
| 2026-11-25 Drive 交付文件對照決定 | 2026-11-25 | approved |
| 2026-11-28 第一期不做官網 | 2026-11-28 | approved |
| STAFF-READ-QUOTA-2026-11-30 已登入員工讀取改用自己的額度 | 2026-11-30 | approved |
| PHASE1-SCOPE-2026-11-30 第一期交付範圍：預約頁、工作台、日曆雙向同步 | 2026-11-30 | approved（網域：pending） |
| PHASE1-DECISIONS-2026-12-01 第一期員工邏輯、告知、告警與 RC 包去留 | 2026-12-01 | approved |
| PHASE1-BOOKING-ASSISTANT-2026-12-01 約診小編角色與主畫面捷徑 | 2026-12-01 | approved（帳號與人數：pending） |
| PHASE1-CALENDAR-DELIVERY-2026-12-01 交付定義、日曆回寫與網域期限 | 2026-12-01 | approved |
| PHASE2-BACKLOG-2026-12-01 第二期未來規劃 | 2026-12-01 | deferred（第二期候選） |
| PHASE1-GOVERNANCE-2026-12-01 治理審查後的負責人決定 | 2026-12-01 | approved |
| BOOKING-SOCIAL-ICONS-2026-12-01 預約頁社群連結只留官方圖示 | 2026-12-01 | approved |
| C1-WINDOW-FOLLOWUP-2026-12-01 匯出櫃台備註、國定假日休診、合成終止案 | 2026-12-01 | approved |
| C1-W12-FOLLOWUP-2026-12-06 12/6 窗口後的介面決定 | 2026-12-06 | approved |
| BUSINESS-CORRECTIONS-2026-12-23 上線日可更正、終止通知可取消、返還收據可登記多份 | 2026-12-23 | approved |
| PATIENT-BOOKING-2026-12-25 客人預約頁：沒有時段、讀不到時段、完成頁、按鈕高度與國籍位置 | 2026-12-25 | approved |
| COMPLETE-PAGE-2026-12-26 完成頁只留必要的字、加入 Google 日曆的說明、沒有事情要處理的畫面 | 2026-12-26 | approved |
| PATIENT-COPY-2026-12-26 客人預約頁的說明文字：不寫台北時間、健保卡照法規改、其餘縮短 | 2026-12-26 | approved |
| CALENDAR-MOBILE-NAV-2026-12-26 日曆審核的手機版加上工作臺的底部選單 | 2026-12-26 | approved |
| CONSULTANT-AFTER-ARRIVAL-2026-12-26 到診後、看診完成前都可以補選諮詢師 | 2026-12-26 | approved |
| CALENDAR-UNKNOWN-STEPS-2026-12-26 日曆審核看不懂的事件改成步驟單 | 2026-12-26 | approved |
| PERF-CALENDAR-STEPS-2026-12-26 日曆審核的步驟單另立一桶 | 2026-12-26 | approved |
| INK-TINT-2026-12-26 標題與重點字用淡彩漸層，三個畫面一起換 | 2026-12-26 | approved |
| FOLLOWUP-PHONE-MORE-2026-12-26 回診頁手機版把少用的按鈕收進「更多」 | 2026-12-26 | approved |
| PERF-BUDGET-RELAX-2026-12-27 下載量上限可以放寬，每次都要留紀錄 | 2026-12-27 | approved |
| PERF-BUSINESS-TAB-2026-12-27：商務桶放寬到 16 KiB | 2026-12-27 | approved |
| SMALL-LEFTOVERS-2026-12-27 工作臺以前記下的小瑕疵一次清完 | 2026-12-27 | approved |
| CALENDAR-TAIL-2026-12-27 日曆審核剩下的幾項 | 2026-12-27 | approved |
| OWNER-ANSWERS-2026-12-27 已記錄瑕疵的收尾：負責人的答覆 | 2026-12-27 | approved |
| CALENDAR-LEFTOVERS-2026-12-27 日曆審核以前記下的小瑕疵 | 2026-12-27 | approved |
| OWNER-ANSWERS-2026-12-28 預約、客人資料與上線前的題目 | 2026-12-28 | approved |
| STEP-BASELINE-2026-12-28 調整步數標準：櫃台建一筆預約 5 格 | 2026-12-28 | approved |
| OWNER-ANSWERS-2026-12-29 隱私頁的告知文字改六處 | 2026-12-29 | approved |
| Approval record template | — | （未標 Status） |
| E2E-WEBKIT-GOTO-ALLOWANCE-EXT-2026-12-27 WebKit 首次導覽逾時的放行延到 2027-01-31 | 2026-12-27 | approved |
