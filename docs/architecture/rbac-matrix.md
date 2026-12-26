# 角色權限矩陣（RBAC Matrix）

**狀態：** 現況 inventory＋plan-only 權限提案。Canonical role 集合已於 2026-08-06
收斂到 domain；2026-09-13 已補上委派授權碼的 server-side KDF verifier、
atomic attempt persistence、denied-event sink、staff IdP mapping、session
lifetime 評估，以及工作臺 stored role `admin→manager`（schema v8）。

**來源接線與證據界線：** `InternalTestBookingModule` 使用
`createRbacAppointmentPolicy` 與 `createScheduleAuthorizationPolicy`，兩者呼叫
`evaluateAccess`；這是受 IP-001 gate 限制的隔離測試組裝，不是未接線的全域
候選，也不是公開 production 授權。實際環境執行狀態 `UNVERIFIED`；正式
Session/RBAC 與 query enforcement 仍未完成。下方權限表是提案，不是逐項
已實作或已核准宣告；`physician` 的現行權限清單仍為空。本文件不關閉任何
D-series 決策。

**現行會話與再驗證對齊（D-38／E3-06）：** 依
[決策登記簿](../product/phase-1-decision-register.md)（2026-11-09）與
[`apps/api/src/auth/calendar-pilot-session.ts`](../../apps/api/src/auth/calendar-pilot-session.ts)
實作，員工會話為自 `auth_time` 起絕對 7 天、無閒置逾時（不因續用延長 `auth_time`）；
寫入端點須通過伺服器端 CSRF 檢查，敏感操作（匯出、永久刪除、里程碑／終止確認等）
維持 10 分鐘內新鮮 Google＋TOTP 再驗證，帳號停用後於下一次請求即拒絕。早年 30 分鐘
閒置／8 小時與 12 小時絕對期限僅作歷史紀錄，不得略過既有再驗證或放寬權限。

**撰寫日期：** 2026-08-04

**適用範圍：** 內部工作臺、患者端、domain API、Cloud Functions 與 Firestore Rules

---

## 1. 為什麼需要這一份

2026-08-04 撰寫時 repository 有三套互不相容的角色。2026-08-06 已把 server canonical
集合收斂到 `packages/domain/src/roles.ts`，API 從 `@beauessence/domain` 匯入。
2026-09-13 工作臺 stored role 已收斂為 `manager`／`front_desk`（schema v8，
leftover `admin` 讀取時對齊 `normaliseRole`）。`/index.html` gzip total 已貼齊
92 KiB，因此工作臺執行期**不**匯入 `vendor/domain/roles.js`；對齊由單元測試對
該 vendor leaf 釘住，而不是再造一套角色集合：

| 來源 | 角色 | 數量 |
| --- | --- | --- |
| [`packages/domain/src/roles.ts`](../../packages/domain/src/roles.ts) | `manager`、`front_desk`、`consultant`、`physician`、`patient`、`system_admin`、`auditor`、`service_account` | 8；canonical |
| [`apps/api/src/platform/authorization/rbac.ts`](../../apps/api/src/platform/authorization/rbac.ts) | 從 domain 匯入 canonical `Role`；candidate evaluator 已供隔離測試 policy 使用，非 production 放行 | 8 |
| [`apps/web/public/modules/permissions.js`](../../apps/web/public/modules/permissions.js) | `manager`、`front_desk` | 2；工作臺子集，stored `admin` 已遷移 |
| D-006 核准基線（2026-07-28） | administrator／front-desk／**physician** | 3 |
| 負責人 2026-08-04 需求 | 管理者、櫃檯、諮詢師、醫師、病患（＋未來護理師、麻醉、財務） | 5＋3 |

`physician` 與 `consultant` 現已存在於 canonical type；`physician` 的 permission list
刻意為空，因 D-014/D-015 尚未核准。存在角色代碼不等於授權任何臨床或付款 action。

角色收斂是 App Shell（誰看得到哪個導覽項）、日程 Drawer（誰看得到金額）與患者端
欄位過濾三者的共同前提。三套定義不收斂，這三塊都蓋在流沙上。

**這件事現在就能做**，因為 D-006 已核准（2026-07-28），不需要等新決策——這是少數
不被 pending 決策擋住的工作。

---

## 2. 目標角色集合

### 2.1 營運角色

| 角色代碼 | 繁中名稱 | 來源 | 說明 |
| --- | --- | --- | --- |
| `manager` | 管理者 | 既有（瀏覽器已改存 `manager`） | 診所營運最高權限；金額、員工權限、稽核、系統設定 |
| `front_desk` | 櫃檯 | 既有 | 每日營運主力；預約、改期、取消、個管指派、款項處理 |
| `consultant` | 諮詢師 | **新增** | 只看自己負責的病患與個案金額 |
| `physician` | 醫師 | **新增**（D-006 已核准；canonical role 與 deny-by-default evaluator 已就位，但 routed session／action enforcement 未完成） | 只看與自己相關的預約與必要醫療資訊 |
| `patient` | 病患 | 既有（僅伺服器側） | 只看自己的資料與預約 |

### 2.2 未來角色（不在本次收斂範圍）

`nurse`（護理師）、`anesthetist`（麻醉人員）、`finance`（財務）。三者都依賴尚未核准的
決策：護理師與麻醉人員的職務邊界屬於 D-014 臨床紀錄範圍，財務屬於 D-015。
**在對應決策核准前不得建立這三個角色**，即使只是加一個字串列舉——一個存在但無人
使用的角色，日後會被當成「已經支援」。

### 2.3 系統角色（非人類）

`system_admin`（畫面顯示為「維護者」，與營運的 `manager` 分離；權限見 §3.6）、
`auditor`（唯讀稽核）、`service_account`（服務帳號，預設無任何權限）。這三個保留
現行 `rbac.ts` 的定義。

### 2.4 收斂對照

| 現行瀏覽器 | 現行伺服器 | 收斂後 | 動作 |
| --- | --- | --- | --- |
| `manager`（schema v8；leftover `admin` 讀取對齊） | `manager` | `manager` | 已遷移，避免與 `system_admin` 混淆 |
| `front_desk` | `front_desk` | `front_desk` | 一致，不動 |
| — | `case_manager` | `consultant` | 負責人 2026-10-10 已答：同一個職務（§7 Q1，見決定登記簿）。2026-12-15 改答為兩個職務；這個對應在個管功能開放前修改（`DEMO-FOLLOWUP-2026-12-15`） |
| — | `patient` | `patient` | 瀏覽器端補上 |
| — | — | `physician` | 全新，D-006 已核准 |

---

## 3. 權限矩陣

`✔` 允許；`△` 允許但受資源範圍限制（見 §4）；空白為拒絕。

### 3.1 預約與日程

| 權限 | 管理者 | 櫃檯 | 諮詢師 | 醫師 | 病患 |
| --- | --- | --- | --- | --- | --- |
| `create_appointment` | ✔ | ✔ | | | △ 自己 |
| `reschedule_appointment` | ✔ | ✔ | | | △ 自己 |
| `request_cancellation` | ✔ | ✔ | | | △ 自己 |
| `confirm_cancellation` | ✔ | ✔ | | | |
| `complete_visit` | ✔ | ✔ | | ✔ | |
| `delete_appointment` | ✔ | | | | |
| `correct_no_show` | ✔ | | | | |
| `correct_arrival` | ✔ | | | | |
| `create_pre_launch_follow_up` | ✔ | ✔ | | | |
| `update_appointment_notes` | ✔ | ✔ | △ 自己個案 | △ 自己相關 | |
| `read_consultants` | ✔ | ✔ | | | |
| `manage_consultants` | ✔ | | | | |
| `assign_consultant` | ✔ | ✔ | | | |
| `manage_announcement` | ✔ | | | | |
| `set_patient_flag` | ✔ | | | | |
| `resolve_identity_review` | ✔ | ✔ | | | |
| `manage_contacts` | ✔ | ✔ | | | |
| `read_calendar_delivery_failures` | ✔ | | | | |
| `decide_follow_up` | ✔ | ✔ | △ 自己個案 | ✔ | |
| `publish_schedule` | ✔ | | | | |
| `read_appointment` | ✔ | ✔ | △ 自己個案 | △ 自己相關 | △ 自己 |

`read_consultants`／`manage_consultants`／`assign_consultant` 管的是**看診完成前指派的諮詢師**
（`DEMO-FOLLOWUP-2026-12-15`、`CONSULTANT-AFTER-ARRIVAL-2026-12-26`）：諮詢師是名單上的一筆資料，不是登入帳號，也不是本表
「諮詢師」欄的 `consultant` 角色；與看診後指派的個案管理師（§3.2）分開。櫃檯可讀名單與
指派，新增、改名、停用只有管理者與維護者。

`set_patient_flag`（`DEMO-REQUESTS-2026-12-14`）是在病人紀錄上標記或解除標記，只有管理者與
維護者。看得到標記的是能讀診所清單的員工（含櫃檯），沒有另外的讀取權限；病人端的任何回應
都不含標記，標記也不影響能不能預約。

`resolve_identity_review`（`IDENTITY-REVIEW-EXITS-2026-12-23`）拿掉「待櫃台確認」：不是同一人，或舊資料已經
永久刪除。櫃檯、管理者與維護者，其他角色在碰到儲存之前就拒絕。看封存資料、確認是同一人
（`manage_business_retention`）仍只有管理者與維護者。

`correct_arrival`（`OWNER-ANSWERS-2026-12-17`）把「已到診」改回「預約成立」，只限預約當天（台北日期）：管理者與維護者，櫃檯與其他角色一律拒絕。

`create_pre_launch_follow_up`（`OWNER-ANSWERS-2026-12-17`）讓員工替系統上線前來過的客人補登基本資料並直接約回診：櫃檯、管理者與維護者；病患、未登入與其他角色一律拒絕，拒絕發生在碰到儲存之前。客人自己的預約不能帶這個欄位。

`manage_contacts`（`CONTACT-TASKS-2026-12-17`）管「要聯絡的客人」清單：讀清單、登記打電話的結果、轉交給別的諮詢師。
管理者、維護者與櫃檯可以；諮詢師角色、醫師、稽核員、病患與未登入一律拒絕，拒絕發生在碰到儲存之前。
清單只含代碼與時間，姓名電話是顯示時才從病人紀錄讀出，不存進聯絡狀態。

`read_calendar_delivery_failures`（`OWNER-ANSWERS-2026-12-17`）看「沒送到 Google 日曆的預約」清單，只讀、不重送。
管理者與維護者可以；櫃檯、諮詢師角色、醫師、稽核員、病患與未登入一律拒絕。清單不含錯誤內容。

依 WP-B5-1A（2026-09-27），日程格讀取沿用 `create_appointment` 的角色門檻，
不另設日程讀取權限。患者可讀診所的時段可用性，但建立及讀取自身預約仍依 §4 的資源範圍限制。
此處不改變 D-006 的角色權限或接線範圍。

刪除預約只給主管與系統管理者。「櫃檯憑授權碼刪除」已由
[決策登記](../product/phase-1-decision-register.md) `OWNER-ANSWERS-2026-12-17` 取代；
[`packages/domain/src/delegated-authorization`](../../packages/domain/src/delegated-authorization.ts)
與相關的委派刪除程式**不得接線**。

> **已知且接受的限制（E4-13，2026-11-25 記錄）：** 委派授權的失敗次數／lockout 目前只存在
> `InMemoryDelegatedAuthorizationAttemptStore`（`apps/api/src/platform/authorization/delegated-authorization-attempt-store.ts`，
> 以 `Map` 保存），且 `DelegatedAuthorizationService` 沒有被任何 route 或 `AppModule` 接線，
> 所以目前不存在「已部署的委派 lockout」可以失效，也不得把它描述成跨 instance／重啟仍有效的控制。
> `shortcut:` 單一 process 記憶體計數；未獲核准接線前維持現狀，若日後核准接線，必須先補
> 同 process 並行、跨 instance／重啟後 lockout 持續、失敗上限與 audit 的測試，並先在決策登錄記錄。
> 本次沒有接線，也沒有改動任何 auth／RBAC 程式碼。

### 3.2 個案管理

| 權限 | 管理者 | 櫃檯 | 諮詢師 | 醫師 | 病患 |
| --- | --- | --- | --- | --- | --- |
| `assign_case_manager` | ✔ | ✔ | | | |
| `reassign_case_manager` | ✔ | ✔ | | | |
| `read_case_workload` | ✔ | ✔ | △ 自己 | | |

### 3.3 金額與款項（**全部受 D-015 阻擋**）

| 權限 | 管理者 | 櫃檯 | 諮詢師 | 醫師 | 病患 |
| --- | --- | --- | --- | --- | --- |
| `read_payment` | ✔ | ✔ | △ 自己個案 | | △ 自己 |
| `record_payment` | ✔ | ✔ | | | |
| `read_settlement` | ✔ | | △ 自己 | | |
| `close_payroll_period` | ✔ | | | | |
| `record_payroll_adjustment` | ✔ | | | | |

**諮詢師不得看到其他諮詢師的金額**是負責人明確要求，落實位置見 §4.3。

### 3.4 臨床與手術（**全部受 D-014 阻擋**）

| 權限 | 管理者 | 櫃檯 | 諮詢師 | 醫師 | 病患 |
| --- | --- | --- | --- | --- | --- |
| `read_clinical_record` | | | | ✔ | △ 自己 |
| `write_clinical_record` | | | | ✔ | |
| `schedule_surgery` | ✔ | ✔ | | ✔ | |
| `assign_anesthesia` | ✔ | | | ✔ | |

管理者**刻意沒有**臨床紀錄讀寫權。營運最高權限不等於醫療紀錄權限；臨床資料的
accountable owner 依 D-014 必須是具醫事人員身分者。這一條與「管理者有全部功能」
的直覺相反，是刻意的。

### 3.5 系統與稽核

| 權限 | 管理者 | 櫃檯 | 諮詢師 | 醫師 | 病患 |
| --- | --- | --- | --- | --- | --- |
| `manage_staff_accounts` | ✔ | | | | |
| `manage_business_hours` | ✔ | | | | |
| `manage_integrations` | ✔ | | | | |
| `read_audit` | ✔ | | | | |

櫃檯**不可修改最高管理權限**（負責人要求）：`manage_staff_accounts` 不授予
`front_desk`，且伺服器端必須額外拒絕任何把自己或他人提升為 `manager` 的請求，
即使呼叫者本身是 `manager`（防止單點帳號被盜後自我複製）。

### 3.6 維護者（`system_admin`）與日曆

依[決策登記簿](../product/phase-1-decision-register.md) `MAINTAINER-ROLE-2026-12-15`：

- **登入**：沿用員工的 Google 登入，另有一份維護者帳號名單
  （`CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS`）。一個帳號只能列在一份名單，重複列名即
  拒絕登入；名單為空時沒有維護者。
- **營運權限**：`manager` 的全部權限，**除了**兩項只有 `manager` 能做的：
  `acknowledge_business_milestone`（確認正式上線與尾款），以及
  `delete_or_hold_patient_records`（永久刪除病患資料、設定或解除法律保全；
  `OWNER-CONFIRM-2026-12-23`）。其餘包含 `correct_no_show` 與商務交付的讀取、匯出、封存、復原、
  待永久刪除清單與終止。稽核紀錄任何角色都不能刪除。

| 日曆動作 | 管理者 | 櫃檯 | 維護者 |
| --- | --- | --- | --- |
| 同步狀態、待審清單、已核准時段 | ✔ | ✔ | ✔ |
| 審核（採用、保留、修正），含修正對話框讀取合成患者代碼清單 | ✔ | ✔ | ✔ |
| 日曆來源（清單、驗證、切換、回滾） | | | ✔ |
| 合成預約（建立、清單、改期、取消；只在合成資料環境） | | | ✔ |

---

## 4. 資源範圍（Resource Scope）

角色只回答「這個動作能不能做」，不回答「對這一筆能不能做」。後者是 scope，
現行 [`rbac.ts:120`](../../apps/api/src/platform/authorization/rbac.ts) 已有三種，
本提案新增兩種。

| Scope | 意義 | 現況 |
| --- | --- | --- |
| `any` | 診所層級資源（如班表） | 已實作 |
| `own_patient` | 呼叫者必須是該病患本人（BOLA 防護） | 已實作 |
| `assigned_patient` | 個管／諮詢師負責的病患 | 已實作 |
| `attending_physician` | 該預約的主治醫師 | **新增** |
| `own_settlement` | 呼叫者自己的結算資料 | **新增** |

### 4.1 不得信任前端

**前端傳入的 `role`、`patientId`、`consultantId`、`ownerId` 一律不採信。** 現行
`rbac.ts` 已正確地把 `actorRole` 設計成由注入的 resolver 解析，不在該檔猜測；
新增的兩種 scope 必須沿用同一模式：

- `attending_physician` 由**預約紀錄本身**的 `physicianId` 決定，不由請求參數決定。
- `own_settlement` 由 session 的 `verifiedStaffId` 決定。

`assign_consultant` 的請求會帶 `consultantId`，但那是**要指派的對象**，不是呼叫者的身分
或範圍：伺服器在同一筆交易內對名單查核，停用或不存在就拒絕；病人帶這個欄位一律 403。

### 4.2 拒絕不得洩漏存在性

現行實作有一個容易被改壞的性質，必須保留並在新增 scope 時遵守：**權限判斷只看
角色與範圍，永遠不看目標是否存在**，因此被拒絕的呼叫者無法用回應差異探測真實
病患或預約是否存在（NOT_FOUND enumeration oracle）。

### 4.3 欄位級過濾

「諮詢師不得看到其他諮詢師的金額」無法只用 scope 表達，因為同一筆預約可能同時
被兩位諮詢師以不同理由讀取。實施方式：

1. 查詢層先以 `assigned_patient` 縮小資料列；
2. **序列化層再依角色移除欄位**——`settlementAmount`、`consultantCommission`
   對非本人諮詢師直接不出現在回應中，而不是回傳 `null`。

回傳 `null` 與不回傳該鍵是不同的：前者洩漏「這筆有金額」。

---

## 5. 六個實施位置

負責人要求「不可只靠前端隱藏」。同一條規則必須在六處落實，**且每一處都要有測試**：

| # | 位置 | 現況 | 目標 |
| --- | --- | --- | --- |
| 1 | UI 顯示 | 瀏覽器 `permissions.js`，2 角色 | 收斂為 5 角色；只負責「不顯示」，不作為安全邊界 |
| 2 | Router guard | 工作臺 hash 路由，無 guard | 每個工作區宣告所需 permission；直連 URL 亦擋 |
| 3 | API／Cloud Functions | `evaluateAccess` 已由 `InternalTestBookingModule`（隔離測試組裝）與 business-delivery 服務呼叫；公開 production 的全域接線**未完成** | 接線於 C4 slice；`evaluateAccess` 為唯一入口 |
| 4 | Firestore Rules | 全域 `allow read, write: if false` | 維持預設拒絕；ADR-0003 不變更 |
| 5 | 查詢結果欄位過濾 | 無 | 依 §4.3 於序列化層實作 |
| 6 | 稽核紀錄 | audit v2 已實作 | 每次拒絕也要寫稽核，不只記錄成功 |

第 4 項值得強調：**Firestore Rules 維持全部拒絕是正確的**，因為 ADR-0001 規定
domain API 是唯一寫入路徑，沒有 client-to-Firestore 資料路徑。RBAC 落在 API 層，
Rules 層的責任是「確保沒有人繞過 API」，不是複製一份角色表。

---

## 6. 驗收條件

1. `packages/domain/src/roles.ts` 保持唯一 canonical `Role`；API 從 domain 匯入，browser
   使用雜湊驗證的 compiled vendor mirror。不得另建 role 字串來源。
2. 瀏覽器 `permissions.js` 的 legacy `admin/front_desk` 以 versioned state migration
   收斂；`admin→manager`，未知角色 fail-closed，不以 browser role 作 server authority。
   **2026-09-13：** schema v8 種子為 `manager`；schema 7 leftover `admin` 被
   `isUsableState` 丟棄後重建。工作臺不匯入 `roles.js`（gzip total 92 KiB）。
3. 每個角色都有一支 `tests/e2e/auth-rbac` 分組下的直連 URL 測試：以該角色登入後
   直接輸入其他角色的工作區網址，必須被擋下且不洩漏資料。
4. Firestore rules 測試維持預設拒絕全綠。
5. 稽核事件包含被拒絕的嘗試（actor、permission、scope、結果）。
6. 未核准決策所擋住的權限（§3.3、§3.4 全部），在 `unrouted-inventory.json` 的
   `capabilityGates` 有對應 blocker，且 `check:architecture` 通過。

---

## 7. 未解問題（需負責人回答）

| # | 問題 | 影響 |
| --- | --- | --- |
| Q1 | **`case_manager`（個管師）與「諮詢師」是同一個職務嗎？** 現行程式有 `case_manager`，負責人的需求寫「諮詢師」與「個管」兩個詞並列 | **已答（2026-10-10）：同一個職務**，收斂成一個角色，§3.2 不拆；記於[決定登記簿](../product/phase-1-decision-register.md)「2026-10-10～11 Sol 開工前問答的其餘業主決定」。**2026-12-15 改答：兩個職務**（`DEMO-FOLLOWUP-2026-12-15`）；程式仍是一個角色，個管功能開放前拆開 |
| Q2 | 醫師可否看到自己主治病患的**金額**？ | §3.3 醫師列目前全空，依「不可查看不相關款項」推論而來，未經確認 |
| Q3 | 管理者無臨床紀錄權（§3.4）是否可接受？ | 與「管理者：全部功能」的原始需求牴觸，但符合 D-014 的 accountable owner 原則 |
| Q4 | 櫃檯的「查看及處理全部款項」是否包含**結算**（員工抽成）？ | §3.3 目前給櫃檯 `read_payment` 但不給 `read_settlement` |

**這四題在回答前，對應的權限列不得實作。** 依 [文件生命週期規則](../document-lifecycle.md)
§4，未核准的推論不得被當成已核准。

---

## 8. 相關文件

- [ADR-0001 — domain API 是唯一寫入路徑](../adr/0001-domain-api-is-the-only-write-path.md)
- [ADR-0003 — Firestore 直接存取預設拒絕](../adr/0003-firestore-direct-client-access-is-deny-by-default.md)
- [Stage 2 身分與 Cloud change plan](stage-2-identity-and-cloud-change-plan-2026-07-28.md) — D-006 核准值的 plan-only 切片
- [決策登錄](../product/phase-1-decision-register.md) — D-006／D-007／D-014／D-015 現況
- [產品能力 Roadmap](../roadmap.md#產品能力-roadmapp0p7) — 本文件屬 P0 範圍
- [測試策略](test-strategy.md) — `auth-rbac` 分組與直連 URL 測試
