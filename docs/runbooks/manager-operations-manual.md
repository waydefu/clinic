# 管理者操作手冊（C1 合成測試版）

**適用對象：** 診所負責人與獲授權管理者。
**狀態：** 2026-12-08 更新：補上第一期交接用的 C-02、C-03、C-07、備註、CSV 兩欄備註、休診設定、日曆審核、主畫面捷徑與合成終止案（第 7～11 節）；截圖在窗口 2 補。以下仍是 source-guided 草稿；登入與預約路徑已有 source，C1 當前版本的逐項現場行為尚待部署後驗證。L3 UI 已隨 #216 merge head `1197f0c43a6a8fb1ed01960e01e9a59cac151656` 進入 main，該 exact-head CI 12/12 通過；L5 CP-07 API/domain source 已在先前 main 合併。下文依 source 的實際標籤描述操作；使用前仍須對合併 release 完成 C1 runtime／盲走。

目前 source release readback（2026-10-03）：main `6131c7fc54f09369842f6edf73a26d42fed4c729` 已包含 #214、#215、#216；其新 head CI 分別為 12/12 PASS。這份手冊仍是 source-guided 草稿，C1 runtime、popup 走查、CP-08 fresh captures、CP-10 簽署與 owner acceptance 尚未完成；後文較早的 candidate/unmerged 文字是歷史 snapshot。
**資料：** 目前只限 C1 synthetic test。請使用每次演練新建、完全虛構的姓名、電話、月日生日與預約；禁止真實病患、職員、行事曆、帳務或診療內容。不得用瀏覽器開發者工具、Postman 或自寫腳本繞過待完成的操作畫面。

本手冊不取代部署核准、隱私／法律審閱或正式合約。若畫面、按鈕、狀態和手冊不一致，停止該步驟並記下時間、畫面名稱與合成測試代號；不要試另一條路徑。

## 1. 登入工作臺

> **2026-11-09 決定與現況：** 登入維持 Google＋TOTP；負責人決定 session 改為
> 7 天、無閒置登出，六位數畫面加教學。新時效與教學的來源實作及實測尚未完成；
> 以下仍描述現有 source。敏感操作維持 10 分鐘內 fresh Google＋TOTP，離座須鎖定電腦。
>
> **切換到新的驗證碼之後（`STAFF-STEP-UP-2026-12-17`）：** 登入只選 Google 帳號，不再輸入驗證碼；
> 只有做敏感操作時才輸入 6 位數驗證碼。切換日由負責人通知，切換前照舊。步驟見
> [員工敏感操作驗證碼](staff-step-up.md)的「開窗步驟」。

### 已有的登入方式（source 已有，部署與人工走查待驗證）

1. 使用核准的 C1 `internal-preproduction` Hosting 網址，開啟 `/staff`。先核對瀏覽器網址的主機屬於 isolated C1；不可用正式網站、`beauessence-clinic-staging` 或舊 `synthetic-review` 預覽。
2. 選「用 Google 帳號登入」，登入已授權的員工身分。**切換後** 到這裡就登入完成。**切換前照舊：** 接著完成 TOTP 動態驗證碼；第一次建立 TOTP 後，依畫面重新用 Google 帳號登入，再輸入 TOTP；完成雙因素驗證之前不會建立 staff session。
3. 登入後確認工作臺角色與權限正確。只有 manager（主管）與 system_admin（維護者）能查看核准的商務交付操作，其中確認上線與尾款、永久刪除病患資料、設定或解除法律保全只有主管可以；`front_desk` 不能匯出或執行 CP-05 病患 lifecycle。遇到「帳號停用」、「需要重新登入」或 401／403，停止並請負責人檢查帳號，不換另一帳號代做。
4. session 的期限為建立時驗證 token 的 `auth_time` 加 7 天，期間不會因閒置自動登出；確認里程碑、匯出、封存、刪除與終止仍會要求重新驗證。之後恢復若使用重新驗證後的新 `auth_time`，新 session 以該時間起算。人員離座時請鎖定電腦。
5. 離開共用電腦前，按「登出」，等待成功訊息，再重新載入確認仍在登入頁。登出錯誤時不要假設 session 已清除；停止使用該瀏覽器並回報。

**L3 重新驗證限制：** merged source 已有 fresh Google＋TOTP reauth bridge，#216 exact-head CI800/run `37051138728` passed 12/12；它仍尚未在 C1 真實 popup 走查。業主已決定 `COOP-POPUP-REAUTH-2026-10-03`：COOP 改為 `same-origin-allow-popups`，讓 popup 能回傳結果；須等含此設定的版本部署後才能走查。若 popup 被阻擋或沒有回到原操作，立刻停止。不要重複提交、複製 token、自行改 CSP／COOP、再放寬 security header，或改走未授權的 redirect／Console 路徑；source bridge 存在不代表 reauth 已通過。

## 2. 新增或管理預約

### 病患新預約

1. 開啟 `/booking`。病患預約不需要員工登入或 OTP。
2. 選服務、日期與可用時段，填寫新表單要求的姓名、電話、生日月日、本國／外國與預約備註（最多 120 字）；不輸入出生年、身分證／護照、健保卡意向、來源或介紹人資料。
3. 確認資料僅為本次合成測試，再送出。畫面顯示成功後記錄合成預約代號；重新載入頁面，然後由已登入的 Workbench 查看 server readback。瀏覽器畫面存在本身不是預約已保存證據。
4. 若送出失敗、沒有可預約時段、同一電話＋月日查到不唯一候選，或畫面內容與確認頁不同，停止；不要連續重送或猜另一個生日。

### 病患回診、取消或改期

1. 病患回診查詢使用電話＋月日生日，不用患者帳號、OTP 或自訂安全問題。唯一匹配才會繼續；沒有匹配或多筆可能匹配時顯示通用失敗，不會揭露候選人。
2. 依頁面顯示選取可管理的既有合成預約；逾取消時間、狀態已結束或時段無效時，依提示聯絡櫃台，不以重新整理或另開分頁繞過。
3. 櫃台／管理者在 `/staff` 打開預約卡片執行允許的取消、改期、報到或到診流程。只有授權角色可以把狀態設為 `completed`；`arrived` 不代表已完成。
4. Calendar 是預約系統的投影。Calendar 畫面不是可用時段或預約鎖；日曆投影失敗需依日曆同步 runbook 回報，不手動建立重複預約。

以上頁面與 API source 已存在；CP-02 既有 runtime 證據在舊 SHA。新聯絡欄位、備註和日曆標題仍須在本批 exact SHA 重新部署及逐列核對後才算本版本通過。

## 3. 查詢月用量與里程碑

**畫面說明：** merged L3 source 在 `/staff` 增加「用量與匯出」分頁，其中有「每個月用了多少」區塊、月份欄位與「查看月報」按鈕，以及「現在走到哪一步」區塊。尚未完成 C1 runtime 與盲走驗證，不能把 source CI 當成現場驗收。

1. 以 manager 登入 `/staff`，開啟「用量與匯出」分頁，選台北時間的月份。
2. 查看員工成功登入與預約成功建立的彙總，以及觀測完整度和分類。C1 synthetic events 可用來驗證 runtime／maintenance 分類邏輯；這種測試不能單獨作正式財務用量證據，也不能概括為所有 synthetic 類事件一定排除在正式月報之外。只有正式政策確認、事件完整且員工登入 AND 預約建立都為零，才可判為 `unused`。缺漏或觀測時間不足顯示 `insufficient_evidence`，由負責人與維護方人工核對，不當零使用月。
3. 在「現在走到哪一步」區檢查 evidence reference、目前狀態與版本。若項目等候確認，候選 UI 會顯示「重新登入並確認正式上線日」或「重新登入並確認尾款」按鈕；只有政策差異由 owner 解決、正確里程碑經核准且 reauth popup 通過後，才由具名負責人確認。server receipt 會記錄操作者與時間。缺 evidence 時保持 blocked，不以畫面按鈕或經過的天數代替確認。
   - **上線日填錯了：** 主管打開「更正上線日」，填正確的上線日、選原因，再按「重新登入並更正」。原本的日期會留在畫面上（原本 …）。尾款確認後就不能在這裡更正，請聯絡維護方人工處理。
4. 2026-11-24 起（`BD-POLICY-2026-11-24`，見[對齊紀錄](../product/2026-11-24-business-delivery-policy-contract-alignment.md)）測試期為 30 個台北日曆天（含起算日）加最多 30 天調整，維護費自正式上線日起算；舊版 `BD-POLICY-2026-09-29` 為 20 天加最多 10 天、維護費自尾款確認隔天起算，僅在私有設定尚未切換時適用。本地付款政策另要求真實資料正式開放後滿一個日曆月並由負責人確認。這些付款／試用條款正待 CP-09 與現行 Drive 文件 reconciliation（見 CP-10）；在 owner 解決差異前，不用本畫面產生帳單、承諾金額或認定付款條件已達成。

## 4. 匯出 CSV

**畫面說明：** L3 source 的「匯出預約資料」區有起訖日期欄、欄位說明與「重新登入並建立匯出」按鈕；建立後顯示匯出卡片，提供「查詢狀態」、「下載 CSV」和「撤銷匯出」。重新整理頁面後，最近的匯出會列在下面，按「開啟」就能再下載或撤銷。source CI 已通過，但尚未完成 C1 runtime 驗證；CP08 成功前不要操作或改用 API client。

1. manager 登入 `/staff`，在「匯出預約資料」選起訖台北日期並確認欄位說明。格式固定為 CSV；本期不提供 XLSX。
2. 開始產檔前重新以 Google＋TOTP 驗證。重新驗證須屬同一登入者且在 10 分鐘內。逾時、視窗不回應或再次登入變成別人時，取消流程並回報；不要複製或儲存 token。
3. 產檔狀態為 ready 後，仍在登入後的 Workbench 下載。白名單欄位是姓名、電話、生日（月-日）、國籍、預約時間、初診／回診、服務、狀態、患者備註、櫃台備註（兩欄的規則見第 8 節）；病歷及稽核資料不得匯出。沒有的舊資料值留空，不推算、不從 hash 還原。
4. 下載最多 3 次、24 小時失效；伺服器檔案最長 7 天後清除。若要提供診所工作檔，依核准流程由業主本人下載後放到其受控 Google Drive；本服務不寄 email、不產生公開分享網址、也不替使用者上傳 Drive。
5. 檢查 CSV UTF-8 中文、日期、開頭為 0 的電話與欄位可讀性。僅在完成檔案檢查後通知負責人；若欄位超出清單、資料列不是本次 synthetic fixture、下載被重用或檔案不可讀，停止並回報。

## 5. 封存、復原、法律保留與永久刪除

**畫面說明：** L3 source 的「封存與刪除」頁包含「待永久刪除清單」；清單只顯示「封存患者 第 N 位」、封存時間、可復原期限與 legal hold 狀態，不顯示患者姓名，也不顯示代碼（ADR-0010）。畫面沒有任何要手動輸入代碼的欄位：先用「找患者」（輸入姓名開頭的字或電話開頭的數字，至少 3 碼；已封存的人也找得到；最多列最新建立的 20 位，還有更多時畫面會說，請多輸入幾個字），或在「待永久刪除清單」按「選這位」，選好後，頁面上會有一行「已選：…」，下面的封存、復原、法律保全都對這一位；永久刪除的表單裡另外再寫一次「已選：…」，按之前再確認一次。表單有「重新登入並封存」、「復原封存患者」、「更新法律保全」與「重新登入並永久刪除」；永久刪除另要求勾選「我確認永久刪除此患者資料」。尚未完成 C1 runtime／盲走驗證，涉及病患資料及不可逆操作，沒有本次 synthetic fixture 的明確 owner approval 時不操作。

CP-05 API 只接受單筆患者（畫面以選取帶入，不手打代碼）；沒有 preview 或 fingerprint endpoint，也沒有 hash-bound confirm contract。表單確認勾選不能替代核對單一患者、權限與操作範圍。沒有經驗收的正式 UI、exact synthetic record 與完整前後讀回時停止，不改用 API client。

1. **封存：** 由負責人核准一筆合成記錄與範圍。候選表單只用選取的單一患者（不手打代碼），沒有 preview/fingerprint；必須先在同一核准 release 的受驗收 Workbench 讀回該 synthetic record 與其預約，確認沒有未來 `confirmed`／`arrived` 預約，否則停止。source 要求封存動作有 fresh Google＋TOTP。若畫面不能讓操作者把唯一對象對到本次核准並核對 30 日後才可送人工刪除審理的日期，就不要執行。
2. **復原：** 未永久刪除前（不限 30 日，登記簿 2026-10-30 條），由 manager 核對同一合成記錄後申請復原。source contract 不要求此動作 fresh reauth；仍須 manager 登入並在畫面確認。30 日只決定何時可送人工刪除審理，不限制復原；復原不會重啟已撤銷登入 session。被拒時畫面會寫出原因與下一步，照著做：最常見的是同一支電話和生日已經有一筆使用中的資料，這時不能復原，請改到「待確認的新紀錄」確認身分；這一筆已經併入另一筆的，改選合併後的那一筆；資料讀不懂的（例如回診追蹤紀錄），停止並交給維護者。只寫「資料狀態已變更」時，是資料剛被別人改過，重新整理後再試；重新整理也不會好，就停止並交給維護者，不要重複送出。沒有已驗證畫面時停止。
3. **Legal hold：** 只有主管（`delete_or_hold_patient_records` 權限）可以，維護者不行；依已核准理由及範圍設定或解除；按下「重新登入並更新法律保全」後，要重新完成 Google＋TOTP 才會送出（2026-12-27 起）。確認狀態讀回；有 hold 的資料不可永久刪除，他的單筆預約也不能刪（`OWNER-ANSWERS-2026-12-28`）。權限或讀回不明時停止。
4. **永久刪除：** 只有主管可以，維護者不行。不會自動發生。只可在封存滿 30 天、無 legal hold、依存關係已對帳、reason code 屬核准選項時，對另行核准的 exact synthetic record 重新 Google＋TOTP 後執行。UI 候選提供已選患者、原因與確認勾選，但 source 沒有 preview/fingerprint 確認步驟；沒有正式 UI 的單一對象核對與本次範圍核准前，禁止操作。不得用「全部」選擇或擴大 scope。
5. 執行後按回傳結果確認患者及預約狀態；audit 記錄與備份／PITR 依政策保留，因此不可宣稱所有副本已即時刪除。還原備份時須依核准流程處理既有刪除紀錄。操作未完成、任何層 partial 或出現 hold 時保持未結，不重複操作、不把失敗改標 complete。

**本節所有 destructive synthetic 操作均另需精確範圍 owner approval。不可套用至真實病患或 production。**

## 6. 合作終止與資料返還收據

> **合成終止案現況（登記簿 `TERMINATION-HOLD-2026-12-01`）：** C1 的合成終止案不提前結案。通知期 30 天，2026-12-28 期滿；期滿時系統不自動結案、不停用服務、不刪資料。結案須記錄資料返還、受控副本保存、備份處置、稽核紀錄處置、帳號權限撤銷五項，未實際執行就記錄等於留下不實紀錄，所以不提前記錄。期滿後另開窗口，實際走一次返還（匯出、負責人登入簽收、逐項記錄後送人工結案審查），前提是返還權限修正先合併。這一步在 12/10 屬 NOT_RUN，見[已知限制與延後清單](../plans/2026-12-08-phase1-known-limitations.md)。

**候選畫面：** L3 source 的「合作終止」頁含台北通知日期與「重新登入並開啟終止通知」；「合作終止個案」清單（每張卡寫狀態、通知日期與通知期限，按「查看這一案」讀取，沒有識別碼欄位）；收據種類「資料返還」、「備份處置」、「稽核紀錄處置」、「帳號權限撤銷」；資料返還改從「已簽收的匯出」下拉選（先列最近 10 筆，最新的在前；更早的按「顯示更多」，一次再列 10 筆），其他收據使用「核對單據編號」；並提供「重新登入並記錄確認」及「重新登入並送交結案審查」。個案畫面顯示通知日、通知期起迄、受控保留期限、狀態、就緒／缺項與收據。L3 UI 在 PR #216 head `91da1cce…`；gate-fix commit `c1658660` passed 32 focused tests and independent review, and CI800/run `36853002771` passed 12/12. PR READY, unmerged/undeployed; designated Claude review and owner merge remain pending. L5 CP-07 API/domain source is PR #213 head `e517f387…`; CI799/run `36852875693` passed 12/12. PR READY, unmerged/undeployed. These are candidate source UI controls, not accepted release behavior; C1 runtime and blind walk remain pending.

1. 確認負責人已批准終止範圍，先建立 30 日通知。notice 起算後，在法定／約定到期日之前不可進入結案步驟；建立通知不等於立即終止服務。
2. 通知期屆滿後，依已核准程序交付資料。負責人實際檢查已交付檔案後登記 data-return receipt；source 綁定先前建立且仍有效的匯出檔案 ID，系統記錄檔案 hash、該匯出涵蓋的起訖日期、筆數與檔案大小、時間及操作者。系統只如實記錄這些事實，不判斷該匯出是否「完整」；負責人須在登記前自行核對起訖日期與筆數（完整性判準待 owner 決定）。單純下載不等於收件確認。
   一次匯出的日期有上限，資料多時分幾份返還：每份匯出各登記一次，同一份不能用在兩個個案。個案畫面列出「合計涵蓋」與「中間缺」的日期；中間有缺就補匯出那一段再登記。系統不會因為有缺而擋結案，要由負責人核對。
3. 記錄 receipt 後，受控副本保留期才開始計算 30 日；分幾份時從最後一份起算。backup、audit、access 三種 receipt 是負責人的處置聲明；它們不證明雲端備份已刪、稽核紀錄已刪或帳號權限已撤銷。相關實際處置須另外執行並保留受控證據。
4. 所有要求步驟與期限完成後，提交 close review。系統只可轉為 `manual_close_review`，表示等待人工檢視；不代表合作已終止、服務已停用、資料已刪除或存取權已撤銷。缺少任何 receipt、期限未到或 version 不符時 close 應拒絕；不可當日通知並同日正向結案。
5. 一次只能有一張終止通知（登記簿 `BUSINESS-CORRECTIONS-2026-12-23`）。已有進行中的，畫面會收起開案表單並寫明是哪一天的通知；先處理完或取消那一張才能再開。
6. 開錯了，或雙方決定繼續合作：在那一案選「取消原因」，按「重新登入並取消通知」。只有還沒登記任何一項返還步驟的能取消；取消會留下時間、人與原因，不能復原，要終止就再開一張，30 日重新起算。上面的合成終止案照舊保留，不要取消。
7. PR #213 中每一個寫入動作都要求該操作者 fresh Google＋TOTP；若重新驗證失敗或超出 10 分鐘，停止並重新登入驗證。正式使用前還需要 CP-09 文件同步、專業審閱、CP-08 實測與另行授權。

## 7. 員工預約與爽約規則（C-02、C-03、C-07）

依據：決策登記簿 `PHASE1-DECISIONS-2026-12-01`；工作臺畫面 `apps/web/public/modules/appointment-card.js` 的 `cardActions`、`modules/no-show-correction.js`。

- **C-02 員工預約不受 2 小時前置限制。** 櫃台與主管在工作臺建立或改期，不套用「至少 2 小時前」，只拒絕已經開始或過去的時段；患者自己在預約頁預約仍維持 2 小時。權限只取自登入驗證結果。時段被別人訂走時，系統應報「時段已被占用」，不應誤報成「不足 2 小時」。
- **C-03 爽約只有主管能更正。** 打開那一筆預約的卡片，按 **更正爽約**（只有主管看得到），選要恢復的狀態與原因後送出，結果會寫入操作紀錄。限制：只能更正當天（台北時間）的爽約；原時段已被訂走、客人未結預約已達上限或時段不在可約格網時會被拒絕並說明原因；櫃台不可更正。到診按錯則用同一張卡片上的 **到診改回**（原因：按錯人、客人其實還沒到）。「爽約只記錄、不自動限制後續預約」（D-005）不變。這兩個按鈕只在連線到診所測試伺服器時出現（`apps/web/public/modules/appointment-card.js` 的 `cardActions`）。
- **C-07 首頁待辦用伺服器資料。** 「患者自行取消」與「未到」（過了預約時間 30 分鐘還沒到診）兩種待辦，由伺服器的預約資料計算，不用瀏覽器本機資料；不做推播或對外通知。每個台北日第一次登入會跳「今日提醒」視窗（登記簿 `C1-W12-FOLLOWUP-2026-12-06`）。患者在預約頁自行取消會直接變成「已取消」，並列入「患者已自行取消」待辦、通知與今日提醒；原預約當天過完或取消滿 72 小時（先到者為準）自動消失，不需按「已知悉」，之後可在找預約把狀態切到「已取消」查看。舊資料沒有記號，不會列入。若今天頁的數字和找預約對不上，記下時間與畫面名稱，不要自行改資料。

## 8. 備註與 CSV 的兩個備註欄

依據：`modules/admin-view.js` 的 `renderTagPicker` 與 `notesEditable`、`packages/domain/src/business-delivery-export.ts` 的 `BUSINESS_EXPORT_COLUMNS` 與 `staffNoteCell`、登記簿 `CSV-STAFF-NOTE-2026-12-01`（在 `C1-WINDOW-FOLLOWUP-2026-12-01`）、`STAFF-NOTE-2026-11-28`。

- 櫃台備註在預約卡片下半的「備註」：常用備註（當天到、國外客、遠距離）可複選，另有自填文字（最多 120 字），按 **儲存**。已取消或爽約的預約不能再改。備註不寫病況。
- 預約 CSV 的備註分兩欄：
  - **患者備註**：患者在預約表單自己填的備註。
  - **櫃台備註**（最後一欄）：標籤以「、」連接，再接自填文字，兩者之間以「；」分隔；沒有就留白；不認得的標籤印「其他註記」，不印代碼。
- 原因：這份 CSV 也是合作終止時返還資料的檔案，少了櫃台備註，返還的資料不完整。只適用 C1 合成環境；正式環境的匯出範圍仍屬 D-002，備註「不進稽核、日誌、日曆標題」的限制不變。

## 9. 休診設定（營業時間）

依據：`apps/web/public/index.html` 的「營業時間」、`apps/web/public/modules/settings-page.js`、登記簿 `HOLIDAY-CLOSURE-2026-12-01`（在 `C1-WINDOW-FOLLOWUP-2026-12-01`）、`PHASE1-FIX-PLAN-DECISIONS-2026-12-02` D4。

位置：左側導覽「設定」→ **營業時間**（只有主管看得到）。改動先進草稿，按 **發布** 之前客人看到的都還是舊的：

1. **每週固定時段**：在「加一段時間到」選週幾（預設一個都不選）、填開始與結束，按 **加入**。和那天已經有的時段重疊時，會寫出是週幾。要改時間，直接按那一段，改好按 **改成這個時間**，不改按 **先不改**。每一段右邊的垃圾桶可以拿掉。
2. **特別的日子**：選日期與「休診」或「加開」（加開要填時間），按 **加入**。設錯的日子用那一列的垃圾桶拿掉。
3. **某天某段不開放**：只關當天的幾個小時（例如開會），選原因（會議、休假、教育訓練、其他）。**營業時間內也不開放的時段**：初診、回診各自固定不開放的時間。
4. 有還沒發布的修改時，畫面底部出現一條「有還沒發布的修改」，按 **看差異** 對照新增與拿掉的內容；按 **發布** 才改變客人可以約的時段，不要了按 **放棄**，確認視窗再按 **捨棄草稿**。

規則：

- 每年的休診日由負責人決定，逐日設定再發布；第一期不做自動假日清單。
- 該日若已有預約，發布休診會被擋下，須先把那些預約改期或取消。發布時系統會阻擋影響既有預約的變更。
- 2027 年 1～2 月已定日期：1/1、2/4、2/5、2/6、2/7、2/8、2/9、2/10；其中 2/6、2/7 只在該週末有開診時設定。補假日民間是否休診由負責人日後調整（D4）。設定在第一個就緒的 C1 窗口進行，是否已完成 **待窗口確認**。
- 特別的日子設錯可以用 ✕ 刪（`apps/web/public/modules/settings-view.js`）；F-1201-17（刪除不保存）已修的讀回 **待窗口確認**。

## 10. 日曆審核（主管視角）

依據：`apps/web/src/calendar-pilot-entry.js`、登記簿 `PHASE1-CALENDAR-DELIVERY-2026-12-01`；操作細節同[櫃台操作說明第 8 節](front-desk-guide.md)；故障處理見[日曆同步失敗 runbook](calendar-sync-failure.md)。

- Google 日曆上移動或刪除既有預約事件，會產生待確認的候選；員工核准才改預約（走正式改期或取消），拒絕則把日曆還原成系統版本。入向每 5 分鐘輪詢一次。
- 日曆上手建的事件只是候選，由員工審核；「手建事件由系統接手原格」已延後（D1）。不要給任何人日曆權限去繞過工作臺，因為日曆標題含個人資料。
- 「還沒送到 Google 日曆的預約」清單不列回診提醒。提醒有沒有送到，由維護者看夜間日曆比對，見[日曆同步失敗 runbook](calendar-sync-failure.md)「回診提醒沒送到」。
- 切換日曆來源前也要先處理完待審項目；切換後舊的待審項目不再列出，也不能再處理。
- C1 日曆設定的核准上限是 2027-03-31。續期前先清掉待審候選；步驟見[C1 日曆設定續期手冊](c1-calendar-config-renewal.md)。不續期就自然到期關閉。
- 同步狀態顯示「異常，請通知管理者」時，先看 runbook 的 `worker_lease_stuck`、`sync_stale` 說明，不要重複送出。

## 11. 主畫面捷徑與帳號

依據：`apps/web/public/manifest.webmanifest`、登記簿 `PHASE1-BOOKING-ASSISTANT-2026-12-01`。

- 工作臺可「加到主畫面」並以全螢幕開啟，登入方式不變。沒有離線快取，員工資料不存在手機裡。
- 手機遺失或員工離職：主管立刻通知維護者停用該員工的帳號，再由維護者結束他全部的登入（指令見 [staff-step-up.md](staff-step-up.md#管理腳本)；程序在私有的窗口文件，不入庫）。
- 約診小編角色（`booking_assistant`）延後；過渡期由小編把約診資料傳給櫃台建立，見[櫃台操作說明第 4 節](front-desk-guide.md)。
- iPhone 實機驗證為 NOT_RUN；Android 由負責人在窗口實測。

## 12. 諮詢師名單與注意標記

依據：`apps/web/public/modules/consultant-ui.js`、登記簿 `DEMO-FOLLOWUP-2026-12-15`。程式已完成，尚未部署到測試網址。

- **諮詢師名單**在左側導覽「設定」→ **人員與權限**，只有主管與維護者看得到，而且只在連線到診所測試伺服器時出現（本機合成測試模式沒有這一段）。可以新增、改名、停用、恢復，沒有刪除。
- 停用後不能再被選，已經指派的預約不受影響。改名後，以前指派的預約也會顯示新名字。
- 新增或改名時如果已有同名的人，會先問一次。兩位真的同名，請在名字後面加上可以分辨的字。
- **注意標記**在預約卡片上：按 **加上注意**，寫一句原因（40 字以內，不要寫病情、診斷、用藥），再按 **加上注意**；要拿掉按 **解除注意**。標記跟著客人，不是只有那一筆；櫃台會看到提醒，客人看不到，也不影響他預約。只在連線到診所測試伺服器時出現。

## 13. 截圖

本 repository 不附畫面截圖，避免提交帶有真實內容的圖片。每一節需要的畫面在窗口 2 以合成資料補拍、去識別後再放入；舊 SHA 的截圖不能充當新版本的證據。

> 截圖：窗口 2 補（對應各節：登入、月用量、里程碑、CSV 匯出與下載、封存與復原、法律保留、終止通知與收據、營業時間草稿、日曆審核）

## 附錄 A：source contract 與技術操作界線（非診所日常操作步驟）

以下 route 僅供工程／驗收人員對照 source，不代表診所可直接呼叫；正式操作仍須透過驗收後的 UI。除特別標明外，所有 POST 仍需有效 staff session、CSRF 和授權角色。

| 功能 | source contract | Reauth 與限制 |
| --- | --- | --- |
| CP-03 月用量 | `GET /v1/business-delivery/monthly-usage?month=YYYY-MM`；`GET /v1/business-delivery/milestones`；`POST /v1/business-delivery/milestones/:milestoneId/acknowledgements`；`POST /v1/business-delivery/milestones/formal_launch/corrections` | 兩個 POST 都需 fresh Google＋TOTP，header `x-reauth-id-token`；10 分鐘有效；仍需 session/CSRF。 |
| CP-04 CSV | `POST /v1/business-delivery/exports`；`GET /v1/business-delivery/exports/:exportId`；`GET /v1/business-delivery/exports/:exportId/download`；`POST /v1/business-delivery/exports/:exportId/revoke` | Create POST requires 10-minute fresh reauth (`x-reauth-id-token`) plus session/CSRF/manager scope. Download rechecks manager/scope/status/expiry each time but has no fresh-reauth header; revoke is session/CSRF/manager guarded and idempotent. |
| CP-05 retention | `POST /v1/business-delivery/retention/archive`、`restore`、`legal-hold`、`permanent-delete`；`GET /v1/business-delivery/retention/pending-deletion` | POST request 有 `idempotencyKey` 與單一 `patientId`；permanent-delete 加 `reasonCode`；legal-hold 加 `hold` 和 `reasonCode`。Archive/permanent-delete/legal-hold 要求 10 分鐘內 fresh Google＋TOTP (`x-reauth-id-token`)；restore 不要求 reauth。session/CSRF/manager permission 均需；沒有 preview/fingerprint endpoint。 |
| CP-07 termination | `POST /v1/business-delivery/terminations`；`GET /v1/business-delivery/terminations/:terminationId`；`POST /v1/business-delivery/terminations/:terminationId/acknowledgements`；`POST /v1/business-delivery/terminations/:terminationId/close`；`POST /v1/business-delivery/terminations/:terminationId/cancel` | 每個 POST 均需 session/CSRF、manager permission 與 10 分鐘內 fresh Google＋TOTP，header `x-reauth-id-token`。Notice body `{idempotencyKey, noticeDate}`；data-return body `{idempotencyKey, receiptKind:"data_return", exportId}`；其他 receipts 分別用 `receiptKind:"backup_disposition" \| "audit_disposition" \| "access_revocation"` 加 `evidenceRef`；close body `{idempotencyKey, expectedVersion}`，只能導向 `manual_close_review`；cancel body `{idempotencyKey, expectedVersion, reasonCode}`，只限還沒有任何收據的通知。 |

PR #213 contract 定義通知期 30 日，以及 data-return receipt 登記後 controlled-copy retention 30 日。時間未到或 evidence 不齊全時不可 close；HTTP contract 拒絕不應由人工繞過。
