# DATA-R03 資料讀入驗證結案 — 2026-12-17

**類型：** 帶日期的證據。範圍是 `apps/api/src` 與 `apps/worker/src` 每一個 Firestore
collection 的讀取；基準 `fe100260`（#807、#818、#821 已在主線，另含接手與每晚對帳；公告以 `2304a04e` 核對）。
接續 [2026-09-09 五刀切片](2026-09-09-data-r03-engineering-slices.md)。

**證據層級：** 盤點是逐處讀程式碼（`CODE-ONLY`）；各 schema 與判斷函式的單元測試隨原 PR
跑過並經 CI。本紀錄沒有新增或重跑測試。

## 1. 結論

每個 collection 的內容在使用前，都經過 schema、逐欄判斷函式，或只用來比對「相等／存在」。
舊格式缺 `schemaVersion` 照舊讀得進來；沒有 dual-write，也沒有回填。

壞資料的去處只有四種：

| 去處 | 用在 |
| --- | --- |
| 拒絕這一次操作（409 或輸入不合法），不寫入 | 建立、改期、狀態、封存、刪除、匯出、終止 |
| 略過這一筆並記代碼，其他照常 | 清單、日曆同步、聯絡清單、公告、諮詢師 |
| 轉人工或死信，批次繼續 | outbox、日曆接手 |
| 當作沒有登入，或暫停服務 | 登入 session、查詢 session；流量限制（503） |

移除日曆事件與永久刪除病人不會被壞資料卡住：只需要穩定的事件編號。

## 2. 逐個 collection

| collection | 用什麼檢查 | 壞資料時 |
| --- | --- | --- |
| `appointments` | `parseAppointmentSnapshot`；清單走 `toListRecord` 欄位白名單；聯絡、未送達清單逐欄檢查 | 操作拒絕；清單略過或省略該欄；投影進死信；匯出整份拒絕 |
| `slots` | `parseSlotSnapshot` | 拒絕，不當成空的 |
| `schedules` | `parsePublishedScheduleSnapshot` | 拒絕 |
| `patients` | `PatientRecordSchema`；匯出與封存只取單欄並查型別 | 拒絕；封存標記讀不出來時不當成可用 |
| `patient_lookup_index_v2` | `PatientLookupRecordSchema`；永久刪除只取字串編號 | 拒絕；刪除時略過非字串 |
| `patient_lookup_index`（舊） | 不讀不寫 | — |
| `return_sessions` | `ReturnSessionRecordSchema` | 當作沒有這個 session |
| `patient_booking_guards` | `parsePatientBookingGuard` | 拒絕 |
| `phone_booking_guards` | `planPhoneBookingGuard`（鎖、狀態、時間逐欄） | 拒絕（`PHONE_GUARD_UNVERIFIABLE`） |
| `follow_ups` | `FollowUpDecisionSchema` 與 UTC 時間；來源編號比對 | 移除提醒照做；刪除預約時讀不懂就只移除預約本身的事件；復原時拒絕；投影進死信 |
| `patient_follow_up_states` | `resolveEffectiveFollowUpState`、`followUpActivePointerId` | 操作拒絕；清單略過並記代碼 |
| `consultants` | `StoredConsultantSchema` | 清單略過；不能指派 |
| `announcements` | `StoredAnnouncementSchema` | 客人頁當作沒有公告；儲存要求重新讀取 |
| `audit_events` | `AuditEventV2Schema`（唯一的讀取處是同一次發布班表的重送） | 拒絕 |
| `idempotency_keys` | `IdempotencyRecordV1Schema` | 拒絕，不重做 |
| `outbox_jobs` | `parseOutboxSnapshot`；未送達清單逐欄 | 進死信；清單略過 |
| `bd_usage_events` | `isUsageEvent` 與編號比對 | 整份月報失敗，不會少算 |
| `bd_milestones` | `BusinessMilestoneRecordSchema`、`BusinessFirstEligibleUseRecordSchema` | 拒絕 |
| `bd_milestone_acknowledgement_log`、`bd_export_log` | 只寫不讀 | — |
| `bd_export_jobs` | `storedExportJobSchema`，另比對編號、政策版本、日期 | 拒絕；清單也是整份拒絕，不略過 |
| `bd_export_chunks` | `BusinessExportChunkRecordSchema`，另比對順序、長度、SHA-256 | 拒絕 |
| `bd_retention_log` | `BusinessRetentionLogRecordSchema` 與請求雜湊；每晚對帳只取病患編號與時間，逐欄查型別 | 拒絕；對帳整次記為沒讀完 |
| `bd_terminations`、`bd_termination_log` | `BusinessTerminationRecordSchema`、`BusinessTerminationOperationLogRecordSchema` | 拒絕；清單略過並記代碼，一筆都讀不出時拒絕 |
| `bd_termination_export_receipts` | 只看存在與否 | 存在即拒絕重複 |
| `calendar_event_takeovers` | `CalendarTakeoverLinkRecordSchema` | 不重試、轉人工；清單略過 |
| `calendar_event_takeover_events` | `CalendarTakeoverClaimRecordSchema` 與來源、事件編號比對 | 當作沒有接手並記代碼 |
| `calendar_invariant_runs` | `InternalTestOutboxInvariantsResponseSchema`（只讀最新一筆） | 當成沒讀完並告警，不當成通過 |
| `calendar_watch_channels` | `parseWatchChannelRecord` | 拒絕，不沿用 |
| `rate_limit_state` | `RateLimitStateRecordSchema` | 503，不放行 |
| `authorization_denial_events` | 只寫不讀 | — |
| `calendar_pilot_sessions` | `storedSessionData`、`storedSessionRecord` | 401 |
| `calendar_pilot_configuration`、`_sources`、`_candidates`、`_mirrors`、`_appointments`、`_availability_blocks`、`_patient_guards`、`_patients`、`_projections`、`_preflights`、`_outbox` | `packages/contracts/src/calendar-storage.ts` 各 schema，經 `parseCalendarPilotRecord`；審核清單另逐欄檢查 | 單筆讀不懂就略過並記代碼；設定讀不懂就停下 |
| `calendar_pilot_idempotency` | `CalendarPilotIdempotencyRecordSchema` | 拒絕 |
| `calendar_pilot_audit_events` | 只寫不讀 | — |
| `calendar_pilot_lease_recovery` | 單一時間欄位，經 UTC 檢查 | 不自動解鎖，改成告警 |

## 3. 留著的直接取用，以及為什麼可以

- 只做相等比較（例如 `patientArchived === true`、`patientId !== …`）：壞值一律落在「不相等」，
  而那一邊是拒絕或不放行。
- `phone-booking-guards.ts` 取 `status`、`startsAt` 時有型別斷言，下一步
  `planPhoneBookingGuard` 就逐欄檢查，未知狀態或非 UTC 時間即拒絕。
- `business-delivery-retention.repository.ts` 把 `calendarRescheduledFrom` 以 `unknown`
  往下傳，由規劃函式檢查。
- `outbox-processor.ts` 在檢查前先取 `startsAt` 與 `bookingKind`：要寫入日曆之前一定先過
  `parseAppointmentSnapshot`；移除只用事件編號，不用這兩個值。

## 4. 壞資料會不會有人知道

- 會：outbox 死信（`/health` 告警）、未送達清單、每晚對帳的「讀不懂」、清單與同步的 `warn` 代碼。
- 不會主動通知：只在操作當下被拒絕的那些（409）。操作的人會看到訊息，但沒有另外的告警。

## 5. 沒做

- 沒有 dual-write，沒有回填 `schemaVersion`。
- 沒有對正式或測試環境的既有資料掃描過；本紀錄只說明程式遇到時會怎麼做。
- 部署影響：無。

## 6. 2026-12-21 補記：基準之後加入的讀取

以 `8122711e` 重新列出 `apps/api/src`、`apps/worker/src` 每個 `.collection(…)`，與第 2 節比對。
同樣只讀程式碼（`CODE-ONLY`），沒有新增或重跑測試；程式沒有改。

| collection | 用什麼檢查 | 壞資料時 |
| --- | --- | --- |
| `staff_step_up_factors` | `FactorRecordSchema`，經 `parseRecord`（`apps/api/src/auth/step-up/step-up-records.ts`） | 敏感操作要求重新驗證（`STEP_UP_REQUIRED`）；登記與狀態當成未啟用，不會通過 |
| `staff_step_up_pending` | `PendingRecordSchema`，另比對 session 與到期時間 | 拒絕（`STEP_UP_INVALID`），或在交易內視為過期 |
| `staff_step_up_permits` | `PermitRecordSchema`，另比對雜湊、未使用、到期 | 視為沒有許可 |
| `staff_step_up_attempts` | `AttemptRecordSchema` | 暫停服務（`STEP_UP_RECORD_UNREADABLE`），不會因此解除鎖定 |
| `staff_step_up_audit` | 只寫不讀 | — |
| `calendar_pilot_sessions`（二次驗證欄位） | `SessionIdentitySchema`、`SessionStepUpSchema`；交易內的 session 查詢只比對文件編號 | 當作沒有登入（401）或沒有驗證 |
| `activation_copy_pages`（`calendar_pilot_configuration` 底下） | `parseCalendarActivationReceipt`，另比對來源、世代、綁定、頁碼 | 丟出錯誤，啟用停下不繼續 |

另外三處是既有 collection 的新讀取點，檢查與第 2 節相同：匿名初診的預先檢查
（`apps/api/src/firestore/booking/intake-precheck.ts`：`slots` 用 `parseSlotSnapshot`，
電話占用走 `planPhoneOccupancyWithin`，`idempotency_keys` 只看存在與否）、公告的冪等重送
（`IdempotencyRecordV1Schema`）。每晚對帳（`apps/worker/src/calendar-invariants.ts`）多讀
`bd_retention_log` 的封存、復原與身分合併紀錄：`patientId`、`at` 逐欄查型別，讀不懂就整次記為沒讀完；
`result.provisionalPatientId` 不是字串時當作沒有合併。

第 2 節的「`bd_*` 商務組」由 #818 的 `b1c51e7c` 帶入主線；其他 collection 沒有新的直接取用。
