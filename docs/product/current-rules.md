# 第一期現行規則（查找用）

> **有出入時以[決策登記簿](phase-1-decision-register.md)為準。** 登記簿是唯一正本，這一頁只是
> 查找用的整理，不核准、不取代任何決定，也不授權部署、雲端變更或使用真實資料。

每個主題只寫現在有效的結論；被取代的舊值、已過期的一次性授權、測試證據與決定的經過都不寫，
要看請點每條後面的原條目。登記簿全部條目的清單在[決策登記簿索引](decision-register-index.md)。

- **整理範圍**：登記簿的全部條目。頁尾記著每一段核對時的內容代碼（畫面上看不到）；登記簿新增或改過
  段落、這一頁沒有重新核對時，`pnpm check:docs` 會失敗並列出是哪幾段。
- **標記**：（待定）還沒決定；（待確認）已寫下但細節還沒經負責人或業主確認；（暫行）先照著做、
  之後可能改；（延後）決定以後再做。沒有標記的是已決定。主聊天裁決的算已定案，負責人可以改。
- **適用環境**：除非寫明正式環境，規則適用於 C1 測試環境與合成資料。
- **同一件事只寫一次**：放在最相關的那一節。例如正式上線條件與內部試用在「範圍、交付與商務」，
  登出在「登入、角色與權限」。
- **怎麼改規則**：先在登記簿新增有日期的條目，再改這裡；不要只改這一頁。改完跑
  `node scripts/confirm-current-rules.mjs`，照它列的段落逐一確認。
- **合併時兩邊都改過登記簿**：頁尾的核對紀錄若有衝突，兩邊的行都留下、只刪衝突標記，再跑同一條指令。

## 目錄

- [範圍、交付與商務](#範圍交付與商務)：第一期做什麼、第一期不做什麼、交付日與驗收、正式上線前要先完成、診所內部試用（副本試營運）、價格與付款、維護費與每月用量、合作終止、診所基本資料
- [手術、薪資與第二期](#手術薪資與第二期)：手術排程（規則已定，尚未動工）、病歷與金流、薪資與抽成、第二期與延後項目
- [客人預約](#客人預約)：怎麼預約、可以約的時間、休診與不開放的時段、一支電話一筆預約、要填的資料、查詢預約與回診、舊客人的比對、取消、改期與爽約、預約完成頁、預約頁的畫面
- [員工工作臺](#員工工作臺)：今天的預約與清單、建立預約與改期、到診、未到、爽約與更正、回診、刪除預約、要聯絡的客人、提醒與待辦、諮詢師與個案管理師、員工備註與「注意」標記、營業時間設定、暫停預約頁、用量、匯出與封存頁、手機捷徑
- [Google 日曆同步](#google-日曆同步)：定位與使用範圍、日曆上的預約長什麼樣、狀態變更與刪除、日曆改動的審核、手建事件轉成預約、同步頻率與異常處理
- [登入、角色與權限](#登入角色與權限)：員工登入、敏感操作與驗證碼、角色與權限、維護者、約診小編、客人的身分確認與次數限制、雲端、GitHub 與 AI 的權限
- [個資、告知與保存](#個資告知與保存)：蒐集依據與法律判斷、告知與隱私政策、保存、封存與刪除、畫面遮罩與不能寫的內容、AI、程式庫與真實資料、醫療廣告與對外內容
- [雲端、部署與備份](#雲端部署與備份)：誰能部署、雲端環境、正式網址、正式上線的條件、備份與還原、告警、日誌與費用、發版與退版
- [開發流程與檢查](#開發流程與檢查)：誰做決定、用什麼工具、合併、主分支保護與 GitHub 設定、指令攔截、檢查與證據、網頁下載量上限、套件安全更新、程式寫法、文件與治理
- [介面、美術與官網](#介面美術與官網)：設計標準與審查、預約頁外觀、工作臺與登入頁、動效、字型與放大、官網

## 範圍、交付與商務

### 第一期做什麼

- **三項核心**：第一期只交付三項：客人預約頁、員工工作臺、Google 日曆與工作臺雙向同步。工作臺的預約變更會寫到日曆；日曆上的改動要員工核准，才會改到預約。（[PRODUCT-DIRECTION-2026-12-15](phase-1-decision-register.md#product-direction-2026-12-15第一期的定位設計標準與文件瘦身)、[PHASE1-SCOPE-2026-11-30](phase-1-decision-register.md#phase1-scope-2026-11-30-第一期交付範圍預約頁工作台日曆雙向同步)、[PHASE1-CALENDAR-DELIVERY-2026-12-01](phase-1-decision-register.md#phase1-calendar-delivery-2026-12-01-交付定義日曆回寫與網域期限)）
- **功能清單**：預約的查詢、建立、改期、取消；日、週行程；營業時間、休診、特殊日期與可約時段；基本回診追蹤；每位員工各自登入並依角色分權限；只能新增、不能刪改的稽核紀錄；日曆雙向同步。（[FS-001 first-stage product scope…](phase-1-decision-register.md#fs-001-first-stage-product-scope--2026-09-11)、[PHASE1-SCOPE-2026-11-30](phase-1-decision-register.md#phase1-scope-2026-11-30-第一期交付範圍預約頁工作台日曆雙向同步)）
- **定位與走向**：目前只服務一間診所，長期走向是診所的營運系統。之後會一直加功能，所以好維護、好新增也是第一期要交的東西。（[PRODUCT-DIRECTION-2026-12-15](phase-1-decision-register.md#product-direction-2026-12-15第一期的定位設計標準與文件瘦身)）
- **範圍加減**：新增和移出都記在同一張清單。新增項目先寫明代價與對交付日的影響，由負責人決定排入、換掉哪一項或排到下一階段；移出項目寫明去處與理由。（[SCOPE-GOVERNANCE-2026-12-15](phase-1-decision-register.md#scope-governance-2026-12-15衝突時的先後範圍加減同一本帳交付前的攻擊者檢查)）

### 第一期不做什麼

- **官網**：第一期不做官網。診所既有官網由原廠商續約維護，它的預約入口由官網廠商改連到本系統的預約頁，本專案不改官網。（[2026-11-28 第一期不做官網](phase-1-decision-register.md#2026-11-28-第一期不做官網)、[PHASE1-SCOPE-2026-11-30](phase-1-decision-register.md#phase1-scope-2026-11-30-第一期交付範圍預約頁工作台日曆雙向同步)）
- **不交付的功能**：薪資與抽成、正式病歷、手術與麻醉、付款退款與結算、進階個案管理、進階報表都不在第一期。程式碼已經存在，也不能因此開啟。（[FS-001 first-stage product scope…](phase-1-decision-register.md#fs-001-first-stage-product-scope--2026-09-11)）
- **系統發訊息**：系統暫時不發 LINE、簡訊或 email 給客人，由員工打電話（延後）。（[PRODUCT-DIRECTION-2026-12-15](phase-1-decision-register.md#product-direction-2026-12-15第一期的定位設計標準與文件瘦身)、[CONTACT-TASKS-2026-12-17](phase-1-decision-register.md#contact-tasks-2026-12-17要聯絡的客人清單)）
- **約診小編**：這個角色已移出驗收範圍，開放日期另排，帳號與人數（待定）。開放前由小編把約診資料傳給櫃台，由櫃台建立。（[PHASE1-FIX-PLAN-DECISIONS-2026-12-02](phase-1-decision-register.md#phase1-fix-plan-decisions-2026-12-02122-修補規劃-d1d13)、[POSTACCEPT-EARLY-2026-12-09](phase-1-decision-register.md#postaccept-early-2026-12-09驗收後的工程提前開工驗收後才合併)、[PHASE1-BOOKING-ASSISTANT-2026-12-01](phase-1-decision-register.md#phase1-booking-assistant-2026-12-01-約診小編角色與主畫面捷徑)）
- **移到 12 月以後的工程項目**：`B-44` 雲端索引部署、`E3-07` 外證、24a 故障注入、`c1-foundation` R2 套用、`SOL-INTEGRATION` 尚未完成的整合驗證與外證，以及合作終止後的資料返還（延後）。（[PHASE1-DECISIONS-2026-12-01](phase-1-decision-register.md#phase1-decisions-2026-12-01-第一期員工邏輯告知告警與-rc-包去留)）
- **委外人員的契約**：櫃台與委外約診人員的委託與保密約定由診所自行處理，不列入本專案的交付與驗收。（[LAUNCH-SIMPLIFY-2026-12-08](phase-1-decision-register.md#launch-simplify-2026-12-08法律審查網域委託契約與簽核方式)）

### 交付日與驗收

- **交付日**：產品完善最晚 2026-12-25（五）完成，包含全面稽核、全面優化，以及 12/14、12/15 登記的演示需求。這是最晚日期，前置條件成立就可以提前做。（[DELIVERY-DATE-2026-12-15](phase-1-decision-register.md#delivery-date-2026-12-15交付日由-1219-改為-1225)、[SCHEDULE-EARLIEST-2026-12-08](phase-1-decision-register.md#schedule-earliest-2026-12-08計畫上的日期是最晚期限可以提前做)）
- **交付不等於正式上線**：這次交付是在 C1 測試環境用合成資料跑通三項核心。正式上線（正式環境、正式日曆、真實資料、隱私政策發布、網域切換）另排日期（待定）。（[PHASE1-CALENDAR-DELIVERY-2026-12-01](phase-1-decision-register.md#phase1-calendar-delivery-2026-12-01-交付定義日曆回寫與網域期限)、[DELIVERY-DATE-2026-12-15](phase-1-decision-register.md#delivery-date-2026-12-15交付日由-1219-改為-1225)）
- **業主驗收狀態**：業主在 12/14 演示時口頭同意，但委託契約還沒簽，所以驗收記為 DEFER（暫緩），等契約簽署後轉為 ACCEPT。（[DEMO-RESULT-2026-12-14](phase-1-decision-register.md#demo-result-2026-12-14演示驗收記-defer1219-前完成產品hold-pr-審查通過即合併)）
- **驗收清單**：業主驗收沿用 CP-10 的 A-01～A-11，只就三項核心與 C1 合成環境簽署，工作臺商務分頁的 A-04、A-06 也算在內。A-10 只有在窗口 2 切換私有設定並讀回雲端硬碟文件時才簽，否則標 BLOCKED。CP-08 只有和三項核心相關的列必過，其他列標 N/A 並寫原因。（[PHASE1-GOVERNANCE-2026-12-01](phase-1-decision-register.md#phase1-governance-2026-12-01-治理審查後的負責人決定)、[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)）
- **版本標籤**：驗收只認明確的 commit，不能用「當時的主分支」代替；上線候選版（RC）標籤只打在驗收通過的那一個精確版本。`0781b358` 不打標籤。（[PHASE1-GOVERNANCE-2026-12-01](phase-1-decision-register.md#phase1-governance-2026-12-01-治理審查後的負責人決定)、[DEMO-RESULT-2026-12-14](phase-1-decision-register.md#demo-result-2026-12-14演示驗收記-defer1219-前完成產品hold-pr-審查通過即合併)）
- **誰簽核**：上線準備與正式網址的簽核是兩方：負責人與業主。（[LAUNCH-SIMPLIFY-2026-12-08](phase-1-decision-register.md#launch-simplify-2026-12-08法律審查網域委託契約與簽核方式)）
- **網域**：正式網域不擋交付，先用現有的測試網址。網域名稱（待定），定案後另外登記。（[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)、[LAUNCH-SIMPLIFY-2026-12-08](phase-1-decision-register.md#launch-simplify-2026-12-08法律審查網域委託契約與簽核方式)、[PHASE1-DOMAIN-DIRECTION-2026-12-06](phase-1-decision-register.md#phase1-domain-direction-2026-12-06網域走新網域診所名義註冊)）

### 正式上線前要先完成

- **三項預約功能**：「某天某段不開放預約」「要聯絡的客人清單」都要在正式上線前完成；沒趕上不影響 12/25 交付，但不能正式上線（待確認）。「客人自己約最遠 3 個月、櫃台不限」也列為正式上線前必須完成，是不是同樣會擋上線（待確認）。（[SCHEDULE-CLOSURE-2026-12-17](phase-1-decision-register.md#schedule-closure-2026-12-17某天某段不開放預約)、[CONTACT-TASKS-2026-12-17](phase-1-decision-register.md#contact-tasks-2026-12-17要聯絡的客人清單)、[BOOKING-HORIZON-2026-12-17](phase-1-decision-register.md#booking-horizon-2026-12-17客人自己約最遠-3-個月櫃台不限)）
- **其他前置項目**：`D-08`、`B-22`、`B-03`、`B-08`；診所登記全名、公用信箱與 Google 資料處理附約（`D-001`／`D-002`）；發布隱私政策；對外 API 入口與來源位址的條件（見原條目）。（[PHASE1-DECISIONS-2026-12-01](phase-1-decision-register.md#phase1-decisions-2026-12-01-第一期員工邏輯告知告警與-rc-包去留)、[APPROVAL-RC-2026-11-15](phase-1-decision-register.md#approval-rc-2026-11-15rc-第二批1119-前已決部分)、[APPROVAL-RC-2026-11-15B](phase-1-decision-register.md#approval-rc-2026-11-15brc-第二批1119-前其餘-4-題)、[WP-B2A lookup limiter under a by…](phase-1-decision-register.md#wp-b2a-lookup-limiter-under-a-bypassable-proxy-chain--2026-09-26)）
- **獨立備份**：正式上線前要在另一家雲端（AWS）有一份獨立的加密備份，並完成一次還原（`GATE-03`）。第一期測試環境不需要。正式發布隱私頁之前，要先決定這一份留多久（待定），再到第四、五、六節補上它、留多久和存放的地點，文字先給負責人看；現在不寫進頁面。（[OWNER-ANSWERS-2026-12-29](phase-1-decision-register.md#owner-answers-2026-12-29-隱私頁的告知文字改六處)、[2026-11-25 Drive 交付文件對照決定](phase-1-decision-register.md#2026-11-25-drive-交付文件對照決定)、[PHASE1-DECISIONS-2026-12-01](phase-1-decision-register.md#phase1-decisions-2026-12-01-第一期員工邏輯告知告警與-rc-包去留)）
- **測試環境的答案不等於正式核准**：C1 測試環境用的規則不會自動變成正式環境的核准。`D-001`～`D-005`、`D-009`、`D-011`、`D-016` 在正式環境都還沒核准（待定）。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)、[APPROVAL-RC-2026-11-14](phase-1-decision-register.md#approval-rc-2026-11-14rc-第一批-9-項決定)）
- **自動封存的排程**：隱私政策寫看診後滿兩年會封存，上線前要把自動封存的排程接好。（[OWNER-ANSWERS-2026-12-27](phase-1-decision-register.md#owner-answers-2026-12-27-已記錄瑕疵的收尾負責人的答覆)）

### 診所內部試用（副本試營運）

- **範圍**：只給診所內部試用，不開放病人預約頁。在診所名下另開新專案，只開員工工作臺，從診所 Google 日曆單向複製、不寫回，期滿刪除副本，也不碰 C1 測試環境。（[SHADOW-TRIAL-2026-12-08](phase-1-decision-register.md#shadow-trial-2026-12-08副本試營運真實資料診所內部日曆單向唯讀複製與-ai-去識別讀取界線)、[ACCEPT-DEMO-2026-12-14](phase-1-decision-register.md#accept-demo-2026-12-14業主驗收改為-1214-在-c1-演示內部試用延後)）
- **開始日**：（待定）。要先取得診所帳號，並且試營運計畫第 7 節的前置條件成立，才定日期。（[ACCEPT-DEMO-2026-12-14](phase-1-decision-register.md#accept-demo-2026-12-14業主驗收改為-1214-在-c1-演示內部試用延後)）
- **真實資料**：先完成治理規則修訂、業主確認、法律意見、委託與監督約定、Google 資料處理附約、合成資料演練等前置條件；完成前不得匯入真實資料。（[SHADOW-TRIAL-2026-12-08](phase-1-decision-register.md#shadow-trial-2026-12-08副本試營運真實資料診所內部日曆單向唯讀複製與-ai-去識別讀取界線)）

### 價格與付款

- **總價**：第一期建置費 NT$75,000（扣繳前），分兩期付，不含官網。外部合約還沒簽署（待確認）。（[PHASE1-PRICE-TWO-PAYMENTS-2026-12-07](phase-1-decision-register.md#phase1-price-two-payments-2026-12-07第一期不含官網總價-75000-元改兩期)）
- **簽約啟動款**：40,000 元，簽約後 7 日內付（待確認）。（[PHASE1-PRICE-TWO-PAYMENTS-2026-12-07](phase-1-decision-register.md#phase1-price-two-payments-2026-12-07第一期不含官網總價-75000-元改兩期)）
- **尾款**：35,000 元。正式開放真實資料預約滿一個日曆月、沒有重大問題、診所負責人確認後 7 日內付（待確認）。（[PHASE1-PRICE-TWO-PAYMENTS-2026-12-07](phase-1-decision-register.md#phase1-price-two-payments-2026-12-07第一期不含官網總價-75000-元改兩期)）
- **上線前不用或終止**：只收 40,000 元；確認驗收後長期沒有上線也算在內（待確認）。（[PHASE1-PRICE-TWO-PAYMENTS-2026-12-07](phase-1-decision-register.md#phase1-price-two-payments-2026-12-07第一期不含官網總價-75000-元改兩期)）
- **責任上限**：合約一般責任上限 96,600 元（待確認）。（[PHASE1-PRICE-TWO-PAYMENTS-2026-12-07](phase-1-decision-register.md#phase1-price-two-payments-2026-12-07第一期不含官網總價-75000-元改兩期)）
- **試用與調整期**：試用 30 天，調整期最多 30 天，兩者都不綁付款。（[2026-11-24 商務交付政策對齊外部合約](phase-1-decision-register.md#2026-11-24-商務交付政策對齊外部合約a-10)、[PHASE1-PRICE-TWO-PAYMENTS-2026-12-07](phase-1-decision-register.md#phase1-price-two-payments-2026-12-07第一期不含官網總價-75000-元改兩期)）
- **以哪份文件為準**：外部合約優先於程式庫裡的商務政策；商務文件以雲端硬碟上的現行原檔為準，不看本機檔案。（[2026-11-24 商務交付政策對齊外部合約](phase-1-decision-register.md#2026-11-24-商務交付政策對齊外部合約a-10)、[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）
- **誰能確認**：正式上線與尾款只有主管能在系統裡確認，維護者不行。工程驗收通過不等於尾款條件成立。（[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)、[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）
- **上線日填錯**：只有主管能更正，要從固定選項選原因、填正確日期並重新驗證。第一次確認的紀錄保留，另加一筆更正紀錄。尾款確認後不能在系統裡更正，要人工處理。（[BUSINESS-CORRECTIONS-2026-12-23](phase-1-decision-register.md#business-corrections-2026-12-23-上線日可更正終止通知可取消返還收據可登記多份)）

### 維護費與每月用量

- **金額與起算**：每月 1,800 元，當月完全沒有使用則 500 元。從正式上線日起算（待確認：外部合約尚未簽署）。（[PHASE1-PRICE-TWO-PAYMENTS-2026-12-07](phase-1-decision-register.md#phase1-price-two-payments-2026-12-07第一期不含官網總價-75000-元改兩期)、[2026-11-24 商務交付政策對齊外部合約](phase-1-decision-register.md#2026-11-24-商務交付政策對齊外部合約a-10)）
- **什麼叫完全沒有使用**：當月沒有員工登入工作臺，也沒有客人完成預約。紀錄有缺漏時不能當成沒有使用，改由人工確認。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）
- **維護帳號不算用量**：維護者與維護名單上的帳號，登入和建立預約都不計入，代診所建立的正式預約也不計入。診所員工與客人建立的預約照常計入，已寫入的紀錄不回頭改。（[MAINTAINER-USAGE-2026-12-15](phase-1-decision-register.md#maintainer-usage-2026-12-15維護帳號建立的預約不計入診所用量)、[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)）
- **結算截止**：以伺服器紀錄為準，月底後 5 天截止。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）
- **月報上的維護費**：維護起算前的月份，以及起算日落在月中的那個月，維護費顯示為空並交人工確認，不按比例計算。（[VISIT-TRANSITION-TIMING-2026-12-02](phase-1-decision-register.md#visit-transition-timing-2026-12-02爽約到診的時間規則與月報維護費)）

### 合作終止

- **終止通知一次一張**：已有進行中的個案就不能再開。通知已開啟、或資料返還後的受控保留期，都算進行中；送交人工結案審查或取消以後就不算，可以再開新的一張。以前同時開著好幾張的照樣看得到，系統不自動取消或結案。（[BUSINESS-CORRECTIONS-2026-12-23](phase-1-decision-register.md#business-corrections-2026-12-23-上線日可更正終止通知可取消返還收據可登記多份)）
- **取消終止通知**：要從固定選項選原因並留下紀錄；已經開始返還資料的不能取消。（[BUSINESS-CORRECTIONS-2026-12-23](phase-1-decision-register.md#business-corrections-2026-12-23-上線日可更正終止通知可取消返還收據可登記多份)）
- **資料返還期間的權限**：終止後最長 30 日內，診所負責人帳號只保留查閱、下載、簽收與交接的權限，簽收之後還留著，到結案或 30 日期滿才撤銷。其他員工與開發者的權限在終止時就撤銷。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)、[2026-11-25 Drive 交付文件對照決定](phase-1-decision-register.md#2026-11-25-drive-交付文件對照決定)）
- **返還的範圍與保管**：封存的客人一起返還；要保存 30 天的那一份由診所自己保管。還沒做。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **簽收**：診所負責人在系統內重新驗證身分後按「已收到」，系統記錄簽收人、時間與檔案指紋。簽收完才進下一步，失敗就延後，費用結清由人處理。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）
- **返還收據可以登記多份**：資料多時分幾份返還，每份匯出只能用在一個個案，受控保留期從最後一份收據起算。結案畫面列出合計涵蓋與中間缺的日期；中間有缺只列出來，不擋結案。（[BUSINESS-CORRECTIONS-2026-12-23](phase-1-decision-register.md#business-corrections-2026-12-23-上線日可更正終止通知可取消返還收據可登記多份)）
- **結案要做完五件事**：資料返還、受控副本保存、備份處置、稽核紀錄處置、帳號權限撤銷。沒有實際做完，不得先記錄為完成。（[C1-WINDOW-FOLLOWUP-2026-12-01](phase-1-decision-register.md#c1-window-followup-2026-12-01-匯出櫃台備註國定假日休診合成終止案)）
- **C1 的合成終止案**：不提前結案，2026-12-28 通知期滿。期滿時系統不會自動結案、停用服務或刪資料；之後另開窗口實際走一次返還，前提是上面的權限規則已先做進系統（延後）。（[C1-WINDOW-FOLLOWUP-2026-12-01](phase-1-decision-register.md#c1-window-followup-2026-12-01-匯出櫃台備註國定假日休診合成終止案)）
- **選更早的匯出**：已簽收的匯出先列最近幾筆，可以按「顯示更多」。（[OWNER-ANSWERS-2026-12-27](phase-1-decision-register.md#owner-answers-2026-12-27-已記錄瑕疵的收尾負責人的答覆)）

### 診所基本資料

- **診所**：一森渼診所，臺北市松山區光復北路 112 號 2 樓，電話 02-2577-1314，免付費電話 0800-000-913。（[Owner answers to the 2026-07-27…](phase-1-decision-register.md#owner-answers-to-the-2026-07-27-requirements-questionnaire)）
- **營業時間**：週三至週五 12:00–20:00，週六 10:00–18:00；週日、週一、週二休診。官網刊登的時間由官網自己更正。（[Opening hours selected; official…](phase-1-decision-register.md#opening-hours-selected-official-site-correction-required---2026-07-28)、[Owner answers to the 2026-07-27…](phase-1-decision-register.md#owner-answers-to-the-2026-07-27-requirements-questionnaire)）

## 手術、薪資與第二期

### 手術排程（規則已定，尚未動工）

- **何時做**：要做時再議（延後）。以下手術規則已經定案，但都還沒做進系統。（[SURGERY-RULES-2026-12-14](phase-1-decision-register.md#surgery-rules-2026-12-14手術排程的已定規則補登尚未動工)、[PRODUCT-DIRECTION-2026-12-15](phase-1-decision-register.md#product-direction-2026-12-15第一期的定位設計標準與文件瘦身)）
- **在哪裡排**：在工作臺排定，客人預約頁不開放。（[SURGERY-RULES-2026-12-14](phase-1-decision-register.md#surgery-rules-2026-12-14手術排程的已定規則補登尚未動工)）
- **開始時間**：週三到週五 12:00、14:00、16:00；週六 10:30、12:00、14:00；也可以自訂。不問手術要多久。（[SURGERY-RULES-2026-12-14](phase-1-decision-register.md#surgery-rules-2026-12-14手術排程的已定規則補登尚未動工)）
- **門診名額**：手術不佔門診預約的名額，那段時間門診照常開放，也不使用「某天某段不開放預約」的功能。（[SURGERY-RULES-2026-12-14](phase-1-decision-register.md#surgery-rules-2026-12-14手術排程的已定規則補登尚未動工)、[SCHEDULE-CLOSURE-2026-12-17](phase-1-decision-register.md#schedule-closure-2026-12-17某天某段不開放預約)）
- **費用欄位**：工作臺分三欄：已付訂金、尾款、總計。（[SURGERY-RULES-2026-12-14](phase-1-decision-register.md#surgery-rules-2026-12-14手術排程的已定規則補登尚未動工)）
- **手術日曆**：另外開一個 Google 日曆，只分享給主管與櫃台，不寫金額。（[SURGERY-RULES-2026-12-14](phase-1-decision-register.md#surgery-rules-2026-12-14手術排程的已定規則補登尚未動工)）
- **誰看得到**：主管與櫃台。約診小編在系統任何地方都看不到手術，伺服器也不會把手術資料送給這個角色。（[SURGERY-RULES-2026-12-14](phase-1-decision-register.md#surgery-rules-2026-12-14手術排程的已定規則補登尚未動工)）
- **備註**：備註可以提到手術，但不寫金額，員工備註欄要有提示。（[SURGERY-RULES-2026-12-14](phase-1-decision-register.md#surgery-rules-2026-12-14手術排程的已定規則補登尚未動工)）
- **動工前要先改規則**：安全底線第 4 條規定病人資料只能放在預約日曆。要開手術日曆，得先修改這一條並經負責人核准。（[SURGERY-RULES-2026-12-14](phase-1-decision-register.md#surgery-rules-2026-12-14手術排程的已定規則補登尚未動工)）
- **還沒回答的問題**：誰可以填手術時間、同一時間有兩台要不要擋、費用的收退規則、手術資料保存多久、是否屬於醫療個資（待定）。（[SURGERY-RULES-2026-12-14](phase-1-decision-register.md#surgery-rules-2026-12-14手術排程的已定規則補登尚未動工)）

### 病歷與金流

- **手術與臨床紀錄**：不在第一期。欄位、保存、更正、匯出與負責醫師決定之前，不得儲存手術、麻醉或臨床追蹤資料（延後）。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)、[IP-001 internal-preproduction an…](phase-1-decision-register.md#ip-001-internal-preproduction-and-internal-test-route--2026-09-13)）
- **付款、退款與員工結算**：不在第一期。帳務權責、對帳與結算來源決定之前，不得儲存金額或結算數字（延後）。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)、[IP-001 internal-preproduction an…](phase-1-decision-register.md#ip-001-internal-preproduction-and-internal-test-route--2026-09-13)）
- **病歷自動列印**：屬於後續加購項目，等診所提供固定格式後再談（延後）。（[FS-001 first-stage product scope…](phase-1-decision-register.md#fs-001-first-stage-product-scope--2026-09-11)）

### 薪資與抽成

- **第一期不做**：薪資與抽成不交付、不顯示，也不新增薪資或付款帳本。（[FS-001 first-stage product scope…](phase-1-decision-register.md#fs-001-first-stage-product-scope--2026-09-11)、[APPROVAL-RC-2026-11-14](phase-1-decision-register.md#approval-rc-2026-11-14rc-第一批-9-項決定)）
- **計算方式**：負責人表達過的方向是業績與抽成以成交金額計算，薪資指標由主管定義，還沒正式核准（待定）。（[Owner answers to the 39-question…](phase-1-decision-register.md#owner-answers-to-the-39-question-decision-list---2026-08-16)、[Owner answers to the 2026-07-27…](phase-1-decision-register.md#owner-answers-to-the-2026-07-27-requirements-questionnaire)、[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）
- **結算期**：期間關帳與鎖定後的調整（延後）。鎖定後的變更只有主管可以核准，這個方向也還沒正式核准（待定）。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)、[Owner answers to the 39-question…](phase-1-decision-register.md#owner-answers-to-the-39-question-decision-list---2026-08-16)、[Owner answers to the 2026-07-27…](phase-1-decision-register.md#owner-answers-to-the-2026-07-27-requirements-questionnaire)）

### 第二期與延後項目

- **日曆當主要工作區**：讓主管在 Google 日曆上拖動預約，新時段符合工作臺的同一套規則就自動改期，不符合的照舊送審；列為第二期候選（延後）。開工前要另外決定，並看業主交付後的實際使用方式是否仍需要。（[PHASE2-BACKLOG-2026-12-01](phase-1-decision-register.md#phase2-backlog-2026-12-01-第二期未來規劃)）
- **日曆不能取代工作臺**：即使做了上一項，到診、爽約與更正、完成看診、備註、回診、患者查詢、權限與稽核仍只在工作臺。（[PHASE2-BACKLOG-2026-12-01](phase-1-decision-register.md#phase2-backlog-2026-12-01-第二期未來規劃)）
- **個管指派**：第一期不做，線上工作臺不顯示相關入口（延後）。目前程式把諮詢師和個案管理師當成同一個角色，開放前必須先拆成兩個，屆時另立條目與計畫。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)、[DEMO-FOLLOWUP-2026-12-15](phase-1-decision-register.md#demo-followup-2026-12-15演示需求的後續答覆諮詢師google-日曆-app到診確認框敏感操作驗證)）
- **試用期調整功能**：第一期不採用，2026-12 以後再談（延後）。系統裡的正式批准與寫入功能保持關閉，延到 Stage 3。（[APPROVAL-RC-2026-11-14](phase-1-decision-register.md#approval-rc-2026-11-14rc-第一批-9-項決定)、[負責人決定原文](phase-1-decision-register.md#負責人決定原文)）
- **正式 Google 帳號**：診所的正式 Google 帳號等驗收通過後才開始準備。驗收現在是暫緩；內部試用也要等取得診所帳號才排開始日。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)、[ACCEPT-DEMO-2026-12-14](phase-1-decision-register.md#accept-demo-2026-12-14業主驗收改為-1214-在-c1-演示內部試用延後)）

## 客人預約

### 怎麼預約

- **不用帳號**：客人不用註冊、不用登入、不用收驗證碼。順序是選看診項目、選日期、選時間、填資料、送出；只有按「回診」的客人才要先確認身分。（[WP-B1～B11 signed internal-prepro…](phase-1-decision-register.md#wp-b1b11-signed-internal-preproduction-decisions--2026-09-15)）
- **一次可選多個項目**：一筆預約可以選多項服務，只占一個固定時段，時間不加總。（[APPROVAL-RC-2026-11-14](phase-1-decision-register.md#approval-rc-2026-11-14rc-第一批-9-項決定)、[Owner answers to the 2026-07-27…](phase-1-decision-register.md#owner-answers-to-the-2026-07-27-requirements-questionnaire)、[Owner answers to the 39-question…](phase-1-decision-register.md#owner-answers-to-the-39-question-decision-list---2026-08-16)）
- **療程多久**：止鼾與醫美實際要多久，到診才確認，系統不寫死時間。（[APPROVAL-RC-2026-11-14](phase-1-decision-register.md#approval-rc-2026-11-14rc-第一批-9-項決定)、[Opening hours selected; official…](phase-1-decision-register.md#opening-hours-selected-official-site-correction-required---2026-07-28)）
- **系統故障時**：系統異常，或既有官網的預約按鈕失效時，改用電話預約，電話是 02-2577-1314。（[PHASE1-DECISIONS-2026-12-01](phase-1-decision-register.md#phase1-decisions-2026-12-01-第一期員工邏輯告知告警與-rc-包去留)、[PHASE1-DOMAIN-DIRECTION-2026-12-06](phase-1-decision-register.md#phase1-domain-direction-2026-12-06網域走新網域診所名義註冊)、[APPROVAL-RC-2026-11-14](phase-1-decision-register.md#approval-rc-2026-11-14rc-第一批-9-項決定)、[Owner answers to the 39-question…](phase-1-decision-register.md#owner-answers-to-the-39-question-decision-list---2026-08-16)）
- **正式環境的整體核准**：時段、容量、取消與爽約規則在正式環境的整體核准（待定）；下面各條是第一期目前照著做的答案。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)、[APPROVAL-RC-2026-11-14](phase-1-decision-register.md#approval-rc-2026-11-14rc-第一批-9-項決定)）

### 可以約的時間

- **週六上午**：初診只開 10:30、11:00；回診開 10:15、10:45、11:15、11:45。由主管在營業時間發布，不用改程式。（[OWNER-ANSWERS-2026-12-17](phase-1-decision-register.md#owner-answers-2026-12-17工作臺改版要用到的八條規則)、[DEMO-REQUESTS-2026-12-14](phase-1-decision-register.md#demo-requests-2026-12-14演示提出的預約頁工作臺日曆需求與五項決定)）
- **時段怎麼切**：每格 30 分鐘；初診從整點與 30 分開始，回診從 15 分與 45 分開始。（[HANDMADE-TITLE-2026-12-14](phase-1-decision-register.md#handmade-title-2026-12-14手建事件轉預約的標題格式ab)）
- **每個時段一人**：同一個時段只收一位客人。（[APPROVAL-RC-2026-11-14](phase-1-decision-register.md#approval-rc-2026-11-14rc-第一批-9-項決定)、[BOOKING-HORIZON-2026-12-17](phase-1-decision-register.md#booking-horizon-2026-12-17客人自己約最遠-3-個月櫃台不限)）
- **看診延誤**：由櫃台人工調整；時段之間要不要留緩衝、超時怎麼處理（待定）。（[Owner answers to the 39-question…](phase-1-decision-register.md#owner-answers-to-the-39-question-decision-list---2026-08-16)、[Opening hours selected; official…](phase-1-decision-register.md#opening-hours-selected-official-site-correction-required---2026-07-28)）
- **最早多久前**：客人自己在網路上約，最早只能約兩小時後的時段。員工代約與改期不受這個限制，只是不能約已經開始或過去的時段。（[PHASE1-DECISIONS-2026-12-01](phase-1-decision-register.md#phase1-decisions-2026-12-01-第一期員工邏輯告知告警與-rc-包去留)、[BOOKING-HORIZON-2026-12-17](phase-1-decision-register.md#booking-horizon-2026-12-17客人自己約最遠-3-個月櫃台不限)）
- **最遠多久後**：客人自己約初診、約回診或改期，最遠到三個月後的同一天（含當天），那個月沒有那一天就到月底，一律用台北日期。櫃台與主管代約、改期不限多遠。（[BOOKING-HORIZON-2026-12-17](phase-1-decision-register.md#booking-horizon-2026-12-17客人自己約最遠-3-個月櫃台不限)）
- **三個月怎麼改**：三個月是程式裡的固定值，不做設定畫面（待確認）。（[BOOKING-HORIZON-2026-12-17](phase-1-decision-register.md#booking-horizon-2026-12-17客人自己約最遠-3-個月櫃台不限)）

### 休診與不開放的時段

- **休診日與國定假日**：預設不開放預約，只有主管與維護者可以個別開放。每年實際休哪幾天由負責人決定，在排班的日期例外逐日設休診再發布；第一期不做自動假日清單。（[C1-WINDOW-FOLLOWUP-2026-12-01](phase-1-decision-register.md#c1-window-followup-2026-12-01-匯出櫃台備註國定假日休診合成終止案)、[APPROVAL-RC-2026-11-14](phase-1-decision-register.md#approval-rc-2026-11-14rc-第一批-9-項決定)、[SCHEDULE-CLOSURE-2026-12-17](phase-1-decision-register.md#schedule-closure-2026-12-17某天某段不開放預約)）
- **已定的休診日**：2026 年 12/31；2027 年 1/1、2/4、2/5、2/6、2/7、2/8、2/9、2/10，其中 2/6、2/7 只在那個週末有開診時才設。補假日要不要休診（待定）。（[PHASE1-FIX-PLAN-DECISIONS-2026-12-02](phase-1-decision-register.md#phase1-fix-plan-decisions-2026-12-02122-修補規劃-d1d13)、[DEMO-REQUESTS-2026-12-14](phase-1-decision-register.md#demo-requests-2026-12-14演示提出的預約頁工作臺日曆需求與五項決定)）
- **某天某段不開放**：營業時間可以設某一天的某一段不開放，同一天可以設多段。原因只有會議、休假、教育訓練、其他四種；原因只給員工看，客人只看得到不能約。（[SCHEDULE-CLOSURE-2026-12-17](phase-1-decision-register.md#schedule-closure-2026-12-17某天某段不開放預約)）
- **碰到就不能約**：一格只要和不開放的時段有重疊就不能約，初診、回診、員工代約與改期都一樣。（[SCHEDULE-CLOSURE-2026-12-17](phase-1-decision-register.md#schedule-closure-2026-12-17某天某段不開放預約)）

### 一支電話一筆預約

- **同一支手機號碼**：同一支號碼視為同一人，同時最多一筆還沒到診的未來預約。櫃台代約也一樣，主管不能放行。（[OWNER-S1S4-2026-12-09](phase-1-decision-register.md#owner-s1s4-2026-12-09驗收後工程-s1s4-的待決事項-o1o13)、[APPROVAL-RC-2026-11-14](phase-1-decision-register.md#approval-rc-2026-11-14rc-第一批-9-項決定)）
- **09 和帶國碼的寫法**：台灣手機不管寫成 `09` 開頭，還是帶國碼的 `+8869`、`8869` 開頭，都算同一支；客人自己約、員工代約、改期和查回診的次數都這樣比。少打開頭 0 的 9 碼與其他國家的號碼照舊。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **被擋時的說法**：畫面只說「請來電由櫃台協助」，不說明原因。（[OWNER-S1S4-2026-12-09](phase-1-decision-register.md#owner-s1s4-2026-12-09驗收後工程-s1s4-的待決事項-o1o13)）
- **家人共用手機**：目前一樣會被擋；要不要開例外（待定）。（[POSTACCEPT-EARLY-2026-12-09](phase-1-decision-register.md#postaccept-early-2026-12-09驗收後的工程提前開工驗收後才合併)、[APPROVAL-RC-2026-11-14](phase-1-decision-register.md#approval-rc-2026-11-14rc-第一批-9-項決定)）
- **初診送出次數**：沒登入的客人用同一支電話送初診預約，30 分鐘內最多 3 次，不論成功或失敗。超過時寫要等幾分鐘，等時間到或打電話給診所。這項計數沒有接上時，不接受網路初診。（[INTAKE-GUESS-GUARD-2026-12-21](phase-1-decision-register.md#intake-guess-guard-2026-12-21匿名初診不能拿來猜生日)）
- **初診先查什麼**：先確認時段還開著、這支電話沒有還沒到的預約，兩項都過了才比對舊病人資料。員工代約與已確認身分的回診客人不受影響。沒登入的人不能指定替哪位病人約。（[INTAKE-GUESS-GUARD-2026-12-21](phase-1-decision-register.md#intake-guess-guard-2026-12-21匿名初診不能拿來猜生日)）

### 要填的資料

- **收哪些**：姓名、電話、生日的月和日、國籍（本國或外國）。不收出生年、身分證、護照、LINE ID、性別、從哪裡知道診所、有沒有帶健保卡。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)、[Current synthetic patient identi…](phase-1-decision-register.md#current-synthetic-patient-identity-scope---2026-07-27)）
- **順序**：姓名、國籍、聯絡電話、生日。先選國籍，因為電話怎麼填要看國籍。（[PATIENT-BOOKING-2026-12-25](phase-1-decision-register.md#patient-booking-2026-12-25-客人預約頁沒有時段讀不到時段完成頁按鈕高度與國籍位置)）
- **本國電話**：國籍選本國的，只收 09 開頭的 10 碼手機號碼，不能用市話。客人自己約與員工代約都一樣；只管新建立與之後修改的資料。（[PHONE-FORMAT-2026-12-14](phase-1-decision-register.md#phone-format-2026-12-14本國手機格式)）
- **外國電話**：國籍選外國的，收 8 到 20 碼，可以有 + - ( ) 與空格，並提示對方填含國碼、聯絡得到的電話。（[PHONE-FORMAT-2026-12-14](phase-1-decision-register.md#phone-format-2026-12-14本國手機格式)）
- **輸入細節**：電話可以打空格與「-」，系統只比對數字（待確認）；國籍維持必填（待確認）。（[PHONE-FORMAT-2026-12-14](phase-1-decision-register.md#phone-format-2026-12-14本國手機格式)）
- **客人備註**：最多 120 字，跟著那筆預約保存。「希望當日接受手術」的勾選不保存。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）
- **備註的提醒**：備註欄旁寫明不要寫病情或健康資料，看診時再說。（[PATIENT-COPY-2026-12-26](phase-1-decision-register.md#patient-copy-2026-12-26-客人預約頁的說明文字不寫台北時間健保卡照法規改其餘縮短)、[2026-10-25 官網卡片質感、換頁接續、圖片淡入、每頁獨立…](phase-1-decision-register.md#2026-10-25-官網卡片質感換頁接續圖片淡入每頁獨立標題與官方社群配色)）
- **個資告知**：預約頁沒有告知勾選框；送出鈕上方放一行說明與隱私政策連結，這是告知，不是同意。告知的版本與時間由系統記錄。（[OWNER-ANSWERS-2026-12-17](phase-1-decision-register.md#owner-answers-2026-12-17工作臺改版要用到的八條規則)、[LEGAL-BASIS-2026-12-08](phase-1-decision-register.md#legal-basis-2026-12-08預約資料定性與蒐集依據依法規原文)）
- **測試版的勾選格**：初診和回診都要勾「我了解此頁為測試版本」才能送出。（[OWNER-ANSWERS-2026-12-27](phase-1-decision-register.md#owner-answers-2026-12-27-已記錄瑕疵的收尾負責人的答覆)）

### 查詢預約與回診

- **怎麼確認身分**：用電話加出生月日，不用驗證碼。查不到或填錯，一律顯示同一句話。（[WP-B1～B11 signed internal-prepro…](phase-1-decision-register.md#wp-b1b11-signed-internal-preproduction-decisions--2026-09-15)）
- **查詢次數**：同一支電話 30 分鐘內查錯 3 次，就要等時間到再查；查成功的不算。急的話可以打電話給櫃台。（[WP-B2B lookup identity bucket ke…](phase-1-decision-register.md#wp-b2b-lookup-identity-bucket-keyed-by-phone-only--2026-12-08)）
- **確認後的有效時間**：回診身分確認後，15 分鐘內有效。（[2026-10-10～11 Sol 開工前問答的其餘業主決定](phase-1-decision-register.md#2026-10-1011-sol-開工前問答的其餘業主決定2026-10-14-補登)）
- **查到之後**：先顯示查到的人與醫師的回診指示，客人按「預約回診時段」才進入選時段。（[PATIENT-LOOKUP-RESULT-DISPLAY-2026-12-09](phase-1-decision-register.md#patient-lookup-result-display-2026-12-09患者查詢結果先顯示遮罩姓名與回診指示)）
- **已有回診預約**：直接顯示那一筆，不能重複約。需要回診但還沒約的，才進入選時段。（[WP-B1～B11 signed internal-prepro…](phase-1-decision-register.md#wp-b1b11-signed-internal-preproduction-decisions--2026-09-15)）
- **不用重填**：回診身分確認後沿用原本的姓名、電話與生日。（[WP-B1～B11 signed internal-prepro…](phase-1-decision-register.md#wp-b1b11-signed-internal-preproduction-decisions--2026-09-15)）
- **誰能在網路上約回診**：要有看診紀錄，而且目前有回診資格。員工替舊客人補登的那種約法，客人自己不能用；但補登過的客人沒來或自己取消時，可以自己上網再約（待確認）。（[OWNER-ANSWERS-2026-12-17](phase-1-decision-register.md#owner-answers-2026-12-17工作臺改版要用到的八條規則)、[FOLLOW-UP-ENDS-WITH-VISIT-2026-12-23](phase-1-decision-register.md#follow-up-ends-with-visit-2026-12-23刪掉醫師說要回診的就診回診資格一起取消)）
- **+886 的電話**：查詢時 `+8869` 或 `8869` 開頭的本國手機和 `09` 開頭的算同一支，兩種寫法都會找，只算查一次；其他國家的號碼照舊。（[OWNER-ANSWERS-2026-12-27](phase-1-decision-register.md#owner-answers-2026-12-27-已記錄瑕疵的收尾負責人的答覆)、[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）

### 舊客人的比對

- **電話和生日相同、姓名不同**：方向是先建一筆「待櫃台確認」，由櫃台人工核對後再接到病人資料；這個功能做好之前，身分不明確就不接受預約。待確認資料的保存期限和預約資料相同，誰看得到照員工角色權限；怎麼稽核（待定）。（[2026-10-10 身份邊界相關業主決定](phase-1-decision-register.md#2026-10-10-身份邊界相關業主決定sol-開工前問答)、[所選選項及其範圍](phase-1-decision-register.md#所選選項及其範圍)、[APPROVAL-RC-2026-11-15B](phase-1-decision-register.md#approval-rc-2026-11-15brc-第二批1119-前其餘-4-題)）
- **資料已封存的客人**：再次預約時不會自動復原舊資料，先標成待櫃台確認；櫃台核對、主管或維護者確認復原後，再把新預約接回舊紀錄。（[滿兩年自動封存；可再次取回，不自動永久刪除](phase-1-decision-register.md#滿兩年自動封存可再次取回不自動永久刪除)、[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)）
- **「待櫃台確認」另外兩種處理**：櫃台、主管與維護者可以按「不是同一人」或「舊資料已刪除」，要從固定選項選原因，會留操作紀錄。送出後，同一位客人所有預約的標示一起拿掉。按「不是同一人」後，以後不會因為同一份封存資料再標；按錯沒有復原鈕。還有封存資料在時，不能按「舊資料已刪除」。確認是同一人仍只有主管或維護者可以做。（[IDENTITY-REVIEW-EXITS-2026-12-23](phase-1-decision-register.md#identity-review-exits-2026-12-23待櫃台確認加不是同一人舊資料已刪除)）
- **核對是不是同一個人**：兩位並排寫姓名、電話末 3 碼、生日（月日），只有主管與維護者看得到；姓名不同時多問一句「兩位姓名不同，確定是同一人嗎？合併後拆不開。」。姓名不寫進操作紀錄、系統日誌或網址。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **姓名只差空格**：電話和生日都一樣時，中文姓名只差空格（半形、全形都算）就是同一人；英文姓名不適用。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **確認是同一人之後**：名字留客人這次填的，操作紀錄只記「姓名有換」。時間已過、還沒有結果的舊預約，確認時不算進「最多 2 筆還沒完成的預約」；客人自己約和櫃台代約的上限照舊。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **兩邊都有回診指示**：確認是同一人時，兩邊都還有效才擋下；只有一邊有效，留有效的那一份；兩邊都結束了，留比較新的。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **「待確認的新紀錄」名單**：只列名下還有預約的客人；預約都刪掉的不列，下次再約時會再標出來。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **最早期的舊紀錄**：舊紀錄沒有留下可對應的電話與生日時，客人再約就當新病人另建一筆，不合併，也不反推出生年。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）

### 取消、改期與爽約

- **客人自己取消或改期**：到預約當天早上 10:00 為止，之後要打電話。（[APPROVAL-RC-2026-11-14](phase-1-decision-register.md#approval-rc-2026-11-14rc-第一批-9-項決定)、[IP-001 internal-preproduction an…](phase-1-decision-register.md#ip-001-internal-preproduction-and-internal-test-route--2026-09-13)、[WP-B1～B11 signed internal-prepro…](phase-1-decision-register.md#wp-b1b11-signed-internal-preproduction-decisions--2026-09-15)、[Owner answers to the 39-question…](phase-1-decision-register.md#owner-answers-to-the-39-question-decision-list---2026-08-16)）
- **自己改期怎麼選**：查到預約後按「改期」，用和第二步同一套月曆；點時段會先跳確認框，按「確認改期」才會改。（[PATIENT-BOOKING-2026-12-25](phase-1-decision-register.md#patient-booking-2026-12-25-客人預約頁沒有時段讀不到時段完成頁按鈕高度與國籍位置)）
- **不知道有沒有做成**：寫「還不確定有沒有取消成。請按「重試」，不會重複；離開了請來電 02-2577-1314。」，改期的寫「改成」。只用在結果不明的時候。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **剛被改過的預約**：客人按取消或改期時，那一筆已經和畫面上的不一樣，就不做，寫「這筆預約剛改過，現在是 10月30日 12:15。請看過再決定。」；已經取消的寫「這筆預約已經取消了。」。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **過了 10:00**：由員工人工處理，要寫原因並留紀錄（暫行）。（[IP-001 internal-preproduction an…](phase-1-decision-register.md#ip-001-internal-preproduction-and-internal-test-route--2026-09-13)）
- **沒來的客人**：只記錄，不會自動限制之後的預約。要不要限制，上線前的法規確認時一併決定（待確認）。（[PHASE1-DECISIONS-2026-12-01](phase-1-decision-register.md#phase1-decisions-2026-12-01-第一期員工邏輯告知告警與-rc-包去留)、[APPROVAL-RC-2026-11-14](phase-1-decision-register.md#approval-rc-2026-11-14rc-第一批-9-項決定)）
- **費用**：第一期不收取消或爽約的費用；正式收費與否另議（待定）。（[APPROVAL-RC-2026-11-14](phase-1-decision-register.md#approval-rc-2026-11-14rc-第一批-9-項決定)、[IP-001 internal-preproduction an…](phase-1-decision-register.md#ip-001-internal-preproduction-and-internal-test-route--2026-09-13)）

### 預約完成頁

- **主要資訊**：日期時間放大，當作最重要的內容。不放看診項目、姓名、地址、健保卡說明、英文小標、「提前十分鐘到櫃台」那句，也不放預約末碼。另外只留「要更改或取消，請來電」與按鈕；客人自己改期成功後也一樣。（[COMPLETE-PAGE-2026-12-26](phase-1-decision-register.md#complete-page-2026-12-26-完成頁只留必要的字加入-google-日曆的說明沒有事情要處理的畫面)、[DEMO-REQUESTS-2026-12-14](phase-1-decision-register.md#demo-requests-2026-12-14演示提出的預約頁工作臺日曆需求與五項決定)）
- **加入行事曆**：只有「加入 Google 日曆」一顆按鈕；客人自己的行事曆只標開始時間，寫地址、「請帶健保卡。沒帶先付費，補卡再退。」與來電更改或取消的說明，不寫姓名、看診項目、電話末碼與預約編號。（[PATIENT-COPY-2026-12-26](phase-1-decision-register.md#patient-copy-2026-12-26-客人預約頁的說明文字不寫台北時間健保卡照法規改其餘縮短)、[COMPLETE-PAGE-2026-12-26](phase-1-decision-register.md#complete-page-2026-12-26-完成頁只留必要的字加入-google-日曆的說明沒有事情要處理的畫面)、[DEMO-REQUESTS-2026-12-14](phase-1-decision-register.md#demo-requests-2026-12-14演示提出的預約頁工作臺日曆需求與五項決定)、[OWNER-ANSWERS-2026-12-17](phase-1-decision-register.md#owner-answers-2026-12-17工作臺改版要用到的八條規則)）
- **手機差別**：Android 先開 Google 日曆 App，沒有 App 就留在原頁顯示一行提醒，不開商店也不開網頁版。iPhone 開 Google 日曆，沒有 App 時開網頁版。（[DEMO-FOLLOWUP-2026-12-15](phase-1-decision-register.md#demo-followup-2026-12-15演示需求的後續答覆諮詢師google-日曆-app到診確認框敏感操作驗證)、[DEMO-REQUESTS-2026-12-14](phase-1-decision-register.md#demo-requests-2026-12-14演示提出的預約頁工作臺日曆需求與五項決定)）
- **提醒怎麼寫**：按鈕旁寫「加入 Google 日曆，當天就會有提醒」，不能說診所或系統會提醒；按鈕沒出現就不寫。提醒時間由客人的日曆決定，我方不能指定。系統不發 LINE 或簡訊提醒。（[COMPLETE-PAGE-2026-12-26](phase-1-decision-register.md#complete-page-2026-12-26-完成頁只留必要的字加入-google-日曆的說明沒有事情要處理的畫面)、[DEMO-REQUESTS-2026-12-14](phase-1-decision-register.md#demo-requests-2026-12-14演示提出的預約頁工作臺日曆需求與五項決定)、[PRODUCT-DIRECTION-2026-12-15](phase-1-decision-register.md#product-direction-2026-12-15第一期的定位設計標準與文件瘦身)）
- **重送時改了備註**：以第一次送出的備註為準，完成頁不另外說明。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）

### 預約頁的畫面

- **不認得的網址**：從不是診所提供的網址打開時不能預約，只寫「這個網址不能預約，請改用診所提供的網址，或來電 02-2577-1314。」。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **手機的步驟**：第 2、3 步顯示精簡的「第 2 步，共 3 步」。（[PHASE1-ART-STANDARD-2026-12-02](phase-1-decision-register.md#phase1-art-standard-2026-12-02美術與版面標準重訂舊美術技能刪除手機版細項)、[PHASE1-FIX-PLAN-DECISIONS-2026-12-02](phase-1-decision-register.md#phase1-fix-plan-decisions-2026-12-02122-修補規劃-d1d13)）
- **不寫台北時間**：客人看得到、聽得到的地方都不寫「台北時間」；時間照樣用台北時區計算。員工工作臺與日曆審核不變。（[PATIENT-COPY-2026-12-26](phase-1-decision-register.md#patient-copy-2026-12-26-客人預約頁的說明文字不寫台北時間健保卡照法規改其餘縮短)）
- **健保卡**：寫「請帶健保卡。沒帶先付費，補卡再退。」，不寫「全額自費」。依據是《全民健康保險醫療辦法》第 4 條。（[PATIENT-COPY-2026-12-26](phase-1-decision-register.md#patient-copy-2026-12-26-客人預約頁的說明文字不寫台北時間健保卡照法規改其餘縮短)）
- **說明文字**：能短就短，標題或欄位已經說過的不再寫。看診項目旁不寫「實際時間到診後確認」；查到的預約不寫預約末碼。漏填時寫「請看欄位下面的提示」，不能只靠顏色。（[PATIENT-COPY-2026-12-26](phase-1-decision-register.md#patient-copy-2026-12-26-客人預約頁的說明文字不寫台北時間健保卡照法規改其餘縮短)）
- **按鈕高度**：時段、日期、送出、查詢、重試、打電話、確認這類主要動作至少 56px 高，只限預約頁。（[PATIENT-BOOKING-2026-12-25](phase-1-decision-register.md#patient-booking-2026-12-25-客人預約頁沒有時段讀不到時段完成頁按鈕高度與國籍位置)）
- **沒有時段**：寫「目前沒有可以約的時間，請來電」，下面放打電話按鈕，不重複說。（[PATIENT-BOOKING-2026-12-25](phase-1-decision-register.md#patient-booking-2026-12-25-客人預約頁沒有時段讀不到時段完成頁按鈕高度與國籍位置)）
- **讀不到時段**：標題「現在讀不到可以約的時間」，請客人按「重試」或打電話；沒有網路時請客人連上後再重試。「重試」是主要按鈕。（[PATIENT-BOOKING-2026-12-25](phase-1-decision-register.md#patient-booking-2026-12-25-客人預約頁沒有時段讀不到時段完成頁按鈕高度與國籍位置)）
- **送出時太多人**：第一次送出就被擋，確定沒有建立預約時，說「請稍後再試」；之前那次送出結果不明的，仍說無法確認有沒有建立。（[PATIENT-BOOKING-2026-12-25](phase-1-decision-register.md#patient-booking-2026-12-25-客人預約頁沒有時段讀不到時段完成頁按鈕高度與國籍位置)）
- **選時段那一步**：不放時段規則說明，也不放「目前選擇」提示框。（[C1-W12-FOLLOWUP-2026-12-06](phase-1-decision-register.md#c1-w12-followup-2026-12-06-126-窗口後的介面決定)）
- **先拿掉的醫療廣告用語**：頁尾標語，以及給搜尋引擎看的「止鼾是非侵入性治療」，等診所或法律專業確認後才能放回（待確認）。給搜尋引擎看的服務項目也不寫「醫學美容」。（[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)、[2026-10-25 官網卡片質感、換頁接續、圖片淡入、每頁獨立…](phase-1-decision-register.md#2026-10-25-官網卡片質感換頁接續圖片淡入每頁獨立標題與官方社群配色)）
- **送出逾時後重送**：重新整理頁面再送，也認得出是同一張單；客人的瀏覽器只留不含填寫內容的識別值，保留 5 分鐘。最晚 2026-12-30 前做完。（[SHORTCUT-LEDGER-2026-12-13](phase-1-decision-register.md#shortcut-ledger-2026-12-13shortcut-台帳全部在-2026-12-30-前結清)）

## 員工工作臺

### 今天的預約與清單

- **已結束的收成一行**：今天頁把已經結束的預約收成一行「已結束 N 位」，按了才展開；沒有進行中的預約時直接展開。（[UI-RESCORE-WORKBENCH-2026-12-25](phase-1-decision-register.md#ui-rescore-workbench-2026-12-25重新評分後的修正工作臺)）
- **人數怎麼算**：今天頁與本週頁同一個算法：爽約與取消不算進位數，爽約另外標「爽約 N」。（[UI-RESCORE-WORKBENCH-2026-12-25](phase-1-decision-register.md#ui-rescore-workbench-2026-12-25重新評分後的修正工作臺)）
- **沒有事情要處理與更新不了**：今天沒有預約（或沒有門診）、要追的回診都處理完了，和日曆審核都處理完（大字寫「日曆的變更都處理完了」，小字寫「有新的變更會列在這裡」）同一個樣子：中間是診所的樹，下面一句大字、一行小字，淡彩襯底，沒有外框，不能按；約好了仍用橫幅寫。讀不到新資料時用紅框寫「現在更新不了」和這是幾點的資料，並留「重新整理資料」。（[COMPLETE-PAGE-2026-12-26](phase-1-decision-register.md#complete-page-2026-12-26-完成頁只留必要的字加入-google-日曆的說明沒有事情要處理的畫面)、[CALENDAR-LEFTOVERS-2026-12-27](phase-1-decision-register.md#calendar-leftovers-2026-12-27-日曆審核以前記下的小瑕疵)、[UI-RESCORE-WORKBENCH-2026-12-25](phase-1-decision-register.md#ui-rescore-workbench-2026-12-25重新評分後的修正工作臺)、[SMALL-LEFTOVERS-2026-12-27](phase-1-decision-register.md#small-leftovers-2026-12-27-工作臺以前記下的小瑕疵一次清完)）
- **工作臺的寫法**：日期後面寫「（四）」，單獨說那一天寫「週四」；「工作臺」用臺，其他一般字用台；不寫「掛號別」，欄名寫「看診」，找預約的篩選寫「初診或回診」，內容寫「初診」「回診」；還能約多少一律寫「可約」。（[SMALL-LEFTOVERS-2026-12-27](phase-1-decision-register.md#small-leftovers-2026-12-27-工作臺以前記下的小瑕疵一次清完)）
- **今天頁的「回診待辦」**：膠囊寫「回診待辦」，不是今天有幾位回診客人；320px 的手機只寫「待辦」。（[SMALL-LEFTOVERS-2026-12-27](phase-1-decision-register.md#small-leftovers-2026-12-27-工作臺以前記下的小瑕疵一次清完)）
- **本週頁看哪些時間可約**：手機上按那一天的「可約…」展開，列出可約與固定不開放的時間。（[SMALL-LEFTOVERS-2026-12-27](phase-1-decision-register.md#small-leftovers-2026-12-27-工作臺以前記下的小瑕疵一次清完)）
- **確認框的按鈕**：放棄在左、執行在右；上下排時放棄在上、執行在下，鍵盤順序一樣。（[SMALL-LEFTOVERS-2026-12-27](phase-1-decision-register.md#small-leftovers-2026-12-27-工作臺以前記下的小瑕疵一次清完)）
- **顯示全名與完整手機**：預約相關清單顯示客人全名與完整手機，不遮，手機版的找預約也一樣；初診列印頁與建立預約表單也顯示完整手機。通知列的手機照舊遮住。目前只適用測試環境的假資料。（[STAFF-LIST-PATIENT-DISPLAY-2026-11-23](phase-1-decision-register.md#staff-list-patient-display-2026-11-23員工清單顯示全名與完整手機)、[PATIENT-LOOKUP-RESULT-DISPLAY-2026-12-09](phase-1-decision-register.md#patient-lookup-result-display-2026-12-09患者查詢結果先顯示遮罩姓名與回診指示)、[OWNER-ANSWERS-2026-12-27](phase-1-decision-register.md#owner-answers-2026-12-27-已記錄瑕疵的收尾負責人的答覆)）
- **有預約讀不懂**：工作臺頂端寫「有 N 筆預約讀不懂，沒有列出來。請找維護者。」。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **不顯示預約末碼**：櫃台與主管都看不到預約末碼，只留給開發維運查問題。（[DEMO-REQUESTS-2026-12-14](phase-1-decision-register.md#demo-requests-2026-12-14演示提出的預約頁工作臺日曆需求與五項決定)）
- **每頁筆數**：預約清單每頁最多 50 筆，往下再載；還沒載完時顯示「至少 N 筆」。（[2026-11-04：INGRESS K6 與 LIST 清單契約](phase-1-decision-register.md#2026-11-04ingress-k6-與-list-清單契約)）
- **本週預約**：星期日顯示下一週（下週一起七天）；那個星期日有加開時段時，顯示當週。（[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)）
- **很久以後的預約**：31 天以後的預約也查得到。（[BOOKING-HORIZON-2026-12-17](phase-1-decision-register.md#booking-horizon-2026-12-17客人自己約最遠-3-個月櫃台不限)）
- **封存的客人**：一般搜尋與清單不列出封存的客人，另有受權限保護的查找與復原入口（待確認）。（[滿兩年自動封存；可再次取回，不自動永久刪除](phase-1-decision-register.md#滿兩年自動封存可再次取回不自動永久刪除)）
- **不能列印清單**：工作臺只能列印單張到診單。側欄也不顯示登入員工的姓名。（[OWNER-ANSWERS-2026-12-27](phase-1-decision-register.md#owner-answers-2026-12-27-已記錄瑕疵的收尾負責人的答覆)）

### 建立預約與改期

- **先選日期**：先顯示月曆，可以切換年份和月份，選好日期才列出當天時段。（[DEMO-REQUESTS-2026-12-14](phase-1-decision-register.md#demo-requests-2026-12-14演示提出的預約頁工作臺日曆需求與五項決定)）
- **兩位員工先後改同一筆**：先按的算數，後按的不存，畫面寫現在是什麼、請他看過再按。取消、改期、到診、完成看診、爽約、登錄回診、換諮詢師、刪除紀錄與日曆通知的「知道了」都一樣；一次取消或標記多筆時，被改過的不做、其他照做，結果逐筆寫。別人只改了備註或諮詢師，不會擋住取消、改期與到診。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **舊客人補登**：系統上線前來過的客人，櫃台、主管、維護者可以選「以前來過、系統沒有資料」，填跟初診一樣的基本資料，直接約回診。系統會記下這是補登，不假造過去的初診；名額、重複時段與電話的檢查照舊。（[OWNER-ANSWERS-2026-12-17](phase-1-decision-register.md#owner-answers-2026-12-17工作臺改版要用到的八條規則)）
- **補登的細節**：約診小編不能補登；已經在系統裡報到或看過診的客人不能走補登，要由醫師登錄回診；補登的客人沒來或自己取消時，會列進「要聯絡的客人」，也可以自己上網再約（以上待確認）。（[OWNER-ANSWERS-2026-12-17](phase-1-decision-register.md#owner-answers-2026-12-17工作臺改版要用到的八條規則)）
- **更正姓名、電話與生日**：櫃台、主管與維護者可以在工作臺更正，約診小編不行；送出前新舊並排核對一次。操作紀錄只記改了哪一項，Google 上的標題跟著更新。法律保全中的客人要主管先解除；標著「待櫃台確認」的要先確認身分，才能改電話與生日。更正後的電話和別的客人一樣時，照建立預約的規則。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **約好之後改看診項目**：櫃台、主管與維護者可以在工作臺改，約診小編不行。按「完成看診」之前都可以改，完成之後不能改；操作紀錄寫改之前與改之後的項目，不寫姓名與電話。日曆標題的字有變才跟著更新。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **誰可以取消**：櫃台可以直接取消預約，不必經過主管（暫行）；約診小編不能改期也不能取消。（[Owner build directions, formal a…](phase-1-decision-register.md#owner-build-directions-formal-audit-deferred-to-go-live---2026-07-24)、[PHASE1-BOOKING-ASSISTANT-2026-12-01](phase-1-decision-register.md#phase1-booking-assistant-2026-12-01-約診小編角色與主畫面捷徑)）

### 到診、未到、爽約與更正

- **狀態順序**：預約成立、已到診、看診完成；已到診不等於看診完成。（[WP-B1～B11 signed internal-prepro…](phase-1-decision-register.md#wp-b1b11-signed-internal-preproduction-decisions--2026-09-15)）
- **到診**：只能在預約當天（台北日期）或之後標記。按下去要先確認，確認文字寫出客人與時段。（[VISIT-TRANSITION-TIMING-2026-12-02](phase-1-decision-register.md#visit-transition-timing-2026-12-02爽約到診的時間規則與月報維護費)、[PHASE1-FIX-PLAN-DECISIONS-2026-12-02](phase-1-decision-register.md#phase1-fix-plan-decisions-2026-12-02122-修補規劃-d1d13)、[DEMO-FOLLOWUP-2026-12-15](phase-1-decision-register.md#demo-followup-2026-12-15演示需求的後續答覆諮詢師google-日曆-app到診確認框敏感操作驗證)）
- **確認框會不會拿掉**：先留著；等到診更正上線用過，再決定要不要改成直接變更、可以復原（待定）。（[OWNER-ANSWERS-2026-12-17](phase-1-decision-register.md#owner-answers-2026-12-17工作臺改版要用到的八條規則)、[DEMO-FOLLOWUP-2026-12-15](phase-1-decision-register.md#demo-followup-2026-12-15演示需求的後續答覆諮詢師google-日曆-app到診確認框敏感操作驗證)）
- **到診按錯**：主管與維護者可以在預約當天改回「預約成立」，要選原因並留紀錄，隔天起不能改；櫃台與約診小編不行。原因選項是「按錯人」「客人其實還沒到」（待確認）。（[OWNER-ANSWERS-2026-12-17](phase-1-decision-register.md#owner-answers-2026-12-17工作臺改版要用到的八條規則)）
- **未到**：過了預約時間 30 分鐘、還是「已約」的，系統自動顯示「未到」。只是顯示，不放出時段；客人晚到照常按「到診」，不需要主管。還沒超過 30 分鐘的照常顯示「已約」。（[NO-SHOW-SPLIT-2026-12-23](phase-1-decision-register.md#no-show-split-2026-12-23未到由系統看時間顯示爽約由櫃台確認)）
- **爽約**：櫃台確認客人沒來才算，時段會放出。只能在預約開始時間之後標記。客人事前打電話說不來，走「取消」，不記爽約。（[NO-SHOW-SPLIT-2026-12-23](phase-1-decision-register.md#no-show-split-2026-12-23未到由系統看時間顯示爽約由櫃台確認)、[VISIT-TRANSITION-TIMING-2026-12-02](phase-1-decision-register.md#visit-transition-timing-2026-12-02爽約到診的時間規則與月報維護費)）
- **爽約按錯**：主管與維護者可以在當天（台北時間）改回「預約成立」或「已到診」，原因只有「誤按」「客人遲到但已到」兩種。時段已被別人約走、客人的預約已達上限，或時段已不開放時，不能改回。（[PHASE1-DECISIONS-2026-12-01](phase-1-decision-register.md#phase1-decisions-2026-12-01-第一期員工邏輯告知告警與-rc-包去留)、[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)、[OWNER-ANSWERS-2026-12-17](phase-1-decision-register.md#owner-answers-2026-12-17工作臺改版要用到的八條規則)）
- **已經到診的**：不能標爽約，可以取消（人到了又走）；客人自己在網路上不能取消。到診按錯的，主管或維護者當天先改回還沒到診，再標爽約；隔天才發現的只能取消。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **沒帶健保卡**：完成看診時，可以另外記下「這一次到診沒帶健保卡」；完成之後也可以補記或拿掉，能按「完成看診」的人才能做，每次都留操作紀錄。（[NHI-CARD-CORRECTION-2026-12-27](phase-1-decision-register.md#nhi-card-correction-2026-12-27完成看診之後可以補記或拿掉未帶健保卡)、[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）
- **改回還沒到診之後要打的電話**：原本要打電話通知客人的那一件，自動放回「要聯絡的客人」。（[OWNER-ANSWERS-2026-12-27](phase-1-decision-register.md#owner-answers-2026-12-27-已記錄瑕疵的收尾負責人的答覆)）

### 回診

- **登錄回診**：回診表單不預先勾選，要員工自己選；確認要回診時，可以直接選好回診時段。（[PHASE1-FIX-PLAN-DECISIONS-2026-12-02](phase-1-decision-register.md#phase1-fix-plan-decisions-2026-12-02122-修補規劃-d1d13)、[DEMO-REQUESTS-2026-12-14](phase-1-decision-register.md#demo-requests-2026-12-14演示提出的預約頁工作臺日曆需求與五項決定)、[PHASE1-ART-STANDARD-2026-12-02](phase-1-decision-register.md#phase1-art-standard-2026-12-02美術與版面標準重訂舊美術技能刪除手機版細項)）
- **不需要回診**：只結束目前這次回診追蹤，客人離開「需要回診」清單；病人、預約與歷史紀錄都留著，仍查得到。（[WP-B1～B11 signed internal-prepro…](phase-1-decision-register.md#wp-b1b11-signed-internal-preproduction-decisions--2026-09-15)）
- **刪掉記著「要回診」的就診**：目前的回診資格來自那一筆時，資格一起取消，客人不能再憑它上網約，也不再列在「要聯絡的客人」。刪除前與刪除後畫面都會說明，並留下操作紀錄。（[FOLLOW-UP-ENDS-WITH-VISIT-2026-12-23](phase-1-decision-register.md#follow-up-ends-with-visit-2026-12-23刪掉醫師說要回診的就診回診資格一起取消)）
- **不受影響的情形**：已經約好的回診保留；資格來自別筆較新的就診時不變；刪掉一筆還沒用掉的回診預約，資格還給客人。刪掉已完成的回診，不會自動恢復上一輪的資格。（[FOLLOW-UP-ENDS-WITH-VISIT-2026-12-23](phase-1-decision-register.md#follow-up-ends-with-visit-2026-12-23刪掉醫師說要回診的就診回診資格一起取消)）
- **還是要回診的話**：員工要在留下來的那筆就診重新登錄「要回診」。留下來的回診若被標成爽約，也要先補登錄，才能更正爽約。（[FOLLOW-UP-ENDS-WITH-VISIT-2026-12-23](phase-1-decision-register.md#follow-up-ends-with-visit-2026-12-23刪掉醫師說要回診的就診回診資格一起取消)）

### 刪除預約

- **按鈕放在哪裡**：「刪除紀錄」收在預約卡片的「更多」裡，不和「取消預約」排在一起。（[UI-RESCORE-WORKBENCH-2026-12-25](phase-1-decision-register.md#ui-rescore-workbench-2026-12-25重新評分後的修正工作臺)）
- **誰可以刪**：只有主管與維護者，櫃台不行。維護者不能永久刪除病人資料之後，刪單筆預約是否照舊可以（待確認）。員工驗證切換到新模式後，刪除要輸入驗證碼。（[OWNER-ANSWERS-2026-12-17](phase-1-decision-register.md#owner-answers-2026-12-17工作臺改版要用到的八條規則)、[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)、[OWNER-CONFIRM-2026-12-23](phase-1-decision-register.md#owner-confirm-2026-12-23現行規則頁同步檢查與五項確認)）
- **有法律保全時**：客人設了法律保全，他的單筆預約也不能刪，任何角色都一樣，要先由主管解除；合併過的紀錄上有保全也算。封存、取消、改期不受影響。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **要選原因**：原因只有重複紀錄、病人錯誤、建立錯誤三種。預約刪除後，稽核紀錄仍保留。（[Owner build directions, formal a…](phase-1-decision-register.md#owner-build-directions-formal-audit-deferred-to-go-live---2026-07-24)、[D-006 identity, security and aud…](phase-1-decision-register.md#d-006-identity-security-and-audit-boundary-approved---2026-07-28)、[OWNER-CONFIRM-2026-12-23](phase-1-decision-register.md#owner-confirm-2026-12-23現行規則頁同步檢查與五項確認)）

### 要聯絡的客人

- **誰會進清單**：診所改期、診所取消（含一次取消多筆）、在日曆審核採用 Google 時間的客人；還有需要回診但沒約的、過了時間還沒處理的，一直列到處理完為止。（[CONTACT-TASKS-2026-12-17](phase-1-decision-register.md#contact-tasks-2026-12-17要聯絡的客人清單)）
- **誰要改的**：改期與取消時要選「客人要改的」或「診所要改的」，客人打電話來改的不進清單（待確認）。（[CONTACT-TASKS-2026-12-17](phase-1-decision-register.md#contact-tasks-2026-12-17要聯絡的客人清單)）
- **每列寫什麼**：客人、電話、為什麼要聯絡、上次結果、下次哪天打、誰在追。結果只有聯絡到、沒接、之後再打、不要再聯絡四種。（[CONTACT-TASKS-2026-12-17](phase-1-decision-register.md#contact-tasks-2026-12-17要聯絡的客人清單)）
- **說好哪天再打**：今天的標「約好今天打」，過了還沒打的標「約好的日子過了」，之後的收在「之後再打」；日期寫「下次打電話」。（[SMALL-LEFTOVERS-2026-12-27](phase-1-decision-register.md#small-leftovers-2026-12-27-工作臺以前記下的小瑕疵一次清完)）
- **何時結束**：聯絡到就結束，沒接與之後再打會留著；同一筆預約只留最新一件；新舊時間都過了還沒聯絡到，自動以「沒聯絡到」結束（約好改天再打的看下一條）。客人自己改期或取消、打電話來改、已到診，也一併結束（以上待確認）。（[CONTACT-TASKS-2026-12-17](phase-1-decision-register.md#contact-tasks-2026-12-17要聯絡的客人清單)）
- **約好改天再打的**：留到約好的那一天，不因為原本的預約時間過了就消失；每列寫出上次聯絡時間。一直沒聯絡到而自動結束的，記「沒聯絡到」；打過的寫出上次結果，例如「沒聯絡到，上次 1月3日 沒接」。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **「不要再聯絡」**：只結束那一件，同一輪的回診也不再列出；之後診所再改期，或醫師重新登錄回診，才再列出。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)、[CONTACT-TASKS-2026-12-17](phase-1-decision-register.md#contact-tasks-2026-12-17要聯絡的客人清單)）
- **誰在追**：預設是那筆預約的諮詢師，可以改；停用一位諮詢師時，列出他手上的客人一次轉交（待確認）。（[CONTACT-TASKS-2026-12-17](phase-1-decision-register.md#contact-tasks-2026-12-17要聯絡的客人清單)）
- **誰在追不能改回沒有人**：已經有諮詢師在追的，只能換成另一位，不能改回「還沒指派」；本來就沒有人的照樣顯示「還沒指派」。程式還沒改好，完成前畫面仍可以選。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **手機上收起少用的**：外面只留「聯絡到了」「沒接」，原本就有的「約回診」也留著；「之後再打」「不要再聯絡」和改「誰在追」收進「更多」，現在是誰在追用文字寫在外面，改完「更多」照樣開著。打開「更多」時外面的按鈕都留在原位。電腦版四顆都在外面。（[FOLLOWUP-PHONE-MORE-2026-12-26](phase-1-decision-register.md#followup-phone-more-2026-12-26-回診頁手機版把少用的按鈕收進更多)）
- **誰看得到**：主管、櫃台、維護者；約診小編看不到。系統不代發訊息，由員工打電話。（[CONTACT-TASKS-2026-12-17](phase-1-decision-register.md#contact-tasks-2026-12-17要聯絡的客人清單)）

### 提醒與待辦

- **客人自己取消**：取消這件事本身不進「要聯絡的客人」，但首頁待辦、右上角通知與「今日提醒」都會列出，不用按已讀。原預約當天過完或取消滿 72 小時，先到者為準自動消失。還需要回診的客人自己取消後，會因為「需要回診但沒約」列進「要聯絡的客人」（待確認）。（[W12-FIX-DEFAULTS-2026-12-11](phase-1-decision-register.md#w12-fix-defaults-2026-12-11w12-修復中的三個預設負責人-1214-確認)、[CONTACT-TASKS-2026-12-17](phase-1-decision-register.md#contact-tasks-2026-12-17要聯絡的客人清單)、[OWNER-ANSWERS-2026-12-17](phase-1-decision-register.md#owner-answers-2026-12-17工作臺改版要用到的八條規則)）
- **客人自己改期**：也不進「要聯絡的客人」，櫃台看到一則提醒，消失規則比照取消（待確認）。（[CONTACT-TASKS-2026-12-17](phase-1-decision-register.md#contact-tasks-2026-12-17要聯絡的客人清單)）
- **首頁待辦**：客人自己取消、未到（過了預約時間 30 分鐘、還是「已約」），這兩種待辦依系統裡的預約資料計算；不對外發通知。（[NO-SHOW-SPLIT-2026-12-23](phase-1-decision-register.md#no-show-split-2026-12-23未到由系統看時間顯示爽約由櫃台確認)、[PHASE1-DECISIONS-2026-12-01](phase-1-decision-register.md#phase1-decisions-2026-12-01-第一期員工邏輯告知告警與-rc-包去留)）
- **今日提醒**：每天第一次登入先跳出，列今天待處理的預約、未到的（過了預約時間 30 分鐘、還是「已約」）、客人已自行取消的件數，0 筆的不列；都沒有就寫「今天目前沒有待處理事項。」。結尾提醒先看今日預約與通知，只有「我知道了」一顆按鈕。（[NO-SHOW-SPLIT-2026-12-23](phase-1-decision-register.md#no-show-split-2026-12-23未到由系統看時間顯示爽約由櫃台確認)、[C1-W12-FOLLOWUP-2026-12-06](phase-1-decision-register.md#c1-w12-followup-2026-12-06-126-窗口後的介面決定)、[W12-FIX-DEFAULTS-2026-12-11](phase-1-decision-register.md#w12-fix-defaults-2026-12-11w12-修復中的三個預設負責人-1214-確認)）
- **今日提醒裡的取消要求**：「待聯絡確認的取消要求」這一項還要不要列（待確認）。（[C1-W12-FOLLOWUP-2026-12-06](phase-1-decision-register.md#c1-w12-followup-2026-12-06-126-窗口後的介面決定)、[OWNER-ANSWERS-2026-12-17](phase-1-decision-register.md#owner-answers-2026-12-17工作臺改版要用到的八條規則)）

### 諮詢師與個案管理師

- **諮詢師**：預約建立後、看診完成前由櫃台或主管指派，建立預約時也可以直接選；已到診也可以補選或更換，看診完成後只顯示名字。一筆預約一位。可選名單由主管維護，客人看不到。（[CONSULTANT-AFTER-ARRIVAL-2026-12-26](phase-1-decision-register.md#consultant-after-arrival-2026-12-26-到診後看診完成前都可以補選諮詢師)、[DEMO-FOLLOWUP-2026-12-15](phase-1-decision-register.md#demo-followup-2026-12-15演示需求的後續答覆諮詢師google-日曆-app到診確認框敏感操作驗證)、[DEMO-REQUESTS-2026-12-14](phase-1-decision-register.md#demo-requests-2026-12-14演示提出的預約頁工作臺日曆需求與五項決定)）
- **個案管理師**：和諮詢師是兩個不同職務，看完診才指派。這個功能（延後），線上版先隱藏。（[DEMO-FOLLOWUP-2026-12-15](phase-1-decision-register.md#demo-followup-2026-12-15演示需求的後續答覆諮詢師google-日曆-app到診確認框敏感操作驗證)、[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）
- **合併重複病人**：這個功能（延後）。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）

### 員工備註與「注意」標記

- **櫃台備註**：可以勾當天到、國外客、遠距離（可複選），再加最多 120 字；櫃台、主管與維護者可以改。已取消或爽約的預約不能再改。約診小編只能在建立預約時一起寫，之後不能改。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)、[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)、[PHASE1-BOOKING-ASSISTANT-2026-12-01](phase-1-decision-register.md#phase1-booking-assistant-2026-12-01-約診小編角色與主畫面捷徑)）
- **備註不能寫什麼**：不得寫病情、診斷、用藥；畫面會提示，系統不做關鍵字檢查。（[OWNER-S1S4-2026-12-09](phase-1-decision-register.md#owner-s1s4-2026-12-09驗收後工程-s1s4-的待決事項-o1o13)、[LEGAL-BASIS-2026-12-08](phase-1-decision-register.md#legal-basis-2026-12-08預約資料定性與蒐集依據依法規原文)）
- **備註去哪裡**：不寫進操作紀錄、系統日誌或日曆標題。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)、[C1-WINDOW-FOLLOWUP-2026-12-01](phase-1-decision-register.md#c1-window-followup-2026-12-01-匯出櫃台備註國定假日休診合成終止案)）
- **和預約一起存**：建立預約時寫的備註，和預約同時存好，不會只存一半；只有員工能寫。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **「注意」標記**：標記後，櫃台處理那位客人時會看到提醒；不會自動拒絕預約，客人看不到，不進日曆也不進匯出。誰能標記與解除，預設是主管（暫行）；維護者能不能標記（待確認）。（[DEMO-REQUESTS-2026-12-14](phase-1-decision-register.md#demo-requests-2026-12-14演示提出的預約頁工作臺日曆需求與五項決定)、[OWNER-ANSWERS-2026-12-17](phase-1-decision-register.md#owner-answers-2026-12-17工作臺改版要用到的八條規則)）
- **標記要寫原因**：必填一句話，最多 40 個字（待確認），不要寫病情、診斷、用藥。看得到標記的員工就看得到原因；舊標記沒寫原因的照舊有效，顯示「沒有寫原因」。（[OWNER-ANSWERS-2026-12-17](phase-1-decision-register.md#owner-answers-2026-12-17工作臺改版要用到的八條規則)）

### 營業時間設定

- **誰可以設定**：主管與維護者，不開放時段也一樣。櫃台在日曆審核採用「忙碌」時，也會關閉那段時間（待確認）。（[SCHEDULE-CLOSURE-2026-12-17](phase-1-decision-register.md#schedule-closure-2026-12-17某天某段不開放預約)、[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)）
- **不開放時段撞到客人**：那段時間已有還沒結束的預約時不能設定，畫面列出那些預約的時間；先改期或取消才能設。（[SCHEDULE-CLOSURE-2026-12-17](phase-1-decision-register.md#schedule-closure-2026-12-17某天某段不開放預約)）
- **改每週固定時段**：按已經有的時段就能改時間；照樣先進草稿，發布後客人才看得到。（[SMALL-LEFTOVERS-2026-12-27](phase-1-decision-register.md#small-leftovers-2026-12-27-工作臺以前記下的小瑕疵一次清完)）
- **發布前的檢查**：檢查台北今天起所有還沒結束的預約（含已到診還沒完成的），不論多遠；撞到就不能發布，並列出時間。休診也一樣，要先改期或取消。（[BOOKING-HORIZON-2026-12-17](phase-1-decision-register.md#booking-horizon-2026-12-17客人自己約最遠-3-個月櫃台不限)、[2026-11-04：D-42 排班發布預約日期界線](phase-1-decision-register.md#2026-11-04d-42-排班發布預約日期界線)、[C1-WINDOW-FOLLOWUP-2026-12-01](phase-1-decision-register.md#c1-window-followup-2026-12-01-匯出櫃台備註國定假日休診合成終止案)）
- **同一天重複設定**：那天已經有加開或休診時，先跳確認寫出原本是什麼、要換成什麼，再換掉。（[OWNER-ANSWERS-2026-12-27](phase-1-decision-register.md#owner-answers-2026-12-27-已記錄瑕疵的收尾負責人的答覆)）
- **過去的日期**：新加的休診、加開或某天某段不開放，不能選過去的日期，寫「這一天已經過了，請檢查年份。」；日期都寫年份，今天（台北日期）可以加。以前留下的過去日期不會擋住發布。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）

### 暫停預約頁

- **暫停時**：客人預約頁整個停用；已登入的員工可以看，不能改。（[OWNER-ANSWERS-2026-12-17](phase-1-decision-register.md#owner-answers-2026-12-17工作臺改版要用到的八條規則)）
- **暫停時的細節**：新增、修改、日曆審核與登入都停用；員工仍可登出，但登出會結束這個帳號在所有裝置上的登入，暫停結束前不能再登入（以上待確認）。（[OWNER-ANSWERS-2026-12-17](phase-1-decision-register.md#owner-answers-2026-12-17工作臺改版要用到的八條規則)）
- **暫停時寫什麼**：客人頁寫「目前暫停線上預約，請來電 02-2577-1314。」，這時按送出也寫這一句，不寫成不確定有沒有約成；工作臺頂端寫「預約頁暫停中，現在只能看、不能改」。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **暫停時的公告草稿**：只能看，不能存。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）

### 用量、匯出與封存頁

- **用量與月報**：放在工作臺裡，主管與維護者可以看；確認正式上線與尾款只有主管可以按。（[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)、[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）
- **少用的分頁分開放**：「封存與刪除」「合作終止」和每天會用的分頁分開，前面寫「少用」；尾款還不能確認時寫出差什麼；封存與刪除的說明寫出 Google 日曆上的預約和回診提醒會一起移除。（[SMALL-LEFTOVERS-2026-12-27](phase-1-decision-register.md#small-leftovers-2026-12-27-工作臺以前記下的小瑕疵一次清完)）
- **匯出預約**：主管與維護者可以匯出，要再驗證一次身分。只提供 CSV 檔；24 小時內可下載，最多 3 次，檔案 7 天後清除。員工驗證切換到新模式後，下載時也要輸入驗證碼（待確認）。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)、[滿兩年自動封存；可再次取回，不自動永久刪除](phase-1-decision-register.md#滿兩年自動封存可再次取回不自動永久刪除)、[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)、[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)）
- **下載次數怎麼算**：系統真的開始送檔才算一次。下載中斷後短時間內重試同一筆不另扣；短時間是多久（待定）。（[2026-10-10～11 Sol 開工前問答的其餘業主決定](phase-1-decision-register.md#2026-10-1011-sol-開工前問答的其餘業主決定2026-10-14-補登)）
- **找回之前的匯出檔**：重新整理頁面後，仍要找得到之前的匯出檔，可以開啟、下載或撤銷。（[PERF-BUSINESS-TAB-2026-12-23](phase-1-decision-register.md#perf-business-tab-2026-12-23商務桶放寬到-15-kib)）
- **匯出的備註欄**：分成「患者備註」與「櫃台備註」兩欄；櫃台備註先寫標籤再寫文字，沒有就留白。正式環境可以匯出哪些資料（待定）。（[C1-WINDOW-FOLLOWUP-2026-12-01](phase-1-decision-register.md#c1-window-followup-2026-12-01-匯出櫃台備註國定假日休診合成終止案)）
- **封存與永久刪除的單位**：以病人為單位，連同他所有的預約一起處理。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）
- **待永久刪除清單**：只顯示「封存患者 第 N 位」、封存時間、可送人工審理的日期與法律保全狀態，不顯示姓名或代碼。永久刪除前都可以復原。（[W12-FIX-DEFAULTS-2026-12-11](phase-1-decision-register.md#w12-fix-defaults-2026-12-11w12-修復中的三個預設負責人-1214-確認)、[滿兩年自動封存；可再次取回，不自動永久刪除](phase-1-decision-register.md#滿兩年自動封存可再次取回不自動永久刪除)）
- **找客人與待確認的新紀錄**：最多列 20 筆，最新的在前。復原封存或確認身分被拒時，寫出真正原因與下一步；合作終止登記確認項目、匯出檔下載、登錄回診被拒時也一樣。（[OWNER-ANSWERS-2026-12-27](phase-1-decision-register.md#owner-answers-2026-12-27-已記錄瑕疵的收尾負責人的答覆)）

### 手機捷徑

- **加到主畫面**：Android 與 iPhone 都可以把工作臺加到主畫面，用全螢幕開啟。員工資料不存在手機上，也不做離線功能或另外的 App。（[PHASE1-BOOKING-ASSISTANT-2026-12-01](phase-1-decision-register.md#phase1-booking-assistant-2026-12-01-約診小編角色與主畫面捷徑)）

## Google 日曆同步

### 定位與使用範圍

- **以系統為準**：預約資料以系統的資料庫為準，日曆只是投影，不能用來鎖時段，也不是真相來源。日曆上的手動修改不會直接寫進資料庫。（[PRODUCT-DIRECTION-2026-12-15](phase-1-decision-register.md#product-direction-2026-12-15第一期的定位設計標準與文件瘦身)、[WP-B1～B11 signed internal-prepro…](phase-1-decision-register.md#wp-b1b11-signed-internal-preproduction-decisions--2026-09-15)）
- **目前只用測試日曆**：現在只接專用測試日曆、只用合成資料；不得接醫師的私人日曆或診所正式日曆。寫入真實的 Google 日曆只能寫測試日曆，而且要在負責人逐次核准的 C1 窗口內進行。（[CALENDAR-EXPIRY-2026-12-23](phase-1-decision-register.md#calendar-expiry-2026-12-23c1-日曆同步的使用期限延到-2027-03-31)、[APPROVAL-RC-2026-11-14](phase-1-decision-register.md#approval-rc-2026-11-14rc-第一批-9-項決定)、[2026-11-04：SOL-CALENDAR-LEASE Ga…](phase-1-decision-register.md#2026-11-04sol-calendar-lease-gate-2-核准)、[Google Calendar test-integration…](phase-1-decision-register.md#google-calendar-test-integration-authority---2026-07-23-scope-clarified-2026-08-24)）
- **日曆憑證**：金鑰不進程式庫，憑證只從執行環境的設定讀取。沒設定，或已停用而且沒有留下憑證時，只用假日曆；要接測試日曆，模式、日曆與憑證都要設齊。只設一半、模式不明，或已停用卻還留著憑證，就拒絕啟動。雲端專案與憑證由負責人建立，AI 不建立也不輸入。（[Original 2026-07-23 record](phase-1-decision-register.md#original-2026-07-23-record)、[Google Calendar test-integration…](phase-1-decision-register.md#google-calendar-test-integration-authority---2026-07-23-scope-clarified-2026-08-24)）
- **使用期限**：C1 測試環境的日曆同步設定最晚用到台北時間 2027-03-31 12:51:37。再往後要續，須另行決定並改程式。（[CALENDAR-EXPIRY-2026-12-23](phase-1-decision-register.md#calendar-expiry-2026-12-23c1-日曆同步的使用期限延到-2027-03-31)）
- **續期檢查**：續期只看上面的最晚日期，超過就拒絕、不寫入。第一次建立設定時，單次最長仍是 31 天。（[CALENDAR-EXPIRY-2026-12-23](phase-1-decision-register.md#calendar-expiry-2026-12-23c1-日曆同步的使用期限延到-2027-03-31)）
- **正式日曆**：正式環境接日曆還沒核准（待定）。已定的方向是日曆歸診所帳號、不用個人帳號，權限只給讀寫事件；標題會寫個資，正式上線前要寫進隱私權政策。（[APPROVAL-RC-2026-11-15](phase-1-decision-register.md#approval-rc-2026-11-15rc-第二批1119-前已決部分)、[PHASE1-CALENDAR-DELIVERY-2026-12-01](phase-1-decision-register.md#phase1-calendar-delivery-2026-12-01-交付定義日曆回寫與網域期限)、[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）
- **正式環境要全新設定**：正式環境的身分、憑證、允許清單、同步進度、稽核與停用開關都要全新建立，不沿用測試環境的。（[CAL-PILOT D-009／D-016 synthetic-…](phase-1-decision-register.md#cal-pilot-d-009d-016-synthetic-only-sub-scope-approval--2026-08-28)）

### 日曆上的預約長什麼樣

- **標題格式**：預約標題為 `療程＋掛號別/姓名電話 生日月日/備註`（斜線用半形），沒有備註就省略。不寫來源，也不寫顧問或小編代碼。（[HANDMADE-TITLE-2026-12-14](phase-1-decision-register.md#handmade-title-2026-12-14手建事件轉預約的標題格式ab)、[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）
- **療程字樣**：標題的服務字樣用「止鼾」或「醫美」，加「初診」或「回診」（暫行）。五種手術項目一律寫「止鼾」，不寫手術名稱；診所存的看診項目不會因此改掉。一次選好幾項時，寫第一個認得的項目；舊的那一格等下一次變動再補字，不當成員工改過。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)、[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）
- **可以寫的個資**：只有專用預約日曆的標題可以寫姓名、電話、生日月日、掛號別、療程，以及客人自己填的預約備註。完整生日、證件資料、病歷等醫療資料與登入憑證一律不寫。（[CALENDAR-KEEP-EVENTS-2026-12-15](phase-1-decision-register.md#calendar-keep-events-2026-12-15日曆事件不刪之後各文件的字面對齊)、[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）
- **不進日曆的內容**：櫃台寫的營運備註、「注意」標記的原因、「要聯絡的客人」紀錄都不進日曆。（[OWNER-ANSWERS-2026-12-17](phase-1-decision-register.md#owner-answers-2026-12-17工作臺改版要用到的八條規則)、[CONTACT-TASKS-2026-12-17](phase-1-decision-register.md#contact-tasks-2026-12-17要聯絡的客人清單)、[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）
- **保留時段標題**：寫成「⚠ HH:MM-HH:MM 保留時段(原因)」。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）
- **辨認自家事件**：系統靠事件裡的隱藏標記辨認自己寫的事件，不靠標題文字。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）
- **接替的是哪個事件**：我們存的那一份 Google 事件紀錄，可以多記這一格接替哪個事件，只存 Google 的事件編號；舊資料不轉換。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **邀請對象**：系統每次更新一格預約時，拿掉邀請對象、改成不公開（跟著整本日曆的設定）。整本日曆不可以公開，接正式日曆之前與接完當天各確認一次。要讓醫師看預約，用分享日曆，不用邀請。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **事件長度**：診所日曆上一筆預約是 30 分鐘。只影響之後新增或更新的事件，不回頭改舊的（待確認）。（[OWNER-ANSWERS-2026-12-17](phase-1-decision-register.md#owner-answers-2026-12-17工作臺改版要用到的八條規則)）

### 狀態變更與刪除

- **一個時段一個事件**：一筆預約在每個時段最多一個事件；到診、取消、爽約或改期都不刪除事件。（[CALENDAR-KEEP-EVENTS-2026-12-15](phase-1-decision-register.md#calendar-keep-events-2026-12-15日曆事件不刪之後各文件的字面對齊)）
- **標題寫狀態**：看完診在標題開頭寫「已到診」，改期寫「改期」。取消寫「取消」（待確認），爽約寫「爽約」；以前寫成「未到」的標題不批次改寫。（[NO-SHOW-SPLIT-2026-12-23](phase-1-decision-register.md#no-show-split-2026-12-23未到由系統看時間顯示爽約由櫃台確認)、[CALENDAR-KEEP-EVENTS-2026-12-15](phase-1-decision-register.md#calendar-keep-events-2026-12-15日曆事件不刪之後各文件的字面對齊)、[DEMO-REQUESTS-2026-12-14](phase-1-decision-register.md#demo-requests-2026-12-14演示提出的預約頁工作臺日曆需求與五項決定)）
- **改期**：原時段的事件保留並標示改期，新時段另建一個事件；回診也一樣。（[CALENDAR-KEEP-EVENTS-2026-12-15](phase-1-decision-register.md#calendar-keep-events-2026-12-15日曆事件不刪之後各文件的字面對齊)、[DEMO-REQUESTS-2026-12-14](phase-1-decision-register.md#demo-requests-2026-12-14演示提出的預約頁工作臺日曆需求與五項決定)）
- **不佔時段**：取消、爽約與改期留下的舊事件設為「空閒」（待確認）。（[CALENDAR-KEEP-EVENTS-2026-12-15](phase-1-decision-register.md#calendar-keep-events-2026-12-15日曆事件不刪之後各文件的字面對齊)）
- **什麼時候會刪除事件**：預約永久刪除、病人永久刪除或病人封存時，對應的日曆事件一併移除，包括系統已接手的手建事件。（[CALENDAR-KEEP-EVENTS-2026-12-15](phase-1-decision-register.md#calendar-keep-events-2026-12-15日曆事件不刪之後各文件的字面對齊)、[OWNER-S1S4-2026-12-09](phase-1-decision-register.md#owner-s1s4-2026-12-09驗收後工程-s1s4-的待決事項-o1o13)）
- **刪除或封存的客人被放回來**：永久刪除或封存的客人，他的日曆格被人從 Google 日曆的垃圾桶放回來時，系統再刪一次；已經復原的不刪，分不出是不是刪除過的客人，或時間、「空閒」、標題開頭的狀態字被改過的，也不刪，開卡片問員工。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **封存後**：病人封存後，不再把他的資料寫到日曆。（[CALENDAR-KEEP-EVENTS-2026-12-15](phase-1-decision-register.md#calendar-keep-events-2026-12-15日曆事件不刪之後各文件的字面對齊)、[滿兩年自動封存；可再次取回，不自動永久刪除](phase-1-decision-register.md#滿兩年自動封存可再次取回不自動永久刪除)）
- **已完成的預約**：不會產生日曆取消候選，只留紀錄。（[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)）
- **回診提醒**：需要回診時，日曆上另建一個提醒事件，標題開頭寫「待約」、設為「空閒」；正式約好回診，或改成「不需要回診」時，刪除這個提醒（ADR-0002 原規則）。改成「不需要回診」不會刪除日曆上的歷史紀錄。（[CALENDAR-REMINDER-TITLE-2026-12-27](phase-1-decision-register.md#calendar-reminder-title-2026-12-27回診提醒標題加待約設為空閒)、[CALENDAR-KEEP-EVENTS-2026-12-15](phase-1-decision-register.md#calendar-keep-events-2026-12-15日曆事件不刪之後各文件的字面對齊)、[WP-B1～B11 signed internal-prepro…](phase-1-decision-register.md#wp-b1b11-signed-internal-preproduction-decisions--2026-09-15)）
- **系統只刪自己的事件**：清理重複事件時，只能刪除能證明是系統自己建立、而且不是正本的事件。事件編號、隱藏標記、建立者帳號三項都要相符；無法判定就不刪，記為衝突。（[2026-11-06：合成日曆 reconciler 正本與刪除邊界](phase-1-decision-register.md#2026-11-06合成日曆-reconciler-正本與刪除邊界)、[PHASE1-FIX-PLAN-DECISIONS-2026-12-02](phase-1-decision-register.md#phase1-fix-plan-decisions-2026-12-02122-修補規劃-d1d13)）
- **其他手建事件**：沒有被核准轉成預約的手建事件，一律不改、不刪。（[CALENDAR-KEEP-EVENTS-2026-12-15](phase-1-decision-register.md#calendar-keep-events-2026-12-15日曆事件不刪之後各文件的字面對齊)、[PHASE1-CALENDAR-DELIVERY-2026-12-01](phase-1-decision-register.md#phase1-calendar-delivery-2026-12-01-交付定義日曆回寫與網域期限)）

### 日曆改動的審核

- **移動或刪除預約事件**：在日曆上移動或刪除既有預約，會產生待確認項目。員工核准才走正式的改期或取消；拒絕就把日曆還原成系統的版本。員工決定之前，對帳不會先把日曆改回去。（[PHASE1-CALENDAR-DELIVERY-2026-12-01](phase-1-decision-register.md#phase1-calendar-delivery-2026-12-01-交付定義日曆回寫與網域期限)）
- **改期時員工剛改過日曆**：員工剛在 Google 移動或刪除同一格、系統還沒讀到時，診所先不寫，等員工按了卡片再寫；取消、爽約、封存與刪除照寫，不等。等系統讀到的，滿 48 小時就停下來，列進「還沒送到 Google 日曆的預約」；等員工按卡片的不限時間。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **改長度、名字或改成空閒**：直接改回診所的樣子，審核頁留一行「Google 上改了標題或長度，已改回。」，下面寫下一步：姓名電話到工作臺更正，提醒寫在櫃台備註；不顯示員工在 Google 上打的字。等「更正姓名、電話與生日」能用了才上線。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **封存客人的預約被刪除**：客人封存之後，日曆上被刪掉的預約不再問員工，因為封存本來就會移除事件；員工剛刪掉、系統還沒讀到就封存的也一樣，會少問一次。預約紀錄不變；封存期間讀到的刪除，復原之後也不補問。事件被移到別的時間、復原之後才被刪的，照常會問。（[CALENDAR-ARCHIVED-DELETE-2026-12-28](phase-1-decision-register.md#calendar-archived-delete-2026-12-28封存客人之後日曆上被刪掉的預約不再問員工)）
- **不清楚就交人工**：衝突、對不到預約、刪除原因不明、同時編輯或格式不完整的項目，一律由人工審查，系統不猜。（[CAL-SYNC-DIR-2026-09-11](phase-1-decision-register.md#cal-sync-dir-2026-09-11-calendar-sync-product-slo)）
- **誰能審核**：主管、櫃台與維護者可以看同步狀態、待審清單、已核准的時段，也可以採用、保留或修正。約診小編不行。（[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)、[PHASE1-BOOKING-ASSISTANT-2026-12-01](phase-1-decision-register.md#phase1-booking-assistant-2026-12-01-約診小編角色與主畫面捷徑)）
- **審核卡片顯示什麼**：只顯示病人姓名，不帶電話、生日、國籍、備註與代碼；只給有日曆審核權限的人，由伺服器檢查。姓名不存進審核紀錄。（[STAFF-LIST-PATIENT-DISPLAY-2026-11-23](phase-1-decision-register.md#staff-list-patient-display-2026-11-23員工清單顯示全名與完整手機)、[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)）
- **審核清單的分類**：「兩邊都改過」與「在 Google 日曆被刪除」的預約，都算在「預約」；「要看一下」只放看不懂、找不到是哪位客人的事件。（[UI-RESCORE-FIXES-2026-12-25](phase-1-decision-register.md#ui-rescore-fixes-2026-12-25三個畫面重新評分後的修正日曆審核)）
- **選單「日曆」旁邊的數字**：寫還有幾筆待確認，「還沒對到預約」的也算；讀不到時不顯示，也不寫 0。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **手機的選單**：日曆審核在手機上和工作臺用同一條底部選單，標在「日曆」；登出在「更多」。電腦維持頁首的「返回工作臺」與「登出」。離開審核頁時，工作臺有沒存的內容才先問。（[CALENDAR-MOBILE-NAV-2026-12-26](phase-1-decision-register.md#calendar-mobile-nav-2026-12-26-日曆審核的手機版加上工作臺的底部選單)）
- **看不懂的日曆事件**：不顯示原標題，因為可能有個人資料；改放按鈕，開到 Google 日曆那一天。（[UI-RESCORE-FIXES-2026-12-25](phase-1-decision-register.md#ui-rescore-fixes-2026-12-25三個畫面重新評分後的修正日曆審核)）
- **看不懂的事件怎麼處理**：先選是客人預約、忙碌還是都不是。客人預約照三步走：到工作臺建立預約、按「不採用這筆事件」、最後才刪 Google 日曆那一格；前一步沒完成就不出現後一步的按鈕。預約送出後還沒有結果就回來，畫面寫正在建立或不確定，不推薦再建一次；不確定的，之後再送被拒絕也維持不確定。還沒刪的會留一句提醒，按「刪好了」才收。（[CALENDAR-UNKNOWN-STEPS-2026-12-26](phase-1-decision-register.md#calendar-unknown-steps-2026-12-26-日曆審核看不懂的事件改成步驟單)）
- **帶入的時間**：事件自己的那個時間剛被約走，才不再帶入；櫃台改選的時間被約走不算。讀不到哪些時段已經約了時，只請人自己選時間，不說「別的」。（[CALENDAR-TAIL-2026-12-27](phase-1-decision-register.md#calendar-tail-2026-12-27-日曆審核剩下的幾項)）
- **設成忙碌還不知道結果**：重讀後那一筆還在清單上，先不當作沒有設成；在同一頁重讀、過了一分鐘還在，才照沒有設成處理。再送一次或整頁重新載入，一分鐘都重新算，結果維持「不確定」。（[CALENDAR-TAIL-2026-12-27](phase-1-decision-register.md#calendar-tail-2026-12-27-日曆審核剩下的幾項)）
- **Google 上沒有寫幾點的預約**：被改成整天或讀不到時間的，只能保留診所的時間；要改時間請到工作臺改期。（[CALENDAR-TAIL-2026-12-27](phase-1-decision-register.md#calendar-tail-2026-12-27-日曆審核剩下的幾項)）
- **會寫入的都先問一次**：新增忙碌時段、採用 Google 的忙碌時間也一樣，先跳確認框，寫出會變成什麼、按錯了去哪裡改。看不懂的事件在步驟單裡已經寫明，不另外問。（[CALENDAR-LEFTOVERS-2026-12-27](phase-1-decision-register.md#calendar-leftovers-2026-12-27-日曆審核以前記下的小瑕疵)）
- **操作太快被擋下**：寫「沒有完成，資料沒有變」，請人等一分鐘再按；伺服器錯誤、斷線或等了 30 秒沒有回答才寫「不確定」。前一次結果不明的，後來被擋下也仍寫「不確定」。（[CALENDAR-LEFTOVERS-2026-12-27](phase-1-decision-register.md#calendar-leftovers-2026-12-27-日曆審核以前記下的小瑕疵)）
- **按著按鈕時不重畫**：讀回來的新清單和晚到的樣式都等放開才換上。（[CALENDAR-LEFTOVERS-2026-12-27](phase-1-decision-register.md#calendar-leftovers-2026-12-27-日曆審核以前記下的小瑕疵)）
- **診所自己的預約讀不到**：不給「新增這筆預約」，請人通知維護者，再按「標記已處理」。（[CALENDAR-LEFTOVERS-2026-12-27](phase-1-decision-register.md#calendar-leftovers-2026-12-27-日曆審核以前記下的小瑕疵)）
- **改時間的確認框**：原本的時間用灰色細字，新的時間用粗黑字寫在下一行，前面加箭頭。（[CALENDAR-TAIL-2026-12-27](phase-1-decision-register.md#calendar-tail-2026-12-27-日曆審核剩下的幾項)）
- **日曆上的忙碌**：不會自己生效，員工按「採用」後才會關閉那段時間。那段時間已有客人就不採用，項目留在待審清單；不採用則照舊開放。（[SCHEDULE-CLOSURE-2026-12-17](phase-1-decision-register.md#schedule-closure-2026-12-17某天某段不開放預約)）
- **忙碌按「保留」與重複事件**：移動「忙碌」之後按「保留」，就把 Google 改回診所的樣子；每週重複的事件整串只問一次。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **櫃台採用忙碌**：櫃台也可以採用，等於能經由日曆關閉時段（待確認）。（[SCHEDULE-CLOSURE-2026-12-17](phase-1-decision-register.md#schedule-closure-2026-12-17某天某段不開放預約)）
- **採用日曆時間不限多遠**：員工審核時採用日曆上的時間，不受客人自己預約的期限限制。（[BOOKING-HORIZON-2026-12-17](phase-1-decision-register.md#booking-horizon-2026-12-17客人自己約最遠-3-個月櫃台不限)）
- **日曆工具放在維護者頁**：日曆來源、合成預約工具與已核准的時段都在維護者頁。日曆審核頁留同步摘要與待審清單；有還沒送到 Google 日曆的預約，或日曆上要看一下的接手時，最上面另有通知區。日曆來源的查看、驗證、切換、退回只有維護者能做。（[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)、[PERF-CALENDAR-NOTICES-2026-12-18](phase-1-decision-register.md#perf-calendar-notices-2026-12-18日曆審核頁的通知區另立一桶)）
- **切換來源失敗**：新的日曆來源切換失敗時，舊來源照舊使用。（[CAL-PILOT D-009／D-016 synthetic-…](phase-1-decision-register.md#cal-pilot-d-009d-016-synthetic-only-sub-scope-approval--2026-08-28)）
- **整天的事件**：待審卡片寫出是哪一天，照那一天排，排在當天有時間的前面；讀不到日期的排最後。（[OWNER-ANSWERS-2026-12-27](phase-1-decision-register.md#owner-answers-2026-12-27-已記錄瑕疵的收尾負責人的答覆)）

### 手建事件轉成預約

- **任何標題都收**：員工在 Google 日曆手建的事件，不論標題怎麼寫都會列入待審。核准轉成預約時，在工作臺選定或補齊病人、掛號別與項目。（[HANDMADE-TITLE-2026-12-14](phase-1-decision-register.md#handmade-title-2026-12-14手建事件轉預約的標題格式ab)）
- **自動帶入欄位**：標題符合標準格式時，核准畫面會先帶入欄位；標準標題前面多了「待約」（從回診提醒複製來的）也一樣。仍要員工確認後才送出，不會直接建立預約。（[HANDMADE-TITLE-2026-12-14](phase-1-decision-register.md#handmade-title-2026-12-14手建事件轉預約的標題格式ab)、[CALENDAR-REMINDER-TITLE-2026-12-27](phase-1-decision-register.md#calendar-reminder-title-2026-12-27回診提醒標題加待約設為空閒)）
- **標題寫「止鼾」或「醫美」的**：寫「止鼾」的先勾「止鼾」，旁邊寫可以改選；員工勾了手術項目，系統先勾的「止鼾」自動拿掉，員工自己勾的不拿。寫「醫美」的不先勾任何一項，請員工自己選。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **時間要對得上時段**：初診要在整點或 30 分，回診要在 15 分或 45 分，長度 30 分鐘，而且在營業時間內、不是固定不開放的時段，也不能和「某天某段不開放」的時間重疊。不符合就拒絕接手；事件時間與所選時段不同也拒絕。（[HANDMADE-TITLE-2026-12-14](phase-1-decision-register.md#handmade-title-2026-12-14手建事件轉預約的標題格式ab)、[OWNER-S1S4-2026-12-09](phase-1-decision-register.md#owner-s1s4-2026-12-09驗收後工程-s1s4-的待決事項-o1o13)、[SCHEDULE-CLOSURE-2026-12-17](phase-1-decision-register.md#schedule-closure-2026-12-17某天某段不開放預約)）
- **沒處理的卡片**：標題有姓名、電話、生日時，卡片會先帶出這些字，處理掉、或那位客人封存、永久刪除時才拿掉。一直沒處理的多久清掉，要先由負責人決定（待定）。（[OWNER-ANSWERS-2026-12-29](phase-1-decision-register.md#owner-answers-2026-12-29-隱私頁的告知文字改六處)）
- **接手原來的事件**：核准後系統接手原事件，不另建新的；會改成標準標題、加上系統標記，並清除說明與受邀者。預約與原事件的連結要和建立預約同一次寫入。（[PHASE1-CALENDAR-DELIVERY-2026-12-01](phase-1-decision-register.md#phase1-calendar-delivery-2026-12-01-交付定義日曆回寫與網域期限)、[HANDMADE-TITLE-2026-12-14](phase-1-decision-register.md#handmade-title-2026-12-14手建事件轉預約的標題格式ab)）
- **不接手的事件**：週期性事件與全天事件不接手，改為提示員工手動處理。（[PHASE1-CALENDAR-DELIVERY-2026-12-01](phase-1-decision-register.md#phase1-calendar-delivery-2026-12-01-交付定義日曆回寫與網域期限)）
- **核准後又被改過**：員工核准後事件又有變動時，記為「需人工處理」，不直接採用最新版本。（[OWNER-S1S4-2026-12-09](phase-1-decision-register.md#owner-s1s4-2026-12-09驗收後工程-s1s4-的待決事項-o1o13)）
- **系統改不動原事件時**：交接仍算完成，並提示員工手動刪除原事件。（[PHASE1-CALENDAR-DELIVERY-2026-12-01](phase-1-decision-register.md#phase1-calendar-delivery-2026-12-01-交付定義日曆回寫與網域期限)）

### 同步頻率與異常處理

- **從日曆讀回系統**：第一期每 5 分鐘檢查一次。常開之前，要先完成同步容量與快照時序兩項工作（D-11、D-17），容量數值的依據也要另立條目（待定）。（[PHASE1-CALENDAR-DELIVERY-2026-12-01](phase-1-decision-register.md#phase1-calendar-delivery-2026-12-01-交付定義日曆回寫與網域期限)、[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)）
- **從系統寫到日曆**：預約存檔成功後才送出，目標是數秒到數十秒內。（[CAL-SYNC-DIR-2026-09-11](phase-1-decision-register.md#cal-sync-dir-2026-09-11-calendar-sync-product-slo)）
- **較遠的預約**：第一次讀取日曆只涵蓋前 30 天到後 60 天，之後只讀有變動的項目。超過 60 天的預約在日曆上被改動時能不能讀到，要在測試環境試過才算支援（待確認）。（[BOOKING-HORIZON-2026-12-17](phase-1-decision-register.md#booking-horizon-2026-12-17客人自己約最遠-3-個月櫃台不限)）
- **沒送到日曆的預約**：主管與維護者看得到清單，內容是哪一位、哪個時間、原本要新增、更新或移除，以及最後一次嘗試的時間；不顯示系統錯誤內容。清單只供查看，不在這裡重送，寫「日曆恢復後，請維護系統的人重送。」；這句字的程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)、[OWNER-ANSWERS-2026-12-17](phase-1-decision-register.md#owner-answers-2026-12-17工作臺改版要用到的八條規則)）
- **重送停下來的日曆工作**：日曆恢復後，由維護者用一行指令全部重送；送的是預約現在的樣子，員工還沒決定的不送，每筆都留操作紀錄。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **通知區載不到時**：審核頁最上面的通知區顯示一句說明並提供「重新整理頁面」，審核清單照常使用（待確認）。（[PERF-CALENDAR-NOTICES-2026-12-18](phase-1-decision-register.md#perf-calendar-notices-2026-12-18日曆審核頁的通知區另立一桶)）
- **重新同步**：只能重建日曆的對照資料與待審項目，不能動預約正本與稽核紀錄（暫行）。（[D-016 partial: Calendar must syn…](phase-1-decision-register.md#d-016-partial-calendar-must-synchronize-with-the-workbench---2026-07-28)）
- **完整核對**：系統要分頁掃完整個測試日曆，並和資料庫全部比對；沒掃完整輪，不能說兩邊已經一致。（[2026-11-06：合成日曆 reconciler 正本與刪除邊界](phase-1-decision-register.md#2026-11-06合成日曆-reconciler-正本與刪除邊界)）
- **核對時直接重試**：完整核對發現問題時，能不能直接重試寫入日曆，還沒決定（待定）。（[POSTACCEPT-EARLY-2026-12-09](phase-1-decision-register.md#postaccept-early-2026-12-09驗收後的工程提前開工驗收後才合併)）
- **同步卡住時自動解鎖**：取得同步鎖滿 4 分鐘後再過 15 分鐘，而且鎖的到期時間也已過 15 分鐘，下一次同步才會解鎖；時間以伺服器為準。解鎖那一次不接手工作，並留下稽核紀錄。（[PHASE1-FIX-PLAN-DECISIONS-2026-12-02](phase-1-decision-register.md#phase1-fix-plan-decisions-2026-12-02122-修補規劃-d1d13)）
- **自動解鎖次數**：同一把鎖 24 小時內最多自動解鎖 1 次，期間再卡住就改為告警、交人工。滿 24 小時仍沒人處理，可以再自動解鎖一次；相關紀錄缺漏或格式錯誤時一律不解鎖。（[PHASE1-FIX-PLAN-DECISIONS-2026-12-02](phase-1-decision-register.md#phase1-fix-plan-decisions-2026-12-02122-修補規劃-d1d13)）
- **第二次卡住主動通知負責人**：同一天第二次卡住時要不要主動通知，還沒決定（待定）。（[PHASE1-FIX-PLAN-DECISIONS-2026-12-02](phase-1-decision-register.md#phase1-fix-plan-decisions-2026-12-02122-修補規劃-d1d13)）
- **失去同步鎖就停手**：同步程式失去鎖之後，不得再送出日曆變更，也不得回報成功；呼叫 Google 日曆不能放在資料庫交易裡。（[SOL-CALENDAR-LEASE（D-05、D-12）](phase-1-decision-register.md#sol-calendar-leased-05d-12選-a僅-gate-1)、[業主原話與適用方向](phase-1-decision-register.md#業主原話與適用方向)）
- **兩個同步元件的結案期限**：同步鎖協調與整體核對兩個元件的技術備忘，要在 2026-12-30 前寫明升級條件並由負責人接受後結案。不憑猜測改上限，也不接上正式流程。（[SHORTCUT-LEDGER-2026-12-13](phase-1-decision-register.md#shortcut-ledger-2026-12-13shortcut-台帳全部在-2026-12-30-前結清)）
- **Google 主動推播通知**：不在第一期（延後）。（[PHASE1-CALENDAR-DELIVERY-2026-12-01](phase-1-decision-register.md#phase1-calendar-delivery-2026-12-01-交付定義日曆回寫與網域期限)、[PHASE1-SCOPE-2026-11-30](phase-1-decision-register.md#phase1-scope-2026-11-30-第一期交付範圍預約頁工作台日曆雙向同步)）
- **推播紀錄的保留**：推播的去重紀錄這階段不自動清除，保留多久還沒定（待定）。容量快滿要告警；滿了就回覆未成功，讓來源稍後重送，不丟資料、不刪舊紀錄。（[負責人決定原文](phase-1-decision-register.md#負責人決定原文)、[業主原話與適用方向](phase-1-decision-register.md#業主原話與適用方向)、[保持封閉的邊界](phase-1-decision-register.md#保持封閉的邊界)）
- **按「知道了」**：清掉接手失敗的通知時，留下是誰、什麼時候、哪一筆預約編號的操作紀錄。（[OWNER-ANSWERS-2026-12-27](phase-1-decision-register.md#owner-answers-2026-12-27-已記錄瑕疵的收尾負責人的答覆)）

## 登入、角色與權限

### 員工登入

- **登入方式**：已決定改成只用 Google 登入，不再輸入 6 位數驗證碼，從切換到新模式那一步起生效（切換日期待定）。切換之前，照舊用 Google 加 6 位數驗證碼。（[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)、[PERF-STAFF-STEP-UP-2026-12-21](phase-1-decision-register.md#perf-staff-step-up-2026-12-21員工驗證碼的對話框與設定區塊另立一桶)）
- **登入有效期**：登入後最長 7 天，不因閒置登出。期限從該次 Google 登入驗證的時間起算，沒有重新驗證就不延長。（[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)、[2026-11-09 員工登入與七天 session 決定](phase-1-decision-register.md#2026-11-09-員工登入與七天-session-決定)）
- **同一台電腦開兩個工作臺分頁**：兩個分頁都能照常操作（還沒做）。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **閒置自動登出**：排在 2026-12-25 之後（延後）。（[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)）
- **帳號名單**：只有列在名單上的帳號能登入，一個帳號只能列在一份名單，重複列名只擋那一位，上線檢查同時亮紅燈。離職的信箱轉給新人之前，先從名單拿掉。實際名單逐次窗口核准。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)、[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)、[所選選項及其範圍](phase-1-decision-register.md#所選選項及其範圍)）
- **停用帳號**：停用後，該帳號的登入全部撤銷，下一個需要登入的請求就會被拒絕。手機遺失或人員離職時，由主管通知維護者，照手冊停用；工作臺不另外做停用按鈕。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)、[D-006 identity, security and aud…](phase-1-decision-register.md#d-006-identity-security-and-audit-boundary-approved---2026-07-28)、[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)、[SIGNOUT-CLEAR-ON-FAILURE-2026-12-21](phase-1-decision-register.md#signout-clear-on-failure-2026-12-21伺服器結束登入失敗時照樣清掉這台的登入)）
- **停用帳號的訊息**：帳號被停用時顯示專用訊息，不和一般登入失敗共用。只有完成 Google 登入的人才看得到，文字先給業主看過（待確認）。（[2026-10-10～11 Sol 開工前問答的其餘業主決定](phase-1-decision-register.md#2026-10-1011-sol-開工前問答的其餘業主決定2026-10-14-補登)）
- **登出**：登出處理完成後，不論伺服器端是否成功結束登入，都會清除這台瀏覽器的登入。失敗時畫面不說「已登出」，並請員工按「重試登出」。（[SIGNOUT-CLEAR-ON-FAILURE-2026-12-21](phase-1-decision-register.md#signout-clear-on-failure-2026-12-21伺服器結束登入失敗時照樣清掉這台的登入)）
- **登出請求沒處理到時**：斷網，或暫停預約頁期間讀不到暫停狀態時，這台的登入不會清除。畫面保留「重試登出」，完成前請員工留在這台電腦。（[SIGNOUT-CLEAR-ON-FAILURE-2026-12-21](phase-1-decision-register.md#signout-clear-on-failure-2026-12-21伺服器結束登入失敗時照樣清掉這台的登入)）
- **診所要配合的事**：離開座位要鎖電腦，共用電腦不保留主管的 Google 登入。登出系統不等於登出 Google。（[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)）
- **Google 帳號兩步驟驗證**：請診所替每個員工的 Google 帳號開啟，系統不強制。（[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)、[DEMO-REQUESTS-2026-12-14](phase-1-decision-register.md#demo-requests-2026-12-14演示提出的預約頁工作臺日曆需求與五項決定)）
- **支援信箱**：Google 登入畫面的支援信箱用 beauessence@gmail.com（暫行）。（[2026-10-10～11 Sol 開工前問答的其餘業主決定](phase-1-decision-register.md#2026-10-1011-sol-開工前問答的其餘業主決定2026-10-14-補登)）
- **重新登入視窗的設定**：全站的瀏覽器隔離設定維持 `same-origin-allow-popups`，讓重新登入視窗能回傳結果；不得再放寬，也不得移除。（[2026-10-03 重新登入彈窗的瀏覽器隔離設定](phase-1-decision-register.md#2026-10-03-重新登入彈窗的瀏覽器隔離設定)）
- **登入過期後接著填**：10 分鐘內由同一個帳號、同一個角色在同一頁重新登入，可以接著填到一半的內容；自己關掉登入視窗可以再按一次。換了人、停用、登出或逾時，內容一律清掉；清掉之後要有人按登入才會登入，重新整理也一樣。保留的內容不寫進瀏覽器儲存，接回來也不自動送出。第一版不含「用量與匯出」和「日曆審核」。（[OWNER-ANSWERS-2026-12-27](phase-1-decision-register.md#owner-answers-2026-12-27-已記錄瑕疵的收尾負責人的答覆)）

### 敏感操作與驗證碼

- **切換前的做法**：確認里程碑、建立匯出、封存、永久刪除、終止合作的寫入，以及刪除預約、設定與解除法律保全，要在 10 分鐘內重新用 Google 加 6 位數驗證過。網頁在 8 分鐘內可沿用同一次驗證，伺服器的 10 分鐘上限不變；這個沿用保留到確定不再退回舊模式之後才刪除。（[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)、[2026-11-09 員工登入與七天 session 決定](phase-1-decision-register.md#2026-11-09-員工登入與七天-session-決定)）
- **新模式要驗證碼的操作**：確認里程碑、建立匯出、封存、永久刪除與終止合作的寫入，加上刪除預約、設定與解除法律保全。下載匯出檔也要（待確認）。（[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)、[2026-11-09 員工登入與七天 session 決定](phase-1-decision-register.md#2026-11-09-員工登入與七天-session-決定)）
- **不用驗證碼的操作**：更正爽約、發布營業時間、啟用或退回日曆來源、復原封存、身分確認、撤銷匯出。（[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)）
- **驗證後的有效時間**：新模式從輸入驗證碼起固定 10 分鐘，不延長。登出、撤銷、重設或按「立即結束」就失效；畫面會顯示已驗證到幾點幾分。（[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)）
- **誰要綁驗證器**：主管要綁，櫃台不用。維護者也要綁（待確認）。（[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)）
- **怎麼綁定**：綁定功能平時關閉。由負責人當面開放一次，本人在自己的裝置上完成；已有使用中的驗證器時，不能直接覆蓋。（[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)）
- **輸入錯誤**：以帳號計算，連錯 5 次鎖 15 分鐘，之後逐次加倍，最長 4 小時。同一次登入累計錯 5 次，就要重新選一次 Google 帳號才能再登入（還沒做，切換到新模式之前做完）。兩種次數都在距上次錯誤滿 24 小時後重新算。同一組驗證碼不能用兩次。（[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)；[OWNER-ANSWERS-2026-12-27](phase-1-decision-register.md#owner-answers-2026-12-27-已記錄瑕疵的收尾負責人的答覆)；[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **主管的驗證器遺失**：由負責人當面重設並留下稽核紀錄，不提供線上重設。有第二位主管後，改由第二位主管當面重綁。（[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)）
- **維護者的驗證器遺失**：由執行重設程式的人自行重設，紀錄如實寫明是自行重設（待確認）。（[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)）
- **重設程式**：直接寫入資料庫，是「只有後端 API 能寫入」的例外，只限負責人執行。（[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)）
- **驗證器密鑰**：以雲端金鑰服務加密保存，只有 API 的服務帳號能使用。密鑰與驗證碼不得出現在紀錄、稽核或錯誤訊息。（[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)）
- **輸入畫面的教學**：要求 6 位數的畫面都要有繁體中文教學，以及 Google、Microsoft 驗證器的 iPhone／Android 下載連結。教學預設收合、可用鍵盤操作，也教怎麼手動輸入金鑰。（[2026-11-09 員工登入與七天 session 決定](phase-1-decision-register.md#2026-11-09-員工登入與七天-session-決定)、[2026-11-09 員工 session 時效](phase-1-decision-register.md#2026-11-09-員工-session-時效)）
- **掃 QR code 綁定**：之後再做（延後）。（[2026-11-09 員工 session 時效](phase-1-decision-register.md#2026-11-09-員工-session-時效)）

### 角色與權限

- **目前開放的角色**：主管（`manager`）、櫃台（`front_desk`）與維護者（`system_admin`）。約診小編（`booking_assistant`）的規則已定，但帳號與人數（待定），還沒開放。醫師與諮詢師的帳號不開放。（[2026-11-25 Drive 交付文件對照決定](phase-1-decision-register.md#2026-11-25-drive-交付文件對照決定)、[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)、[PHASE1-BOOKING-ASSISTANT-2026-12-01](phase-1-decision-register.md#phase1-booking-assistant-2026-12-01-約診小編角色與主畫面捷徑)、[PHASE1-FIX-PLAN-DECISIONS-2026-12-02](phase-1-decision-register.md#phase1-fix-plan-decisions-2026-12-02122-修補規劃-d1d13)）
- **主管帳號**：主管帳號就是診所負責人，兩者是同一人。（[2026-11-25 Drive 交付文件對照決定](phase-1-decision-register.md#2026-11-25-drive-交付文件對照決定)）
- **沒列出的一律拒絕**：角色只有一個來源（`packages/domain/src/roles.ts`），沒列出的動作一律拒絕。權限由伺服器檢查，畫面上隱藏不算權限。（[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)、[PHASE1-BOOKING-ASSISTANT-2026-12-01](phase-1-decision-register.md#phase1-booking-assistant-2026-12-01-約診小編角色與主畫面捷徑)）
- **緊急存取**：還沒核准（待定），決定前一律拒絕。（[D-006 identity, security and aud…](phase-1-decision-register.md#d-006-identity-security-and-audit-boundary-approved---2026-07-28)）
- **完成看診**：櫃台、主管與維護者可以。（[已有答案，不再重問](phase-1-decision-register.md#已有答案不再重問)、[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)）
- **櫃台能不能用管理功能**：櫃台可以登錄醫師的回診決定；員工帳號、公告、暫停預約頁、進階設定與稽核頁不開放給櫃台。不能只把按鈕藏起來，程式也要擋（暫行）。（[Synthetic front-desk capability…](phase-1-decision-register.md#synthetic-front-desk-capability-baseline---2026-07-25)）
- **稽核紀錄**：只能新增，任何角色都不能刪除。（[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)、[D-006 identity, security and aud…](phase-1-decision-register.md#d-006-identity-security-and-audit-boundary-approved---2026-07-28)）
- **姓名與手機**：主管、櫃台與維護者在員工預約清單看得到全名與完整手機；約診小編依主管設定的開關。其他角色由伺服器拒絕。目前只適用 C1 合成資料。（[STAFF-LIST-PATIENT-DISPLAY-2026-11-23](phase-1-decision-register.md#staff-list-patient-display-2026-11-23員工清單顯示全名與完整手機)、[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)、[PHASE1-BOOKING-ASSISTANT-2026-12-01](phase-1-decision-register.md#phase1-booking-assistant-2026-12-01-約診小編角色與主畫面捷徑)）
- **看可約時段**：能建立預約的角色就能看時段表，不另設一個權限。（[WP-B5-1A schedule grid read gate…](phase-1-decision-register.md#wp-b5-1a-schedule-grid-read-gate--2026-09-27)）
- **不在第一期的權限**：醫師看金額、主管看臨床紀錄、櫃台結算還沒決定，不屬第一期（延後）。（[2026-10-10～11 Sol 開工前問答的其餘業主決定](phase-1-decision-register.md#2026-10-1011-sol-開工前問答的其餘業主決定2026-10-14-補登)、[已有答案，不再重問](phase-1-decision-register.md#已有答案不再重問)）

### 維護者

- **登入**：沿用員工的 Google 登入，另有一份維護者帳號名單；名單是空的就沒有維護者。（[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)）
- **能做什麼**：預約的全部操作，以及商務交付的讀取、匯出、封存、復原與終止；也可以看資料。（[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)、[OWNER-CONFIRM-2026-12-23](phase-1-decision-register.md#owner-confirm-2026-12-23現行規則頁同步檢查與五項確認)）
- **不能做什麼**：不能確認正式上線與尾款，不能永久刪除病人資料（還原後照刪除紀錄再刪一次的除外），也不能設定或解除法律保全；這些只有主管可以。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)、[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)、[OWNER-CONFIRM-2026-12-23](phase-1-decision-register.md#owner-confirm-2026-12-23現行規則頁同步檢查與五項確認)）
- **合成預約工具**：建立、清單、改期、取消只有維護者能用，而且只在合成資料環境開放。（[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)）

### 約診小編

- **能做什麼**：在工作臺新建初診與回診預約，和櫃台用同一張表單、同樣的檢查；時段被訂走就拒絕。備註只能在建立時一起寫。（[PHASE1-BOOKING-ASSISTANT-2026-12-01](phase-1-decision-register.md#phase1-booking-assistant-2026-12-01-約診小編角色與主畫面捷徑)）
- **不能做什麼**：不能改期、取消、登記到診、完成看診、標記或更正爽約、改既有備註、看報表、匯出、管班表、管帳號、審核日曆或看稽核。需要改期或取消時，轉給櫃台或請客人來電。（[PHASE1-BOOKING-ASSISTANT-2026-12-01](phase-1-decision-register.md#phase1-booking-assistant-2026-12-01-約診小編角色與主畫面捷徑)）
- **看病人資料的開關**：由主管設定，共三段：凍結不能使用；只能用手機號碼查單一病人並看可約時段（預設）；可看全部預約清單，含全名與完整手機。每次切換都留稽核紀錄；目前只適用 C1 合成資料。（[PHASE1-BOOKING-ASSISTANT-2026-12-01](phase-1-decision-register.md#phase1-booking-assistant-2026-12-01-約診小編角色與主畫面捷徑)）
- **緊急停用**：主管把開關切到「凍結」即可，不必等窗口。（[PHASE1-BOOKING-ASSISTANT-2026-12-01](phase-1-decision-register.md#phase1-booking-assistant-2026-12-01-約診小編角色與主畫面捷徑)）
- **看不到日曆與手術**：不給 Google 日曆權限。手術資料在系統任何地方都不給小編看，伺服器也不送（手術功能延後）。小編的表單與清單只有「止鼾」，不顯示手術名稱。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)、[PHASE1-BOOKING-ASSISTANT-2026-12-01](phase-1-decision-register.md#phase1-booking-assistant-2026-12-01-約診小編角色與主畫面捷徑)、[SURGERY-RULES-2026-12-14](phase-1-decision-register.md#surgery-rules-2026-12-14手術排程的已定規則補登尚未動工)）
- **開放前要過的三條**：清單與單筆查詢的手術項目一律送「止鼾」，選了好幾種也只送一個；建立預約只收「止鼾」，收到手術代碼就拒絕；「改看診項目」伺服器會擋，畫面沒有那顆按鈕。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **帳號**：只用診所提供的公務 Google 帳號，不用個人帳號；增減帳號要列入窗口核准清單。人數與帳號待診所提供（待定）。（[PHASE1-BOOKING-ASSISTANT-2026-12-01](phase-1-decision-register.md#phase1-booking-assistant-2026-12-01-約診小編角色與主畫面捷徑)）

### 客人的身分確認與次數限制

- **查回診**：客人按「回診」後，用電話加出生月日確認身分。是否加簡訊、LINE 或 email 驗證，正式公開上線後再評估（延後）。（[WP-B1～B11 signed internal-prepro…](phase-1-decision-register.md#wp-b1b11-signed-internal-preproduction-decisions--2026-09-15)）
- **查回診的失敗次數**：同一支電話 30 分鐘內最多失敗 3 次，換生日或換網路也一起算；查詢成功不計。同一組身分資料在同一個網路，15 分鐘內失敗 5 次就鎖 15 分鐘。（[WP-B2B lookup identity bucket ke…](phase-1-decision-register.md#wp-b2b-lookup-identity-bucket-keyed-by-phone-only--2026-12-08)、[WP-B1～B11 signed internal-prepro…](phase-1-decision-register.md#wp-b1b11-signed-internal-preproduction-decisions--2026-09-15)）
- **員工登入失敗**：5 次鎖 15 分鐘。登入有效、但送出的憑證是舊分頁的，和登入、憑證都沒有帶的，不算失敗；假的、過期的照樣算、照樣鎖（還沒做）。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **查回診的紀錄**：每次查詢都記下結果是成功、查無、超過次數或錯誤，但不記電話、生日或病人編號。（[WP-B1～B11 signed internal-prepro…](phase-1-decision-register.md#wp-b1b11-signed-internal-preproduction-decisions--2026-09-15)）
- **身分不能混用**：初診、回診與員工的身分各自分開；同一個請求同時帶員工與回診憑證就拒絕，系統不猜。重新開始預約時，清掉先前的回診資料。（[2026-10-05 AUD-01 預約身分上下文隔離](phase-1-decision-register.md#2026-10-05-aud-01-預約身分上下文隔離)）
- **一般次數限制**：客人與未登入的讀取，每個網路位址每分鐘 60 次。已登入員工的讀取改算個人額度，每人每分鐘 60 次；已辨識身分的寫入每人每分鐘 30 次。超過時會告知多久後再試。（[STAFF-READ-QUOTA-2026-11-30](phase-1-decision-register.md#staff-read-quota-2026-11-30-已登入員工讀取改用自己的額度)、[WP-B1～B11 signed internal-prepro…](phase-1-decision-register.md#wp-b1b11-signed-internal-preproduction-decisions--2026-09-15)）
- **次數用完寫什麼**：寫「請 N 分鐘後再試」，照系統實際剩下的時間，不滿 1 分鐘寫 1 分鐘。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **線上預約的總量**：數字由負責人看過實際量再定（待定）。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **網路位址不能當身分**：網路位址只用來計次數，不能證明是誰；安全檢查不依賴網路位址或入口。IPv6 用完整位址計算，不合併成網段。（[2026-11-02 Sol：INGRESS 方案 A 的來源驗…](phase-1-decision-register.md#2026-11-02-solingress-方案-a-的來源驗收單更正)、[2026-11-04：INGRESS K6 與 LIST 清單契約](phase-1-decision-register.md#2026-11-04ingress-k6-與-list-清單契約)）

### 雲端、GitHub 與 AI 的權限

- **GitHub**：維持使用負責人的管理者帳號，不另建機器帳號。（[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)）
- **測試環境的雲端權限**：只給最小權限，沒有人長期持有最高權限（Owner／Editor）；人員臨時權限最長 8 小時，不設共用的緊急帳號。（[C0-ENG-ACCEPT-2026-09-11](phase-1-decision-register.md#c0-eng-accept-2026-09-11-engineering-c0-acceptance)）
- **內部試用專案**：AI 不對試用專案執行任何指令，也不讀其中的資料，指令一律由負責人執行；AI 在該專案沒有雲端身分。（[SHADOW-TRIAL-2026-12-08](phase-1-decision-register.md#shadow-trial-2026-12-08副本試營運真實資料診所內部日曆單向唯讀複製與-ai-去識別讀取界線)）
- **內部試用的連線設定**：用獨立的 `gcloud` 設定，不設為預設、不設定應用程式預設憑證，也不下載服務帳號金鑰。指令攔截器要拒絕含試用專案代號的指令。（[SHADOW-TRIAL-2026-12-08](phase-1-decision-register.md#shadow-trial-2026-12-08副本試營運真實資料診所內部日曆單向唯讀複製與-ai-去識別讀取界線)）
- **會改雲端資料的程式**：平常不讓 AI 執行；開窗時由負責人親手執行一行指令放行，AI 不能替自己放行。放行之後，窗口裡其他步驟照舊由 AI 做。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）

## 個資、告知與保存

### 蒐集依據與法律判斷

- **預約資料的性質**：姓名、手機、生日月日、預約時段與項目、櫃台備註，都是一般個資，不是醫療或病歷個資。預約項目仍要依醫療法第 72 條保密。（[LEGAL-BASIS-2026-12-08](phase-1-decision-register.md#legal-basis-2026-12-08預約資料定性與蒐集依據依法規原文)）
- **蒐集依據**：網路預約，以及櫃台、電話、LINE 代約，都依個資法第 19 條第 1 項第 2 款，不以客人同意為前提。每個管道都要做第 8 條的六項告知，並記下告知版本、時間與管道。（[LEGAL-BASIS-2026-12-08](phase-1-decision-register.md#legal-basis-2026-12-08預約資料定性與蒐集依據依法規原文)）
- **法律問題怎麼判斷**：由 AI 查官方條文原文並附出處，不另請律師，經負責人與業主確認後採用。這不是律師意見，診所作為蒐集者的法律責任不會因此轉移。（[LAUNCH-SIMPLIFY-2026-12-08](phase-1-decision-register.md#launch-simplify-2026-12-08法律審查網域委託契約與簽核方式)、[LEGAL-BASIS-2026-12-08](phase-1-decision-register.md#legal-basis-2026-12-08預約資料定性與蒐集依據依法規原文)）
- **個資法修正**：114-11-11 的修正條文施行時，要重新檢查第 12 條（事故通報）與第 21 條（國際傳輸）；施行前不當成現行義務。（[LEGAL-BASIS-2026-12-08](phase-1-decision-register.md#legal-basis-2026-12-08預約資料定性與蒐集依據依法規原文)、[法條自行查核取代舊法律審閱關卡](phase-1-decision-register.md#法條自行查核取代舊法律審閱關卡單一取代條目)）
- **受託處理的對象**：雲端與系統服務的第三方目前只有 Google（日曆與雲端）；外包的約診小編也是受託處理個資的人，見下一條。Google 資料處理附約要由負責人確認已接受，並留下版本與證明，證明存在程式庫外（待確認）。附約管雲端、網站和 Google Workspace 的日曆；正式日曆是不是 Workspace 帳號，接之前要確認（待確認）。（[OWNER-ANSWERS-2026-12-29](phase-1-decision-register.md#owner-answers-2026-12-29-隱私頁的告知文字改六處)、[Owner answers to the 2026-07-27…](phase-1-decision-register.md#owner-answers-to-the-2026-07-27-requirements-questionnaire)、[APPROVAL-RC-2026-11-15B](phase-1-decision-register.md#approval-rc-2026-11-15brc-第二批1119-前其餘-4-題)、[已有答案，不再重問](phase-1-decision-register.md#已有答案不再重問)、[PHASE1-BOOKING-ASSISTANT-2026-12-01](phase-1-decision-register.md#phase1-booking-assistant-2026-12-01-約診小編角色與主畫面捷徑)）
- **委外人員**：外包的約診小編屬於委外處理個資，隱私頁寫「診所委託、幫忙約診的人員」，診所要適當監督。委託與保密約定由診所自己處理，不列入本專案交付。（[OWNER-ANSWERS-2026-12-29](phase-1-decision-register.md#owner-answers-2026-12-29-隱私頁的告知文字改六處)、[PHASE1-BOOKING-ASSISTANT-2026-12-01](phase-1-decision-register.md#phase1-booking-assistant-2026-12-01-約診小編角色與主畫面捷徑)、[LAUNCH-SIMPLIFY-2026-12-08](phase-1-decision-register.md#launch-simplify-2026-12-08法律審查網域委託契約與簽核方式)）

### 告知與隱私政策

- **不顯示全文**：送出前不顯示隱私政策全文，也不另寫摘要，由客人自己點連結看。（[OWNER-S1S4-2026-12-09](phase-1-decision-register.md#owner-s1s4-2026-12-09驗收後工程-s1s4-的待決事項-o1o13)）
- **告知版本**：目前的告知是 `privacy-v4`（第 4 版，2026-12-28 草稿，尚未生效；2026-12-29 改了六處，還沒發布過，所以還是這一版），`privacy-v1`～`privacy-v3` 全文照留。版本與時間由伺服器決定並記錄，不採網頁回報。（[OWNER-ANSWERS-2026-12-29](phase-1-decision-register.md#owner-answers-2026-12-29-隱私頁的告知文字改六處)、[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)、[OWNER-ANSWERS-2026-12-17](phase-1-decision-register.md#owner-answers-2026-12-17工作臺改版要用到的八條規則)、[OWNER-S1S4-2026-12-09](phase-1-decision-register.md#owner-s1s4-2026-12-09驗收後工程-s1s4-的待決事項-o1o13)）
- **員工代約的告知**：畫面提醒員工口頭告知客人，並提供隱私政策網址。系統記下告知版本、時間、管道與代建者，不記成客人同意；私訊的管道名稱寫「私訊（LINE 等）」。（[LEGAL-BASIS-2026-12-08](phase-1-decision-register.md#legal-basis-2026-12-08預約資料定性與蒐集依據依法規原文)、[PHASE1-DECISIONS-2026-12-01](phase-1-decision-register.md#phase1-decisions-2026-12-01-第一期員工邏輯告知告警與-rc-包去留)、[OWNER-S1S4-2026-12-09](phase-1-decision-register.md#owner-s1s4-2026-12-09驗收後工程-s1s4-的待決事項-o1o13)）
- **隱私窗口**：先用診所電話 02-2577-1314／0800-000-913，不用私人信箱。請求由負責人受理並留紀錄；公用角色信箱（待定）。（[已有答案，不再重問](phase-1-decision-register.md#已有答案不再重問)、[APPROVAL-RC-2026-11-15](phase-1-decision-register.md#approval-rc-2026-11-15rc-第二批1119-前已決部分)）
- **政策怎麼發布**：文字由 Claude 定稿，診所負責人正式簽核，生效日是正式上線日。蒐集者要寫診所登記全名，除非確認登記名稱就是負責醫師，否則不能用醫師姓名代替。登記全名與公用信箱補齊前不得發布（待定）。（[APPROVAL-RC-2026-11-15](phase-1-decision-register.md#approval-rc-2026-11-15rc-第二批1119-前已決部分)、[已有答案，不再重問](phase-1-decision-register.md#已有答案不再重問)、[2026-11-25 Drive 交付文件對照決定](phase-1-decision-register.md#2026-11-25-drive-交付文件對照決定)、[D-001 - 2026-07-20 — historical…](phase-1-decision-register.md#d-001---2026-07-20--historical-input-superseded-in-part)）
- **政策要寫的保存說明**：最後一次預約滿 2 年後封存並停止一般使用，再次預約且經核對與主管或維護者確認才取回；客人可隨時請求閱覽、更正或刪除。不得寫「兩年後刪除」。（[法條自行查核取代舊法律審閱關卡](phase-1-decision-register.md#法條自行查核取代舊法律審閱關卡單一取代條目)、[滿兩年自動封存；可再次取回，不自動永久刪除](phase-1-decision-register.md#滿兩年自動封存可再次取回不自動永久刪除)、[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)）
- **上線前要寫進政策的用途**：專用日曆標題含姓名、電話、生日月日與客人自填的備註（備註可能含症狀），看得到日曆的人都看得到；另外還有病人紀錄保存的電話與生日月日，以及預約上保存的客人自填備註。三項都要先寫進隱私政策，才能用在正式環境。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)、[HANDMADE-TITLE-2026-12-14](phase-1-decision-register.md#handmade-title-2026-12-14手建事件轉預約的標題格式ab)）
- **隱私頁的聯絡資訊**：`/privacy.html` 保留 0800 電話，作為查詢與刪除個資的聯絡管道；門診時間不寫死，寫「門診時間看預約頁最下面」。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)、[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)）
- **隱私頁寫的資料**：照系統實際會存的資料補寫；文字先給負責人看過，才放上去，正式發布前再看一次畫面。維護系統的人寫「診所委託、維護這套系統的人員」。（[OWNER-ANSWERS-2026-12-29](phase-1-decision-register.md#owner-answers-2026-12-29-隱私頁的告知文字改六處)、[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **隱私頁一定要寫到的**：打電話給客人的結果有四種（有接到、沒接到、要再打、不要再聯絡）；法律上要保留的，客人要求也不刪；日曆標題會加上「已到診」「改期」「取消」或「爽約」，需要回診但還沒約的另外放一格「待約」；姓名、電話、出生月日和國籍，網路、電話、到櫃台預約都一定要。（[OWNER-ANSWERS-2026-12-29](phase-1-decision-register.md#owner-answers-2026-12-29-隱私頁的告知文字改六處)）
- **隱私頁發布前還要補的**：逐件列在登記簿同一份清單，每一件都做完、或由負責人決定不補，才發布。（[OWNER-ANSWERS-2026-12-29](phase-1-decision-register.md#owner-answers-2026-12-29-隱私頁的告知文字改六處)）
- **測試網址的說明**：隱私頁最前面的測試版說明寫明：用診所給的測試網址時，填寫的測試資料會送到診所的測試伺服器保存；只供測試，請勿填真實資料。這只說明測試網址，不是正式環境的告知。（[PRIVACY-TEST-URL-WORDING-2026-12-23](phase-1-decision-register.md#privacy-test-url-wording-2026-12-23測試網址的例外句改成白話)、[2026-10-04 內部測試路由的隱私告知例外](phase-1-decision-register.md#2026-10-04-內部測試路由的隱私告知例外)）

### 保存、封存與刪除

- **預約資料**：保存 2 年，從病人最後一次預約日期起算。滿 2 年、沒有更晚的預約、也沒有法律保全時，系統自動封存，不自動永久刪除。（[滿兩年自動封存；可再次取回，不自動永久刪除](phase-1-decision-register.md#滿兩年自動封存可再次取回不自動永久刪除)、[OWNER-S1S4-2026-12-09](phase-1-decision-register.md#owner-s1s4-2026-12-09驗收後工程-s1s4-的待決事項-o1o13)、[APPROVAL-RC-2026-11-15B](phase-1-decision-register.md#approval-rc-2026-11-15brc-第二批1119-前其餘-4-題)）
- **沒有任何預約的客人**：從建檔那天起算滿 2 年封存，和其他客人的年限一樣。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **封存後的使用**：封存資料停止所有日常使用，只在畫面上隱藏不算停止使用；病人查詢、更正、刪除的權利照舊。一般匯出不含封存的病人（暫行）。（[法條自行查核取代舊法律審閱關卡](phase-1-decision-register.md#法條自行查核取代舊法律審閱關卡單一取代條目)、[滿兩年自動封存；可再次取回，不自動永久刪除](phase-1-decision-register.md#滿兩年自動封存可再次取回不自動永久刪除)）
- **封存客人的舊預約**：全部不能按，要先由主管或維護者復原才能處理；畫面寫「這位客人已封存，請主管先復原。」。夜間提醒和「還沒處理」的清單也不列。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **復原**：封存資料在永久刪除前都可以由主管或維護者復原，沒有期限。封存滿 30 天只表示可以送人工審理刪除，不是應該刪除，也不是復原期限。（[滿兩年自動封存；可再次取回，不自動永久刪除](phase-1-decision-register.md#滿兩年自動封存可再次取回不自動永久刪除)、[W12-FIX-DEFAULTS-2026-12-11](phase-1-decision-register.md#w12-fix-defaults-2026-12-11w12-修復中的三個預設負責人-1214-確認)、[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)）
- **永久刪除**：主要用在本人要求刪除時，只有主管可以執行，維護者不行；要重新驗證並填理由，系統留下刪除紀錄。以病人為單位，連同他的所有預約、以前和他合併過的紀錄一起處理；其中任一份有法律保全就整筆不能刪。（[RETENTION-DELETE-MERGED-2026-12-27](phase-1-decision-register.md#retention-delete-merged-2026-12-27永久刪除的範圍包含合併過的紀錄)、[滿兩年自動封存；可再次取回，不自動永久刪除](phase-1-decision-register.md#滿兩年自動封存可再次取回不自動永久刪除)、[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)、[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)、[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)、[OWNER-CONFIRM-2026-12-23](phase-1-decision-register.md#owner-confirm-2026-12-23現行規則頁同步檢查與五項確認)）
- **永久刪除完成後**：畫面提醒到匯出頁撤銷先前匯出的名單；名單不自動撤銷。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **法律保全（暫停刪除）**：只限主管（即診所負責人）設定或解除，維護者不行；要填理由並留紀錄。員工驗證切換到新模式後，設定與解除都要輸入驗證碼；切換前要不要重新驗證，登記簿兩處寫法不同（待確認）。（[APPROVAL-RC-2026-11-15B](phase-1-decision-register.md#approval-rc-2026-11-15brc-第二批1119-前其餘-4-題)、[2026-11-25 Drive 交付文件對照決定](phase-1-decision-register.md#2026-11-25-drive-交付文件對照決定)、[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)、[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)、[OWNER-CONFIRM-2026-12-23](phase-1-decision-register.md#owner-confirm-2026-12-23現行規則頁同步檢查與五項確認)）
- **稽核與安全紀錄**：保存 3 年，任何角色都不能刪除。先不做到期自動清除；2029 年 6 月前由負責人決定到期怎麼清（待定）。病人被永久刪除後仍保留，只有代號，不含個資。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)、[滿兩年自動封存；可再次取回，不自動永久刪除](phase-1-decision-register.md#滿兩年自動封存可再次取回不自動永久刪除)、[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)、[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)）
- **內部紀錄多久清一次**：日曆工作做完 90 天、防重複的編號 30 天、登入紀錄失效後 30 天就清；其餘只有代號的跟著系統保存。操作紀錄另外抄一份到雲端日誌，不含姓名、電話、生日。還沒做。擋掉亂試的次數，過期後自動刪除；還沒做，正式發布隱私頁之前要做好。（[OWNER-ANSWERS-2026-12-29](phase-1-decision-register.md#owner-answers-2026-12-29-隱私頁的告知文字改六處)、[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **告知紀錄**：客人的告知紀錄（版本與時間）和預約資料同樣保存 2 年，預約資料刪除時一併刪除。被取代的舊告知版本也保存 2 年。（[APPROVAL-RC-2026-11-15B](phase-1-decision-register.md#approval-rc-2026-11-15brc-第二批1119-前其餘-4-題)、[滿兩年自動封存；可再次取回，不自動永久刪除](phase-1-decision-register.md#滿兩年自動封存可再次取回不自動永久刪除)）
- **回診查詢的暫時憑證**：有效 15 分鐘，過期就拒絕；資料庫裡的紀錄再留 24 小時後刪除。（[2026-10-10～11 Sol 開工前問答的其餘業主決定](phase-1-decision-register.md#2026-10-1011-sol-開工前問答的其餘業主決定2026-10-14-補登)、[滿兩年自動封存；可再次取回，不自動永久刪除](phase-1-decision-register.md#滿兩年自動封存可再次取回不自動永久刪除)）
- **商務里程碑的確認紀錄**：當成可識別的個資處理，歸稽核紀錄保存 3 年（暫行）。（[滿兩年自動封存；可再次取回，不自動永久刪除](phase-1-decision-register.md#滿兩年自動封存可再次取回不自動永久刪除)、[SOL-PRIVACY（9 findings）](phase-1-decision-register.md#sol-privacy9-findings僅工程準備)）
- **刪除與備份**：永久刪除是從主要資料庫移除，不得宣稱所有副本立即刪除；每月備份用的匯出檔保留 2 年，裡面的資料最多約 2 年才消失（和員工下載、7 天後清除的匯出檔不同）。從備份或匯出還原時，必須重新套用刪除紀錄。（[BACKUP-B-2026-11-15](phase-1-decision-register.md#backup-b-2026-11-15備份保留層級)、[已有答案，不再重問](phase-1-decision-register.md#已有答案不再重問)、[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）
- **還原後再刪一次**：照原本的刪除紀錄重做，主管單筆刪除過的預約也一起，不用再等 30 天；由負責人或主管授權，維護者執行，法律保全照舊擋。刪除紀錄每天另存一份在資料庫外面，只有編號、動作、時間。平常的永久刪除照舊只有主管能做。程式還沒做好。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **病人要查詢或要副本**：都在 1 週內回覆；副本的交付格式（待定）。更正、停止使用和刪除在 30 天內回覆。需要更久時，用書面告訴客人原因，到時請客人留下收信方式。（[OWNER-ANSWERS-2026-12-29](phase-1-decision-register.md#owner-answers-2026-12-29-隱私頁的告知文字改六處)、[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)、[Owner answers to the 39-question…](phase-1-decision-register.md#owner-answers-to-the-39-question-decision-list---2026-08-16)）
- **怎麼確認是本人**：問姓名、電話、出生月日，再打系統裡存的那支電話回去確認。那支電話不用了，才請本人帶證件到櫃台，看一次、不影印。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）

### 畫面遮罩與不能寫的內容

- **病人端的姓名**：查詢結果一律遮罩，由伺服器遮好才送出，不帶全名、電話、生日、國籍、備註與代碼。（[PATIENT-LOOKUP-RESULT-DISPLAY-2026-12-09](phase-1-decision-register.md#patient-lookup-result-display-2026-12-09患者查詢結果先顯示遮罩姓名與回診指示)）
- **姓名怎麼遮**：二字遮第二字（王傑→王○），三字遮中間（王小傑→王○傑），已知複姓加二字遮倒數第二字（歐陽小明→歐陽○明），英文每個詞只留首字母（John Smith→J○ S○）。其他寫法一律只留第一個字。（[W12-FIX-DEFAULTS-2026-12-11](phase-1-decision-register.md#w12-fix-defaults-2026-12-11w12-修復中的三個預設負責人-1214-確認)）
- **需要遮罩的電話與證件號**：電話只留最後三碼；證件號只留首碼與末兩碼；太短、無法安全遮罩的就整段遮住（暫行）。（[2026-11-09 W3 保守工程裁定](phase-1-decision-register.md#2026-11-09-w3-保守工程裁定待負責人知悉)）
- **初診單**：只有列印初診單時顯示完整身分證號，螢幕上一律遮罩。（[IDENTITY-PRINT-FULL-ID-2026-11-10](phase-1-decision-register.md#identity-print-full-id-2026-11-10)）
- **「注意」的原因**：看得到「注意」標記的員工就看得到原因；客人看不到，也不進日曆或匯出。稽核只記有標記與已解除，不記內文；解除標記時原因一併清掉。（[OWNER-ANSWERS-2026-12-17](phase-1-decision-register.md#owner-answers-2026-12-17工作臺改版要用到的八條規則)）
- **要聯絡的客人清單**：只存原因、結果代碼、日期、諮詢師編號與版本，不另存姓名電話；稽核也不含姓名電話。不進日曆與匯出，封存後不顯示，永久刪除病人時一起刪除。（[CONTACT-TASKS-2026-12-17](phase-1-decision-register.md#contact-tasks-2026-12-17要聯絡的客人清單)）

### AI、程式庫與真實資料

- **AI 不碰真實資料**：AI 不接觸真實資料，也不對試營運專案執行任何指令。維護者是系統內的角色，可以在系統裡看資料，但這不等於雲端專案的權限。（[MAINTAINER-ROLE-2026-12-15](phase-1-decision-register.md#maintainer-role-2026-12-15維護者角色維護者頁與它的權限)、[SHADOW-TRIAL-2026-12-08](phase-1-decision-register.md#shadow-trial-2026-12-08副本試營運真實資料診所內部日曆單向唯讀複製與-ai-去識別讀取界線)）
- **AI 可以讀的範圍**：只讀統計，少於 5 筆就合併。去識別的逐筆資料要先完成法律確認才啟用（待確認）；部分遮罩的資料一律不可讀。（[SHADOW-TRIAL-2026-12-08](phase-1-decision-register.md#shadow-trial-2026-12-08副本試營運真實資料診所內部日曆單向唯讀複製與-ai-去識別讀取界線)）
- **真實資料放哪裡**：試營運的真實資料只存在診所名下試營運專案（`asia-east1`）的資料庫與其備份，以及診所原本的 Google 日曆。不進程式庫、C1、本機檔案、日誌、截圖或 commit。（[SHADOW-TRIAL-2026-12-08](phase-1-decision-register.md#shadow-trial-2026-12-08副本試營運真實資料診所內部日曆單向唯讀複製與-ai-去識別讀取界線)）
- **公開程式庫裡的聯絡資訊**：檔案裡不放負責人的個人聯絡資訊，只寫角色；用加鹽指紋檢查，防止再寫進來。（[2026-10-10～11 Sol 開工前問答的其餘業主決定](phase-1-decision-register.md#2026-10-1011-sol-開工前問答的其餘業主決定2026-10-14-補登)、[SHORTCUT-LEDGER-2026-12-13](phase-1-decision-register.md#shortcut-ledger-2026-12-13shortcut-台帳全部在-2026-12-30-前結清)）
- **匿名報表**：不開放寫入去識別資料；日後要做匿名報表再另案核准。（[APPROVAL-RC-2026-11-15B](phase-1-decision-register.md#approval-rc-2026-11-15brc-第二批1119-前其餘-4-題)）

### 醫療廣告與對外內容

- **預約網址備查**：預約網址（含 Firebase 預設網址）與主要點閱項目要報所在地衛生局備查，有異動也要報。首頁要聲明禁止轉錄，也不得用醫療法第 61 條公告禁止的招攬方法。（[LEGAL-BASIS-2026-12-08](phase-1-decision-register.md#legal-basis-2026-12-08預約資料定性與蒐集依據依法規原文)）
- **健保特約標誌**：目前只核准放在測試預覽頁。出現在正式網域前，要先對照健保署使用須知，並重新核准（待定）。（[D-012 NHI mark: knowingly retain…](phase-1-decision-register.md#d-012-nhi-mark-knowingly-retained-on-the-synthetic-preview---2026-07-26)、[Owner answers to the 39-question…](phase-1-decision-register.md#owner-answers-to-the-39-question-decision-list---2026-08-16)）
- **官網醫療文案**：由業主本人先審，內容不得暗示療效；還沒審的要標示待審。（[2026-10-10 官網動效與醫療文案審閱](phase-1-decision-register.md#2026-10-10-官網動效與醫療文案審閱ui-技能)）
- **醫師照片**：書面或 email 同意紀錄（待補），補齊後存在程式庫外。（[2026-11-07 醫師照片同意紀錄](phase-1-decision-register.md#2026-11-07-醫師照片同意紀錄)）

## 雲端、部署與備份

### 誰能部署

- **逐次核准**：部署、雲端設定、權限（IAM）、金鑰與 C1～C6 每一批，都要負責人明確同意。每次核准只涵蓋列出的項目，不延伸到其他項目。（[2026-11-06：合併授權與逐批核准邊界](phase-1-decision-register.md#2026-11-06合併授權與逐批核准邊界)、[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)）
- **開窗**：條件成立就可以開，不必等到排定日期。每個窗口都要負責人在場登入，並對該窗口的雲端變更一次核准。（[PHASE1-DELIVERY-2026-12-02](phase-1-decision-register.md#phase1-delivery-2026-12-02交接完成日-1210窗口就緒即開)、[SCHEDULE-EARLIEST-2026-12-08](phase-1-decision-register.md#schedule-earliest-2026-12-08計畫上的日期是最晚期限可以提前做)）
- **誰執行**：部署由負責人執行。正式專案建立後，AI 只拿唯讀身分，寫入由負責人在窗口執行。C1 測試環境維持現狀。（[LAUNCH-SIMPLIFY-2026-12-08](phase-1-decision-register.md#launch-simplify-2026-12-08法律審查網域委託契約與簽核方式)、[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)）
- **預覽網址**：每次重新部署都要對該次的版本、專案、頻道與到期日重新核准，舊的核准不能沿用，也不能拿來發正式（live）頻道。（[Synthetic online preview authori…](phase-1-decision-register.md#synthetic-online-preview-authority---2026-07-21-deployment-status-updated-2026-07-27)）
- **清理權限**：只撤回這次確認由我們加上的權限；原本就有的保留，狀況不明的先隔離，不盲目刪除。實際操作仍要另外核准。（[2026-10-31 Sol：四項來源決定及剩餘等待邊界](phase-1-decision-register.md#2026-10-31-sol四項來源決定及剩餘等待邊界)、[2026-11-06：合併授權與逐批核准邊界](phase-1-decision-register.md#2026-11-06合併授權與逐批核准邊界)）
- **移除不再使用的舊東西**：同一次開窗分兩步：先查最近有沒有人用並停用，確認現在的服務正常，再刪。要刪的清單逐項寫出名稱、刪了能不能救回、裡面有沒有資料，由負責人當場看過才刪。舊的日曆試行環境整個關掉，以前的預覽網址不留，都寫進同一份清單。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）

### 雲端環境

- **架構與地點**：用 Google Cloud 與 Firebase，主要區域在台灣（`asia-east1`），測試與正式環境分開。（[C0-DIR-2026-09-11](phase-1-decision-register.md#c0-dir-2026-09-11-architecture-direction)、[D-010 infrastructure and resilie…](phase-1-decision-register.md#d-010-infrastructure-and-resilience-target-approved---2026-07-28)）
- **專案歸屬**：診所是雲端專案的法律與帳單擁有者。測試環境可以用開發者的帳單，但不能把私人帳號、專案或信箱寫死在程式裡；正式環境最終歸診所。（[D-010 infrastructure and resilie…](phase-1-decision-register.md#d-010-infrastructure-and-resilience-target-approved---2026-07-28)、[C0-DIR-2026-09-11](phase-1-decision-register.md#c0-dir-2026-09-11-architecture-direction)）
- **C1 測試環境**：是獨立的測試專案 `beauessence-clinic-stg-c1a01`，只用合成資料與專用測試日曆。`beauessence-clinic-staging` 是另一個專案，放靜態預覽頁，也跑過日曆試行（2026-11-28 到期、不續期），不是 C1。（[IP-001 scope clarification — 202…](phase-1-decision-register.md#ip-001-scope-clarification--2026-09-15)、[CALENDAR-EXPIRY-2026-12-23](phase-1-decision-register.md#calendar-expiry-2026-12-23c1-日曆同步的使用期限延到-2027-03-31)、[C0-ENG-ACCEPT-2026-09-11](phase-1-decision-register.md#c0-eng-accept-2026-09-11-engineering-c0-acceptance)、[C0-DIR-2026-09-11](phase-1-decision-register.md#c0-dir-2026-09-11-architecture-direction)、[Synthetic online preview authori…](phase-1-decision-register.md#synthetic-online-preview-authority---2026-07-21-deployment-status-updated-2026-07-27)）
- **C1 的網址**：前端只認固定網址 `beauessence-clinic-stg-c1a01.web.app`，其他網址一律不接受。網址不會自動到期，測試何時停止由系統的到期設定與測完收尾決定；網址本身不是登入或授權。（[2026-11-02：C1 固定前端 host](phase-1-decision-register.md#2026-11-02c1-固定前端-host僅來源修改)、[業主原話與適用方向](phase-1-decision-register.md#業主原話與適用方向)）
- **C1 沒開窗時**：預約 API 預設關閉，關閉時一律回覆服務停用（503）。開窗結束後照原核准關回，日曆期限延長不等於開著給人用。（[IP-001 internal-preproduction an…](phase-1-decision-register.md#ip-001-internal-preproduction-and-internal-test-route--2026-09-13)、[WP-B1～B11 signed internal-prepro…](phase-1-decision-register.md#wp-b1b11-signed-internal-preproduction-decisions--2026-09-15)、[CALENDAR-EXPIRY-2026-12-23](phase-1-decision-register.md#calendar-expiry-2026-12-23c1-日曆同步的使用期限延到-2027-03-31)）

### 正式網址

- **網域方向**：預約頁與工作臺用新網域，以診所名義註冊，註冊商帳號與網址設定（DNS）由診所／負責人掌握。網域名稱與字尾（待定）。（[PHASE1-DOMAIN-DIRECTION-2026-12-06](phase-1-decision-register.md#phase1-domain-direction-2026-12-06網域走新網域診所名義註冊)、[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)）
- **兩個網址與入口**：預約頁和工作臺各一個網址；入口與連線方式寫在設計裡。先寫設計給負責人核准，才動工。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **網域定案前**：正式網域暫緩。需要對外網址時先用 Firebase 預設網址，登入授權的網域也照這個網址檢查。（[LAUNCH-SIMPLIFY-2026-12-08](phase-1-decision-register.md#launch-simplify-2026-12-08法律審查網域委託契約與簽核方式)）

### 正式上線的條件

- **目前狀態**：正式環境、正式日曆、真實資料與公開預約都還沒核准；上線日期（待定）。真實資料與公開上線各自需要另外核准。（[PHASE1-SCOPE-2026-11-30](phase-1-decision-register.md#phase1-scope-2026-11-30-第一期交付範圍預約頁工作台日曆雙向同步)、[PHASE1-CALENDAR-DELIVERY-2026-12-01](phase-1-decision-register.md#phase1-calendar-delivery-2026-12-01-交付定義日曆回寫與網域期限)、[LAUNCH-SIMPLIFY-2026-12-08](phase-1-decision-register.md#launch-simplify-2026-12-08法律審查網域委託契約與簽核方式)）
- **證據**：合成資料、模擬器、預覽站或文件，都不能當成正式環境的證據。（[2026-11-08 第一階段 11/30 目標定義](phase-1-decision-register.md#2026-11-08-第一階段-1130-目標定義)）

### 備份與還原

- **每日與每週備份**：每日備份留 30 天，每週備份留 14 週。（[BACKUP-B-2026-11-15](phase-1-decision-register.md#backup-b-2026-11-15備份保留層級)）
- **每月匯出**：匯出到專案外的雲端儲存空間，保留 2 年，不自動刪除，只有負責人可讀。清除舊檔前，要先把較新的匯出還原到測試資料庫，確認可用並留紀錄。還沒做，正式發布隱私頁之前要做好。和下面「另一份備份」每月抄的完整一份，是同一份還是兩份，還沒決定（待定）。（[OWNER-ANSWERS-2026-12-29](phase-1-decision-register.md#owner-answers-2026-12-29-隱私頁的告知文字改六處)、[BACKUP-B-2026-11-15](phase-1-decision-register.md#backup-b-2026-11-15備份保留層級)、[APPROVAL-RC-2026-11-15](phase-1-decision-register.md#approval-rc-2026-11-15rc-第二批1119-前已決部分)）
- **另一份備份**：診所名下另開一個雲端專案，放在台灣；每小時抄一次核心資料（預約、客人、營業時間），每月抄一份完整的。整個台灣機房出事是已接受的風險。和正式上線前「另一家雲端的獨立備份」是兩件事。還沒做。每小時的那一份要先決定留多久才做，並補進隱私頁第四節，文字先給負責人看。（[OWNER-ANSWERS-2026-12-29](phase-1-decision-register.md#owner-answers-2026-12-29-隱私頁的告知文字改六處)、[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **多久內算有效**：備份在 48 小時內算有效，超過就提醒重新備份。（[OWNER-CONFIRM-2026-12-23](phase-1-decision-register.md#owner-confirm-2026-12-23現行規則頁同步檢查與五項確認)）
- **時間點還原**：可回復到約 7 天內的任一時間點，這是設計目標（待確認）。（[已有答案，不再重問](phase-1-decision-register.md#已有答案不再重問)）
- **復原目標**：最多損失 1 小時的資料，4 小時內恢復，適用於資料庫、整個專案與區域故障。（[D-010 infrastructure and resilie…](phase-1-decision-register.md#d-010-infrastructure-and-resilience-target-approved---2026-07-28)）
- **C1 還原演練**：還原到新的資料庫，7 天內清理，費用上限 NT$500；執行要另外核准（延後）。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)、[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)）
- **切到還原的資料庫**：用設定切換，不必改程式；開窗時用合成資料演練一次。（[OWNER-ANSWERS-2026-12-27](phase-1-decision-register.md#owner-answers-2026-12-27-已記錄瑕疵的收尾負責人的答覆)）
- **停止寫入怎樣算停好**：預約頁暫停、三個排程暫停，等 5 分鐘，確認沒有還在送的。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **還原後核對什麼**：預約、客人、營業時間的筆數，抽 10 筆預約對紀錄，日曆核對沒有不明的差異。筆數每天自動記一次（還沒做）。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **還原後補不回來的回診**：還原的時間點之後才約、又已經看完診的客人，當場約的回診用「以前來過、系統沒有資料」登記補建，並在還原紀錄寫下是哪幾筆、為什麼。還原前就有預約、後來改到當天看完又約了回診的，系統裡從來沒有看診紀錄才可以這樣補；有看診紀錄的系統會擋，改成打電話，由決策者簽收。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **系統停擺時的紙本**：寫日期時間、姓名、電話、生日月日、國籍（本國／外國）、初診或回診、看什麼、誰接的；恢復後櫃台照時間補登，主管核對，隔天碎掉。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）

### 告警、日誌與費用

- **告警寄給誰**：用 email 寄，主要收件人是負責人；備援是診所主管，只收「預約系統無法使用」等重大告警。實際信箱只寫在私有設定，不進程式庫。告警部署前，要先核准它的架構決定（B-08）。（[PHASE1-DECISIONS-2026-12-01](phase-1-decision-register.md#phase1-decisions-2026-12-01-第一期員工邏輯告知告警與-rc-包去留)、[WP-B1～B11 signed internal-prepro…](phase-1-decision-register.md#wp-b1b11-signed-internal-preproduction-decisions--2026-09-15)）
- **通知信用中文**：主旨和內文第一段寫什麼壞了、影響誰、現在要做什麼、看手冊哪一節。還沒做。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **立即告警的事**：系統中斷或大量錯誤、預約寫不進去、資料庫交易持續失敗、備份失敗、待送工作卡住或送不出去、雲端權限被改動、登入失敗或拒絕存取突然變多。（[WP-B1～B11 signed internal-prepro…](phase-1-decision-register.md#wp-b1b11-signed-internal-preproduction-decisions--2026-09-15)）
- **告警門檻（建議值）**：5 分鐘內，API 錯誤 3 次以上、預約寫入失敗 3 次以上，或同一帳號／來源的登入或權限異常 10 次以上；送不出去的工作只要有 1 件就告警。（[WP-B1～B11 signed internal-prepro…](phase-1-decision-register.md#wp-b1b11-signed-internal-preproduction-decisions--2026-09-15)）
- **告警驗收**：至少要有一則測試告警確實寄到真人手上。（[WP-B1～B11 signed internal-prepro…](phase-1-decision-register.md#wp-b1b11-signed-internal-preproduction-decisions--2026-09-15)）
- **日誌**：保留 30 天，安全紀錄（登入、被拒絕）也是。這是 Google 雲端日誌那一份；網站主機（Firebase Hosting）另外把網路位址留幾個月，正式發布隱私頁之前要在第四節補寫，文字先給負責人看。正式上線前要再決定要不要限定放在台灣機房（待定）。稽核紀錄另外保存，不受 30 天影響。（[OWNER-ANSWERS-2026-12-29](phase-1-decision-register.md#owner-answers-2026-12-29-隱私頁的告知文字改六處)、[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)、[2026-11-23 RC 剩餘項目負責人決定](phase-1-decision-register.md#2026-11-23-rc-剩餘項目負責人決定b-35b-25b-20rc-04)、[PHASE1-DECISIONS-2026-12-01](phase-1-decision-register.md#phase1-decisions-2026-12-01-第一期員工邏輯告知告警與-rc-包去留)）
- **測試環境的費用**：每月以 NT$2,000 為基準。到 50% 通知，到 80% 停止新的雲端建置，到 100% 暫停排程與非必要的 API，但不解除帳單。（[C0-ENG-ACCEPT-2026-09-11](phase-1-decision-register.md#c0-eng-accept-2026-09-11-engineering-c0-acceptance)）
- **正式環境的費用**：每月以 NT$2,000 為基準，到 50%、80%、100% 各通知一次，不自動停任何東西。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **費用告警寄給誰**：先寄給負責人，之後診所接手再換。（[OWNER-CONFIRM-2026-12-23](phase-1-decision-register.md#owner-confirm-2026-12-23現行規則頁同步檢查與五項確認)）
- **什麼時候要發告警**：備份失敗、預約寫入失敗、同步程式整個停掉。客人撞到同一個時段不算失敗。（[OWNER-ANSWERS-2026-12-27](phase-1-decision-register.md#owner-answers-2026-12-27-已記錄瑕疵的收尾負責人的答覆)）
- **還要通知的事**：每晚核對發現日曆和預約對不上、日曆讀回停掉、後端沒有回應、員工驗證碼被鎖住、有預約讀不懂、系統變慢；日曆同步與系統開放的期限，到期前 14 天和 3 天各提醒一次。還沒做。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）

### 發版與退版

- **正式版的檢查**：製作正式版網頁時，只要含有合成模式、示範帳號或本機測試登入，就拒絕產出。正式網域定案前，程式與測試不寫任何正式網域。（[WEB-BUILD-PROFILE-2026-12-08](phase-1-decision-register.md#web-build-profile-2026-12-08網頁建置加-web_build_profileproduction-產物不得含合成模式)）
- **退回舊版前**：舊版會忽略「某天某段不開放」，等於重新開放，而且不會報錯。退版前要先記下這些時段，改用整天休診或固定不開放代替。（[SCHEDULE-CLOSURE-2026-12-17](phase-1-decision-register.md#schedule-closure-2026-12-17某天某段不開放預約)）
- **員工驗證碼的切換**：分四步：以舊模式部署、綁定新驗證器、切到新模式、移除舊的驗證方式。第一步在 2026-12-25 的窗口，其餘和告警、備份的調整同一次開窗做完，不用主管在場；日期（待定）。還沒綁定的人，切換後要先綁定才能做需要驗證碼的操作。前三步可以退回，第四步之後要退回得逐人重新綁定。（[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)、[OWNER-ANSWERS-2026-12-27](phase-1-decision-register.md#owner-answers-2026-12-27-已記錄瑕疵的收尾負責人的答覆)）

## 開發流程與檢查

### 誰做決定、用什麼工具

- **AI 工具**：這個程式庫只用 Claude Code 開，不管是讀檔、改檔或跑指令；Codex、Gemini、Cursor 與其他 AI 工具都不用。例外兩項：GPT 桌面版與 Hermes 的 Claude API 可以看公開程式庫裡的內容、給意見，不開本機資料夾、不給工具、只看不改；合併前的正式審查與寫程式照舊只用 Claude Code。要改用別的工具，先照外部驗收單第 7 節對它實測，通過後另行登記。（[AGENT-TOOLS-CLAUDE-ONLY-2026-12-21](phase-1-decision-register.md#agent-tools-claude-only-2026-12-21本程式庫只用-claude-code-開)）
- **Claude Code 的沙箱**：要不要再開作業系統層的沙箱，還沒決定（待定）。（[AGENT-TOOLS-CLAUDE-ONLY-2026-12-21](phase-1-decision-register.md#agent-tools-claude-only-2026-12-21本程式庫只用-claude-code-開)）
- **誰核什麼**：專案負責人是工程師，不是診所業主。工程範圍、設計與測試方案由負責人核；隱私告知原文、公開信箱這類對外承諾由有權代表診所的人確認，負責人轉達。（[2026-10-24 Sol v2](phase-1-decision-register.md#2026-10-24-sol-v243-包來源收尾與外部驗收分離)）
- **互相衝突時的先後**：病人資料安全 → 資料正確 → 一看就懂、操作直覺 → 好維護、好新增 → 設計感 → 功能數量。交付日與品質標準固定，時間不夠就從後面往前讓；安全底線與必過的檢查不在這個順序裡，一律不讓。（[SCOPE-GOVERNANCE-2026-12-15](phase-1-decision-register.md#scope-governance-2026-12-15衝突時的先後範圍加減同一本帳交付前的攻擊者檢查)）
- **日期的意思**：計畫、路線圖與待辦上的日期都是「最晚完成日」，前置條件成立就可以提前做，不必另外請示，完成後照常回報。寫明「某事之後才做」的是前置條件，不是日期，仍然要等；安全底線與開窗核准也不因提前而放寬。（[SCHEDULE-EARLIEST-2026-12-08](phase-1-decision-register.md#schedule-earliest-2026-12-08計畫上的日期是最晚期限可以提前做)）
- **好維護也是交付內容**：模組邊界、網頁程式的型別檢查、過大檔案拆分、跨元件測試改用實際輸出，都在第一期範圍內；每一項各自先提計畫，再開 PR 與審查。（[PRODUCT-DIRECTION-2026-12-15](phase-1-decision-register.md#product-direction-2026-12-15第一期的定位設計標準與文件瘦身)）

### 合併

- **誰合併**：PR 通過必要檢查與審查後，由 Claude 自己合併，不必先問負責人。（[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)、[PHASE1-FIX-PLAN-DECISIONS-2026-12-02](phase-1-decision-register.md#phase1-fix-plan-decisions-2026-12-02122-修補規劃-d1d13)、[2026-11-06：合併授權與逐批核准邊界](phase-1-decision-register.md#2026-11-06合併授權與逐批核准邊界)）
- **要先找負責人的兩種**：有邏輯變更的，先通知負責人；改治理規則的，合併前先交負責人審閱。（[2026-11-06：合併授權與逐批核准邊界](phase-1-decision-register.md#2026-11-06合併授權與逐批核准邊界)）
- **寫著「先別合」的 PR**：標題或說明有「hold until」「驗收後才合」「after acceptance」的，自動合併一律跳過。（[RATIFY-727-2026-12-09](phase-1-decision-register.md#ratify-727-2026-12-09追認-727-在凍結前合併)）
- **原本等業主驗收的那批 PR**：「驗收後工程」與 W12 修補 PR 不再等業主簽收，跟上最新的主分支、必要檢查通過就合併；合併後由獨立審查複核，審查不過就退回。（[DEMO-RESULT-2026-12-14](phase-1-decision-register.md#demo-result-2026-12-14演示驗收記-defer1219-前完成產品hold-pr-審查通過即合併)）
- **PR 要寫什麼**：證據等級、每一項檢查的結果、審查紀錄。審查代理在 PR 上留言，寫明用的模型與審查的 commit。（[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)）
- **合併方式**：只留 merge commit，不用 squash 或 rebase，並保護 tag。這套規則由負責人在 GitHub 設定。（[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)、[PHASE1-FIX-PLAN-DECISIONS-2026-12-02](phase-1-decision-register.md#phase1-fix-plan-decisions-2026-12-02122-修補規劃-d1d13)）

### 主分支保護與 GitHub 設定

- **主分支必過的檢查**：`main` 必須通過「Verification evidence」，而且 PR 要先跟上最新的主分支；管理者也不能繞過。（[D-013 Branch protection: require…](phase-1-decision-register.md#d-013-branch-protection-required-check-plus-an-admin-bypass---2026-07-26)）
- **主分支禁止的事**：不得強制推送、不得刪除分支，也不得減少必過的檢查或削弱其他保護；要新增必過的檢查，先有具名決定。（[D-013 Branch protection: require…](phase-1-decision-register.md#d-013-branch-protection-required-check-plus-an-admin-bypass---2026-07-26)）
- **核准人數**：GitHub 上要求的核准審查數維持 0，討論串要解決才能合併；有第二位可信的真人維護者時再檢討。（[WP-B1～B11 signed internal-prepro…](phase-1-decision-register.md#wp-b1b11-signed-internal-preproduction-decisions--2026-09-15)、[D-013 Branch protection: require…](phase-1-decision-register.md#d-013-branch-protection-required-check-plus-an-admin-bypass---2026-07-26)）
- **後台設定的標準值**：機密掃描與推送時的機密攔截都開啟，Wiki 關閉。自動化流程只用 GitHub 官方的動作和 `pnpm/action-setup`，並且要用完整的 commit 編號鎖定版本。（[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)）
- **新增第三方動作**：先在登記簿改標準值清單，不在流程檔裡直接加。（[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)）
- **每週核對**：每週自動讀回 GitHub 後台設定，和標準值不同就通知負責人。登記簿訂的上線期限是 2026-12-12，沒有記是否已上線（待確認）。（[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)）
- **只能由負責人改**：GitHub 設定、分支保護與機密值由負責人親自執行，AI 只把完整指令交給負責人。（[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)）

### 指令攔截

- **不跳確認框**：攔截器能證明指令無害就放行，否則直接擋下，並寫明替代做法。攔截器自己當掉或逾時，也算擋下。（[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)）
- **一律擋下的指令**：`git clean -f`、`git stash`、`git branch -D`、改全域 git 設定、`Remove-Item -Recurse`、用 `gh api` 改設定、在 `main` 上 commit、`npm install`。（[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)）
- **有條件放行的指令**：還原檔案（`reset --hard`、`checkout -- .`、`restore .`）只在沒有未提交的變更、也沒指定其他版本時放行；`rm -rf` 只限 `/tmp/claude-0` 底下與程式庫內的建置產物；移除工作目錄只限清單內、沒有程式在用的。（[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)）

### 檢查與證據

- **不算完成的情況**：程式與測試都合併了、只差真實環境驗收的工作，要標「外部驗收未完成」，不算完成，也不能報完成。合成測試與 CI 結果不能當成外部驗收證據。（[本次取代的適用方式與驗收界線](phase-1-decision-register.md#本次取代的適用方式與驗收界線)、[業主原話](phase-1-decision-register.md#業主原話-1)、[執行界線與仍未回答的項目](phase-1-decision-register.md#執行界線與仍未回答的項目)）
- **舊證據不見時**：歷史說法記為「未驗證」，可以用合成資料重做，但要用新的證據編號；不覆蓋歷史，也不偽造或重建原件。（[負責人決定原文](phase-1-decision-register.md#負責人決定原文)、[WP-B1～B11 signed internal-prepro…](phase-1-decision-register.md#wp-b1b11-signed-internal-preproduction-decisions--2026-09-15)、[WP-B6A private evidence custody…](phase-1-decision-register.md#wp-b6a-private-evidence-custody--2026-09-27)）
- **私有證據放哪裡**：放在診所負責人擁有的 Google Drive 資料夾，只有診所負責人能看，其他人要由診所負責人為該次審查分享才看得到；連結不進程式庫。程式庫只留去識別化的清單：檔名、大小、SHA-256 與 UTC 時間。（[WP-B6A private evidence custody…](phase-1-decision-register.md#wp-b6a-private-evidence-custody--2026-09-27)）
- **本機測試資料**：只用合成資料，不收集真實資料，也不呼叫外部服務。（[Test-only authority - 2026-07-20](phase-1-decision-register.md#test-only-authority---2026-07-20)）
- **C1 驗收資料**：不繞過 API 直接寫入合成病患或索引。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）
- **交付前的安全檢查**：交付前從攻擊者的角度檢查一輪對外入口。只讀程式，並在本機模擬器與 CI 用合成資料重現；對 C1 只做唯讀查詢、不送大量請求；不碰正式環境、試營運專案、真實資料與第三方系統，也不產出可以直接攻擊正式系統的工具。發現分為「交付前必修」與「之後修」。（[SCOPE-GOVERNANCE-2026-12-15](phase-1-decision-register.md#scope-governance-2026-12-15衝突時的先後範圍加減同一本帳交付前的攻擊者檢查)）
- **程式碼安全掃描**：用固定版本的 Semgrep CE 掃描，沒過就不能合併，掃描的 commit 要和候選 commit 相同。正式上線評估前，或程式庫符合上傳掃描結果的資格時，重新評估掃描工具，以先到者為準。（[D-013 Branch protection: require…](phase-1-decision-register.md#d-013-branch-protection-required-check-plus-an-admin-bypass---2026-07-26)）
- **安全掃描的例外**：只認核准清單 `security/sast-approved-suppressions.json` 上的條目，一筆只對一個結果。新增條目要先在登記簿記下負責人的核准；登記簿目前核准的是 `step-up.node.ts` 產生驗證碼那一行。（[STAFF-STEP-UP-2026-12-17](phase-1-decision-register.md#staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼)）
- **推送前金鑰掃描的例外**：寫在 `.f8-prepush-allow`，每一個檔都要負責人核准。CI 的金鑰掃描沒有這些例外，照舊全部掃。（[OWNER-ANSWERS-2026-12-28](phase-1-decision-register.md#owner-answers-2026-12-28-預約客人資料與上線前的題目)）
- **Safari（WebKit）測試偶發卡住**：第一次開頁逾時、重試後通過的，CI 可以放行，每個測試工作最多 3 個；其他失敗照舊擋下。到 2027-01-31 為止（暫行）：找到根因就修好並撤銷，要再延長得另立條目。（[E2E-WEBKIT-GOTO-ALLOWANCE-2026-12-08](phase-1-decision-register.md#e2e-webkit-goto-allowance-2026-12-08webkit-首次導覽逾時重試通過時不擋-ci)、[E2E-WEBKIT-GOTO-ALLOWANCE-EXT-2026-12-27](phase-1-decision-register.md#e2e-webkit-goto-allowance-ext-2026-12-27-webkit-首次導覽逾時的放行延到-2027-01-31)）
- **已知限制的台帳（shortcut）**：最晚 2026-12-30 全部處理完，不延期。能升級的升級並附測試；改寫 `guard-commands.mjs` 與 `check-structure.mjs` 要先寫計畫；升級前提不在 AI 手上的兩筆，寫明升級條件並由負責人接受。（[SHORTCUT-LEDGER-2026-12-13](phase-1-decision-register.md#shortcut-ledger-2026-12-13shortcut-台帳全部在-2026-12-30-前結清)）
- **網頁速度量測改用標準算法**：`lab-vitals.mjs` 要改用 web-vitals 套件，得先另經套件政策核准（待定）。（[SHORTCUT-LEDGER-2026-12-13](phase-1-decision-register.md#shortcut-ledger-2026-12-13shortcut-台帳全部在-2026-12-30-前結清)）

### 網頁下載量上限

- **預約頁**（`/patient.html`，壓縮後）：總量 86.5 KiB；其中文件 7.5、程式 56、樣式 13.5、圖片 12 KiB。（[PERF-BUDGET-RELAX-2026-12-27](phase-1-decision-register.md#perf-budget-relax-2026-12-27-下載量上限可以放寬每次都要留紀錄)、[PERF-W12-POLISH-BUDGET-2026-12-07](phase-1-decision-register.md#perf-w12-polish-budget-2026-12-07w12-外觀修補後重評-patienthtml-與-indexhtml-的-stylesheettotal)、[PERF-E3-BUDGET-2026-12-03](phase-1-decision-register.md#perf-e3-budget-2026-12-03e3-預約頁收尾後重評-patienthtml-stylesheettotal-與-indexhtml-scripttotal)、[2026-10-20 追記：診所資訊卡改放標題帶，只在第一步，卡…](phase-1-decision-register.md#2026-10-20-追記診所資訊卡改放標題帶只在第一步卡片內沒有文字連結)、[實作結果](phase-1-decision-register.md#實作結果2026-10-19gzip-實測)）
- **工作臺**（`/index.html`，壓縮後）：總量 114 KiB；其中文件 10、程式 80、樣式 18.5 KiB。登入後才載入的 517 B，12/3 的條目都算進程式與總量；12/14 把程式上限定為 72 KiB 時的實測沒有加上它，所以要不要照算（待確認）；現在的 80 KiB 加上它也沒超過。（[PERF-BUDGET-RELAX-2026-12-27](phase-1-decision-register.md#perf-budget-relax-2026-12-27-下載量上限可以放寬每次都要留紀錄)、[PERF-W12-FIXES-BUDGET-2026-12-14](phase-1-decision-register.md#perf-w12-fixes-budget-2026-12-14w12-修復合併後-indexhtml-的-script-預算)、[PERF-W12-POLISH-BUDGET-2026-12-07](phase-1-decision-register.md#perf-w12-polish-budget-2026-12-07w12-外觀修補後重評-patienthtml-與-indexhtml-的-stylesheettotal)、[PERF-E3-W2-MERGE-BUDGET-2026-12-03](phase-1-decision-register.md#perf-e3-w2-merge-budget-2026-12-03e3-合併-w2-之後重評-indexhtml-scripttotal)、[PERF-E2B-BUDGET-2026-12-03](phase-1-decision-register.md#perf-e2b-budget-2026-12-03e2b-後重評-indexhtml-scripttotal-與-patienthtml-stylesheet)）
- **隱私頁**（`/privacy.html`，壓縮後）：總量 9.25 KiB，其中文件 5 KiB。（[PERF-BUDGET-RELAX-2026-12-27](phase-1-decision-register.md#perf-budget-relax-2026-12-27-下載量上限可以放寬每次都要留紀錄)、[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)）
- **日曆連線部分**（工作臺開機就載入）：73,728 B。（[PERF-BUDGET-RELAX-2026-12-27](phase-1-decision-register.md#perf-budget-relax-2026-12-27-下載量上限可以放寬每次都要留紀錄)、[PERF-CALENDAR-SESSION-2026-12-21](phase-1-decision-register.md#perf-calendar-session-2026-12-21日曆-session-桶放寬到-68-kib)）
- **商務分頁**（含「用量與匯出」）：17,408 B。（[PERF-BUDGET-RELAX-2026-12-27](phase-1-decision-register.md#perf-budget-relax-2026-12-27-下載量上限可以放寬每次都要留紀錄)、[PERF-BUSINESS-TAB-2026-12-27](phase-1-decision-register.md#perf-business-tab-2026-12-27商務桶放寬到-16-kib)、[PERF-BUSINESS-TAB-2026-12-23](phase-1-decision-register.md#perf-business-tab-2026-12-23商務桶放寬到-15-kib)）
- **維護者頁與「修正格式」對話框**：8,704 B，第一次用到才下載（待確認）。（[PERF-CALENDAR-ON-DEMAND-2026-12-17](phase-1-decision-register.md#perf-calendar-on-demand-2026-12-17日曆審核用到才載入的部分另立一桶)、[PERF-CALENDAR-SESSION-2026-12-21](phase-1-decision-register.md#perf-calendar-session-2026-12-21日曆-session-桶放寬到-68-kib)）
- **登入頁標誌與動畫**：11,264 B，看得到登入頁或剛登入才下載（待確認）。（[PERF-SIGN-IN-2026-12-18](phase-1-decision-register.md#perf-sign-in-2026-12-18登入頁的標誌與描繪動畫另立一桶)、[PERF-CALENDAR-SESSION-2026-12-21](phase-1-decision-register.md#perf-calendar-session-2026-12-21日曆-session-桶放寬到-68-kib)）
- **日曆審核頁的通知區**：2,304 B，有事項要列才下載（待確認）。（[PERF-BUDGET-RELAX-2026-12-27](phase-1-decision-register.md#perf-budget-relax-2026-12-27-下載量上限可以放寬每次都要留紀錄)、[PERF-CALENDAR-NOTICES-2026-12-18](phase-1-decision-register.md#perf-calendar-notices-2026-12-18日曆審核頁的通知區另立一桶)、[PERF-CALENDAR-SESSION-2026-12-21](phase-1-decision-register.md#perf-calendar-session-2026-12-21日曆-session-桶放寬到-68-kib)）
- **員工驗證碼**：7,168 B，用到新驗證方式或設定連結時才下載（待確認）。（[PERF-STAFF-STEP-UP-2026-12-21](phase-1-decision-register.md#perf-staff-step-up-2026-12-21員工驗證碼的對話框與設定區塊另立一桶)、[PERF-CALENDAR-SESSION-2026-12-21](phase-1-decision-register.md#perf-calendar-session-2026-12-21日曆-session-桶放寬到-68-kib)）
- **怎麼放寬**：修正需要時可以放寬到剛好夠用再加約 5～10%，每次在設定檔與登記簿的表各留一筆；任何一項累計超過 100 KB 先問負責人（這兩個數字是我方訂的；負責人說的是幾 KB 直接放寬、幾百 KB 才先問、一定留紀錄）。大的東西照舊另立一項、用到才載入。（[PERF-BUDGET-RELAX-2026-12-27](phase-1-decision-register.md#perf-budget-relax-2026-12-27-下載量上限可以放寬每次都要留紀錄)）
- **還沒有上限的模組**：登入後才載入、還沒訂上限的模組也要訂下載量上限。2026-12-25 開窗後先實測，再另立條目訂數字（待定）。（[OWNER-CONFIRM-2026-12-23](phase-1-decision-register.md#owner-confirm-2026-12-23現行規則頁同步檢查與五項確認)）
- **延後載入的上限寫在兩處**：檢查程式裡的上限是天花板，`deferred-asset-budget.json` 只能訂得更嚴。（[PERF-CALENDAR-SESSION-2026-12-21](phase-1-decision-register.md#perf-calendar-session-2026-12-21日曆-session-桶放寬到-68-kib)、[PERF-BUSINESS-TAB-2026-12-23](phase-1-decision-register.md#perf-business-tab-2026-12-23商務桶放寬到-15-kib)、[PERF-DEFERRED-BUDGET-2026-12-02](phase-1-decision-register.md#perf-deferred-budget-2026-12-02延後載入預算拆成日曆-session-與商務分頁兩桶)）

### 套件安全更新

- **處理期限**：開發用套件的中度警示 30 日內、低度 90 日內處理；高度與嚴重的升級處理。逐筆重新確認，不得用「略過」清掉警示。（[PHASE1-GOVERNANCE-2026-12-01](phase-1-decision-register.md#phase1-governance-2026-12-01-治理審查後的負責人決定)）
- **跨大版本更新**：同一個大版本內可以直接修；跨大版本的另案處理，重審期限是 2026-12-24。已逾 30 日的中度警示，期限也是 2026-12-24。（[PHASE1-GOVERNANCE-2026-12-01](phase-1-decision-register.md#phase1-governance-2026-12-01-治理審查後的負責人決定)）
- **暫時例外**：每一筆都要在 `security/audit-exceptions.json` 登記核准編號與到期日，沒登記、不完整或過期就不能通過檢查。例外的終點是移除；到期仍沒有修補版、需要延長時，要重新取得負責人核准，不得自行延長。（[D-013 Branch protection: require…](phase-1-decision-register.md#d-013-branch-protection-required-check-plus-an-admin-bypass---2026-07-26)、[2026-10-10 開發工具 braces 例外延期](phase-1-decision-register.md#2026-10-10-開發工具-braces-例外延期)）
- **Node 版本**：跟著 Node 的長期支援版走，每季檢查一次。正式的規範文件排在 12 月（延後）。（[2026-11-23 RC 剩餘項目負責人決定](phase-1-decision-register.md#2026-11-23-rc-剩餘項目負責人決定b-35b-25b-20rc-04)）

### 程式寫法

- **網頁不打包成單一檔案**：上線的檔案要能逐檔對回原始碼。載入速度用預先載入（`modulepreload`）處理，檔案數量由檢查把關。（[Web-standards audit directions -…](phase-1-decision-register.md#web-standards-audit-directions---2026-07-26)、[PUBLISH-MERGE-2026-12-25](phase-1-decision-register.md#publish-merge-2026-12-25三個大的網頁程式檔分小檔寫發布時併回一個檔)）
- **三個檔例外**：`patient-app.js`、`admin-bootstrap.js`、`modules/admin-view.js` 可以把原始碼分成小檔，發布時各自併回一個檔；出貨的檔數與下載量上限不變。其他檔要比照，須另立條目。（[PUBLISH-MERGE-2026-12-25](phase-1-decision-register.md#publish-merge-2026-12-25三個大的網頁程式檔分小檔寫發布時併回一個檔)）
- **資料編號**：正式資料用資料庫自動產生的編號；診所需要的流水號另設欄位，不拿來當資料編號。（[D-013 Branch protection: require…](phase-1-decision-register.md#d-013-branch-protection-required-check-plus-an-admin-bypass---2026-07-26)）
- **畫面的資料來源**：C1 測試環境交付的預約頁與工作臺以後端資料為準，不得用瀏覽器暫存或假資料充當；本機 127.0.0.1 的示範模式不在此限。（[IP-001 scope clarification — 202…](phase-1-decision-register.md#ip-001-scope-clarification--2026-09-15)、[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）
- **寫進網頁的內容**：每個插入的值都要先轉義，`trusted-html.js` 是第二層結構檢查，不引入消毒套件。日後要把它當完整消毒器使用，須另立條目。（[SHORTCUT-LEDGER-2026-12-13](phase-1-decision-register.md#shortcut-ledger-2026-12-13shortcut-台帳全部在-2026-12-30-前結清)）
- **網頁裡的連結與導向**：連結只允許 `http`、`https`、`mailto`、`tel`，自動導向的寫法預設拒絕，只放行已核准的標記（暫行）。（[2026-11-09 SOL-HTML 導向語法工程裁定](phase-1-decision-register.md#2026-11-09-sol-html-導向語法工程裁定)、[2026-11-09 W3 保守工程裁定](phase-1-decision-register.md#2026-11-09-w3-保守工程裁定待負責人知悉)）
- **還沒核定的工程選擇**：W3 那批標示不需負責人核准的工作包，採拒絕、少揭露等保守做法，並在 PR 註明「Claude 裁定待負責人事後知悉」（暫行）。雲端、部署、權限、金鑰、真實資料與業務決定不適用，仍要另行授權。（[2026-11-09 W3 保守工程裁定](phase-1-decision-register.md#2026-11-09-w3-保守工程裁定待負責人知悉)）
- **班表輸入上限**：日期例外最多 366 筆，不開放時段最多 500 筆，超過就拒收。（[2026-11-23 RC 剩餘項目負責人決定](phase-1-decision-register.md#2026-11-23-rc-剩餘項目負責人決定b-35b-25b-20rc-04)）
- **營業時間核對**：自動檢查要連同給搜尋引擎讀的結構化資料一起核對，不只核對畫面上的文字。（[D-016 partial: Calendar must syn…](phase-1-decision-register.md#d-016-partial-calendar-must-synchronize-with-the-workbench---2026-07-28)）
- **已記錄的瑕疵**：稽核與審查記下的瑕疵不留到下次，不論優先度（低優先與美術低優先也算），一起修完再做總稽核；修法會改預約規則、公開契約、儲存格式、索引、基礎設施或告知文字的，先問負責人。（[FIX-RECORDED-FLAWS-2026-12-27](phase-1-decision-register.md#fix-recorded-flaws-2026-12-27已記錄的瑕疵不留到下次)）
- **排在交付後的工程**：CI 加固併入交付後的維運清單，交付後再做。（[PHASE1-DELIVERY-2026-12-02](phase-1-decision-register.md#phase1-delivery-2026-12-02交接完成日-1210窗口就緒即開)、[PHASE1-FIX-PLAN-DECISIONS-2026-12-02](phase-1-decision-register.md#phase1-fix-plan-decisions-2026-12-02122-修補規劃-d1d13)、[DELIVERY-DATE-2026-12-15](phase-1-decision-register.md#delivery-date-2026-12-15交付日由-1219-改為-1225)）

### 文件與治理

- **程式庫公開**：`waydefu/clinic` 維持公開，所以每個提交的檔案都必須能公開，也不得放入個資。（[GC-001 repository visibility — 2…](phase-1-decision-register.md#gc-001-repository-visibility--2026-09-09)）
- **不公開的發現**：稽核逐項結果與修補路線圖，在修好之前不放進程式庫。（[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)、[SCORECARD-STANDARD-V2-2026-12-07](phase-1-decision-register.md#scorecard-standard-v2-2026-12-07六體系評估標準-v20-取代-v1)）
- **改已核准的決定**：新增一條有日期的取代紀錄，並檢視受影響的契約、規則、稽核、隱私告知與操作手冊。核准紀錄用 8 個欄位的樣板。（[Approval record template](phase-1-decision-register.md#approval-record-template)、[PHASE1-GOVERNANCE-2026-12-01](phase-1-decision-register.md#phase1-governance-2026-12-01-治理審查後的負責人決定)）
- **D-001～D-016 的狀態**：只有「待定、已核准、延後」三種。要由具名的診所負責人記下答案與核准日期才算已核准，不從網站、訊息或日曆推論。（[2026-09-22 owner scope overlay](phase-1-decision-register.md#2026-09-22-owner-scope-overlay不修改既有-d-series-狀態)）
- **這一頁要跟著登記簿更新**：登記簿新增或改過段落、這一頁沒有重新核對，就不能合併。（[OWNER-CONFIRM-2026-12-23](phase-1-decision-register.md#owner-confirm-2026-12-23現行規則頁同步檢查與五項確認)）
- **文件瘦身**：要做，但先提計畫交負責人審閱（待定）。這項決定不授權刪改 `AGENTS.md`、`GOVERNANCE.md`、`CLAUDE.md` 或登記簿的既有條目。（[PRODUCT-DIRECTION-2026-12-15](phase-1-decision-register.md#product-direction-2026-12-15第一期的定位設計標準與文件瘦身)）
- **安全底線副本**：`CLAUDE.md` 裡的副本保留；資料庫匯入匯出與公開程式庫，列在 `AGENTS.md`「維持停用」的項目，已核准的排程備份匯出不受影響。（[PHASE1-GOVERNANCE-2026-12-01](phase-1-decision-register.md#phase1-governance-2026-12-01-治理審查後的負責人決定)）
- **專案階段的寫法**：路線圖與執行計畫維持寫「目前在 Stage 1」。（[PHASE1-GOVERNANCE-2026-12-01](phase-1-decision-register.md#phase1-governance-2026-12-01-治理審查後的負責人決定)）
- **評分標準**：用六體系評估標準 v2.0，共 119 項，位階低於安全底線與登記簿。調整基線要另立條目。（[SCORECARD-STANDARD-V2-2026-12-07](phase-1-decision-register.md#scorecard-standard-v2-2026-12-07六體系評估標準-v20-取代-v1)）
- **步數標準**：櫃台建一筆預約 5 步、5 個必填（多的一格是「告知方式」）；改期 4 下（手機現在要 5 下，還沒改回來）。不能再變多，要調整另立條目。（[STEP-BASELINE-2026-12-28](phase-1-decision-register.md#step-baseline-2026-12-28-調整步數標準櫃台建一筆預約-5-格)）
- **評分標準待改的一項**：E1.3 對首頁轉址方式的寫法和實作不同，下次改版處理（延後）。（[SCORECARD-STANDARD-V2-2026-12-07](phase-1-decision-register.md#scorecard-standard-v2-2026-12-07六體系評估標準-v20-取代-v1)）

## 介面、美術與官網

### 設計標準與審查

- **設計水準**：以世界競賽級為目標，看重概念與工藝，不靠重特效。預約頁、員工工作臺、日曆審核三個介面都適用。（[PRODUCT-DIRECTION-2026-12-15](phase-1-decision-register.md#product-direction-2026-12-15第一期的定位設計標準與文件瘦身)）
- **依據的標準**：三個介面照 `docs/design/art-layout-standard.md` 與 `docs/design/ui-ux-rules.md`。無障礙與速度的檢查不因設計目標放寬。（[PRODUCT-DIRECTION-2026-12-15](phase-1-decision-register.md#product-direction-2026-12-15第一期的定位設計標準與文件瘦身)、[PHASE1-ART-STANDARD-2026-12-02](phase-1-decision-register.md#phase1-art-standard-2026-12-02美術與版面標準重訂舊美術技能刪除手機版細項)）
- **怎麼審**：手機優先；每一條各自判定並附量測或截圖，不打總分。審查技能用 `ui-art`。（[PHASE1-ART-STANDARD-2026-12-02](phase-1-decision-register.md#phase1-art-standard-2026-12-02美術與版面標準重訂舊美術技能刪除手機版細項)）
- **文字與操作**：一看就懂、白話精簡，不出現工程用語、代碼或抽象設計；常用操作放在看得到的位置。（[DEMO-REQUESTS-2026-12-14](phase-1-decision-register.md#demo-requests-2026-12-14演示提出的預約頁工作臺日曆需求與五項決定)）
- **標題與重點字的顏色**：三個介面的標題、人名、時間與按鈕上的字用淡彩漸層：淺色主題用深的一組，深色主題用淡的一組，護眼主題維持實色。小字、內文與紅色的「未到」不用漸層；每一段顏色對底色都要達標（一般字 4.5:1、大字 3:1）；強制高對比與列印時退回實色。（[INK-TINT-2026-12-26](phase-1-decision-register.md#ink-tint-2026-12-26-標題與重點字用淡彩漸層三個畫面一起換)）
- **圖示**：適合的地方用自己畫的圖示，不要只有純文字。（[PRODUCT-DIRECTION-2026-12-15](phase-1-decision-register.md#product-direction-2026-12-15第一期的定位設計標準與文件瘦身)）
- **平板寬度**：768 寬算窄版，單欄排列，但不拉滿整個畫面。（[PHASE1-ART-STANDARD-2026-12-02](phase-1-decision-register.md#phase1-art-standard-2026-12-02美術與版面標準重訂舊美術技能刪除手機版細項)）
- **預約頁的改動範圍**：只改演示時與演示後提出的項目，另由我方自行復審。建議若會改變業主看過的樣子或流程，先交負責人決定。（[PRODUCT-DIRECTION-2026-12-15](phase-1-decision-register.md#product-direction-2026-12-15第一期的定位設計標準與文件瘦身)）
- **iPhone 實機走查**：主畫面開啟、Google 登入、捲動與旁白，借診所人員的手機做，或排在正式上線前；登記簿沒有記是否已做（待確認）。（[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)）
- **設計技能**：可以改寫甚至重做，但仍要經過審查，治理文件與必過的檢查不因此放寬。（[2026-10-12 官網療程插圖替換與素材權利確認](phase-1-decision-register.md#2026-10-12-官網療程插圖替換與素材權利確認)）

### 預約頁外觀

- **風格**：和官網同一種風格，用共用的品牌色設定 `brand-tokens.css`。最上面的標題帶用現有的淡綠底圖，往下淡出。（[負責人核可的計畫](phase-1-decision-register.md#負責人核可的計畫)、[業主原話](phase-1-decision-register.md#業主原話)）
- **主題**：保留自動、淺色、護眼、深色四種；預約頁預設淺色，使用者選過的優先。深色主題用深綠漸層，不載入底圖。（[負責人核可的計畫](phase-1-decision-register.md#負責人核可的計畫)）
- **版面**：單一置中欄，最寬 64rem；標題帶、診所資訊卡與預約流程同寬。（[2026-10-20 追記：診所資訊卡改放標題帶，只在第一步，卡…](phase-1-decision-register.md#2026-10-20-追記診所資訊卡改放標題帶只在第一步卡片內沒有文字連結)）
- **診所資訊卡**：放在標題下方，只在第一步出現；手機不顯示，同樣的資訊在頁尾。內容是門診時間、地址、電話與健保標章，卡片裡沒有連結。（[2026-10-20 追記：診所資訊卡改放標題帶，只在第一步，卡…](phase-1-decision-register.md#2026-10-20-追記診所資訊卡改放標題帶只在第一步卡片內沒有文字連結)）
- **手機第一步的求助電話**：標題下有一行純文字的電話，不做成連結。（[2026-11-15 官網六項評分修正](phase-1-decision-register.md#2026-11-15-官網六項評分修正第一二批)）
- **看診項目**：下方寫明「選好看診項目後，會自動進到選擇時段。」只有一個服務時佔滿整列。（[2026-11-15 官網六項評分修正](phase-1-decision-register.md#2026-11-15-官網六項評分修正第一二批)）
- **步驟列**：不放「STEP 01／02」小標；還沒進行的步驟用主要文字色與內文字級。（[2026-11-15 官網六項評分修正](phase-1-decision-register.md#2026-11-15-官網六項評分修正第一二批)）
- **頁尾**：門診時間分行，並合併連續的星期，例如「週三至週五 12:00–20:00」。健保標章在所有螢幕寬度都顯示。（[2026-11-15 官網六項評分修正](phase-1-decision-register.md#2026-11-15-官網六項評分修正第一二批)、[2026-10-20 追記：診所資訊卡改放標題帶，只在第一步，卡…](phase-1-decision-register.md#2026-10-20-追記診所資訊卡改放標題帶只在第一步卡片內沒有文字連結)）
- **按鈕與連結**：按鈕用膠囊外形。「回官網」與頁尾連結用淡色膠囊、不加底線、高 44px；句子裡的連結保留底線。（[PHASE1-ART-STANDARD-2026-12-02](phase-1-decision-register.md#phase1-art-standard-2026-12-02美術與版面標準重訂舊美術技能刪除手機版細項)、[2026-10-25 官網卡片質感、換頁接續、圖片淡入、每頁獨立…](phase-1-decision-register.md#2026-10-25-官網卡片質感換頁接續圖片淡入每頁獨立標題與官方社群配色)）
- **社群圖示**：只放圖示，不加文字；用官方品牌色圓底，圖形與官網原始碼用同一份，不另外下載品牌檔。（[BOOKING-SOCIAL-ICONS-2026-12-01](phase-1-decision-register.md#booking-social-icons-2026-12-01-預約頁社群連結只留官方圖示)、[C1-W12-FOLLOWUP-2026-12-06](phase-1-decision-register.md#c1-w12-followup-2026-12-06-126-窗口後的介面決定)）
- **標誌與「回官網」**：都連到診所既有官網 `www.beauessence.com.tw`；404 頁的「回到首頁」也一樣。手機版也有「回官網」。（[2026-11-28 第一期不做官網](phase-1-decision-register.md#2026-11-28-第一期不做官網)、[2026-10-25 官網卡片質感、換頁接續、圖片淡入、每頁獨立…](phase-1-decision-register.md#2026-10-25-官網卡片質感換頁接續圖片淡入每頁獨立標題與官方社群配色)）
- **邊距、焦點框與瀏覽器列顏色**：手機兩側各留 1rem；焦點框用 `#7a5400`，深色主題用淺琥珀；淺色主題的瀏覽器列用 `#155c48`（待確認）。（[實作結果](phase-1-decision-register.md#實作結果2026-10-19gzip-實測)）
- **語言版本**：業主表示不需要英文版，但還不是正式核准（待定）。（[Owner answers to the 39-question…](phase-1-decision-register.md#owner-answers-to-the-39-question-decision-list---2026-08-16)）
- **樣式檔限制**：`clinic-booking.css` 是鎖定檔，沒有授權不得修改；預約頁新增的樣式寫在 `styles.css`。（[PERF-E3-BUDGET-2026-12-03](phase-1-decision-register.md#perf-e3-budget-2026-12-03e3-預約頁收尾後重評-patienthtml-stylesheettotal-與-indexhtml-scripttotal)）
- **比對用的基準截圖**：預約頁的基準截圖要另外重拍，登記簿沒有記是否已完成（待確認）。（[不得擴張的限制](phase-1-decision-register.md#不得擴張的限制)）

### 工作臺與登入頁

- **按鈕外形**：工作臺維持方角，和預約頁的膠囊按鈕分開看待。（[PHASE1-ART-STANDARD-2026-12-02](phase-1-decision-register.md#phase1-art-standard-2026-12-02美術與版面標準重訂舊美術技能刪除手機版細項)）
- **畫面與順序**：手機「今天」的動作靠右；畫面不出現「要求取消」。員工帳號、公告、個管三頁中，先做公告。（[OWNER-ANSWERS-2026-12-17](phase-1-decision-register.md#owner-answers-2026-12-17工作臺改版要用到的八條規則)）
- **確認框**：開啟工作臺時就載入好，不改成按了才下載。（[PERF-E2B-BUDGET-2026-12-03](phase-1-decision-register.md#perf-e2b-budget-2026-12-03e2b-後重評-indexhtml-scripttotal-與-patienthtml-stylesheet)）
- **登入頁**：診所標誌會畫出來。圖檔載不到時，原位顯示診所名稱，登入照常使用。（[PERF-SIGN-IN-2026-12-18](phase-1-decision-register.md#perf-sign-in-2026-12-18登入頁的標誌與描繪動畫另立一桶)）
- **主題**：工作臺維持自己原本的預設，不跟著預約頁改成淺色。（[負責人核可的計畫](phase-1-decision-register.md#負責人核可的計畫)）

### 動效、字型與放大

- **動畫做法**：用瀏覽器內建功能做，不引入 Anime.js；日後要引入，需要新的業主決定。（[2026-10-10 官網動效與醫療文案審閱](phase-1-decision-register.md#2026-10-10-官網動效與醫療文案審閱ui-技能)）
- **「減少動態」**：裝置開了這個設定，登入頁不播動畫，頁面也不平滑捲動。（[PERF-SIGN-IN-2026-12-18](phase-1-decision-register.md#perf-sign-in-2026-12-18登入頁的標誌與描繪動畫另立一桶)、[PERF-M-MOTION-BUDGET-2026-12-03](phase-1-decision-register.md#perf-m-motion-budget-2026-12-03m-動效一致後重評-indexhtml-scripttotal)）
- **捲動位置**：捲動或移動焦點時，要讓開固定在畫面上的結果訊息。預約頁與工作臺共用同一套做法。（[PERF-M-MOTION-BUDGET-2026-12-03](phase-1-decision-register.md#perf-m-motion-budget-2026-12-03m-動效一致後重評-indexhtml-scripttotal)）
- **字型**：用裝置內建的字型，不下載中文網頁字型。（[Fonts: system stack retained - 2…](phase-1-decision-register.md#fonts-system-stack-retained---2026-07-27)）
- **放大文字**：在 320 與 390 寬的手機上把文字放大到 200%，頁面不得需要左右捲動；日期時間與電話整塊換行，不從中間拆開。（[PERF-E3-BUDGET-2026-12-03](phase-1-decision-register.md#perf-e3-budget-2026-12-03e3-預約頁收尾後重評-patienthtml-stylesheettotal-與-indexhtml-scripttotal)）

### 官網

- **第一期不做官網**：診所既有官網由原廠商維護，我方不改。標準寫在 `docs/design/official-site-standard.md`，由廠商驗收時落實。（[2026-11-28 第一期不做官網](phase-1-decision-register.md#2026-11-28-第一期不做官網)、[PHASE1-ART-STANDARD-2026-12-02](phase-1-decision-register.md#phase1-art-standard-2026-12-02美術與版面標準重訂舊美術技能刪除手機版細項)）
- **本系統的轉址**：根目錄 `/` 導向 `/booking`；`/clinic`、`/clinic.html` 與 `/clinic/` 底下的網址都永久轉到既有官網。（[2026-11-28 第一期不做官網](phase-1-decision-register.md#2026-11-28-第一期不做官網)）
- **程式庫裡的官網原始碼**：保留不刪，但不上線；先前各版官網的配色與版面決定只當歷史紀錄。凍結範圍與原始碼去留要另立條目，在那之前維持現狀（待定）。（[2026-11-28 第一期不做官網](phase-1-decision-register.md#2026-11-28-第一期不做官網)、[PHASE1-GOVERNANCE-2026-12-01](phase-1-decision-register.md#phase1-governance-2026-12-01-治理審查後的負責人決定)）
- **日後若要用這份原始碼**：先完成醫療文案審閱，確認器材照的使用權與 AI 插圖的商用條款，並決定隱私權說明要不要另加地圖一節（待確認）。（[2026-10-20 官網 /clinic 改版（#249）不等…](phase-1-decision-register.md#2026-10-20-官網-clinic-改版249不等-c1準備合併)、[2026-10-12 官網視覺方向 A+B 與「點了才載入」的…](phase-1-decision-register.md#2026-10-12-官網視覺方向-ab-與點了才載入的-google-地圖)、[2026-10-12 官網療程插圖替換與素材權利確認](phase-1-decision-register.md#2026-10-12-官網療程插圖替換與素材權利確認)）
- **官網的預約按鈕**：由廠商改連到新網域的預約頁，用一般連結、同一個分頁開啟，不用內嵌框架。正式上線前不指向 C1；新網域名稱還沒定（待定）。（[PHASE1-DOMAIN-DIRECTION-2026-12-06](phase-1-decision-register.md#phase1-domain-direction-2026-12-06網域走新網域診所名義註冊)、[PHASE1-DELIVERY-2026-12-02](phase-1-decision-register.md#phase1-delivery-2026-12-02交接完成日-1210窗口就緒即開)）
- **官網的 `/booking` 網址**：可以請廠商把它永久轉址到新預約頁，供文宣使用；這是可選的，只做轉址。（[PHASE1-DOMAIN-DIRECTION-2026-12-06](phase-1-decision-register.md#phase1-domain-direction-2026-12-06網域走新網域診所名義註冊)）
- **只有一套預約系統**：官網只連到同一套預約系統，不另外建第二套。（[IP-001 scope clarification — 202…](phase-1-decision-register.md#ip-001-scope-clarification--2026-09-15)、[PHASE1-DOMAIN-DIRECTION-2026-12-06](phase-1-decision-register.md#phase1-domain-direction-2026-12-06網域走新網域診所名義註冊)）
- **給搜尋引擎的資料**：結構化資料與商家檔案隨網域定案另立條目；頁面標示的正式網址屆時一起更新（待定）。（[PHASE1-AUDIT-GOVERNANCE-2026-12-07](phase-1-decision-register.md#phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍)、[PHASE1-DOMAIN-DIRECTION-2026-12-06](phase-1-decision-register.md#phase1-domain-direction-2026-12-06網域走新網域診所名義註冊)）

<!-- 登記簿核對紀錄
不要手改。每行是一個登記簿段落核對時的內容代碼；用 node scripts/confirm-current-rules.mjs 更新。
41806f2d497c 2026-09-22-owner-scope-overlay不修改既有-d-series-狀態
5db2d642e606 2026-10-03-owner-verification-direction先記錄適用範圍待對應
6c3b6d234d0c 2026-10-03-員工登入時效六位驗證方向的對應
2625b982201c 2026-10-03-重新登入彈窗的瀏覽器隔離設定
c1305457e7b2 2026-10-03-開發工具-braces-弱點暫時例外
2900dc313f2b 2026-10-04-內部測試路由的隱私告知例外
eafeb2cc0725 2026-10-05-aud-01-預約身分上下文隔離
473c472a02bb 2026-10-10-官網動效與醫療文案審閱ui-技能
65f56c5f70e8 2026-10-10-身份邊界相關業主決定sol-開工前問答
a119a0646441 2026-10-10-開發工具-braces-例外延期
0cf31d55fc1c 2026-10-1011-sol-開工前問答的其餘業主決定2026-10-14-補登
8312486bd13e 2026-10-11-官網-clinic-改版提前開發與解凍
84ae6313dc4b 2026-10-12-官網療程插圖替換與素材權利確認
ad7f69b71380 2026-10-12-官網視覺方向-ab-與點了才載入的-google-地圖
381987ea3414 2026-10-18-交付節奏與-solluna-執行方式
8ce56543cdfc 2026-10-19-phase-0-業主回答與來源凍結候選界線
96ffe9d7513b 2026-10-19-預約頁換膚與官網同風格共用品牌-token
ef2a34d33517 2026-10-20-官網-clinic-改版249不等-c1準備合併
7d6621f196bc 2026-10-20-追記診所資訊卡改放標題帶只在第一步卡片內沒有文字連結
0ca4829daab0 2026-10-22-sol-保守版方向與-supply-order-補登
32907de173e5 2026-10-22-sol-全局-closeout-與純合成實作範圍核准
349edf2f14bf 2026-10-24-sol-v243-包來源收尾與外部驗收分離
59ad177df795 2026-10-25-官網卡片質感換頁接續圖片淡入每頁獨立標題與官方社群配色
6e6f083574ba 2026-10-29-sol負責人授權-claude-的工程代決lease-gate-1privacy-準備
49327403af10 2026-10-30-sol既有答案更正滿兩年封存與法條自行查核
d3c4b3baee47 2026-10-31-sol四項來源決定及剩餘等待邊界
fd087fcebcd4 2026-11-02-solingress-方案-a-的來源驗收單更正
0a5267128d2f 2026-11-02-官網淺色系加中間色帶首頁與療程頁底色
073c79ea6c43 2026-11-02c1-固定前端-host僅來源修改
21362a11880e 2026-11-03-療程頁先評估再選擇提醒卡配色與預覽頻道部署紀錄
8d7ad33ac8c8 2026-11-04-官網按鈕改淺綠框白底
8902a149be62 2026-11-04-官網背景不用單色療程頁內文鋪背景圖首頁-faq-改漸層
90b2bdec4499 2026-11-04d-42-排班發布預約日期界線
4f35ee90569a 2026-11-04ingress-k6-與-list-清單契約
6a35542da6ee 2026-11-04sol-calendar-lease-gate-2-核准
a3474d8fc3e5 2026-11-06合併授權與逐批核准邊界
53cc98970632 2026-11-06合成日曆-reconciler-正本與刪除邊界
356debf67a7d 2026-11-07-醫師照片同意紀錄
3f672441740b 2026-11-08-第一階段-1130-目標定義
4078bc4c6849 2026-11-09-sol-html-導向語法工程裁定
bd75b308fdad 2026-11-09-w3-保守工程裁定待負責人知悉
00abc4629819 2026-11-09-員工-session-時效
165558a922db 2026-11-09-員工登入與七天-session-決定
3bbd64c2caa5 2026-11-15-官網六項評分修正第一二批
f60cf210f741 2026-11-23-rc-剩餘項目負責人決定b-35b-25b-20rc-04
9371ef1a11ee 2026-11-24-商務交付政策對齊外部合約a-10
dde33b120f33 2026-11-25-drive-交付文件對照決定
2888b4bca083 2026-11-28-第一期不做官網
1f996ee5de09 accept-demo-2026-12-14業主驗收改為-1214-在-c1-演示內部試用延後
76fa358eb20a agent-tools-claude-only-2026-12-21本程式庫只用-claude-code-開
fbe509e8b2eb approval-rc-2026-11-14rc-第一批-9-項決定
0af9f48fbddd approval-rc-2026-11-15brc-第二批1119-前其餘-4-題
816801e12723 approval-rc-2026-11-15rc-第二批1119-前已決部分
71b59290facf approval-record-template
8b93836665a2 backup-b-2026-11-15備份保留層級
e5e2ef15137f booking-horizon-2026-12-17客人自己約最遠-3-個月櫃台不限
f8a0c4d1f80f booking-social-icons-2026-12-01-預約頁社群連結只留官方圖示
1e2dae845e7b business-corrections-2026-12-23-上線日可更正終止通知可取消返還收據可登記多份
e0cb30e80454 c0-dir-2026-09-11-architecture-direction
f2d667886604 c0-eng-accept-2026-09-11-engineering-c0-acceptance
50fe78600523 c0-eng-rec-2026-09-11-engineering-recommendations
5c3f2e61efee c1-w12-followup-2026-12-06-126-窗口後的介面決定
59b29bf3638f c1-window-followup-2026-12-01-匯出櫃台備註國定假日休診合成終止案
0ee7f38f6e97 cal-pilot-controlled-correction-staging-deployment-approval--2026-08-31
4a5298ee5a1e cal-pilot-d-009d-016-synthetic-only-sub-scope-approval--2026-08-28
4142d373912c cal-pilot-synthetic-only-extension-approval--2026-08-31
a2f308dfd15c cal-sync-dir-2026-09-11-calendar-sync-product-slo
90765597a54a calendar-archived-delete-2026-12-28封存客人之後日曆上被刪掉的預約不再問員工
effb573a4489 calendar-expiry-2026-12-23c1-日曆同步的使用期限延到-2027-03-31
fca9862f9098 calendar-keep-events-2026-12-15日曆事件不刪之後各文件的字面對齊
27b597d61223 calendar-leftovers-2026-12-27-日曆審核以前記下的小瑕疵
97c935434484 calendar-mobile-nav-2026-12-26-日曆審核的手機版加上工作臺的底部選單
da04f9e148f2 calendar-reminder-title-2026-12-27回診提醒標題加待約設為空閒
ba3bc9d58c3d calendar-tail-2026-12-27-日曆審核剩下的幾項
4cd1a477094c calendar-unknown-steps-2026-12-26-日曆審核看不懂的事件改成步驟單
9c58ba80019d complete-page-2026-12-26-完成頁只留必要的字加入-google-日曆的說明沒有事情要處理的畫面
e994dd7718b6 consultant-after-arrival-2026-12-26-到診後看診完成前都可以補選諮詢師
6b229ce7a17f contact-tasks-2026-12-17要聯絡的客人清單
133db2ca13e5 current-synthetic-patient-identity-scope---2026-07-27
4205f86a4eeb d-001---2026-07-20--historical-input-superseded-in-part
fdcd3aa82879 d-006-identity-security-and-audit-boundary-approved---2026-07-28
58fe808dcd67 d-006-partial-deletion-delegated-to-the-front-desk-behind-a-passcode---2026-07-27
f44ce14e551d d-010-infrastructure-and-resilience-target-approved---2026-07-28
8a8629bf958f d-012-nhi-mark-knowingly-retained-on-the-synthetic-preview---2026-07-26
5c55b908e114 d-013-branch-protection-required-check-plus-an-admin-bypass---2026-07-26
0f5a1f5b3693 d-016-partial-calendar-must-synchronize-with-the-workbench---2026-07-28
62c58a549889 delivery-date-2026-12-15交付日由-1219-改為-1225
9a280bcf32e0 demo-followup-2026-12-15演示需求的後續答覆諮詢師google-日曆-app到診確認框敏感操作驗證
20f9be61d5b6 demo-requests-2026-12-14演示提出的預約頁工作臺日曆需求與五項決定
b244ef306e9c demo-result-2026-12-14演示驗收記-defer1219-前完成產品hold-pr-審查通過即合併
8d1dd844be32 e2e-webkit-goto-allowance-2026-12-08webkit-首次導覽逾時重試通過時不擋-ci
614629b7494b e2e-webkit-goto-allowance-ext-2026-12-27-webkit-首次導覽逾時的放行延到-2027-01-31
a794c450ff6a expansion-s-surgery-follow-up-payment-and-calendar-inbound---2026-07-28
18315d2a0a0b fix-recorded-flaws-2026-12-27已記錄的瑕疵不留到下次
9939264a8fea follow-up-ends-with-visit-2026-12-23刪掉醫師說要回診的就診回診資格一起取消
4213b1422fdf followup-phone-more-2026-12-26-回診頁手機版把少用的按鈕收進更多
42030f1a4fca fonts-system-stack-retained---2026-07-27
ff57e6b0ffdc fs-001-first-stage-product-scope--2026-09-11
8336092b4777 gc-001-repository-visibility--2026-09-09
e57481f58c28 google-calendar-test-integration-authority---2026-07-23-scope-clarified-2026-08-24
f0e642129b5c handmade-title-2026-12-14手建事件轉預約的標題格式ab
3e709025b246 identity-print-full-id-2026-11-10
63f45552bff4 identity-review-exits-2026-12-23待櫃台確認加不是同一人舊資料已刪除
688c82013c11 ink-tint-2026-12-26-標題與重點字用淡彩漸層三個畫面一起換
0e1b3bddc953 intake-guess-guard-2026-12-21匿名初診不能拿來猜生日
df754c5aa7d3 ip-001-internal-preproduction-and-internal-test-route--2026-09-13
8bbc89e520e6 ip-001-scope-clarification--2026-09-15
2c3a61e5b3b1 launch-simplify-2026-12-08法律審查網域委託契約與簽核方式
191822ac647a legal-basis-2026-12-08預約資料定性與蒐集依據依法規原文
afff78404164 maintainer-role-2026-12-15維護者角色維護者頁與它的權限
a55b1b866e35 maintainer-usage-2026-12-15維護帳號建立的預約不計入診所用量
8cff2918308b nhi-card-correction-2026-12-27完成看診之後可以補記或拿掉未帶健保卡
3a631002ae5b no-show-split-2026-12-23未到由系統看時間顯示爽約由櫃台確認
667bb957f3ca opening-hours-selected-official-site-correction-required---2026-07-28
c8dc9ed496c9 original-2026-07-23-record
0a79b2a9d270 owner-answers-2026-12-17工作臺改版要用到的八條規則
9b50915acdd2 owner-answers-2026-12-27-已記錄瑕疵的收尾負責人的答覆
a6e166830aae owner-answers-2026-12-28-預約客人資料與上線前的題目
d2b8dad0ddcf owner-answers-2026-12-29-隱私頁的告知文字改六處
d7923fd6bf27 owner-answers-to-the-2026-07-27-requirements-questionnaire
610a6ca5869a owner-answers-to-the-39-question-decision-list---2026-08-16
5ddd9381bfb0 owner-build-directions-formal-audit-deferred-to-go-live---2026-07-24
5c8b8e08e0cb owner-confirm-2026-12-23現行規則頁同步檢查與五項確認
d2c7617bbde7 owner-s1s4-2026-12-09驗收後工程-s1s4-的待決事項-o1o13
8bb3f1b56452 patient-booking-2026-12-25-客人預約頁沒有時段讀不到時段完成頁按鈕高度與國籍位置
0874f75efcf1 patient-copy-2026-12-26-客人預約頁的說明文字不寫台北時間健保卡照法規改其餘縮短
8a96bc6b0592 patient-identity-fields-in-the-preview---2026-07-21--historical-superseded
23e4617a289d patient-lookup-result-display-2026-12-09患者查詢結果先顯示遮罩姓名與回診指示
b3620fb324d3 perf-budget-relax-2026-12-27-下載量上限可以放寬每次都要留紀錄
0e79184c600d perf-business-tab-2026-12-23商務桶放寬到-15-kib
db891907afcf perf-business-tab-2026-12-27商務桶放寬到-16-kib
70026a43d0ad perf-calendar-notices-2026-12-18日曆審核頁的通知區另立一桶
3438f2f12157 perf-calendar-on-demand-2026-12-17日曆審核用到才載入的部分另立一桶
4ae8c79e4b76 perf-calendar-session-2026-12-21日曆-session-桶放寬到-68-kib
ed9e35c81919 perf-calendar-steps-2026-12-26-日曆審核的步驟單另立一桶
d8dc87418dbc perf-deferred-budget-2026-12-02延後載入預算拆成日曆-session-與商務分頁兩桶
819f47755806 perf-e2b-budget-2026-12-03e2b-後重評-indexhtml-scripttotal-與-patienthtml-stylesheet
d1f513305106 perf-e3-budget-2026-12-03e3-預約頁收尾後重評-patienthtml-stylesheettotal-與-indexhtml-scripttotal
6c8312ee1096 perf-e3-w2-merge-budget-2026-12-03e3-合併-w2-之後重評-indexhtml-scripttotal
6310f69e1388 perf-m-motion-budget-2026-12-03m-動效一致後重評-indexhtml-scripttotal
8bda5df34c1e perf-sign-in-2026-12-18登入頁的標誌與描繪動畫另立一桶
5f622db904bb perf-staff-step-up-2026-12-21員工驗證碼的對話框與設定區塊另立一桶
4dabe9ae0fd4 perf-w12-fixes-budget-2026-12-14w12-修復合併後-indexhtml-的-script-預算
a7414f591427 perf-w12-polish-budget-2026-12-07w12-外觀修補後重評-patienthtml-與-indexhtml-的-stylesheettotal
f6f796b32350 perf-w2-workbench-budget-2026-12-03w2-工作臺鍵盤與版面後重評-indexhtml-scripttotal
7bb6682a79b0 phase-1-decision-register
54f73e65673a phase1-art-standard-2026-12-02美術與版面標準重訂舊美術技能刪除手機版細項
2707eadfca9e phase1-audit-governance-2026-12-07全面稽核後的負責人決定自行合併github-身分交付範圍
17f1e7f17aa8 phase1-booking-assistant-2026-12-01-約診小編角色與主畫面捷徑
ac1ba69d03ba phase1-calendar-delivery-2026-12-01-交付定義日曆回寫與網域期限
4ce85d04b839 phase1-decisions-2026-12-01-第一期員工邏輯告知告警與-rc-包去留
2608d346b278 phase1-delivery-2026-12-02交接完成日-1210窗口就緒即開
cdc6d11d538c phase1-domain-direction-2026-12-06網域走新網域診所名義註冊
64d0b30c8c25 phase1-fix-plan-decisions-2026-12-02122-修補規劃-d1d13
06375f88d33d phase1-governance-2026-12-01-治理審查後的負責人決定
a33326504efe phase1-price-two-payments-2026-12-07第一期不含官網總價-75000-元改兩期
a26aa81ba29e phase1-scope-2026-11-30-第一期交付範圍預約頁工作台日曆雙向同步
ff693dc0d06c phase2-backlog-2026-12-01-第二期未來規劃
628a09c7b47a phone-format-2026-12-14本國手機格式
29a4605a330c postaccept-early-2026-12-09驗收後的工程提前開工驗收後才合併
4ac5dc63dd18 privacy-test-url-wording-2026-12-23測試網址的例外句改成白話
7d6d1762a788 product-direction-2026-12-15第一期的定位設計標準與文件瘦身
b64bdcdd5819 publish-merge-2026-12-25三個大的網頁程式檔分小檔寫發布時併回一個檔
41a1548cebb5 ratify-727-2026-12-09追認-727-在凍結前合併
67100de92a1e recorded-inputs
c778b14cc08a retention-delete-merged-2026-12-27永久刪除的範圍包含合併過的紀錄
82d1facecbd8 schedule-closure-2026-12-17某天某段不開放預約
d28a157cc064 schedule-earliest-2026-12-08計畫上的日期是最晚期限可以提前做
58f64ff16f10 scope-governance-2026-12-15衝突時的先後範圍加減同一本帳交付前的攻擊者檢查
5580703368ce scorecard-standard-v2-2026-12-07六體系評估標準-v20-取代-v1
fd9c1d70cfa9 shadow-trial-2026-12-08副本試營運真實資料診所內部日曆單向唯讀複製與-ai-去識別讀取界線
983b0f9a1121 shortcut-ledger-2026-12-13shortcut-台帳全部在-2026-12-30-前結清
e9beca959298 signout-clear-on-failure-2026-12-21伺服器結束登入失敗時照樣清掉這台的登入
260ddea5a226 small-leftovers-2026-12-27-工作臺以前記下的小瑕疵一次清完
9e392b86b888 sol-calendar-leased-05d-12選-a僅-gate-1
edf466f42c82 sol-privacy9-findings僅工程準備
ae96ecb4c053 staff-list-patient-display-2026-11-23員工清單顯示全名與完整手機
80ae8ea9c52c staff-read-quota-2026-11-30-已登入員工讀取改用自己的額度
797666b0ce4e staff-step-up-2026-12-17登入只用-google敏感操作由後端檢查驗證碼
6ffa602caaa7 step-baseline-2026-12-28-調整步數標準櫃台建一筆預約-5-格
e4239da6b39d surgery-rules-2026-12-14手術排程的已定規則補登尚未動工
f63f7273db11 synthetic-front-desk-capability-baseline---2026-07-25
65d099dfc3e5 synthetic-online-preview-authority---2026-07-21-deployment-status-updated-2026-07-27
4bba780c803d test-only-authority---2026-07-20
05132eb45569 ui-rescore-fixes-2026-12-25三個畫面重新評分後的修正日曆審核
27e112d54e85 ui-rescore-workbench-2026-12-25重新評分後的修正工作臺
d57ae8d5ed3a visit-transition-timing-2026-12-02爽約到診的時間規則與月報維護費
e373ba8c0d12 w12-fix-defaults-2026-12-11w12-修復中的三個預設負責人-1214-確認
1b9ac1786fea web-build-profile-2026-12-08網頁建置加-web_build_profileproduction-產物不得含合成模式
bfcbabe663e0 web-standards-audit-directions---2026-07-26
94172794f5c4 wp-b1-c1-api-deployment--2026-09-14-superseded-waiting-packet
53ac02b56582 wp-b1b11-signed-internal-preproduction-decisions--2026-09-15
3a16b9d6f676 wp-b2a-lookup-limiter-under-a-bypassable-proxy-chain--2026-09-26
8b60f82b7db3 wp-b2b-lookup-identity-bucket-keyed-by-phone-only--2026-12-08
e7ed12a7635c wp-b5-1a-schedule-grid-read-gate--2026-09-27
3adfa08427cc wp-b6a-private-evidence-custody--2026-09-27
4dbd764b9cf2 wp-b6b-p1-09-stage-f-readback-evidence--2026-09-28
eeaacf078ff1 不得擴張的執行限制
eb5cfcc973a9 不得擴張的限制
e05bcf3bb5ec 保持封閉的邊界
54f41b65ca7b 先前-supply-order-回答補登
93298d0d20d7 全局持續推進與結案門檻
71f06f6df607 合併順序下游與未授權事項
122a0cd08bc5 執行界線與仍未回答的項目
ea62049c1ba4 實作結果2026-10-19gzip-實測
d845d9134d21 已有答案不再重問
03b6d971dcd9 已核准的實作範圍
732ca69adb0e 所選選項及其範圍
3522aabf8682 本次取代的適用方式與驗收界線
f27e8e8d5c9d 業主原話
cb2a7d6d4623 業主原話-1
ae19dd2cdae8 業主原話與適用方向
c00b2a171480 法條自行查核取代舊法律審閱關卡單一取代條目
0913f57d7821 滿兩年自動封存可再次取回不自動永久刪除
db9cf550ac67 負責人核可的計畫
00a289d7465d 負責人決定原文
-->
