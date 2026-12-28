import type { Role } from '@beauessence/domain';

import type { AuthenticationContext } from '../../auth/authentication-context.js';
import {
  AuthenticationRequiredError,
  AuthorizationDeniedError,
  CrossPatientDeniedError,
  DisabledAccountError
} from '../errors/api-error.js';

/**
 * Role-based access control, as a reviewable candidate.
 *
 * D-006 approved the administrator/front-desk/physician baseline, completion
 * authority, deny-default and delegated deletion controls. This older
 * candidate table is not that approval's Stage 2 C4 implementation evidence:
 * its role names and extra case/payroll actions still need to be reconciled
 * with D-006 and the pending D-007/D-008 decisions. What this file fixes is the
 * *shape* of the check the target architecture requires:
 *
 *   allow = authenticated && account active && role permits action
 *         && resource scope permits target
 *
 * Two properties matter and are tested. First, the opaque `actorRole` on the
 * authentication context is never guessed here — the future Stage 2 C2 IdP
 * adapter resolves it to a reviewed role, and the resolver is the injected seam.
 * Second, access is decided from role and scope alone, never from whether the
 * target exists, so a denied caller cannot use the result to probe for real
 * patients or appointments (the NOT_FOUND enumeration oracle).
 *
 * `apps/api/unrouted-inventory.json` maps every Permission below to a
 * capability-level gate. That gate is independent from this file's route
 * reachability, so importing the evaluator for one approved action cannot
 * silently discard D-004/D-005/D-007/D-008/D-014/D-015 blockers on another.
 */

/**
 * 2026-08-06 角色收斂（P0）：角色集合改由 `@beauessence/domain` 的 `Role` 定義，
 * 這裡不再自己列一份。先前 repository 裡有三套互不相容的角色定義，而瀏覽器與
 * 伺服器各持其一——那正是「金額只給該看的人」這類規則無法落實的根因。
 *
 * 兩處實質變動：`case_manager` 依 rbac-matrix.md §7 Q1 的假設收斂為
 * `consultant`（假設集中在 domain 的 `ASSUME_CASE_MANAGER_IS_CONSULTANT`），
 * 以及補上 D-006 已核准但從未實作的 `physician`。
 */
export type CandidateRole = Role;

export type Permission =
  | 'create_appointment'
  | 'read_appointment'
  | 'request_cancellation'
  | 'confirm_cancellation'
  | 'complete_visit'
  | 'reschedule_appointment'
  | 'delete_appointment'
  // C-03: the manager restores a no-show. MAINTAINER-ROLE-2026-12-15 adds
  // system_admin.
  | 'correct_no_show'
  // OWNER-ANSWERS-2026-12-17: take a wrongly marked arrival back to confirmed on
  // the appointment's own day. Manager and system_admin only, like no-show.
  | 'correct_arrival'
  // OWNER-ANSWERS-2026-12-17: register a patient who came before the system
  // existed and book their follow-up. Counter, manager and maintainer only.
  | 'create_pre_launch_follow_up'
  | 'update_appointment_notes'
  // DEMO-FOLLOWUP-2026-12-15: the consultant of a booking. Not
  // `assign_case_manager`, and not the `consultant` role.
  | 'read_consultants'
  | 'manage_consultants'
  | 'assign_consultant'
  // OWNER-ANSWERS-2026-12-17: the one announcement on the customer booking page.
  | 'manage_announcement'
  // DEMO-REQUESTS-2026-12-14: mark a person, or clear the mark. Seeing the mark
  // needs only the staff clinic list.
  | 'set_patient_flag'
  // IDENTITY-REVIEW-EXITS-2026-12-23: take the "counter must confirm" flag off
  // when it is another person, or the old record is gone. Joining the two
  // records stays with `manage_business_retention`.
  | 'resolve_identity_review'
  // CONTACT-TASKS-2026-12-17: read the customers-to-call list and record a call
  // result or hand it to another consultant. Not for the consultant role
  | 'manage_contacts'
  // OWNER-ANSWERS-2026-12-17: appointments that never reached Google Calendar.
  // Manager and maintainer only, not the front desk or the consultant.
  | 'read_calendar_delivery_failures'
  | 'decide_follow_up'
  | 'publish_schedule'
  | 'assign_case_manager'
  | 'close_payroll_period'
  | 'record_payroll_adjustment'
  | 'read_audit'
  // CP-03 (BD-POLICY-2026-09-29): the clinic owner reads usage/milestones.
  // MAINTAINER-ROLE-2026-12-15 lets system_admin read them too.
  | 'read_business_delivery'
  // Confirming launch and final payment stays manager-only. system_admin may
  // not (MAINTAINER-ROLE-2026-12-15).
  | 'acknowledge_business_milestone'
  // CP-04 (BD-POLICY-2026-09-29 §1): manager and, since
  // MAINTAINER-ROLE-2026-12-15, system_admin export.
  | 'export_business_data'
  // CP-05 (BD-POLICY-2026-09-29 §2): manager and system_admin patient
  // retention (MAINTAINER-ROLE-2026-12-15).
  | 'manage_business_retention'
  // Permanent deletion and setting or clearing a legal hold are the manager's
  // alone (OWNER-CONFIRM-2026-12-23). system_admin may not.
  | 'delete_or_hold_patient_records'
  // CP-07 (BD-POLICY-2026-09-29 §6): manager and system_admin termination
  // evidence (MAINTAINER-ROLE-2026-12-15).
  | 'manage_business_termination';

/**
 * Candidate permission matrix. Deliberately least-privilege: the front desk
 * runs the daily counter but cannot delete records or touch payroll; deletion
 * and payroll sit with the manager/admin; the auditor is read-only. D-006 no
 * longer blocks policy selection, but this table predates the approved baseline
 * and must not be treated as C4 evidence. Case and payroll rows remain subject
 * to D-007 and D-008.
 */
export const CANDIDATE_ROLE_PERMISSIONS: Record<
  CandidateRole,
  readonly Permission[]
> = {
  patient: [
    'create_appointment',
    'read_appointment',
    'request_cancellation',
    'reschedule_appointment'
  ],
  front_desk: [
    'create_appointment',
    'read_appointment',
    'request_cancellation',
    'confirm_cancellation',
    'complete_visit',
    'reschedule_appointment',
    'create_pre_launch_follow_up',
    'update_appointment_notes',
    'read_consultants',
    'assign_consultant',
    'resolve_identity_review',
    'manage_contacts',
    'decide_follow_up'
  ],
  // 諮詢師帳號這一期不開放（current-rules.md「目前開放的角色」）：和 physician 一樣先保持
  // 空集合，帳號開放時再照核准的內容給。
  consultant: [],
  // D-006 已核准 physician 的存在，但它能做什麼分屬 D-014（臨床紀錄）與
  // D-015（金額）——兩者都尚未核准。角色先就位、權限保持空集合，是為了讓
  // 「這個角色存在但還沒有被授權」與「這個角色不存在」在程式裡分得出來；
  // 給它任何一項權限都等於替業主決定醫療紀錄的可及範圍。
  physician: [],
  manager: [
    'create_appointment',
    'read_appointment',
    'request_cancellation',
    'confirm_cancellation',
    'complete_visit',
    'reschedule_appointment',
    'delete_appointment',
    'correct_no_show',
    'correct_arrival',
    'create_pre_launch_follow_up',
    'update_appointment_notes',
    'read_consultants',
    'manage_consultants',
    'manage_announcement',
    'assign_consultant',
    'set_patient_flag',
    'resolve_identity_review',
    'manage_contacts',
    'read_calendar_delivery_failures',
    'decide_follow_up',
    'publish_schedule',
    'assign_case_manager',
    'close_payroll_period',
    'record_payroll_adjustment',
    'read_audit',
    'read_business_delivery',
    'acknowledge_business_milestone',
    'export_business_data',
    'manage_business_retention',
    'delete_or_hold_patient_records',
    'manage_business_termination'
  ],
  system_admin: [
    'create_appointment',
    'read_appointment',
    'request_cancellation',
    'confirm_cancellation',
    'complete_visit',
    'reschedule_appointment',
    'delete_appointment',
    'correct_no_show',
    'correct_arrival',
    'create_pre_launch_follow_up',
    'update_appointment_notes',
    'read_consultants',
    'manage_consultants',
    'manage_announcement',
    'assign_consultant',
    'set_patient_flag',
    'resolve_identity_review',
    'manage_contacts',
    'read_calendar_delivery_failures',
    'decide_follow_up',
    'publish_schedule',
    'assign_case_manager',
    'close_payroll_period',
    'record_payroll_adjustment',
    'read_audit',
    // MAINTAINER-ROLE-2026-12-15: everything the manager has except
    // `acknowledge_business_milestone` (launch and final payment) and
    // `delete_or_hold_patient_records` (OWNER-CONFIRM-2026-12-23).
    'read_business_delivery',
    'export_business_data',
    'manage_business_retention',
    'manage_business_termination'
  ],
  auditor: ['read_audit'],
  service_account: []
};

/**
 * Which target a permission is being exercised against.
 * - `any`: a clinic-wide resource such as the schedule.
 * - `own_patient`: the caller must be that patient (BOLA protection).
 * - `assigned_patient`: a case-manager-scoped patient.
 */
export type ResourceScope =
  | { readonly kind: 'any' }
  | { readonly kind: 'own_patient'; readonly ownerPatientId: string }
  | { readonly kind: 'assigned_patient'; readonly patientId: string };

export interface AccessRequest {
  readonly role: CandidateRole;
  readonly accountActive: boolean;
  readonly permission: Permission;
  readonly scope: ResourceScope;
}

export interface AccessOptions {
  /** Case-manager scoping predicate; supplied by the caller, not guessed here. */
  readonly isAssignedManager?: (patientId: string) => boolean;
}

function roleHasBroadScope(role: CandidateRole): boolean {
  return role === 'manager' || role === 'system_admin';
}

/**
 * Throws unless the caller is authenticated, active, permitted for the action
 * and in scope for the target. It never inspects resource existence, so a
 * denial reveals nothing about whether the target is real.
 */
export function evaluateAccess(
  context: AuthenticationContext,
  request: AccessRequest,
  options: AccessOptions = {}
): void {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(context.actorId)) {
    throw new AuthenticationRequiredError();
  }
  // A disabled account is a session that is no longer valid, not merely an
  // under-privileged one — fail it as authentication, before any role check.
  if (!request.accountActive) {
    throw new DisabledAccountError();
  }

  const permitted = CANDIDATE_ROLE_PERMISSIONS[request.role];
  if (!permitted.includes(request.permission)) {
    throw new AuthorizationDeniedError();
  }

  switch (request.scope.kind) {
    case 'any':
      return;
    case 'own_patient':
      if (
        context.verifiedPatientId === undefined ||
        context.verifiedPatientId !== request.scope.ownerPatientId
      ) {
        throw new CrossPatientDeniedError();
      }
      return;
    case 'assigned_patient': {
      if (roleHasBroadScope(request.role)) return;
      const isAssigned = options.isAssignedManager;
      if (isAssigned === undefined || !isAssigned(request.scope.patientId)) {
        throw new AuthorizationDeniedError();
      }
      return;
    }
  }
}
