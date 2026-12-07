# Taiwan Privacy Legal Baseline — Phase 1

**Research status:** Project design baseline, re-checked on 2026-07-28. It is
not legal advice or a substitute for the clinic's legal review. It covers the
local-only appointment platform design, not an electronic medical-record
system.

## Effective-law check before launch

The National Laws and Regulations Database shows that the 2025 amendment to
the Personal Data Protection Act (PDPA) has **not** yet been assigned an
effective date. That amendment includes new Article 20-1 and the deletion of
Article 27. Until the amendment takes effect, this project uses the still
effective Article 27 security obligation as its legal baseline. Re-check the
official status immediately before a public launch or any change to processing.

- [PDPA status and pending amendments](https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=I0050021)
- [Currently effective PDPA text (historical version)](https://law.moj.gov.tw/LawClass/LawOldVer.aspx?pcode=I0050021)

## Scope and data-minimisation decision

Names, mobile numbers and other contact details are personal data. Medical
records, medical information and health examinations are special-category data
under PDPA Article 6. PDPA Article 5 also requires collection, processing and
use to stay necessary and reasonably related to a specific purpose.

The current browser-local synthetic preview is a narrow test exception, not a
production data decision. Under the owner's recorded synthetic authority it
accepts name, phone, birth month/day with optional year, national ID/new
resident ID or passport, NHI-card intent, selected service/time, approved
request/source tags, an optional referrer name in specific paths and a short
note. It does not transmit those values to the clinic, and real data remains
prohibited. This field list must not be copied into a backend or treated as a
lawful-basis decision.

The production field inventory remains pending D-001 through D-003 and D-011.
D-006 now supplies the staff identity/session/audit baseline, but does not
approve a patient field by itself. Each field still needs a recorded purpose,
necessity, legal basis, notice,
access scope and retention rule. Request tags or free text may imply health or
medical information, a national ID is a high-risk identifier, and a referrer
name is third-party personal data; each needs separate review. Do not add
symptoms, diagnosis, medical history, photographs or payment-card data without
a separate approved scope. An appointment itself can still be sensitive in
practice, so apply the same least-privilege and audit controls throughout.

If a future scope needs medical information, diagnosis, treatment notes or
documents, stop and obtain a separate legal/medical-record review. A privacy
notice alone does not make collection of Article 6 data permissible.

## Notice required before patient data is collected

For a non-public organisation collecting directly from the patient, PDPA
Article 8 requires a clear notice containing all of the following:

1. The non-public organisation's name.
2. The collection purpose.
3. Personal-data categories.
4. Retention period, territory, recipients and use method.
5. The patient's Article 3 rights and how to exercise them.
6. The consequence of declining optional or required fields.

The published policy must identify the actual legal data controller, not merely
the product name or a responsible physician inferred from a public webpage.
Decision D-001 remains the required approval for that name, the privacy contact
channel and the rights-request process. A general reception number may be used
only after the clinic formally designates it and trains staff on the workflow.

## Lawful collection and use design

For ordinary booking data, the legal owner must record the chosen Article 19
basis. The proposed operating model is a documented appointment-service
relationship together with a clear Article 8 notice; if consent is selected as
the basis, retain evidence that the notice was given and that consent was
obtained. Use data only within the stated appointment purpose (Article 20).

Marketing is out of scope. Do not reuse booking details for marketing or add a
pre-ticked marketing checkbox. If the clinic later uses personal data for
marketing, Article 20 requires an immediate stop when the person refuses and a
refusal method at first marketing contact.

## Patient-rights and incident operations

Implement a verified intake channel for access/copy, correction, stop-use and
deletion requests. Track identity verification, decision, reason, response and
fulfilment in an auditable case record. Under current PDPA Article 13, an
access/copy request is decided within 15 days (one further 15-day extension
with written reason), while correction/stop-use/deletion requests are decided
within 30 days (one further 30-day extension with written reason).

Maintain an incident runbook. The current PDPA requires suitable notification
to affected people after a theft, leak, alteration, destruction, loss or other
infringement is identified; the implementation rules specify that the notice
states the incident and response measures. The future statutory notification
and regulator-reporting regime must be re-checked when the 2025 amendment's
effective date is announced.

## Supplier, cloud and NAS controls

Firebase, Google Calendar, a future hosting provider and a future NAS operator
must be documented as vendors before they receive personal data. Under PDPA
Enforcement Rules Article 8, the clinic must supervise an entrusted processor:
define data scope, purpose, period, security measures, sub-processors,
breach-notification/remedy duties, return/deletion at termination, and periodic
verification records. Assess international transfer before selecting cloud
regions or enabling integrations; PDPA Article 21 allows restrictions in some
cross-border circumstances.

The design rule remains: Google Calendar is a non-PII operational projection,
not the source of truth. Its event title, description, attendees and reminders
must not contain patient names, phone numbers, medical information or booking
notes.

## Security controls required by the project baseline

Current PDPA Article 27 requires suitable measures to prevent theft,
alteration, destruction, loss or leakage. The Enforcement Rules describe a
proportionate technical and organisational programme: named accountability,
data inventory, risk management, incident response, internal procedures,
personnel and equipment controls, training, audit logs and continual
improvement. The project must therefore retain RBAC, MFA for staff, server-side
access only, encryption in transit, audit events, access-log review, backups,
restore testing, vendor reviews and a tested incident runbook before production.

The owner approved the D-006 minimum on 2026-07-28: Google federated plus
clinic-managed local staff accounts, MFA for every staff member, TOTP for local
accounts, 30-minute idle and 8-hour absolute session limits (since 2026-10-03: absolute 12 h, no idle timeout, per `STAFF-SESSION-12H-2026-10-03`, itself superseded on 2026-11-09 by an absolute 7-day session, no idle timeout, per the decision register entry "員工 session 時效"; 10-minute reauth for sensitive operations unchanged; original text kept as history), and account disable
that rejects the next protected request. Authorization codes for delegated
appointment deletion are hashed, individually revocable and attempt-limited.
Audit is permanent and append-only; no application role may alter or delete it.
Firebase tokens are not accepted solely by signature after disable/revocation;
the API must check active/revoked state for every protected request. These are
approved targets, not evidence that the current synthetic browser implements
them. See the
[Stage 2 identity/cloud change plan](../architecture/stage-2-identity-and-cloud-change-plan-2026-07-28.md).

The Medical Care Act separately protects information learned or held about a
patient's condition or health. Limit access to case managers and other staff by
role and purpose, and never expose patient data through Calendar, social
channels, browser logs or analytics. If the product becomes an electronic
medical-record system, the stricter electronic-medical-record requirements
(including access control, encryption, backup and recorded management
mechanisms) become a separate release gate.

The 2026-07-28 surgery/clinical timeline expansion is therefore plan-only under
D-014. Payment/refund and staff-settlement amounts are separately gated by
D-015. Neither scope may inherit the booking-data approval automatically; see
the
[Expansion S plan](../product/2026-07-28-surgery-follow-up-expansion-plan.md).

## Enforcement Rules Article 12 — clause-by-clause control map

Source: [個人資料保護法施行細則第 12 條](https://law.moj.gov.tw/LawClass/LawSingle.aspx?pcode=I0050022&flno=12)
(全國法規資料庫，2026-12-07 查閱；資料庫整編截止民國 115 年 11 月 27 日)。
第 2 項所列 11 款是「得包括」的技術上及組織上措施，並須與保護目的成比例，
不是強制逐款全做。下表以自己的話摘要各款，並對照本 repo 現有的措施。
狀態：**已有**＝repo 內有可查的文件或程式；**部分**＝只有一部分；**未有**＝repo 內沒有。
「已有」只代表設計或程式存在，不代表 production 已部署或已演練（現況另見
[decision register](../product/phase-1-decision-register.md) 與 [state/current.md](../state/current.md)）。
本表是工程對照，不是法律意見；是否足夠待法律確認。

| 款 | 款旨（摘要） | repo 內對應措施 | 狀態與原因 |
| --- | --- | --- | --- |
| 1 | 指派管理人員並配置資源 | [AGENTS.md](../../AGENTS.md) Safety Floor 與 [GOVERNANCE.md](../../GOVERNANCE.md)（工程責任）；[CODEOWNERS](../../.github/CODEOWNERS)；告警收件人與負責人角色見 register `C-11` | 部分：工程側有責任歸屬；診所側的個資保護管理人員與資源尚無書面指派 |
| 2 | 界定個資範圍 | [資料分級與欄位清冊](data-classification-and-field-inventory-2026-07-29.md)（第 2、3 節 collection 清單、第 5 節欄位用途表）；[ADR-0007](../adr/0007-minimized-booking-intake-and-identity-resolution.md) 最小化蒐集；`packages/contracts/src/appointments.ts` `PatientIntakeSchema`（`.strict()`） | 部分：清冊與最小化已有；第 5 節逐欄核准尚為 `pending` |
| 3 | 個資風險評估與管理機制 | [隱私工程審查草稿](../legal/privacy-engineering-review-draft-2026-10-29.md)；[技術安全決策草稿](technical-security-decision-draft-2026-08-23.md)；[威脅模型](threat-model.md) | 部分：均為草稿或概要，尚無定期風險評估流程與紀錄 |
| 4 | 事故預防、通報、應變 | [事故應變 runbook](../runbooks/incident-response.md)；[日曆同步失敗](../runbooks/calendar-sync-failure.md)；[Stage E 營運](../runbooks/stage-e-operational.md)；[stage-e-monitoring](../architecture/stage-e-monitoring.md)；[SECURITY.md](../../SECURITY.md) | 部分：runbook 已有；真人召集、聯絡、production 告警尚未演練（runbook 自述） |
| 5 | 蒐集、處理、利用的內部管理程序 | [隱私政策草稿](../legal/privacy-policy-draft.md)；[核准包](../legal/phase-1-privacy-approval-packet.md)；[管理者操作手冊](../runbooks/manager-operations-manual.md)（匯出、封存、刪除）；[ADR-0009](../adr/0009-business-delivery-export.md)、[ADR-0010](../adr/0010-business-delivery-retention.md)、[ADR-0011](../adr/0011-business-delivery-termination.md) | 部分：程序與程式存在；政策草稿與核准包尚未生效／核准 |
| 6 | 資料安全管理與人員管理 | [RBAC 矩陣](../architecture/rbac-matrix.md)；`packages/domain/src/roles.ts`；[ADR-0001](../adr/0001-domain-api-is-the-only-write-path.md)、[ADR-0003](../adr/0003-firestore-direct-client-access-is-deny-by-default.md)；員工 MFA 與 7 天 session（register「員工 session 時效」，`packages/domain/src/staff-session.ts`）；停權後下一個請求即拒絕 | 部分：資料安全（存取控制、MFA、server-side only）已有；人員保密約定只有「建議簽署」（隱私政策草稿），尚未簽 |
| 7 | 認知宣導與教育訓練 | 無 | 未有：repo 內沒有員工個資教育訓練的計畫或紀錄；需診所側補 |
| 8 | 設備安全管理 | [備份與還原 runbook](../runbooks/backup-and-restore.md)；[基礎設施與營運計畫](../architecture/infrastructure-and-operations-plan-2026-07-24.md)；`infra/terraform/`（雲端資源）；櫃台電腦離座鎖定見 register「員工 session 時效」 | 部分：雲端側有設計與 Terraform；診所端點設備（櫃台電腦、行動裝置）沒有書面管理規範 |
| 9 | 資料安全稽核機制 | `packages/contracts/src/audit.ts`（Audit v2、append-only）；[document-lifecycle.md](../document-lifecycle.md)；CI 必要檢查 `Verification evidence`（[test-strategy](../architecture/test-strategy.md)） | 部分：事件稽核與程式碼閘門已有；對個資處理的定期內部／外部稽核流程未有 |
| 10 | 使用紀錄、軌跡資料及證據保存 | `audit_events`（見欄位清冊第 3 節）；稽核／安全紀錄保存 3 年（register）；事故證據保留見[事故應變 runbook](../runbooks/incident-response.md) | 已有（設計層）：保存期已決；production 上實際保存與查閱流程尚未驗證 |
| 11 | 整體持續改善 | [decision register](../product/phase-1-decision-register.md)；[docs/reviews/](../reviews/) 的審查與交接紀錄；[state/conflicts.md](../state/conflicts.md) | 部分：有審查與修補紀錄；沒有針對個資安全維護計畫的定期檢討機制 |

## Official sources used

- [Personal Data Protection Act — effective version](https://law.moj.gov.tw/LawClass/LawOldVer.aspx?pcode=I0050021): Articles 2, 3, 5–8, 10–13, 19–21 and 27.
- [PDPA Enforcement Rules](https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=I0050022): Articles 8, 12, 16 and 22.
- [Medical Care Act](https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=L0020021): Articles 70 and 72.
- [Electronic Medical Record Production and Management Regulations](https://gazette.nat.gov.tw/egFront/eguploadpubWrapper?file=%2FEG_FileManager%2Feguploadpub%2Feg028133%2Fch08%2Ftype1%2Fgov70%2Fnum38%2FEg.htm&metaid=133728): relevant only if the scope becomes electronic medical records.

## Required decisions before collecting any real data

1. Approve D-001 through D-003, including the exact controller name, privacy
   contact, retention schedule, deletion exceptions, policy version and
   publication record.
2. D-010 target architecture/SLO is approved, but any real-data cloud/backend,
   Calendar or NAS connection still requires D-009 where applicable, a reviewed
   cloud change and deployment authority, plus approved processor terms,
   locations, access scope, logs, backup/restore and incident contacts. The
   already-authorised static, synthetic-only Hosting preview is the documented
   exception; it is not authority to create a backend or send data to the
   clinic.
3. Have the clinic's legal/privacy owner confirm this baseline against the law
   in force on the actual launch date.
4. Before Expansion S stores surgery, anesthesia, clinical follow-up or money,
   approve D-014/D-015 and update the field inventory, retention, correction,
   export, accounting and role-scope evidence.
