# 日曆同步永遠要成立的條件（夜間比對）

日曆是預約的投影（[ADR-0002](../adr/0002-calendar-is-a-projection-not-the-lock.md)），
不是來源。每晚一次，worker 只讀 Google 日曆與 Firestore，檢查下面六條是否成立；
差異為零才算過，有差異要看得到。它**不修、不補送、不刪**，也不改預約、工作或接手
連結；唯一的寫入是一份結果小文件。

純判斷在 `packages/domain/src/calendar-invariants.node.ts`
（`checkCalendarInvariants`、固定代碼 `CALENDAR_INVARIANT_CODES`），讀資料與寫結果在
`apps/worker/src/calendar-invariants.ts`。輸入型別沒有標題、姓名、電話，所以結果與
log 也不可能帶出這些；結果只有筆數與固定代碼，沒有任何預約、事件、工作編號。

## 範圍

今天（台北）零點往前 30 天、往後 120 天（`calendarInvariantWindow`），範圍寫進每份結果
（`windowFromUtc`、`windowToUtc`）。比對的是這段時間內開始的預約與事件，不宣稱整本
日曆都查過。範圍外只在兩種情況被讀到：事件落在範圍內但它的預約已搬到範圍外（要查出
開始時間不符），以及事件指向的預約（為了判斷是不是孤兒）。

## 六條條件

| 代碼 | 條件 | 判斷 | 資料來源 |
| --- | --- | --- | --- |
| `one_main_event` | 每筆還在的一般預約（`confirmed`、`cancellation_requested`、`arrived`、`completed`、`cancelled`、`no_show`）恰好一個本體事件 | 預約的本體事件編號是 `calendarEventIdForAppointment(預約編號)`；已接手（`taken_over`）的是接手連結記的事件編號。找出編號相符、或帶本預約連結標記的所有本體事件，必須恰好一個且是預期的那個 | 預約 `appointments`、接手連結 `calendar_event_takeovers/{預約編號}`、Google 事件 |
| `event_matches_booking` | 事件的開始時間等於預約開始時間、長 30 分鐘；狀態標記與預約一致；取消與未到是空閒，其餘忙碌 | 只對剛好一個事件的預約判斷，欄位逐一比對（時間以毫秒比，長度與 `CLINIC_EVENT_MINUTES` 同為 30） | 同上；事件的 `beauessenceAppointmentStatus` 標記與 `transparency` |
| `reschedule_events` | `calendarRescheduledFrom` 的每個開始時間恰好一個「改期」事件（空閒、30 分鐘）；清單以外沒有「改期」事件 | 編號是 `calendarEventIdForRescheduled(預約編號, 原開始時間)`；清單內的時間必須剛好一個；帶「改期」角色或編號可解出的事件，若預約還在卻不在預期集合裡就是差異。**預約目前的開始時間若在清單上，該格不應有事件**（見下方矛盾一） | 預約的 `calendarRescheduledFrom`、Google 事件 |
| `no_orphan_events` | 帶我們來源標記（`beauessenceSource=clinic_db`）的事件都對得到還在的預約或有效的回診提醒；永久刪除與封存的客人沒有任何事件 | 每個事件依編號或標記歸到某筆預約／某個回診提醒；預約不存在、客人已封存、狀態不在上列六種，或根本歸不到任何一筆，都是孤兒。已接手的預約，其事件由接手連結決定 | 預約、病患 `archivedAt`（`decideRetentionProjection`，與 worker 同一套）、回診決定 |
| `follow_up_events` | 到期的回診提醒恰好一個事件；已約回診或不需要的沒有 | 到期與否用 worker 自己的規則（`resolveFollowUpReminderProjection` 加 `resolveEffectiveFollowUpState`，讀 `follow_ups/{來源}`、`patient_follow_up_states/{病患}` 與其進行中的回診預約）。到期的提醒事件編號是 `calendarEventIdForFollowUp(來源預約編號)`，開始時間是回診決定的 `dueAt`、30 分鐘、空閒 | `follow_ups`、`patient_follow_up_states`、預約、Google 事件 |
| `delivery_in_time` | 沒有建立超過 10 分鐘仍未送達的日曆工作；沒有還沒解決的死信 | `outbox_jobs` 中 `pending`／`in_progress` 的工作，現在減 `createdAt` 超過 10 分鐘（`CALENDAR_DELIVERY_LIMIT_MS`，沿用 [runbook](../runbooks/calendar-sync-failure.md) 的 10 分鐘，不另造數字）就是差異；`dead_letter` 不論多新都是差異，除非已解決（見「失敗什麼時候算已解決」）；讀不出 `createdAt` 也算差異（fail closed） | `outbox_jobs` |

接手連結的各種狀態：`taken_over` 的本體是連結記的事件；`pending` 還沒跑過，只有在該
預約有未超過 10 分鐘的工作時算處理中，否則就是差異（沒有工作會再去做它）；
`manual_required`、`released` 的本體是系統自己建的事件，原本那筆手打事件不是我們的
（沒有我們的標記），不算孤兒。

## 處理中不算錯

某筆預約（或回診提醒）有 `pending`／`in_progress` 的工作，且建立未超過 10 分鐘時，
該預約造成的差異記在 `inProgress`，不記 `violations`。超過 10 分鐘就不再免責，
而且 `delivery_in_time` 會同時報。每個項目只落在 `violations` 或 `inProgress` 其中之一。

建立未超過 10 分鐘的**已完成**工作也算進來：日曆先讀、工作最後讀，中間送達的預約否則
會被誤報。這種工作只用來解釋差異，本身不進 `delivery_in_time`。

## 失敗什麼時候算已解決

死信與「還在重試但需要人工」（`needsOperator`）的工作，要有另一個工作補好才算已解決，不再是差異。那個工作要四項都成立：

- 寫的是**同一個事件**（同一把 `idempotencyKey`）；
- **建立時間較晚**；
- 在失敗的那一筆**最後一次試之後**才結案（兩邊都看 `settledAt`）；
- **真的寫了**：標成完成、但 `lastError` 開頭是 `Not sent:` 的什麼都沒寫，不算。有兩種：審核的寫回遇到員工還沒決定的新變更
  （`CALENDAR_JOB_NOT_SENT`）；封存或復原的工作輪到它時，客人的封存狀態已經又變了（`CALENDAR_JOB_OUTDATED`）。

帶「改期」清單（`historyStartsAt`）的失敗，要由同樣帶清單的完成工作才算解決，因為其他工作只寫本體事件，不補「改期」
事件。例外是等同步等到滿 48 小時才失敗的（`CALENDAR_CHANGE_UNREAD`）：它開始等的時候已經寫好「改期」事件，只差本體。讀不出 `idempotencyKey`、`createdAt` 或任一邊 `settledAt` 的，一律算未解決。

為什麼要看最後一次試：後來那個工作寫成功的時候是對的，不代表之後還是對的。員工可能又在 Google 動過事件，失敗的那一筆也可能
在最後一次試時才放棄接手的手打事件。所以寧可多一列：日曆其實已經對了，那一列還在，重送就會消失。

規則只有一份（`unresolvedCalendarFailures`），夜間比對、worker 的佇列快照（`/health`、`/ready`
與 log 的 `deadLettered`）、主管的「還沒送到 Google 日曆的預約」清單都用它。回診提醒有自己的
`idempotencyKey`，來源就診的成功不會蓋掉提醒的失敗；提醒會算進快照與夜間比對，但主管的清單只列
預約，不列提醒。

查不出後來有沒有成功時，快照把失敗全部算進去，並寫一行 `later_success_lookup_failed`；夜間比對記
`read_failed`。這個查詢要用既有的複合索引 `outbox_jobs (idempotencyKey, status, createdAt)`。

## 改版前寫的回診提醒

回診提醒 2026-12-27 起標題開頭寫「待約」、設為空閒
（`CALENDAR-REMINDER-TITLE-2026-12-27`）。已在日曆上的提醒不批次改寫，要等那筆提醒
重新寫入日曆才會變；部署後，範圍內還是忙碌的舊提醒每晚都算 `follow_up_events` 差異。
處理方式是重存那筆回診決定（預約卡片「調整回診」→「儲存回診指示」），不放寬比對。
畫面不接受已經過去的日期，所以原日期已過的提醒要改填新日期才能重寫。

## 封存後復原的客人

封存會移除全部事件，復原只補「仍未結束、開始時間還沒到」的預約與「還沒到期」的回診提醒，
不補「改期」事件（`planRetentionCalendarProjections`）。所以復原前就有的預約與提醒，
凡是復原規則不補的，**沒有事件也算對；有事件就照樣比對內容**。判斷用同一份規則
（`isBookingRebuiltOnRestore`、`isReminderRebuiltOnRestore`）。封存與復原的時間讀
`bd_retention_log` 的 `archive`、`restore` 與 `confirm_identity`（併回封存病歷，連同被併
入的那份病歷自己的封存紀錄）；
封存後才建立的預約（包括併回病歷時帶過來的）事件從沒被移除過，照一般規則。代價：封存前
就有的預約，除了仍未結束、還沒到的以外，之後若**真的**漏了事件，不論是沒送到還是送到後
被刪掉，這裡都看不出來。

## 結果

`POST /calendar/invariants`（worker，與 `/tasks/outbox-drain` 同一個 Cloud Run 服務、
同一個 invoker 身分，沒有另外的程式內身分檢查）。回傳與存下的是同一份：

```json
{
  "schemaVersion": 1, "trigger": "schedule",
  "startedAt": "…", "completedAt": "…",
  "windowFromUtc": "…", "windowToUtc": "…",
  "incomplete": false, "passed": true,
  "results": [{ "code": "one_main_event", "checked": 0, "violations": 0, "inProgress": 0 }],
  "purgeAt": "…"
}
```

- 寫入 `calendar_invariant_runs/run_{開始時間數字}`，保留 30 天（`purgeAt` 由 Firestore
  TTL 刪除，`infra/terraform/c5-firestore`；存下的是 Timestamp，TTL 只認這個型別，
  回傳的是同一時間的字串）。
- `incomplete: true`（Google 或 Firestore 讀失敗、超過時間上限 200 秒、遇到讀不懂的紀錄）
  **絕不算通過**：`passed` 一定是 `false`，且不比對任何東西，以免半份資料造成假差異。
  `incompleteReason` 是 `deadline`、`read_failed`、`unreadable_record` 之一。
- `trigger`：請求帶 `X-CloudScheduler: true` 記 `schedule`，其他記 `manual`。這個標頭誰都
  能帶，只當標示，不當權限。
- `/health` 的告警代碼（嚴重度 `weekday`，不會讓 `/ready` 變 503；沒有新增通知管道）：
  - `calendar_invariants_violation`：最近一份結果有差異。
  - `calendar_invariants_incomplete`：沒讀完，或最近一份結果讀不到、格式不對。
  - `calendar_invariants_stale`：最近一份是排程跑的，而且已超過 36 小時。手動跑的結果
    不會觸發；從沒跑過也不告警（排程預設暫停）。排程開過又暫停，這個告警會一直在，
    手動跑一次就會清掉。
- 分頁讀取（Google 每頁 200、Firestore 每頁 200 筆、批次讀 100 筆），有時間上限。
  兩次執行之間沒有續跑游標，讀不完就記 incomplete、隔天重來
  （`docs/governance/shortcut-ledger.md`）。

## 排程

Terraform `google_cloud_scheduler_job.calendar_invariants`：台北時間每天 03:30，**預設
暫停**（`calendar_invariants_schedule_paused = true`）。沒存下任何結果的那次（worker 連不上）
5 分鐘後重試一次；已存下 incomplete 的不重試。開啟要在窗口、由負責人核准；
本變更只寫定義，沒有 apply。

## 怎麼查是哪幾筆

稽核與結果只存筆數，不存編號，log 也不寫。差異出現後的查法在
[calendar-sync-failure](../runbooks/calendar-sync-failure.md)「夜間日曆比對」一節。

## 現行規則的矛盾與判斷不了的地方（不自行放寬）

1. **條件 3 與改期的現行規則不同。** 條件寫「清單的每個時間恰好一個改期事件」，但
   [calendar-event-id.md](calendar-event-id.md)「改期留下的『改期』事件」與 worker
   （`outbox-processor.ts` 的 `historyStartsAt` 迴圈）都規定：清單上等於預約**目前開始
   時間**的那一格要取消（改回原時間時事件還沒送達前才會暫時存在）。照字面實作會在
   每次改回原時間後永遠報差異，所以這裡採現行規則：該格不應有事件。若要照字面改，
   必須同時改 worker。
2. **條件 2 的 30 分鐘與「既有事件不回頭改」。** 事件長度 2026-12-17 起是 30 分鐘，
   但 `CLINIC_EVENT_MINUTES` 的說明寫明只影響之後新增或更新的事件，之前建立的 1 小時
   事件不回頭改。照條件比對，範圍內尚未重寫的舊 1 小時事件每一筆都會是
   `event_matches_booking` 差異。這是資料如實的狀態，不是比對錯；要清掉只能讓這些事件
   被重寫（尚無這個動作），或由負責人決定舊事件可不比長度。
3. **條件 6 的「送達」。** 以工作 `createdAt` 起算 10 分鐘，而失敗工作的退避可長達 1 小時
   （`MAX_BACKOFF_SECONDS`），所以失敗重試中的工作過了 10 分鐘就會被報；這與 runbook
   「同步狀態超過 10 分鐘仍非成功」相符，但代表日曆長時間故障時每晚都有差異。
4. 某筆預約讀不懂（缺 `status`）、接手連結讀不懂、回診決定與預約對不上、封存或復原紀錄
   缺客人編號或時間讀不懂，整次記為 `unreadable_record`，不是只跳過那一筆：無法判斷時不宣稱通過。

## 查不到的情況

- **缺 `startsAt` 的預約**：用開始時間查範圍，沒有這個欄位的預約不會出現在查詢結果，
  除非它有事件落在範圍內。
- **搬到範圍外的預約在範圍內漏了「改期」事件**：清單存在預約上，而預約不在範圍內就不會
  被讀到。多出來的「改期」事件仍查得到。
- 復原的客人：見上方「封存後復原的客人」。
- 建立未超過 10 分鐘的工作造成的差異，要到隔天晚上才會變成差異。

## 執行時的前提

worker 一次只處理一個請求、只開一份（`max_instance_request_concurrency = 1`、
`max_instance_count = 1`），比對最長 200 秒，所以比對期間送日曆的工作平常會等它結束。
但 Cloud Run 寫明這個上限
[會短暫超過](https://docs.cloud.google.com/run/docs/configuring/max-instances)
（2026-12-28 查），所以寫日曆不靠它：每次更新與刪除都帶讀到的版本，先讀事件、再讀預約，
晚到的舊寫入會被 Google 拒絕；新增之後再讀一次預約，已經刪除就當場收回。比對若剛好讀到
改到一半的日曆，那一晚會多出差異，隔天就沒有。
