import type { AuthenticationContext } from '../../auth/authentication-context.js';
import type { AppointmentAuthorizationPolicy } from '../../appointments/appointment.policy.js';
import type { CalendarDeliveryAuthorizationPolicy } from '../../calendar/calendar-delivery.application-service.js';
import type { ContactAuthorizationPolicy } from '../../contacts/contact.application-service.js';
import type { AnnouncementAuthorizationPolicy } from '../../announcement/announcement.application-service.js';
import type { ConsultantAuthorizationPolicy } from '../../consultants/consultant.application-service.js';
import type { ScheduleAuthorizationPolicy } from '../../schedule/schedule.policy.js';
import {
  evaluateAccess,
  type CandidateRole,
  type ResourceScope
} from './rbac.js';
import { AuthorizationDeniedError } from '../errors/api-error.js';

/**
 * Resolves the opaque, server-verified `actorRole` to a candidate role. This is
 * the unimplemented Stage 2 C2 IdP adapter's job. D-006 approved the policy;
 * injecting the resolver still keeps this layer from trusting request values
 * or guessing how provider claims map to roles.
 */
export type RoleResolver = (context: AuthenticationContext) => CandidateRole;

/**
 * Wires the candidate RBAC evaluator into the existing (still unrouted)
 * appointment authorization port. A patient may only create or reschedule
 * their own booking; a staff role acts against the clinic-wide scope. The
 * account is treated as active because the session was validated upstream —
 * the real disabled-account signal is approved by D-006 but only arrives after
 * the C2/C3 identity and session implementation exists.
 */
/**
 * A patient without a server-verified identity is refused, never widened to the
 * clinic-wide scope. Falling through to `any` was fail-open: patients hold
 * `create_appointment`, so the missing identity — the very thing that binds a
 * booking to one person — became permission to book against anyone. The
 * application service happens to reject this first today, but a policy is only
 * worth having if it holds when reused on its own.
 */
function resolveScope(
  role: CandidateRole,
  verifiedPatientId: string | undefined
): ResourceScope {
  if (role !== 'patient') return { kind: 'any' };
  if (verifiedPatientId === undefined) throw new AuthorizationDeniedError();
  return { kind: 'own_patient', ownerPatientId: verifiedPatientId };
}

export function createRbacAppointmentPolicy(
  resolveRole: RoleResolver
): AppointmentAuthorizationPolicy {
  return {
    assertCanCreate(context: AuthenticationContext, command): Promise<void> {
      // The port returns a Promise, so a denial must reject it rather than throw
      // synchronously. A Promise executor turns the synchronous throw from
      // evaluateAccess into that rejection, preserving the original error type.
      return new Promise<void>((resolve) => {
        const role = resolveRole(context);
        const scope = resolveScope(role, context.verifiedPatientId);
        evaluateAccess(context, {
          role,
          accountActive: true,
          permission: 'create_appointment',
          scope
        });
        // Registering a patient from before the system is a counter act, not a
        // patient's: it needs its own permission on top of creating.
        if (command.preLaunchPatient === true)
          evaluateAccess(context, {
            role,
            accountActive: true,
            permission: 'create_pre_launch_follow_up',
            scope
          });
        resolve();
      });
    },
    assertCanReschedule(context, command): Promise<void> {
      return new Promise<void>((resolve) => {
        const role = resolveRole(context);
        // Patients are scoped to the appointment owner, never to "whoever
        // is calling". Falling back to verifiedPatientId when the owner is
        // unknown made a missing row look like the caller's own booking and
        // turned 403/404 into an existence oracle.
        const scope = resolveScope(role, command.appointmentPatientId);
        evaluateAccess(context, {
          role,
          accountActive: true,
          permission: 'reschedule_appointment',
          scope
        });
        resolve();
      });
    },
    assertCanCancel(context, command): Promise<void> {
      return new Promise<void>((resolve) => {
        const role = resolveRole(context);
        const scope = resolveScope(role, command.appointmentPatientId);
        evaluateAccess(context, {
          role,
          accountActive: true,
          permission: 'request_cancellation',
          scope
        });
        resolve();
      });
    },
    assertCanComplete(context, command): Promise<void> {
      return new Promise<void>((resolve) => {
        const role = resolveRole(context);
        const scope = resolveScope(role, command.appointmentPatientId);
        evaluateAccess(context, {
          role,
          accountActive: true,
          permission: 'complete_visit',
          scope
        });
        resolve();
      });
    },
    assertCanDecideFollowUp(context, command): Promise<void> {
      return new Promise<void>((resolve) => {
        const role = resolveRole(context);
        const scope = resolveScope(role, command.appointmentPatientId);
        evaluateAccess(context, {
          role,
          accountActive: true,
          permission: 'decide_follow_up',
          scope
        });
        resolve();
      });
    },
    assertCanUpdateNotes(context): Promise<void> {
      return new Promise<void>((resolve) => {
        evaluateAccess(context, {
          role: resolveRole(context),
          accountActive: true,
          permission: 'update_appointment_notes',
          scope: { kind: 'any' }
        });
        resolve();
      });
    },
    assertCanSetPatientFlag(context): Promise<void> {
      return new Promise<void>((resolve) => {
        evaluateAccess(context, {
          role: resolveRole(context),
          accountActive: true,
          permission: 'set_patient_flag',
          scope: { kind: 'any' }
        });
        resolve();
      });
    },
    assertCanResolveIdentityReview(context): Promise<void> {
      return new Promise<void>((resolve) => {
        evaluateAccess(context, {
          role: resolveRole(context),
          accountActive: true,
          permission: 'resolve_identity_review',
          scope: { kind: 'any' }
        });
        resolve();
      });
    },
    assertCanAssignConsultant(context): Promise<void> {
      return new Promise<void>((resolve) => {
        evaluateAccess(context, {
          role: resolveRole(context),
          accountActive: true,
          permission: 'assign_consultant',
          scope: { kind: 'any' }
        });
        resolve();
      });
    },
    assertCanQuery(context, command): Promise<void> {
      return new Promise<void>((resolve) => {
        const role = resolveRole(context);
        const scope = resolveScope(role, command.appointmentPatientId);
        evaluateAccess(context, {
          role,
          accountActive: true,
          permission: 'read_appointment',
          scope
        });
        resolve();
      });
    },
    mayReadContactResults(context): Promise<boolean> {
      // The same permission as the "call the patient" list itself.
      return createContactAuthorizationPolicy(resolveRole)
        .assertCanManage(context)
        .then(
          () => true,
          (error: unknown) => {
            if (error instanceof AuthorizationDeniedError) return false;
            throw error;
          }
        );
    },
    assertCanDelete(context): Promise<void> {
      return new Promise<void>((resolve) => {
        const role = resolveRole(context);
        evaluateAccess(context, {
          role,
          accountActive: true,
          permission: 'delete_appointment',
          scope: { kind: 'any' }
        });
        resolve();
      });
    },
    assertCanCorrectNoShow(context): Promise<void> {
      return new Promise<void>((resolve) => {
        evaluateAccess(context, {
          role: resolveRole(context),
          accountActive: true,
          permission: 'correct_no_show',
          scope: { kind: 'any' }
        });
        resolve();
      });
    },
    assertCanCorrectArrival(context): Promise<void> {
      return new Promise<void>((resolve) => {
        evaluateAccess(context, {
          role: resolveRole(context),
          accountActive: true,
          permission: 'correct_arrival',
          scope: { kind: 'any' }
        });
        resolve();
      });
    }
  };
}

export function createConsultantAuthorizationPolicy(
  resolveRole: RoleResolver
): ConsultantAuthorizationPolicy {
  return {
    assertCanRead(context): Promise<void> {
      return new Promise<void>((resolve) => {
        evaluateAccess(context, {
          role: resolveRole(context),
          accountActive: true,
          permission: 'read_consultants',
          scope: { kind: 'any' }
        });
        resolve();
      });
    },
    assertCanManage(context): Promise<void> {
      return new Promise<void>((resolve) => {
        evaluateAccess(context, {
          role: resolveRole(context),
          accountActive: true,
          permission: 'manage_consultants',
          scope: { kind: 'any' }
        });
        resolve();
      });
    }
  };
}

export function createAnnouncementAuthorizationPolicy(
  resolveRole: RoleResolver
): AnnouncementAuthorizationPolicy {
  return {
    assertCanManage(context): Promise<void> {
      return new Promise<void>((resolve) => {
        evaluateAccess(context, {
          role: resolveRole(context),
          accountActive: true,
          permission: 'manage_announcement',
          scope: { kind: 'any' }
        });
        resolve();
      });
    }
  };
}

export function createContactAuthorizationPolicy(
  resolveRole: RoleResolver
): ContactAuthorizationPolicy {
  return {
    assertCanManage(context): Promise<void> {
      return new Promise<void>((resolve) => {
        evaluateAccess(context, {
          role: resolveRole(context),
          accountActive: true,
          permission: 'manage_contacts',
          scope: { kind: 'any' }
        });
        resolve();
      });
    }
  };
}

export function createScheduleAuthorizationPolicy(
  resolveRole: RoleResolver
): ScheduleAuthorizationPolicy {
  return {
    assertCanPublish(context): Promise<void> {
      return new Promise<void>((resolve) => {
        evaluateAccess(context, {
          role: resolveRole(context),
          accountActive: true,
          permission: 'publish_schedule',
          scope: { kind: 'any' }
        });
        resolve();
      });
    },
    assertCanReadGrid(context): Promise<void> {
      return new Promise<void>((resolve) => {
        evaluateAccess(context, {
          role: resolveRole(context),
          accountActive: true,
          // WP-B5-1A: schedule-grid reads use the existing create gate.
          permission: 'create_appointment',
          scope: { kind: 'any' }
        });
        resolve();
      });
    }
  };
}

export function createCalendarDeliveryAuthorizationPolicy(
  resolveRole: RoleResolver
): CalendarDeliveryAuthorizationPolicy {
  return {
    assertCanRead(context): Promise<void> {
      return new Promise<void>((resolve) => {
        evaluateAccess(context, {
          role: resolveRole(context),
          accountActive: true,
          permission: 'read_calendar_delivery_failures',
          scope: { kind: 'any' }
        });
        resolve();
      });
    }
  };
}
