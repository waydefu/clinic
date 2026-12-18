import { Module, type DynamicModule } from '@nestjs/common';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import {
  isRole,
  UNPUBLISHED_SCHEDULE,
  type PublishedScheduleSnapshot,
  type SchedulePublicationRequest,
  type SlotSnapshot
} from '@beauessence/domain';

import {
  APPOINTMENT_APPLICATION,
  APPOINTMENT_AUTHENTICATOR,
  APPOINTMENT_AUTHORIZATION,
  AppointmentController
} from '../appointments/appointment.controller.js';
import { AppointmentApplicationService } from '../appointments/appointment.application-service.js';
import type { AppointmentAuthorizationPolicy } from '../appointments/appointment.policy.js';
import { createSensitiveOperationGate } from '../auth/step-up/sensitive-operation-gate.js';
import type { AuthenticationContext } from '../auth/authentication-context.js';
import {
  CalendarPilotModule,
  defaultFirebaseApp,
  vitestWithoutFirestoreEmulator
} from '../calendar/calendar-pilot.module.js';
import { CALENDAR_PILOT_SESSIONS } from '../calendar/calendar-pilot.tokens.js';
import {
  CalendarDeliveryApplicationService,
  type CalendarDeliveryAuthorizationPolicy
} from '../calendar/calendar-delivery.application-service.js';
import {
  CALENDAR_DELIVERY_APPLICATION,
  CalendarDeliveryController
} from '../calendar/calendar-delivery.controller.js';
import { FirestoreCalendarDeliveryRepository } from '../firestore/calendar-delivery.repository.js';
import { CalendarTakeoverNoticeApplicationService } from '../calendar/calendar-takeover-notice.application-service.js';
import {
  CALENDAR_TAKEOVER_NOTICE_APPLICATION,
  CalendarTakeoverNoticeController
} from '../calendar/calendar-takeover-notice.controller.js';
import { FirestoreCalendarTakeoverNoticeRepository } from '../firestore/calendar-takeover-notice.repository.js';
import {
  ContactApplicationService,
  type ContactAuthorizationPolicy
} from '../contacts/contact.application-service.js';
import {
  CONTACT_APPLICATION,
  ContactController
} from '../contacts/contact.controller.js';
import { FirestoreContactRepository } from '../firestore/contact.repository.js';
import {
  AnnouncementApplicationService,
  type AnnouncementAuthorizationPolicy
} from '../announcement/announcement.application-service.js';
import {
  ANNOUNCEMENT_APPLICATION,
  AnnouncementController
} from '../announcement/announcement.controller.js';
import { FirestoreAnnouncementRepository } from '../firestore/announcement.repository.js';
import {
  ConsultantApplicationService,
  type ConsultantAuthorizationPolicy
} from '../consultants/consultant.application-service.js';
import {
  CONSULTANT_APPLICATION,
  ConsultantController
} from '../consultants/consultant.controller.js';
import type { ConsultantRepositoryPort } from '../consultants/consultant.repository-port.js';
import { FirestoreConsultantRepository } from '../firestore/consultant.repository.js';
import { FirestoreBookingRepository } from '../firestore/booking.repository.js';
import { ApiSafetyModule } from '../firestore/api-safety.module.js';
import { FirestorePatientDirectory } from '../patients/patient-directory.js';
import { FirestoreScheduleRepository } from '../firestore/schedule.repository.js';
import type { CandidateRole } from '../platform/authorization/rbac.js';
import {
  createCalendarDeliveryAuthorizationPolicy,
  createAnnouncementAuthorizationPolicy,
  createConsultantAuthorizationPolicy,
  createContactAuthorizationPolicy,
  createRbacAppointmentPolicy,
  createScheduleAuthorizationPolicy
} from '../platform/authorization/rbac-appointment-policy.js';
import {
  AuthorizationDeniedError,
  ServiceUnavailableError
} from '../platform/errors/api-error.js';
import {
  STRUCTURED_LOGGER,
  type StructuredLogger
} from '../platform/runtime/structured-logger.js';
import {
  SCHEDULE_APPLICATION,
  ScheduleController
} from '../schedule/schedule.controller.js';
import { ScheduleApplicationService } from '../schedule/schedule.application-service.js';
import type { ScheduleAuthorizationPolicy } from '../schedule/schedule.policy.js';
import type {
  PublishedScheduleResult,
  ScheduleRepositoryPort
} from '../schedule/schedule.repository-port.js';
import { ReturnLookupController } from './return-lookup.controller.js';
import { InternalTestBookingAuthenticator } from './internal-test-booking.authenticator.js';
import { internalTestBookingSettingsFromEnv } from './internal-test-booking.gate.js';
import {
  INTERNAL_TEST_BOOKING_CLOCK,
  INTERNAL_TEST_BOOKING_SETTINGS,
  opaqueBookingId,
  type InternalTestBookingClock
} from './internal-test-booking.tokens.js';
import type { CalendarPilotSessionService } from '../auth/calendar-pilot-session.js';

const SCHEDULE_AUTHORIZATION = 'ScheduleAuthorizationPolicy';
const CONSULTANT_AUTHORIZATION = 'ConsultantAuthorizationPolicy';
const CONSULTANT_REPOSITORY = 'ConsultantRepository';
const CONTACT_AUTHORIZATION = 'ContactAuthorizationPolicy';
const CONTACT_REPOSITORY = 'ContactRepository';

function resolveRole(context: AuthenticationContext): CandidateRole {
  if (!isRole(context.actorRole)) throw new AuthorizationDeniedError();
  return context.actorRole;
}

function unpublishedMemorySchedule(): ScheduleRepositoryPort {
  return {
    readPublished: (): Promise<PublishedScheduleSnapshot> =>
      Promise.resolve(UNPUBLISHED_SCHEDULE),
    listOccupiedSlots: (): Promise<readonly SlotSnapshot[]> =>
      Promise.resolve([]),
    publish: (
      _request: SchedulePublicationRequest
    ): Promise<PublishedScheduleResult> =>
      Promise.reject(new ServiceUnavailableError())
  };
}

export interface InternalTestBookingModuleOptions {
  readonly clock?: InternalTestBookingClock;
  readonly auth?: Auth;
  readonly sessions?: CalendarPilotSessionService;
}

/**
 * IP-001 composing module. Fail-closed: default env refuses writes with 503.
 * Public production `/v1/bookings` is not authorised. Do not import
 * `AppointmentController` from `AppModule` except through this module.
 *
 * `register()` is the production compose. Emulator suites pass a shared
 * clock and the CAL-PILOT session/Auth ports so occupancy proofs boot this
 * module with `InternalTestBookingAuthenticator` instead of a header harness.
 */
@Module({})
export class InternalTestBookingModule {
  public static register(
    options: InternalTestBookingModuleOptions = {}
  ): DynamicModule {
    return {
      module: InternalTestBookingModule,
      imports: [CalendarPilotModule, ApiSafetyModule],
      controllers: [
        AppointmentController,
        ScheduleController,
        ReturnLookupController,
        ConsultantController,
        AnnouncementController,
        ContactController,
        CalendarDeliveryController,
        CalendarTakeoverNoticeController
      ],
      providers: [
        {
          provide: INTERNAL_TEST_BOOKING_SETTINGS,
          useFactory: () => internalTestBookingSettingsFromEnv()
        },
        {
          provide: INTERNAL_TEST_BOOKING_CLOCK,
          useValue: options.clock ?? {
            nowUtc: () => new Date().toISOString()
          }
        },
        {
          provide: 'PatientDirectory',
          useFactory: () =>
            new FirestorePatientDirectory(getFirestore(defaultFirebaseApp()))
        },
        {
          provide: APPOINTMENT_AUTHORIZATION,
          useFactory: () => createRbacAppointmentPolicy(resolveRole)
        },
        {
          provide: SCHEDULE_AUTHORIZATION,
          useFactory: () => createScheduleAuthorizationPolicy(resolveRole)
        },
        {
          provide: ANNOUNCEMENT_APPLICATION,
          inject: [INTERNAL_TEST_BOOKING_CLOCK, STRUCTURED_LOGGER],
          useFactory: (
            clock: InternalTestBookingClock,
            logger: StructuredLogger
          ) => {
            const authorization: AnnouncementAuthorizationPolicy =
              createAnnouncementAuthorizationPolicy(resolveRole);
            return new AnnouncementApplicationService(
              new FirestoreAnnouncementRepository(
                getFirestore(defaultFirebaseApp()),
                logger
              ),
              authorization,
              clock,
              { next: opaqueBookingId },
              logger
            );
          }
        },
        {
          provide: CONSULTANT_AUTHORIZATION,
          useFactory: () => createConsultantAuthorizationPolicy(resolveRole)
        },
        {
          provide: CONSULTANT_REPOSITORY,
          inject: [STRUCTURED_LOGGER],
          useFactory: (logger: StructuredLogger) =>
            new FirestoreConsultantRepository(
              getFirestore(defaultFirebaseApp()),
              logger
            )
        },
        {
          provide: CONSULTANT_APPLICATION,
          inject: [
            CONSULTANT_REPOSITORY,
            CONSULTANT_AUTHORIZATION,
            INTERNAL_TEST_BOOKING_CLOCK
          ],
          useFactory: (
            consultants: ConsultantRepositoryPort,
            authorization: ConsultantAuthorizationPolicy,
            clock: InternalTestBookingClock
          ) =>
            new ConsultantApplicationService(
              consultants,
              authorization,
              { next: opaqueBookingId },
              clock,
              { next: opaqueBookingId }
            )
        },
        {
          provide: CALENDAR_DELIVERY_APPLICATION,
          inject: [STRUCTURED_LOGGER],
          useFactory: (logger: StructuredLogger) => {
            const authorization: CalendarDeliveryAuthorizationPolicy =
              createCalendarDeliveryAuthorizationPolicy(resolveRole);
            return new CalendarDeliveryApplicationService(
              new FirestoreCalendarDeliveryRepository(
                getFirestore(defaultFirebaseApp()),
                logger
              ),
              authorization
            );
          }
        },
        {
          provide: CALENDAR_TAKEOVER_NOTICE_APPLICATION,
          inject: [INTERNAL_TEST_BOOKING_CLOCK],
          useFactory: (clock: InternalTestBookingClock) =>
            new CalendarTakeoverNoticeApplicationService(
              new FirestoreCalendarTakeoverNoticeRepository(
                getFirestore(defaultFirebaseApp())
              ),
              () => clock.nowUtc()
            )
        },
        {
          provide: CONTACT_AUTHORIZATION,
          useFactory: () => createContactAuthorizationPolicy(resolveRole)
        },
        {
          provide: CONTACT_REPOSITORY,
          inject: [CONSULTANT_REPOSITORY, STRUCTURED_LOGGER],
          useFactory: (
            consultants: ConsultantRepositoryPort,
            logger: StructuredLogger
          ) =>
            new FirestoreContactRepository(
              getFirestore(defaultFirebaseApp()),
              consultants,
              logger
            )
        },
        {
          provide: CONTACT_APPLICATION,
          inject: [
            CONTACT_REPOSITORY,
            CONTACT_AUTHORIZATION,
            INTERNAL_TEST_BOOKING_CLOCK
          ],
          useFactory: (
            contacts: FirestoreContactRepository,
            authorization: ContactAuthorizationPolicy,
            clock: InternalTestBookingClock
          ) =>
            new ContactApplicationService(contacts, authorization, clock, {
              next: opaqueBookingId
            })
        },
        options.auth !== undefined && options.sessions !== undefined
          ? {
              provide: APPOINTMENT_AUTHENTICATOR,
              inject: ['PatientDirectory', INTERNAL_TEST_BOOKING_CLOCK],
              useFactory: (
                patients: FirestorePatientDirectory,
                clock: InternalTestBookingClock
              ) =>
                new InternalTestBookingAuthenticator(
                  options.sessions as CalendarPilotSessionService,
                  options.auth as Auth,
                  patients,
                  () => clock.nowUtc()
                )
            }
          : {
              provide: APPOINTMENT_AUTHENTICATOR,
              inject: [
                CALENDAR_PILOT_SESSIONS,
                'PatientDirectory',
                INTERNAL_TEST_BOOKING_CLOCK
              ],
              useFactory: (
                sessions: CalendarPilotSessionService,
                patients: FirestorePatientDirectory,
                clock: InternalTestBookingClock
              ) =>
                new InternalTestBookingAuthenticator(
                  sessions,
                  getAuth(defaultFirebaseApp()),
                  patients,
                  () => clock.nowUtc()
                )
            },
        {
          provide: APPOINTMENT_APPLICATION,
          inject: [
            APPOINTMENT_AUTHORIZATION,
            INTERNAL_TEST_BOOKING_CLOCK,
            'PatientDirectory',
            CONSULTANT_REPOSITORY,
            STRUCTURED_LOGGER
          ],
          useFactory: (
            authorization: AppointmentAuthorizationPolicy,
            clock: InternalTestBookingClock,
            patients: FirestorePatientDirectory,
            consultants: ConsultantRepositoryPort,
            logger: StructuredLogger
          ) =>
            new AppointmentApplicationService(
              new FirestoreBookingRepository(
                getFirestore(defaultFirebaseApp()),
                {},
                logger
              ),
              authorization,
              { next: opaqueBookingId },
              clock,
              { next: opaqueBookingId },
              patients,
              consultants,
              createSensitiveOperationGate()
            )
        },
        {
          provide: SCHEDULE_APPLICATION,
          inject: [SCHEDULE_AUTHORIZATION, INTERNAL_TEST_BOOKING_CLOCK],
          useFactory: (
            authorization: ScheduleAuthorizationPolicy,
            clock: InternalTestBookingClock
          ) =>
            new ScheduleApplicationService(
              vitestWithoutFirestoreEmulator()
                ? unpublishedMemorySchedule()
                : new FirestoreScheduleRepository(
                    getFirestore(defaultFirebaseApp())
                  ),
              authorization,
              clock,
              { next: opaqueBookingId }
            )
        }
      ]
    };
  }
}
