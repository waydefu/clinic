# Runbook：Google Calendar 同步失敗

**狀態：** 程式可操作合成／CAL-PILOT 路徑。  
`PRODUCTION_CALENDAR_INBOUND = GO_LIVE_DEFERRED`。  
**code ready ≠ production activated。** 本 runbook 不授權 register
watch、啟用 production webhook，或變更真實病患 Calendar。

完整事故欄位見 [stage-e-operational.md](stage-e-operational.md)
（Calendar sync failure、410 recovery、watch channel renewal）。

## 第一期（C1 合成環境）怎麼運作

適用 C1 合成環境（專用測試日曆、合成資料）；第一期交接範圍見
[交接總規劃](../plans/2026-12-02-phase1-handover-master-plan.md)。

- **輪詢**：Cloud Scheduler 工作 `internal-test-calendar-sync` 每 5 分鐘（`*/5 * * * *`，
  UTC）呼叫一次入向同步，`retry_count = 0`，預設 **PAUSED**，只有核准窗口的設定才打開
  （`infra/terraform/c1-internal-test-run/main.tf` 的 `google_cloud_scheduler_job.calendar_sync`、
  `variables.tf` 的 `calendar_sync_schedule_paused`）。每輪取得 4 分鐘的 worker lease
  （`apps/worker/src/calendar-sync/calendar-pilot-runtime.ts` 的 `LEASE_MS`）。
- **日曆端的修改不直接改預約**：同步輪偵測到日曆上被移動、刪除等變更，只產生「待審候選」
  （`calendar_pilot_candidates`，狀態 `pending`），預約仍以 Firestore 為準。
- **有卡片在等時，對帳先跳過那一筆**：員工決定之前，對帳不會把日曆改回去，所以兩邊時間不同是正常的，
  不是同步壞掉，那一輪也不會算收斂。先請員工處理卡片；決定後下一輪恢復對帳。
- **同一個事件又被刪一次，會再開一張卡片**：上一次是誰寫回去的都一樣，包括員工、送出工作與對帳。
  Google 的清單沒附上刪除的版本時，同步會多讀那個事件一次來分辨：
  - **員工還沒決定**：永遠剛好有一張開著的卡片。這次讀不到版本，或讀到一個沒問過的版本，都會換成一張新的，
    寫的是診所現在的預約時間；舊的那張自動關掉，照開著的那張處理就好。員工正在看的那張剛好被換掉時，按下去
    不會生效，畫面會說「這筆剛被別人處理或更新過。清單已重新讀取，請看過再按。」，新的那張已經在清單上。
  - **員工已經決定**：再讀到同一個版本不會再問。讀不到版本時分不出是不是同一次刪除，會再問一次。
  - 員工已經同意開放的忙碌時段例外：診所那邊已經沒有東西要決定，同一個事件還是刪除的，不管再列出幾次、
    清單有沒有附版本，都不再問。
- **客人封存後，系統會自己移除他的事件，審核頁不會為這個開卡片**，移除晚幾小時才成功也一樣。封存之後事件被移到
  別的時間，照常開卡片，按「保留診所的時間」，系統會移除它。封存之前就開著、或改版前開的「被刪除」卡片不一定會
  自己關，按「保留診所預約」：卡片關掉，預約不變，日曆也不會寫回去（畫面寫的「會重新建立」不適用封存的客人）。
  不要按「取消這筆預約」：預約會變成取消，改不回來。
- **Google 不讓我們讀某一個被刪的事件**（400、403、404、410）：當成沒有版本，換一張新卡片問，不擋住同一批的
  其他事件。一直讀不到，每天的完整同步都會換一張。401、用量上限、429、5xx 或壞掉的回應不同：那一輪整個失敗，
  下一輪從同一個地方重來，不會漏掉。一直是 401，代表整個憑證有問題，不是那一個事件。
- **完整同步沒列到的事件，會單獨讀一次**：預約在前 30 天到後 60 天內，事件卻沒有列到（被移到更遠的日子、改成重複活動，
  或 Google 已經查不到），同步會單獨讀那個事件，有變動就照常開卡片。每天一次，憑證失效後當輪就做。一次最多 20 筆：
  有寫回在等的先，再來是還沒看診的、已看診的；早就讀到被刪掉的排最後，有空位才讀。
  前三種還剩幾筆沒讀到，寫在紀錄檔 `calendar_sync_unlisted_events_left`。員工還沒處理的，隔天會再讀同樣那幾筆，
  **先把前面的處理完，後面的才會出來**。
  - 查不到的會再確認一次才當成刪除。封存客人的預約不讀。60 天以後的預約，等看診日進入 60 天內才讀。
  - Google 不讓讀的，那一筆當天跳過。讀的時候 Google 出錯（401、用量上限、429、5xx、逾時），同一輪再試一次，
    還是失敗就寫進紀錄檔 `calendar_sync_event_malformed`、隔天再讀。兩種都不擋其他事件。
  - 兩個不同的事件都出錯，才算 Google 有問題：那一輪失敗，下一輪先讀新的變動，再重做完整讀。`/health` 會是
    `sync_degraded`，新的變動照常開卡片。
  - Google 查不到、我們的紀錄又是「已刪除」或從沒讀過時，不問：分不出是同一次刪除，還是根本沒寫過。
    這種很少見，由夜間日曆比對的 `one_main_event` 接著：前 30 天到後 120 天的預約，日曆上少了自己的那一格就會算進去，
    維護者看比對結果。比對的排程預設暫停，暫停時要手動跑一次才看得到。
- **預約的事件被改成重複活動**，審核頁會有兩種卡片：這筆預約的「時間被改了」一張，還有重複的每一天各一張
  「這個事件要看一下」。先處理預約那一張：採用或保留都可以，系統寫回去時會把重複取消，日曆上只剩一格。
  - 每一天的卡片，Google 說那幾天沒有了就自己消失。還留著的按 **不採用這筆事件**，不會寫任何東西。
  - 只加了重複、時間沒有變的，沒有預約那一張，只有每一天的。到 Google 把那個事件的重複取消就好；沒去取消的，
    診所下一次更新這筆預約（例如改期、到診、取消）時系統會取消。
  - 重複取消不掉的，這筆工作進死信，列在「還沒送到 Google 日曆的預約」：`lastError` 是
    `Calendar patch left the event repeating.`，或時間已經寫對、卻是 `Calendar patch failed (400).`。到 Google 把那個
    事件的重複取消，再重送。`lastError` 是 `Calendar patch response could not be read.` 或
    `Calendar get returned unreadable body.` 的，Google 有回應，但一直看不出那一格還有沒有重複：到 Google 看那個
    事件，有重複就取消，再重送。
  - 員工手打、後來由預約接手的那一格不同：系統不改它，改寫自己的一格，並請員工處理手打的那個。
- **這一版上線的第一天，審核頁會多出一批卡片**：以前漏掉的變動會補問，一次最多 20 張。**先把這 20 張處理完，後面的
  才會出來**；放著不處理，隔天不會有下一批。還剩幾筆看紀錄檔 `calendar_sync_unlisted_events_left`，問完就恢復平常的量。
  員工照平常處理就好：每一張都是日曆和診所的時間真的不一樣，不是系統壞掉。主管可以先跟櫃台說一聲。
- **忙碌時段被複製，或改成每週重複**：Google 上每一格是各自的時段，各問一次「日曆上多了忙碌時段」。按「新增」只擋那
  一格自己的時間；之後移動、刪除哪一格，都不影響別格。
  - 改成重複時，**原來那一格就是第一天**：已經擋著的不會再問「多了忙碌時段」，只問其他天。第一天之後被移走或刪掉，
    照原來那一格問「時間被改了」或「被刪了」；重複取消、又變回一格的也一樣。
  - 改成只在別天重複（例如週三那一格改成每週一），原來那一天就沒有了：隔天每日完整讀取時會問一次「被刪了」。
  - 整串一起改時間，或從某一天起「這個活動和後續活動」一起改時間：已經擋著的每一天各一張「被刪了」，每一個新時間各一張
    「日曆上多了忙碌時段」。全部按完，擋的時間就和 Google 一樣。
  - Google 沒有寫清楚那一天原本是幾點時（平常不會發生），系統不猜，第一天也會問「日曆上多了忙碌時段」：按
    「不新增忙碌時段」，時間照舊擋著。這種第一天之後再移走或刪掉，不會有卡片，要通知維護者。
  - 按採用或新增時說「這段時間已經有預約，或已經設成不開放」：先看有沒有一張「忙碌時段的時間被改了」，寫的是同一天，
    先處理那一張再回來按。
  - 兩段忙碌不能重疊。要把一格改成整天、同一天還有別的忙碌時，先在 Google 刪掉別的那一格，到審核頁解除，再採用整天的。
- **沒有採用過的事件，在 Google 刪掉就好**：手打的、複製出來的都一樣，審核頁那張會自己消失，按過「不新增」的也不會再問。
  放回 Google 會重新問。別人剛刪掉、你才按採用，畫面會說「這一格在 Google 日曆上已經刪掉了。資料沒有變。」。
  採用過的、由預約接手的，或診所這邊的紀錄讀不懂時，刪掉照樣會問。
- **多出來的合成預約事件**（帶著某筆預約的標記，但不是系統寫的那一個，例如有人複製了事件，時間一模一樣也算）：審核頁問
  「日曆上多了一筆預約」。一位合成客人只能有一筆，按「新增這筆預約」會說已經有預約，按「不新增預約」就好：事件留在它
  自己的時間。之後再被移動，還是問同一句；被刪掉就不再問，也不會有取消預約的卡片，真正的預約不受影響。
  - 改版前就讀過的那種，卡片又查不到或讀不懂時，系統不猜，照「預約的時間被改了」或「被刪除了」來問。先看日曆上
    原來那一格還在不在，在就按「保留診所預約」：預約不變，但系統會把多出來的那一格建回來。
  - 對帳會把那筆預約當成衝突，不再替它修正日曆，事件刪掉之後也一樣，要請工程師處理。
- **系統寫的每一格都沒有受邀者，可見度用 Google 的「預設」**（跟著整本日曆的設定）。員工加的受邀者、改成公開，下次系統更新
  那一格時會拿掉；接手手打的那一格，附件與視訊也一起清掉。系統沒有再更新的格子不會變。整本日曆不可以公開；要讓人看預約，
  用分享日曆，不用邀請。
- **永久刪除的預約、封存客人的預約，那一格又被放回 Google**：同步讀到時排一筆移除（`outbox_jobs`，編號
  `outbox_calendar_put_back_` 開頭），下一分鐘就收掉，不開卡片。`calendar_pilot_audit_events` 留一筆
  `calendar_projection_removed_again`，寫是哪一筆預約、因為刪除（`deleted`）或封存（`archived`）。
  - 時間、空閒或忙碌、標題開頭的狀態字被改過的，不收，開「要看一下」的卡片。只改標題其他地方的看不出來，照收；30 天內在 Google
    的垃圾桶找得回來。
  - 資料庫沒有那筆預約、也沒有刪除紀錄的，不收，開卡片：可能是從備份還原之後才少掉的預約。
  - 另外複製或重新貼上的是新的一格，不收。
  - 客人已經復原的不收。還沒做的那筆移除，輪到時會自己略過。
- **員工在 Google 移動或刪掉那一格，還沒有人決定，診所又改了同一筆預約**：系統先問員工，不直接蓋掉。診所的那筆
  `outbox_jobs` 留在 `pending`，直到真的寫進 Google；等待不算失敗，`attempts` 不會增加。
  - 只看兩件事：開始時間變了，或那一格被刪掉。只改顏色、說明、標題、地點、長度、空閒或忙碌的，照寫不等。
  - 取消、爽約、封存、永久刪除不等。同步關著或過期時也不等，因為沒有人會來問。
  - 等的時候預約又改了，以最後一次為準：寫的是送出當下的預約，不是排入時的。
  - 看 `lastError`：
    - `Calendar change waits for staff.`：審核頁有卡片，等員工按。`needsOperator` 是 `false`，不會告警，不用處理。
      員工採用、保留，或自己把那一格放回原位，這筆都會自己結束。
    - `Calendar change is not read yet.`：等同步來讀，平常 5 分鐘內就有卡片。超過 10 分鐘 `needsOperator` 變成
      `true`，預約會列在「還沒送到 Google 日曆的預約」，死信告警響一次，結束時再通知一次。先看同步是不是停著、過期或一直失敗。
    - `Calendar event changed since it was read.`：讀完到寫入之間又有人改，沒有寫，下一分鐘重來。
  - 前 1 小時每 5 分鐘再看一次，之後每 30 分鐘。同步一直讀不到，滿 48 小時（從排入、上次重送，或 Google 上最後一次
    改動算起）進死信，仍在同一份清單上；根因排除後照「重送一筆死信」重送。還沒進死信的不能手動重送，也不用。
- **寫入都指名版本**：更新或刪除一格之前先讀它，寫的時候帶讀到的版本，Google 發現不一樣就不寫。Google 沒有給版本的
  （已經刪除的事件）例外，照寫，紀錄檔會有一行 `calendar_write_unversioned`。
- **員工決定之後，事件又在 Google 被改過，前一次的寫回就不送了**：以新卡片的決定為準。正式預約的那筆工作
  （`outbox_jobs`，編號 `outbox_calendar_review_` 開頭）會標成 `completed`，`lastError` 寫
  `Not sent: staff have a newer Google change to decide.`，不用重送。
  - 比的是這筆工作要寫的那個事件。預約由員工手打的事件接手時，就是那個手打事件；系統已經放棄它（被刪掉、
    改成整天等）之後，改看系統自己的事件：還沒建立就由這筆工作建立，手打的那個之後再被改動或刪除都不影響。
  - **沒有人真的接手之前，這筆工作不會結束。** 只有兩種情況標成沒送出：同步為那個事件更新的變更開了員工能決定的
    新卡片，同時收掉它；或已經有一張較新的卡片，還開著，或已經決定、由那個決定自己的工作去寫，而且那筆工作還在等
    或正在送。那筆工作進了死信不算有人接手，這一筆照樣留著。其他都留著。
  - 那個變更同步還沒讀到時，這筆工作先不寫，留著重試，`lastError` 是 `Calendar change is not read yet.`。同步正常時
    平常幾分鐘就有結果：同步開新卡片，它就收掉；同步讀了但不用問，下一次送出就照員工的決定寫。等待不算日曆寫入
    失敗，不會觸發失敗率告警；滿 12 次（平均約 2 小時半，最長約 5 小時）還是沒有人讀到，就進死信，見下方。
  - 同步開新卡片時，會收掉還在排隊的寫回。正在送的那一筆不收，它沒寫成的話，下一次送出前會自己再比對。
    事件如果是診所較早寫的內容，而診所自己的工作還在等，同步不問，由那筆工作更新；只有員工「不採用」的寫回
    在等時，照樣開卡片問。
  - 同步還沒看到的，送出前會先讀 Google 現在的版本來比對。
  - **送出前讀不到事件，要不要人工處理**看錯誤碼：
    - 429、用量上限、5xx、逾時或回應壞掉：和寫入失敗一樣自動重試，滿 12 次才進死信。
    - 400：第一次就進死信，不會自己好。
    - 401、403（不是用量上限）：重試，滿 12 次後進死信。
    - 404、410：不算讀取失敗，當成那個事件已經不在。同步也沒讀到它不見時，就是上面說的留著重試。

    進死信的都要人工處理：預約會出現在「日曆審核」頁最上面的「還沒送到 Google 日曆的預約」，死信告警也會響。
    要等到它**最後一次試之後**，有工作真的寫進 Google，那一列才會消失（見下方「告警什麼時候會停」）。所以偶爾會多一列：日曆其實已經對了，
    例如有人自己把事件放回去，或 Google 壞了很久、最後一次剛好碰到同步還沒讀到的變更。沒有新卡片就重送，
    那一列就會消失。同一筆預約有兩筆這種死信時，重送較晚建立的那一筆（重送指令的清單有 `createdAt`），寫好後
    兩筆都算解決；只重送較早的那一筆，它會一直等，最後又進死信。這時告警算 2 筆，清單只有 1 列，因為清單一筆預約只列
    一次，不用找第 2 列。
    頁面與重送指令的清單都不寫原因，要看那筆 `outbox_jobs` 的 `lastError`：
    - `Calendar get failed (400).`、`(401).`、`(403).`：先照下方「操作步驟」第 2 步排除原因（400 請工程師看事件
      編號與請求；401、403 看服務帳號與日曆的共用權限），再照「重送一筆死信」重送。沒有窗口時，照第 4 步讓那筆
      預約再變更一次也可以。
    - `Calendar change is not read yet.`：先看同一筆預約有沒有較晚建立的死信，有就重送那一筆，這一筆等的是它，不是同步。
      沒有的話，就是同步一直沒讀到 Google 上的變更：先看同步是不是停著、過期或一直失敗。
      一直是 404，先看日曆還有沒有共用給服務帳號：Google 寫明，讀取自己看不到的日曆回的是 404，不是 403
      （[Google 錯誤說明](https://developers.google.com/workspace/calendar/api/guides/errors)，2026-12-28 查）。
      - 同步恢復後先看有沒有新卡片：有就處理卡片，寫好後那一列自己消失；沒有就重送。
      - 同步是正常的，重送後又回到同一句：清單上列不到那個變更。先不用重送。每天的完整同步會單獨讀它，不管預約在哪一天，
        最慢 24 小時審核頁會有新卡片，處理卡片就好。沒有新卡片、那一列也還在，就重送一次。過了一天還是同一句，
        請工程師看紀錄檔的 `calendar_sync_event_malformed` 與 `calendar_sync_unlisted_events_left`。
  - 預約紀錄讀不懂時，這筆工作直接進死信，同樣列在「還沒送到 Google 日曆的預約」。同步也只能開一張標成已處理的
    卡片，按了不會寫回去。請工程師先修好那筆預約的紀錄，再重送。
  - 例外：同步本來就不會問的變更，照員工的決定寫回去，因為之後不會有新卡片。包括 Google 上已經是診所要的內容、
    已完成的預約事件被刪掉，以及已取消或未到的預約事件被改動或刪掉。同步已經改讀別的日曆，或新卡片
    只能標成已處理（例如「日曆上有一筆被刪掉了」，按了也不會寫回去）時，也照員工的決定寫。
  - 「沒送出」不算成功：同一筆預約更早的失敗會繼續列在「還沒送到 Google 日曆的預約」，告警與夜間比對也照算，
    等下一個真的寫進 Google 的工作才消失。請員工先處理新卡片。
  - 這種工作自己進了死信，之後又有新卡片時，不會自動收掉。重送它不會蓋掉新的變更：送出前同樣會比對，
    有人接手就標成沒送出，同步還沒讀到就繼續等。切換日曆來源之前留下的舊卡片不算，它已經不能處理了。
  - 員工看到的或現在的刪除沒有版本時，分不出是不是同一次刪除。沒有別的卡片在等，就照員工的決定寫回去。
    送出前那一刻 Google 剛好回 404 也一樣分不出來：員工對刪除按了「不採用」，之後有人把事件放回並改了時間，
    還是會寫回診所的時間。已完成的預約，事件被移動之後剛好回 404 也是這樣。員工不會看到卡片，日曆和預約是一致的。
  - 第 12 次剛好讀不到客人姓名時，事件標題會寫成診所名稱，時間是對的；診所下一次改那筆預約就會補回姓名。
- **忙碌時段的紀錄讀不懂，事件又被刪掉**（紀錄檔 `calendar_sync_projection_unreadable`）：審核頁照樣開
  「忙碌時段被刪了」的卡片，時間寫的是事件最後在 Google 上的時間，同意後時段就重新開放。連事件最後的
  標題也讀不懂時，只會有一張「日曆上有一筆被刪掉了」：標成已處理不會打開時段，請工程師處理那筆紀錄。
- **合成預約已經取消，審核頁還留著改期卡**：只有員工手打、後來採用的合成預約會這樣。按「保留診所的時間」
  會失敗；按「採用 Google 的時間」會讓預約恢復，不要按。到 Google 日曆刪掉那個手打的事件，下一次同步卡片就消失，
  預約維持取消。把事件移回原來的時間沒有用，會換成一張衝突卡片。
- **候選審核**：由 `manager`、`front_desk` 或 `system_admin`（維護者）角色審核
  （`packages/domain/src/calendar-inbound-review.ts` 的 `CALENDAR_REVIEW_ROLES`）。API 為
  `GET /calendar/candidates` 及 `POST /calendar/candidates/:id/accept|reject|resolve|correct`
  （`apps/api/src/calendar/calendar-pilot.controller.ts`）。候選狀態有 `pending`、
  `accepted`、`rejected`、`conflict`、`superseded`、`unmatched`
  （`calendar-inbound-review.ts` 的 `CALENDAR_CANDIDATE_STATUSES`）。操作畫面步驟待窗口確認，
  先看[主管操作手冊](manager-operations-manual.md)。
- **已完成的預約不產生取消候選**：登記簿 `PHASE1-AUDIT-GOVERNANCE-2026-12-07` 建議案
  F-W12-03（負責人 12/8「全照建議」）；已於 #713 合併，已完成（`completed`）的預約不再產生取消候選
  （`packages/domain/src/calendar-inbound-review.ts`，該情況回 `skip_echo`）。
- **切換或回滾日曆來源前，先處理完待審項目**：設定版本一變，舊來源留下的待審項目就不再列入
  清單與數量，也不能再採用、不採用或處理（409），回滾後也不會重新出現。
- **日曆的 `/health` 告警無投遞管道**：C1 期間靠窗口讀回看 `/health`，不靠告警送達
  （見 [incident-response](incident-response.md) 第 8 節）。

## 觸發條件

- `outbox_job` 進死信，或移除事件的工作仍是 `pending` 但 `needsOperator` 為 `true`。各類工作的重試上限見
  [stage-e-operational](stage-e-operational.md)「Outbox dead-letter」。
- Calendar API 回傳認證、權限、配額、5xx、衝突或逾時錯誤。
- 預約與 Calendar Event 的同步狀態超過 10 分鐘仍非成功。

## 操作步驟

1. 確認預約在 Firestore 的狀態、時段鎖定與 idempotency key；不得直接重建預約。
   （主管在「日曆審核」頁最上面看得到「還沒送到 Google 日曆的預約」。這份清單不列
   回診提醒，見下方「回診提醒沒送到」。）
2. 檢查專用 Calendar、Cloud Run 服務帳號權限、Secret/服務身分與錯誤碼。
3. 排除根因後，用 `scripts/calendar-outbox-requeue.mjs` 把那一筆死信放回佇列，指令見下方
   「重送一筆死信」。**只限負責人在核准的窗口內執行**。寫的是同一個事件，不會多出第二筆；內容依
   預約當下的狀態與時間。已取消、已完成、爽約、已永久刪除的預約與回診提醒也用這個指令。
4. 沒有窗口時，可以先**讓那筆預約再變更一次**（例如改期後改回，或做一次本來就該做的
   狀態變更）。每次變更都會排入一個新的日曆工作，寫的也是同一個事件。
   - 已取消、已完成、爽約的預約沒有這條路：結束後不能再改期或改狀態。爽約只有當天記錯時才能
     更正，不要為了重送去改。
   - 已永久刪除的預約也沒有這條路。以上都等窗口，用第 3 步的指令。
   - 不要直接在 Calendar 建立未連結的事件。
5. 通知技術負責人、記錄根因與修正，並到「日曆審核」頁確認那筆預約已不在清單上。

### 重送一筆死信

本手冊不授權執行。操作者先用自己的帳號設好 ADC（`gcloud auth application-default login`），不用金鑰檔。
從核准的 commit 執行，先建置：

```text
corepack pnpm --filter @beauessence/contracts --filter @beauessence/domain --filter @beauessence/worker run build
```

1. 列出目前的死信，找出工作編號（`jobId`）。這一步只讀：

   ```text
   GOOGLE_CLOUD_PROJECT=beauessence-clinic-stg-c1a01 node scripts/calendar-outbox-requeue.mjs list
   ```

   用 `lastAttemptAt` 對「日曆審核」頁那一筆的「最後一次試」（這裡是 UTC，頁面是台北時間，差 8 小時）。
   `event` 是 `follow_up_reminder` 的是回診提醒。清單列出所有死信，包含後來已經補好的；
   一般預約只要已不在「日曆審核」頁上，就不用重送。例外是改期：`jobId` 含 `_rescheduled_` 的，
   就算不在頁上，也要到 Google 日曆看原時間的「改期」事件在不在，沒有就重送：之後的到診、取消
   不會補它。預約又改回原時間的，那一格本來就沒有「改期」事件，不用重送。
   同一個 `appointmentId`、同一種 `event` 有好幾筆時，重送 `createdAt` 最晚的那一筆就好：它成功後，
   前面的就算補好；只重送較早的，較晚的那筆還是會讓告警繼續響。`_rescheduled_` 的照上面的例外另外看。
   `readable` 是 `false` 的內容壞掉，重送會馬上再回到死信，請工程師處理。

2. 先試跑。不加 `--apply` 就不寫入，只回報這筆工作的狀態：

   ```text
   GOOGLE_CLOUD_PROJECT=beauessence-clinic-stg-c1a01 node scripts/calendar-outbox-requeue.mjs requeue \
     --job <工作編號> --operator <操作者代號> --reason <原因代碼>
   ```

   一次只收一個工作編號。操作者只寫代號，不寫姓名、電話或信箱。原因只收四種代碼：
   `access_restored`（登入或權限修好了）、`provider_recovered`（Google 恢復了）、
   `data_corrected`（資料修正了）、`fix_deployed`（程式修正已上線）。

3. 確認 `projectId`、`jobId` 正確，而且 `jobStatus` 是 `dead_letter`，再用同一個指令加上 `--apply`。
4. 看結果：`requeued` 是 `true` 才算真的放回佇列；`false` 代表那筆不是死信，什麼都沒寫，
   `jobStatus` 是它現在的狀態。只有錯誤訊息、沒有 JSON 時，不確定有沒有寫入：先再試跑一次，
   `jobStatus` 還是 `dead_letter` 才重做。
   把輸出的那一行 JSON 存進窗口紀錄：原因只印在這裡，資料庫只留操作者與時間。
5. worker 處理過後，再試跑一次看 `jobStatus`：`completed` 是送到了，`pending`／`in_progress`
   是還在排隊或重試，又是 `dead_letter` 代表根因還在，不要一直重送。

**這個指令不處理：**

- CAL-PILOT 的工作（`calendar_pilot_outbox`），見下方「CAL-PILOT 工作重試、死信與重新排入」。
- 還在重試的移除工作（`status` 是 `pending`、`needsOperator` 是 `true`）。它不是死信，根因排除後
  會自己成功。
- 隔離測試專案以外的任何專案，腳本會直接拒絕。

### 回診提醒沒送到

回診提醒寫入 Google 失敗時，**不會**出現在主管的「還沒送到 Google 日曆的預約」清單。
由維護者看夜間日曆比對（見下方「夜間日曆比對」）：

- `follow_up_events` 有差異：到期的回診提醒在日曆上沒有事件；或事件還在，但仍是忙碌。
  仍是忙碌的，先看這筆提醒是什麼時候寫的：2026-12-27 改版前寫的是已知的資料狀態，不是新故障，
  處理方式見[改版前寫的回診提醒](../architecture/calendar-invariants.md#改版前寫的回診提醒)；
  改版後才寫的，多半是有人在 Google 日曆上改成忙碌，重存那筆回診決定就會改回來。
- `delivery_in_time` 有差異，審核頁的清單卻是空的：可能就是回診提醒。工作在 `outbox_jobs`，
  `status` 是 `dead_letter`，而且帶 `followUpSourceId`。也可能是工作還在重試，`status` 是
  `pending`；移除事件的工作會一直重試，第 12 次失敗起 `needsOperator` 為 `true`，也會觸發
  `dead_letter_present` 告警。

補上提醒前，請櫃台直接用工作臺的回診清單聯絡客人，不要只看日曆。

### 預約紀錄讀不懂

紀錄檔有 `calendar_sync_clinic_appointment_unreadable`：那筆預約存的內容格式不對，同步沒辦法拿它和
Google 比對。同一批的其他事件照常同步。

- 事件還是診所寫出去的樣子：只記警告，日曆審核頁沒有卡片。
- 事件被改過時間或刪掉：審核頁開一張卡片請人處理。這筆預約診所已經有了，**不要照卡片再新增一筆**；
  把卡片標成已處理只是拿掉它，不動 Google。
- **修好紀錄後，如果那段期間有開過卡片，要讓那筆預約再變更一次**（做法見上方操作步驟第 4 步），
  或在 Google 上再動一次那個事件。事件沒有再變時，同步不會回頭重比，兩邊的時間會一直不一樣；夜間日曆
  比對會抓到這種差異。

### 告警什麼時候會停

**通則：在失敗的那一筆最後一次試之後，同一個事件有一個較晚建立的工作真的寫成功，才算已解決。** `dead_letter_present`
告警、夜間比對的 `delivery_in_time` 和主管的清單都不再算它，死信文件本身不用刪。例外：

- **改期失敗**要等下一次改期成功（或刪除、封存）才算解決。之後按到診、取消只會寫預約本身的事件，
  不會補「改期」事件，所以那一筆會繼續列著。
- **回診提醒**和它的來源就診是兩個事件，就診成功不代表提醒寫進去了。
- **標成 `completed`、但 `lastError` 開頭是 `Not sent:`** 的工作什麼都沒寫，不算成功。除了上面的審核寫回，還有封存或
  復原的工作：輪到它時客人的封存狀態又變了，寫的是 `Not sent: the patient was archived or restored since.`，不用處理。

**日曆已經對了，那一列還在**：後來的工作先寫成功，失敗的那一筆之後才用完次數，就會這樣。例如 Google 壞了幾個小時，
後改的先寫成功，先改的剛好試滿 12 次。那一列看起來和其他列一樣，只是日曆上的時間和狀態都是對的。下一步是照
「重送一筆死信」重送，它會照現在的預約再寫一次，然後消失。

**那一列沒有姓名、只有預約時間**：通常是客人後來被封存了。封存會移除日曆上的事件，移除成功後那一列就自己消失，不用
重送。一直沒消失，代表移除還沒成功：看同一筆預約那個移除工作（`retentionOperation` 是 `archive`）的 `lastError`。

規則見 [calendar-invariants](../architecture/calendar-invariants.md)「失敗什麼時候算已解決」。

## 整本日曆讀不到（404）

日曆沒有共用給服務帳號、共用被拿掉，或日曆編號設錯時，Google 回的是 404，不是 403
（[Google 錯誤說明](https://developers.google.com/workspace/calendar/api/guides/errors)，2026-12-28 查）。
系統不會把它當成「事件不見了」。

看 `outbox_jobs` 的 `lastError` 分辨：

| 工作 | `lastError` | 會怎樣 |
| --- | --- | --- |
| 新增或更新預約 | `Calendar insert failed (404).` | 留著重試，同一批其他工作先不動 |
| 預約接手了員工手打的事件 | `Calendar list failed (404).` | 留著重試，接手不會被放棄，同一批其他工作先不動 |
| 移除事件 | `Calendar list failed (404).` | 移除事件時，整本日曆讀不到，不再當成已經移除：留著一直重試，同一批其他工作先不動 |
| 接手的手打事件還在，更新或移除那一次卻找不到 | `Calendar did not find an event it has.` | 留著重試，不影響其他工作 |
| 只有一個事件找不到：新增說已經有、更新卻說沒有 | `Calendar patch failed (404).` | 留著重試，下一次從新增開始，不影響其他工作 |

- **日曆恢復後會自己好**，不用一筆一筆處理。還沒進死信的工作會在下一次重試寫好；已經進死信的照
  「重送一筆死信」重送，原因代碼用 `access_restored`。
- **誰看得到**：
  - 寫入的工作滿 12 次（平均約 2 小時半，最長約 5 小時）進死信，主管在「日曆審核」頁最上面的
    「還沒送到 Google 日曆的預約」看得到。
  - 移除的工作不進死信，從第 12 次失敗起也列在那裡。回診提醒不列，看「回診提醒沒送到」。
  - 在那之前，worker 的 `/health` 會先出現 `calendar_attempt_fail_rate`（10 分鐘內超過兩成的嘗試失敗）。
    這一項不寄信，要打開來看。部署了 WP-B4 告警時，好幾筆同時在等會收到
    `WP-B4 excessive outbox age`。
  - 同步也讀不到同一本日曆，審核頁的同步狀態會變成異常。
- **不會自己好的**：日曆編號設錯，或共用沒有人補回來。工作一樣先重試，所以約 2 小時半後才進清單，不是
  馬上。看到上面的告警就先檢查日曆編號與共用權限，不要等清單。
- 同一筆一直是 `Calendar patch failed (404).`：Google 說事件已經有、又說找不到，重試沒有用。滿 12 次進死信後
  請工程師看那個事件編號。

### 日曆上多出一格的，怎麼找、怎麼收

這次修正（`W-20261228-calendar-missing-calendar`）上線之前，整本日曆 404 時，系統會放棄已經被預約接手的
手打事件，恢復後再寫一格自己的。同一筆預約就有兩格，手打的那一格停在舊的樣子，之後改期、取消都不會跟著變。

**找**（維護者；員工畫面看不到這些資料）：

1. 夜間比對的 `one_main_event` 有 `violations`，就可能有這種預約。看哪裡、範圍多大，見下一節。
   第一次接手就失敗的不會算在裡面，看審核頁「日曆上原本那一格找不到了」的提醒。
2. 在 `calendar_event_takeovers` 找 `state` 是 `released`，或 `state` 是 `manual_required` 而且
   `manualReason` 是 `event_gone` 的文件。文件編號就是預約編號。
3. 用那份文件的 `sourceId` 與 `externalEventId`，到 `calendar_pilot_mirrors` 找兩個欄位都相同的那一筆，看
   `externalStatus`：
   - `cancelled`：手打的那一格已經刪了，正常，不用處理。
   - 其他：手打的那一格還在，就是多出來的。
4. 同步停著或過期時，`calendar_pilot_mirrors` 是舊的，要直接看 Google 日曆。

**收**（能編輯那本日曆的人，在 Google 日曆上做）：

1. 刪掉停在舊樣子的那一格：
   - 改過期的：在舊時間、標題開頭沒有「改期」的那一格。同一個時間另有一格「改期」是正常的，不要刪。
   - 取消、到診、完成、爽約的：標題開頭沒有新狀態的那一格。
   - 剛接手的：標題還是員工手打內容的那一格。
   - 分不出來：請維護者用上面的 `externalEventId` 對事件編號，不要猜。
2. 下一次同步（5 分鐘）不會開卡片，預約也不會變。審核頁有提醒的，按「知道了」。

**不要做**：

- 不要刪系統寫的那一格。刪了會開「取消預約」的卡片。已經刪錯就按「不採用」，系統會寫回來；按「採用」會真的
  取消預約。
- 不要移動手打的那一格。移動會開一張未對應的卡片，而這筆預約已經有了，不要照卡片新增。

### 診所已經沒有的預約，日曆上還有一格

這次修正（`W-20261228-calendar-missing-calendar`）上線之前，移除事件時整本日曆剛好讀不到，會被當成已經
移除。那一格要用夜間比對來找。

1. **誰看、去哪裡看**：維護者看 `calendar_invariant_runs` 最新的一份，或 worker 的 `/health` 有沒有
   `calendar_invariants_violation`。看這幾個代碼的 `violations`，不是 0 就往下找：
   - `no_orphan_events`：預約紀錄已刪除，或客人已封存，日曆上還有我們的事件。
   - `follow_up_events`：回診提醒已經不需要，日曆上還有。
   - `reschedule_events`：預約還在，但多了一格不該有的「改期」。
2. **先確認有在跑**：排程預設暫停。沒有最近的結果時，在核准的窗口開排程，或手動呼叫一次
   `POST /calendar/invariants`。它只看前 30 天到後 120 天；更早或更晚的不會算，數字是 0 也不代表沒有。
3. **找是哪一格**：結果只有筆數。目前沒有現成的指令，維護者用唯讀權限呼叫 Google 的 `events.list`，
   `privateExtendedProperty` 填 `beauessenceSource=clinic_db`，`fields` 只取編號、時間與私有標記：
   - 事件的 `beauessenceLinkId` 是預約編號。到 `appointments` 查：沒有這份文件，或那位客人已封存
     （`patients` 的 `archivedAt` 有值），就是這一格。
   - 「改期」的事件沒有這個標記，預約編號要從事件編號解出來（`fromCalendarEventId`，見
     [calendar-event-id](../architecture/calendar-event-id.md)）。
   - 編號只留在當下的畫面，不要寫進 log 或回報。
4. **誰來刪**：能編輯那本日曆的人，照開始時間在 Google 日曆上刪掉那一格。已完成的工作不能重送，
   重送指令只收死信。
5. **刪了之後**：下一次同步不會開卡片，客人已封存、預約還沒結束的也不會。
6. 下一次夜間比對的筆數變少，就是收好了。

## CAL-PILOT 工作重試、死信與重新排入（H1-2／H1-3）

適用 `calendar_pilot_outbox` 的工作（`apps/worker/src/calendar-sync/calendar-pilot-runtime.ts`）。
這與上方步驟引用的通用 `OutboxProcessor` 是兩條路徑，不要混用指令。決策函式是純函式
`decideCalendarPilotJobRetry`（`packages/domain/src/calendar-pilot-job-retry.ts`），重試上限
（`MAX_ATTEMPTS`）與退避取自 `packages/domain/src/outbox.ts`，這裡不另訂數字；一般 outbox
用的是另一個上限。
本機制隨 H1-2（#747）合併後才生效；排程啟用與否依 `POSTACCEPT-EARLY-2026-12-09`，12/10 驗收前不改現行行為。

### 工作狀態的意義

| 狀態 | 意義 | 下一步 |
| --- | --- | --- |
| `pending`，帶 `nextAttemptAt` | 這次失敗可證明沒有送到 Google，排入退避後重試。退避 `30 × 2^(n-1)` 秒，第 1～5 次失敗依序為 30、60、120、240、480 秒（`BASE_BACKOFF_SECONDS`＝30）；第 6 次失敗即轉 `dead_letter`，實際碰不到 `MAX_BACKOFF_SECONDS`＝3600 的上限；`attemptCount` 為已失敗次數 | 自動重試，不需人工 |
| `dead_letter` | 不可重試的失敗，或失敗次數達 `MAX_ATTEMPTS`＝6。寫入 `deadLetteredAt`、`lastErrorCode`，`nextAttemptAt` 清為 null | 人工排除根因後由負責人重新排入（見下） |
| `failed` ＋ `needs_reconcile` | **結果不明**：寫入可能已在 Google 生效。永不重試 | 交給 reconciler 全掃描處理；不要手動重送 |
| `superseded` | 來源 generation 已不是現行的，工作作廢；或員工按「保留診所」之後，有人又在 Google 改了同一個事件，所以不蓋掉，下一次同步會開新的待審卡片。預約已取消不在此列：取消的預約照樣寫回 Google，事件標成空閒 | 無；有新卡片就照卡片處理 |

### 錯誤分類（`classifyCalendarPilotJobFailure`）

原則：只有「可證明沒有送到 Google」的失敗才重試，避免重複寫入。

| 條件（依序判斷） | 分類 | 結果 |
| --- | --- | --- |
| 本次嘗試已送出任何非 GET 的 Calendar 請求 | `outcome_unknown` | `failed`＋`needs_reconcile` |
| 隔離分支原有判斷：`OutcomeUnknown`、Calendar 412、可重試的 Calendar 狀態（408／425／5xx）或讀取失敗 | `outcome_unknown` | 同上 |
| 讀取時遇到 Google 的用量上限：429，或 403 且原因是 `rateLimitExceeded`／`userRateLimitExceeded`／`quotaExceeded` | `transient` | `pending`＋退避 |
| 可重試的 OAuth token 交換失敗（沒有 Calendar 請求） | `transient` | `pending`＋退避 |
| Firestore `DEADLINE_EXCEEDED`／`RESOURCE_EXHAUSTED`／`ABORTED`／`UNAVAILABLE`，且沒有 Calendar 寫入送出 | `transient` | `pending`＋退避 |
| 其他沒有 Calendar 寫入送出的失敗（驗證錯誤、讀取時不可重試的 Calendar 4xx、記錄無法解析） | `permanent` | 直接 `dead_letter` |

用量上限的 403 與 429 要用同樣方式退避（[Google 錯誤說明](https://developers.google.com/workspace/calendar/api/guides/errors)）。
官方文件沒有寫「遇到用量上限就一定沒寫入」，所以本次嘗試已送出寫入時，仍照第一列當成結果不明。
一輪裡只要有一筆遇到用量上限，這一輪就停：其餘已領取的工作放回 `pending`、不加次數，也不跑同步與對帳，
並把健康狀態標成 `degraded`，下一次同步成功就恢復。唯一例外是寫入時收到 429：照結果不明處理，這一輪直接中止。
`quotaExceeded` 可能要幾小時才恢復（[用量限制](https://knowledge.workspace.google.com/admin/calendar/avoid-calendar-use-limits)），
先遇到的工作會用完 6 次而進死信；等限制解除後再重新排入。

`transient` 累計到第 6 次失敗也會轉 `dead_letter`。`attemptCount` 讀不出來時視為 `permanent`
直接死信，避免無界重試。執行期出現上表以外的分類值一律比照 `outcome_unknown`（fail closed）。
upsert 工作重試時會重讀預約狀態：`confirmed` 與 `cancelled` 都寫入 Google，取消的寫成標明
狀態的空閒事件（`CALENDAR-KEEP-EVENTS-2026-12-15`）；其他狀態值不寫入、視為 `permanent` 直接死信。這些判斷與寫回都在工作 lease 的 fence 內做，lease 已失去則不寫入。

### 怎麼看得到

- `/health` 出現 `dead_letter_jobs_present`（`calendar-pilot-health.ts`，立即告警）＝
  `calendar_pilot_outbox` 至少有一筆 `dead_letter`。C1 期間無告警投遞，靠窗口讀回
  （見上方「告警無投遞管道」）。
- 清單：`deadLetters(limit)` 由舊到新回傳 `jobId`、`kind`、`attemptCount`、
  `lastErrorCode`、`deadLetteredAt`、`generation`。目前沒有 API 路由，也尚無指令；
  取得清單屬維運操作（待補）。

### 重新排入（requeue）

- **尚無 API 路由，也尚無指令，於窗口內由負責人執行維運腳本（待補）。** 重新排入是維運操作，
  只在核准窗口內由負責人執行，員工與主管畫面沒有此功能。
- 語意 `requeue(jobId, requestedBy)`：
  - `jobId` 須符合 `^[A-Za-z0-9_-]{1,128}$`；`requestedBy` 為去除前後空白後非空、最長
    128 字元的操作者識別，否則拒絕。
  - 在同一筆交易內重讀工作，只接受 `dead_letter`；其他狀態、工作或設定不存在都丟錯，不改任何資料。
  - 沿用同一份工作文件，不建立新工作，同一把 idempotency key。
  - 工作的 `generation` 與現行來源 generation 不同（已切換來源）時，不重送，改標
    `superseded` 並寫 `completedAt`，回傳 `superseded`。
  - 否則設為 `pending`，`attemptCount` 歸 0、`nextAttemptAt`／`leaseOwner`／`leaseExpiresAt`
    清為 null，回傳 `pending`；下一輪排程即可 claim。
  - 兩種結果都寫稽核欄位 `requeuedBy`（操作者）與 `requeuedAt`（Firestore 交易讀取時間，不取
    worker 本機時鐘）。
  - upsert 工作會在同一筆交易內重讀預約（`calendar_pilot_appointments/<localRecordId>`）：
    `confirmed` 與 `cancelled` 都照常設為 `pending`；預約不存在或狀態值無法辨識則丟錯、不改資料。
- 重新排入前：
  1. 先確認預約目前的狀態。已取消的預約重排後會變 `pending`，下一輪把事件寫成空閒事件，這是
     預期結果，不是系統出錯。
  2. 排除 `lastErrorCode` 對應的根因。重排後只有 `transient` 失敗會再走一次退避（30～480
     秒、共 6 次）後回到死信；`permanent` 失敗在重排後第一次失敗就再回到死信。
- `failed`＋`needs_reconcile` 的工作不屬 `requeue` 範圍（會被拒絕），一律由 reconciler 處理。

## CAL-PILOT worker lease 與 `/health` 告警

- 唯讀 Calendar GET 失敗（逾時、連線中斷、5xx）不會留下 worker lease：該輪寫
  `health: degraded` 後釋放，下一輪照常取得。
- 寫入（insert／patch／delete）已送出、但結果不明（傳輸中斷或 retryable 回應）
  時，同步輪與 reconciliation 輪都保留 owner、寫 `health: degraded`，該 job 或
  link 標 `needs_reconcile`。寫入在送出前就被擋下（期限、lease、token）時不保留
  owner。
- reconciliation 的寫入被 Google **明確拒絕**（不可重試、也不是用量上限的 4xx，例如沒有權限的 403）時，那一筆沒有寫入：
  記一筆 `calendar_reconciliation_conflict` 稽核，`calendar_pilot_outbox` 留一筆
  `failed`＋`needs_reconcile`（同一筆預約同一種寫入只留一筆，不會每輪增加），然後繼續處理
  下一筆。這次整輪掃描不算收斂，`failed_jobs_present` 會持續告警。排除拒絕的原因後，之後的
  掃描會重寫並自動結案。遇到用量上限則停下這一輪，下次從頭掃，不繼續送。
- 其他提早結束的輪次（含 reconciliation 讀取失敗）釋放 owner 並寫
  `health: degraded`。
- **自動解鎖（決策登記簿 D2）**：保留下來的 owner（或程序中斷留下的 owner），在
  下一次取鎖時以 Firestore 伺服器時間（交易讀取時間）判斷；取鎖時間
  `workerLeaseAcquiredAt`＋4 分鐘 lease＋15 分鐘 GRACE，且
  `workerLeaseExpiresAt`＋15 分鐘都已過，才在同一筆交易裡：
  - 清除 owner；
  - 寫 `health: degraded`、`lastErrorCode: worker_lease_auto_unlocked`；
  - 寫標記 `calendar_pilot_lease_recovery/active` 的 `lastAutoUnlockAt`；
  - 以 create 寫入一筆 `calendar_pilot_audit_events`（action
    `calendar_worker_lease_auto_unlocked`；`previousErrorCode` 保留解鎖前的
    `lastErrorCode`）。

  依 5 分鐘排程，解鎖約在原取鎖後 19～24 分鐘。解鎖的那一次不接手，由下一個
  取鎖者（同一輪排程的 reconciliation，或下一次排程）接手。worker 本機時鐘不參與
  判斷。
- **熔斷是 24 小時的暫停，期間交人工**：從 `lastAutoUnlockAt` 起算 24 小時內再遇到
  卡住的 owner 時不解鎖，只寫 `health: degraded`、
  `lastErrorCode: worker_lease_auto_unlock_limited` 告警，`worker_lease_stuck` 也會
  持續告警，交人工處理。滿 24 小時仍無人處理，下一次取鎖會再自動解鎖一次，並重新
  起算 24 小時。標記讀不懂時一直不解鎖，直到人工修正。
- **不解鎖、只能交人工的情況**：
  - owner、`workerLeaseAcquiredAt`、`workerLeaseExpiresAt` 任一為 null、缺漏或格式
    錯誤（包括 D2 上線前取得、沒有 `workerLeaseAcquiredAt` 的 lease）；
  - 設定停用（`inboundEnabled`／`outboundEnabled` 不是 true）或已過期：`acquire`
    在判斷 lease 之前就擋下，D2 不會運作。C1 續期腳本
    （`scripts/c1-calendar-sync-bootstrap.mjs --renew-expired`）也會拒絕有人持有的
    lease（`workerLeaseOwner` 或 `workerLeaseExpiresAt` 任一不是 null），所以續期前
    owner 與 `workerLeaseExpiresAt` 都必須已清除。

  這些情況依決策登記簿與
  [合成故障作業單](calendar-pilot-synthetic-fault-observations.md) 處理，不自行
  清除 owner 或標記。
- **人工清除 owner**（須另獲核准）：同一筆更新把 `workerLeaseOwner`、
  `workerLeaseExpiresAt`、`workerLeaseAcquiredAt` 一起設成 null。只清 owner 會留下
  lease 欄位，系統仍視為有人持有，D2 也不會解鎖。不要改
  `calendar_pilot_lease_recovery/active` 標記。
- **殘餘風險**：原 owner 已送出的寫入若在解鎖後才生效，可能留下孤兒事件；晚到的
  upsert 或 PATCH 也可能用舊內容覆蓋新 owner 剛寫好的事件。兩者都由 reconciler
  全掃描處理，不因此放寬「只刪可證明由我方建立且非正本的事件」的 ownership 判定。
  看到 `worker_lease_auto_unlocked` 後，確認之後有一輪 reconciliation 完整掃描結束，
  並查看 `calendar_reconciliation_conflict` 稽核。
- `/health` 告警：`worker_lease_stuck`＝owner 過了 `workerLeaseExpiresAt` 仍在；
  `sync_stale`＝最後一次成功同步超過 10 分鐘（同上方觸發條件）。
  `lastSuccessfulSyncAt` 為空（例如切換來源後）時，改用 `nextScheduledSyncAt`
  減 5 分鐘，再不行用設定的 `createdAt`；三者都讀不到時直接告警。
- **排程暫停（Scheduler PAUSED）或維護期間，若 `inboundEnabled`／`outboundEnabled` 仍為
  true，出現 `sync_stale` 屬預期**，不代表新故障：判斷只看這兩個開關為 true 且最後一次成功
  同步已超過 10 分鐘（`calendar-pilot-health.ts` 的 `SYNC_STALE_AFTER_MS`），不看排程是否開著。
  要確認是不是真故障，先確認排程狀態；排程恢復後下一輪成功同步，告警自然消失。
  兩個開關為 false 時不判 `sync_stale`。

### 部署 D2 的窗口檢查

1. 切流量到含 D2 的 revision 前，讀 `calendar_pilot_configuration/active`：
   `workerLeaseOwner` 必須是 null。不是 null 就不切，先依上方「不解鎖、只能交人工的
   情況」處理。
2. 舊 revision 停止接流量後再讀一次：若有持有中的 lease，確認它帶有
   `workerLeaseAcquiredAt`。沒有的話，那是舊版取得的 lease，D2 不會解鎖，依本
   runbook 交人工處理。

## 夜間日曆比對（calendar invariants）

每晚 03:30（台北）由 Cloud Scheduler 呼叫 worker 的 `POST /calendar/invariants`（預設暫停，
開啟需窗口核准）。它只讀 Google 日曆與 Firestore，檢查六條永遠要成立的條件
（[calendar-invariants](../architecture/calendar-invariants.md)），結果寫進
`calendar_invariant_runs`，保留 30 天。**它不修、不補送、不刪。**

- `/health` 出現 `calendar_invariants_violation`：最近一份結果有差異。出現
  `calendar_invariants_incomplete`：沒讀完（Google 或 Firestore 讀失敗、超過時間上限、
  遇到讀不懂的紀錄），或最近一份結果讀不到、格式不對；這一晚等於沒有檢查，不是通過。
  出現 `calendar_invariants_stale`：排程跑過，但已超過 36 小時沒有新結果；先看 Cloud
  Scheduler 的 `internal-test-calendar-invariants` 是否暫停或失敗。
- 結果只有筆數與代碼。要知道是哪幾筆，用既有的畫面與工具，不要把編號寫進 log 或回報：
  1. 看哪個代碼有 `violations`。`delivery_in_time` 對照上方「操作步驟」第 1 步的
     「還沒送到 Google 日曆的預約」清單；清單沒有的，看「回診提醒沒送到」。
  2. `one_main_event`／`event_matches_booking`／`reschedule_events`：在後台依日期找該
     時段的預約，對照 Google 日曆同一時段的事件；事件的私有標記
     `beauessenceLinkId` 就是預約編號。
  3. `no_orphan_events`：日曆上有我們的標記卻找不到預約；到日曆畫面看該時段，並用
     事件標記的預約編號查預約與病患是否已永久刪除或封存。
  4. `follow_up_events`：回診提醒；看該來源就診的回診決定與病患目前的回診資格。
  5. 找出根因後，依上方「操作步驟」處理；比對本身不會自動修復。
- 開始時間或長度不符，先確認是不是 2026-12-17 前建立、尚未重寫的 1 小時舊事件
  （事件長度改 30 分鐘時，舊事件不回頭改）：這種是已知的資料狀態，不是新故障。

## 410 gone

Calendar 回 410 時停止使用舊 sync token，改走全量補償（僅合成／CAL-PILOT）。
全量補償只列前 30 天到後 60 天，沒列到的預約事件會再單獨讀（見上方「完整同步沒列到的事件」）。
整輪失敗時，下一輪先讀增量，再做一次完整讀。
不要為了 410 在 production 註冊 `events.watch`。Watch renewal 有重複保護；
production inbound 仍 deferred。細節見
[stage-e-operational.md](stage-e-operational.md)。

## 演練

以上流程已在本機以假日曆走過一次失敗→死信→補回，並固定為可回歸的 Emulator
測試（`tests/firestore/calendar-sync-runbook.test.ts`）。證據與逐步對應見
[Runbook 演練紀錄](../reviews/calendar-sync-runbook-rehearsal-2026-07-23.md)。

## 病患溝通

病患頁面只顯示「預約已成立、日曆同步處理中」或「已完成」。Calendar 未同步不應被表示為完整成功；必要時由櫃台以既有聯繫流程處理。

