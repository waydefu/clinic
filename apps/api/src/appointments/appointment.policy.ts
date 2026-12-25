import type { CreateAppointmentRequest } from '@beauessence/contracts';

import type { AuthenticationContext } from '../auth/authentication-context.js';

/**
 * D-006 has approved the baseline staff roles, completion/deletion authority
 * and deny-default controls. Authorization stays behind a port because the
 * Stage 2 C2～C4 identity, session and server-side enforcement slices are not
 * implemented yet.
 */
export interface AppointmentAuthorizationPolicy {
  assertCanCreate(
    context: AuthenticationContext,
    command: CreateAppointmentRequest
  ): Promise<void>;
  assertCanReschedule(
    context: AuthenticationContext,
    command: { readonly appointmentPatientId?: string }
  ): Promise<void>;
  assertCanCancel(
    context: AuthenticationContext,
    command: { readonly appointmentPatientId?: string }
  ): Promise<void>;
  assertCanComplete(
    context: AuthenticationContext,
    command: { readonly appointmentPatientId?: string }
  ): Promise<void>;
  assertCanDecideFollowUp(
    context: AuthenticationContext,
    command: { readonly appointmentPatientId?: string }
  ): Promise<void>;
  assertCanUpdateNotes(context: AuthenticationContext): Promise<void>;
  assertCanAssignConsultant(context: AuthenticationContext): Promise<void>;
  assertCanSetPatientFlag(context: AuthenticationContext): Promise<void>;
  assertCanResolveIdentityReview(context: AuthenticationContext): Promise<void>;
  assertCanQuery(
    context: AuthenticationContext,
    command: { readonly appointmentPatientId?: string }
  ): Promise<void>;
  assertCanDelete(context: AuthenticationContext): Promise<void>;
  assertCanCorrectNoShow(context: AuthenticationContext): Promise<void>;
  assertCanCorrectArrival(context: AuthenticationContext): Promise<void>;
}
