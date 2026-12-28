# ADR-0010：商務交付病患封存與刪除（CP-05）

**狀態：** 已接受；政策依據為 `BD-POLICY-2026-09-29` §2 與
`OWNER-BATCH-2026-09-29B` 第 4、5 項。
**適用：** C1 合成隔離環境 `internal_synthetic`。
**不授權：** production、真實病患資料、production deletion、雲端部署或備份操作。
production 套用仍需專業隱私／法律審查及另行授權。
**後續修訂（2026-10-30）：** 決策第 3 點的「第 30 天起不得復原」已被 [decision register](../product/phase-1-decision-register.md)「2026-10-30 Sol：既有答案更正」取代；封存病患未永久刪除前管理者均可復原，30 天只是列入「待永久刪除」清單的門檻。`packages/domain/src/business-delivery-policy.ts` 的 `recoverableDays: 30` 尚未對齊此修訂。
**後續修訂（2026-12-23）：** 決策第 1 點的角色改為：封存與復原由 `manager` 與 `system_admin`（維護者）執行（`MAINTAINER-ROLE-2026-12-15`）；永久刪除、設定或解除 legal hold 仍只有 `manager`，維護者不行（`OWNER-CONFIRM-2026-12-23`）。
**後續修訂（2026-12-28）：** legal hold 也擋「刪除單筆預約」，任何角色都一樣；和決策第 4 點同一個標準，合併過的任一份有 legal hold 就拒絕（`OWNER-ANSWERS-2026-12-28`）。

## 背景

病患封存須可復原，永久刪除須明確由管理者啟動並留下可稽核證據。Firestore
TTL 不能作為即時刪除保證；備份／PITR 也不能由一般病患操作改寫。

## 決策

1. 一筆病患及其所有預約是封存單位。只有 `manager` 可封存、復原、設定或解除
   legal hold，或永久刪除。
2. 封存、永久刪除，以及 legal hold 的設定與解除，都要求 10 分鐘內通過驗證；復原不要求
   重新驗證。（原文寫 legal hold 不要求，與決策登記的「要重新驗證並填理由」相反；
   2026-12-17 依 [決策登記](../product/phase-1-decision-register.md) `STAFF-STEP-UP-2026-12-17` 改正，核准並切換到新模式後生效，驗證方式也照該條。）封存拒絕有未來 `confirmed`／`arrived`/`cancellation_requested` 預約的病患。
3. `recoverableDays` 固定為 30 天。第 30 天整點起不得復原，也不會自動刪除；
   到期紀錄進入不含姓名的「待永久刪除」清單。
4. 永久刪除要求封存已滿 30 天、無 legal hold、有效 `reasonCode`，並在單一
   Firestore transaction 中清除病患、預約、booking guard、follow-up state、return
   sessions、follow-ups，以及各 lookup index 中該病患的 ID。
   2026-12-27 補（`RETENTION-DELETE-MERGED-2026-12-27`）：同一交易也刪除先前併入這位病患的
   退役紀錄（連同更早併入那些紀錄的）及其 return sessions，並從其他病患紀錄的
   `pendingArchivedPatientIds`、`rejectedArchivedPatientIds` 移除這些 ID；合併過的任一份
   （含留下的那一份）有 legal hold 時整筆拒絕。退役紀錄不另外要求封存滿 30 天。
   2026-12-28 補：封存與永久刪除在同一交易拿掉日曆待審卡片上這位病患的姓名、電話、生日與
   建議對應的病患 ID；卡片留著照常處理，不算進 `layers`，但算進 400 筆寫入上限。封存只清還
   開著的，永久刪除連已結案的一起清。標題上的姓名不同時（家人共用電話、同一天生日），只拿掉
   建議對應，標題的資料不動；本人用小名寫的也一樣會留著。復原不會把這些放回去。
   2026-12-28 以前就封存的，卡片等永久刪除時才清。
   已知缺口：Google 上手打的事件還在時，員工再改它，新卡片會重新從標題讀出姓名、電話與生日。
5. `audit_events`、`bd_*`、備份與 PITR 不因永久刪除而清除。`bd_retention_log`
   記錄 opaque `patientId`、雜湊 actor reference、動作、時間與請求雜湊；不記姓名、
   電話、生日或原始重新驗證 token。備份依既有保存期自然到期；任何還原後都必須
   重新套用已核准的刪除紀錄。
6. 每個明確操作以動作與冪等鍵雜湊定位 log。同鍵同內容回傳原結果，同鍵不同內容
   回 409。單筆 transaction 超過 400 筆寫入時拒絕操作；不得拆成多筆非原子交易。
7. 被封存的病患不得出現在預約查詢或回診 lookup。建立同電話與月日的新病患時，
   lookup index 保留舊 ID 並附加新 ID；若新病患已存在，舊病患不可復原，以免同鍵
   出現兩筆有效紀錄。
   2026-12-28 補：封存病患的舊預約也不能再做日常操作（到診、取消、爽約、回診指示、備註、未帶
   健保卡、諮詢師），一律 409，要先復原。例外是日曆審核採用取消，否則那張待審卡片關不掉。
   刪除單筆預約屬於資料處理，不在此限。
8. **日曆投影跟著保存狀態走（2026-10-03 補）。** 預約日曆標題含 ADR-0002 核准的
   姓名、電話與生日月日，所以日曆是病患資料的一個副本。封存、復原與永久刪除在同一個
   transaction 中為該病患每筆預約與每個有日期的回診提醒寫入 outbox 投影工作（只含 ID、
   狀態與時間，不含個資）：封存後 worker 以 `events.delete` 移除全部事件（2026-12-17 修訂，
   取代「改寫成不含個資的精簡標題」；程式自封存停止投影起即如此）；復原只重建還沒到的
   有效預約與仍到期的回診提醒；永久刪除時同樣刪除全部事件。這些工作算入 400 筆寫入
   上限，因此一位病患可處理的預約數約減半；超過時照第 6 點由人員處理。Google 端刪除後
   的垃圾桶保存屬於 Google 的保存期，本 ADR 不宣稱即時清除。

## 後果

- `manager` 的 CP-05 route 由 `BUSINESS_DELIVERY_*` 完整設定與 C1 synthetic scope
  控制；缺設定時回 404。
- 超過單交易寫入上限或遇到衝突時由人員處理，不自動分批執行。
- API 不宣稱備份中的資料即時刪除，也不會自動改寫還原副本。
- 本 ADR 不變更 D-series production 狀態或發布任何資料政策。
