import { createHash } from 'node:crypto';

import type {
  CancelAppointmentRequest,
  CreateAppointmentRequest,
  DeleteAppointmentRequest,
  RecordFollowUpRequest,
  RescheduleAppointmentRequest
} from '@beauessence/contracts';
import type {
  AppointmentSnapshot,
  BookingRequest,
  DeleteAppointmentRequest as DomainDeleteAppointmentRequest,
  RescheduleRequest,
  SlotSnapshot,
  TransitionRequest
} from '@beauessence/domain';
import {
  ARRIVAL_CORRECTION_REASONS,
  DomainError,
  NO_SHOW_CORRECTION_REASONS,
  planIdempotencyRecord,
  planReschedule,
  planTransition,
  resolveIdempotencyReplay,
  type PlannedIdempotencyRecord
} from '@beauessence/domain';
import {
  ArrivalCorrectionReasonSchema,
  CURRENT_PRIVACY_NOTICE_VERSION,
  INTERNAL_TEST_PRIVACY_POLICY_VERSION,
  NoShowCorrectionReasonSchema
} from '@beauessence/contracts';
import { describe, expect, it, vi } from 'vitest';

import type { AuthenticationContext } from '../auth/authentication-context.js';
import {
  AppointmentApplicationService,
  MissingVerifiedPatientError,
  toBookingRequest,
  toRescheduleRequest
} from './appointment.application-service.js';
import {
  AuthorizationDeniedError,
  mapErrorToApiResponse
} from '../platform/errors/api-error.js';
import {
  createAppointmentIdempotency,
  notesAppointmentIdempotency,
  rescheduleAppointmentIdempotency,
  transitionAppointmentIdempotency
} from '../idempotency/appointment-idempotency.js';
import type { AppointmentAuthorizationPolicy } from './appointment.policy.js';
import type {
  AppointmentRecord,
  AppointmentRepositoryPort,
  DeletionResult,
  ReservationResult,
  ReserveOptions,
  TransitionResult
} from './appointment.repository-port.js';
import { encodeListCursor } from './list-cursor.js';
import { createRbacAppointmentPolicy } from '../platform/authorization/rbac-appointment-policy.js';
import type { CandidateRole } from '../platform/authorization/rbac.js';
import {
  assertFollowUpBookable,
  InMemoryPatientDirectory,
  preLaunchFollowUpGranted
} from '../patients/patient-directory.js';
import { firebaseModeGate } from '../../../../tests/helpers/firebase-mode-gate.js';

const COMMAND: CreateAppointmentRequest = {
  idempotencyKey: 'booking_request_0001',
  slotId: 'slot_001',
  serviceId: 'service_consult',
  bookingKind: 'initial'
};

const AUTHENTICATION: AuthenticationContext = {
  actorId: 'actor_verified_001',
  actorRole: 'test_front_desk',
  verifiedPatientId: 'patient_opaque_001'
};

const RESCHEDULE_COMMAND: RescheduleAppointmentRequest = {
  idempotencyKey: 'reschedule_request_0001',
  targetSlotId: 'slot_002'
};

const CANCEL_COMMAND: CancelAppointmentRequest = {
  idempotencyKey: 'cancel_request_0001'
};

const FOLLOW_UP_COMMAND: RecordFollowUpRequest = {
  idempotencyKey: 'follow_up_request_0001',
  decision: 'required',
  dueDate: '2030-01-02',
  dueTime: '12:15'
};

const DELETE_COMMAND: DeleteAppointmentRequest = {
  idempotencyKey: 'delete_request_0001',
  reasonCode: 'created_in_error'
};

const OPEN_RECORD: AppointmentRecord = {
  appointmentId: 'appointment_server_001',
  patientId: 'patient_opaque_001',
  slotId: 'slot_001',
  bookingKind: 'initial',
  status: 'confirmed',
  startsAt: '2026-07-25T04:00:00.000Z'
};

/** Slots the stand-in repository can move an appointment to. */
const TARGET_SLOTS: Readonly<Record<string, SlotSnapshot>> = {
  slot_002: {
    id: 'slot_002',
    kind: 'initial',
    startsAt: '2026-07-25T04:30:00.000Z'
  },
  // 15:00, 15:30 and 16:00 in Taipei on 2026-07-23: after that day's 10:00
  // self-service cutoff.
  slot_same_day_a: {
    id: 'slot_same_day_a',
    kind: 'initial',
    startsAt: '2026-07-23T07:00:00.000Z'
  },
  slot_same_day_b: {
    id: 'slot_same_day_b',
    kind: 'initial',
    startsAt: '2026-07-23T07:30:00.000Z'
  },
  slot_same_day_c: {
    id: 'slot_same_day_c',
    kind: 'initial',
    startsAt: '2026-07-23T08:00:00.000Z'
  }
};

/**
 * What the reschedule transaction decides: the domain planner, applied to the
 * appointment as the transaction reads it. Every rule the planner owns, the
 * patient self-service window included, is therefore judged here and not by
 * the service ahead of the transaction.
 */
function planStandInReschedule(
  request: RescheduleRequest,
  record: AppointmentRecord | undefined
) {
  const appointment: AppointmentSnapshot | undefined =
    record === undefined
      ? undefined
      : {
          id: record.appointmentId,
          slotId: record.slotId,
          patientId: record.patientId,
          bookingKind: record.bookingKind,
          status: record.status,
          ...(record.startsAt === undefined
            ? {}
            : { startsAt: record.startsAt })
        };
  return planReschedule(
    request,
    appointment,
    TARGET_SLOTS[request.targetSlotId],
    appointment === undefined
      ? undefined
      : {
          activeAppointmentIds: [appointment.id],
          updatedAt: request.requestedAt
        }
  );
}

/**
 * What the transition transaction decides: the domain planner, applied to the
 * appointment as the transaction reads it. The patient self-service window is
 * therefore judged here, for a request that carries the verified patient id,
 * and not by the service ahead of the transaction.
 */
function planStandInTransition(
  request: TransitionRequest,
  record: AppointmentRecord | undefined
) {
  const appointment: AppointmentSnapshot | undefined =
    record === undefined
      ? undefined
      : {
          id: record.appointmentId,
          slotId: record.slotId,
          patientId: record.patientId,
          bookingKind: record.bookingKind,
          status: record.status,
          ...(record.startsAt === undefined
            ? {}
            : { startsAt: record.startsAt })
        };
  return planTransition(
    request,
    appointment,
    appointment === undefined
      ? undefined
      : {
          activeAppointmentIds: [appointment.id],
          updatedAt: request.requestedAt
        }
  );
}

function createBoundService(
  patients?: InMemoryPatientDirectory,
  ids: () => string = () => 'appointment_server_001',
  nowUtc = '2026-07-23T14:30:00.000Z'
) {
  // The appointment as the repository sees it. `read` and the reschedule
  // stand-in share it so a test sets the row once.
  const stored: { record: AppointmentRecord | undefined } = {
    record: OPEN_RECORD
  };
  // The clock a test can move between two requests.
  const time = { nowUtc };
  // Follow-up entitlement is decided by the repository transaction, after it
  // has replayed a recorded idempotency key (FirestoreBookingRepository.reserve).
  // The stand-in repository applies the same rule so a service that stopped
  // checking it would still be caught by the tests below.
  const reserve = vi.fn<
    (
      request: BookingRequest,
      intake?: import('../patients/patient-directory.js').PreparedPatientIntake,
      options?: ReserveOptions
    ) => Promise<ReservationResult>
  >(async (request, intake, options) => {
    if (patients !== undefined) {
      const state = await patients.readFollowUpState(request.patientId);
      assertFollowUpBookable(
        state,
        request.bookingKind,
        preLaunchFollowUpGranted(options?.preLaunchPatient === true, state)
      );
    }
    if (patients !== undefined && intake !== undefined) {
      await patients.resolveFromIntake(
        intake.intake,
        time.nowUtc,
        () => intake.patientId
      );
    }
    return {
      appointmentId: 'appointment_server_001',
      replayed: false,
      startsAt: '2026-07-25T04:00:00.000Z'
    };
  });
  const reschedule = vi.fn<
    (request: RescheduleRequest) => Promise<ReservationResult>
  >((request) => {
    const plan = planStandInReschedule(request, stored.record);
    return Promise.resolve({
      appointmentId: plan.appointmentId,
      replayed: false,
      startsAt: plan.startsAt
    });
  });
  const patientIdOf = vi.fn<() => Promise<string | undefined>>(() =>
    Promise.resolve('patient_opaque_001')
  );
  const read = vi.fn<() => Promise<AppointmentRecord | undefined>>(() =>
    Promise.resolve(stored.record)
  );
  const transition = vi.fn<
    (request: TransitionRequest) => Promise<TransitionResult>
  >((request) => {
    const plan = planStandInTransition(request, stored.record);
    return Promise.resolve({
      appointmentId: plan.appointmentId,
      replayed: false,
      status: plan.nextStatus
    });
  });
  const recordFollowUp = vi.fn(() =>
    Promise.resolve({
      appointmentId: 'appointment_server_001',
      replayed: false,
      decision: 'required' as const,
      dueAt: '2030-01-02T04:15:00.000Z'
    })
  );
  const deleteAppointment = vi.fn<
    (request: DomainDeleteAppointmentRequest) => Promise<DeletionResult>
  >(() =>
    Promise.resolve({
      appointmentId: 'appointment_server_001',
      replayed: false,
      auditEventId: 'audit_appointment_server_001_deleted_key'
    })
  );
  const assertCanCreate = vi.fn<
    AppointmentAuthorizationPolicy['assertCanCreate']
  >(() => Promise.resolve());
  const assertCanReschedule = vi.fn<
    AppointmentAuthorizationPolicy['assertCanReschedule']
  >(() => Promise.resolve());
  const assertCanCancel = vi.fn<
    AppointmentAuthorizationPolicy['assertCanCancel']
  >(() => Promise.resolve());
  const assertCanComplete = vi.fn<
    AppointmentAuthorizationPolicy['assertCanComplete']
  >(() => Promise.resolve());
  const assertCanDecideFollowUp = vi.fn<
    AppointmentAuthorizationPolicy['assertCanDecideFollowUp']
  >(() => Promise.resolve());
  const assertCanQuery = vi.fn<
    AppointmentAuthorizationPolicy['assertCanQuery']
  >(() => Promise.resolve());
  const updateNotes = vi.fn(() =>
    Promise.resolve({
      appointmentId: 'appointment_server_001',
      replayed: false,
      noteTags: ['same_day' as const],
      noteText: '請提早到'
    })
  );
  const assignConsultant = vi.fn(
    (request: { appointmentId: string; consultantId: string | null }) =>
      Promise.resolve({
        appointmentId: request.appointmentId,
        replayed: false,
        consultantId: request.consultantId
      })
  );
  const assertCanAssignConsultant = vi.fn<
    AppointmentAuthorizationPolicy['assertCanAssignConsultant']
  >(() => Promise.resolve());
  const setPatientFlag = vi.fn<AppointmentRepositoryPort['setPatientFlag']>(
    (request) =>
      Promise.resolve({
        appointmentId: request.appointmentId,
        replayed: false,
        flagged: request.flagged
      })
  );
  const assertCanSetPatientFlag = vi.fn<
    AppointmentAuthorizationPolicy['assertCanSetPatientFlag']
  >(() => Promise.resolve());
  const resolveIdentityReview = vi.fn<
    AppointmentRepositoryPort['resolveIdentityReview']
  >((request) =>
    Promise.resolve({
      appointmentId: request.appointmentId,
      replayed: false
    })
  );
  const assertCanResolveIdentityReview = vi.fn<
    AppointmentAuthorizationPolicy['assertCanResolveIdentityReview']
  >(() => Promise.resolve());
  const readConsultantNames = vi.fn((ids: readonly string[]) =>
    Promise.resolve(
      new Map(
        ids
          .filter((id) => id === 'consultant_inactive_001')
          .map((id) => [id, '林虛構'] as const)
      )
    )
  );
  const assertCanUpdateNotes = vi.fn<
    AppointmentAuthorizationPolicy['assertCanUpdateNotes']
  >(() => Promise.resolve());
  const setNhiCardMissing = vi.fn<
    AppointmentRepositoryPort['setNhiCardMissing']
  >((request) =>
    Promise.resolve({
      appointmentId: request.appointmentId,
      replayed: false,
      nhiCardMissing: request.nhiCardMissing
    })
  );
  const assertCanDelete = vi.fn<
    AppointmentAuthorizationPolicy['assertCanDelete']
  >(() => Promise.resolve());
  const correctNoShow = vi.fn(
    (request: { appointmentId: string; restoreTo: 'confirmed' | 'arrived' }) =>
      Promise.resolve({
        appointmentId: request.appointmentId,
        replayed: false,
        status: request.restoreTo
      })
  );
  const assertCanCorrectNoShow = vi.fn<
    AppointmentAuthorizationPolicy['assertCanCorrectNoShow']
  >(() => Promise.resolve());
  const correctArrival = vi.fn<AppointmentRepositoryPort['correctArrival']>(
    (request) =>
      Promise.resolve({
        appointmentId: request.appointmentId,
        replayed: false,
        status: 'confirmed'
      })
  );
  const assertCanCorrectArrival = vi.fn<
    AppointmentAuthorizationPolicy['assertCanCorrectArrival']
  >(() => Promise.resolve());
  const repository: AppointmentRepositoryPort = {
    assertIntakeBookable: () => Promise.resolve(),
    idempotencyRecordExists: () => Promise.resolve(false),
    correctArrival,
    correctNoShow,
    reserve,
    reschedule,
    patientIdOf,
    read,
    transition,
    recordFollowUp,
    updateNotes,
    setNhiCardMissing,
    assignConsultant,
    setPatientFlag,
    resolveIdentityReview,
    deleteAppointment
  };
  const authorization: AppointmentAuthorizationPolicy = {
    assertCanCorrectArrival,
    assertCanCorrectNoShow,
    assertCanCreate,
    assertCanReschedule,
    assertCanCancel,
    assertCanComplete,
    assertCanDecideFollowUp,
    assertCanQuery,
    assertCanDelete,
    assertCanUpdateNotes,
    assertCanAssignConsultant,
    assertCanSetPatientFlag,
    assertCanResolveIdentityReview
  };
  const service = new AppointmentApplicationService(
    repository,
    authorization,
    { next: ids },
    { nowUtc: () => time.nowUtc },
    { next: () => 'corr_server_001' },
    patients,
    { readNames: readConsultantNames },
    firebaseModeGate('reauth_token_alpha')
  );
  // An anonymous intake needs a limiter; these tests are about other rules.
  const createWithLimiter = service.create.bind(service);
  service.create = (command, authentication, limiter = PASSING_LIMITER) =>
    createWithLimiter(command, authentication, limiter);

  return {
    assignConsultant,
    assertCanAssignConsultant,
    setPatientFlag,
    assertCanSetPatientFlag,
    resolveIdentityReview,
    assertCanResolveIdentityReview,
    readConsultantNames,
    assertCanCorrectArrival,
    correctArrival,
    assertCanCorrectNoShow,
    correctNoShow,
    assertCanCreate,
    assertCanReschedule,
    assertCanCancel,
    assertCanComplete,
    assertCanDecideFollowUp,
    assertCanQuery,
    assertCanDelete,
    patientIdOf,
    read,
    reserve,
    reschedule,
    transition,
    recordFollowUp,
    setNhiCardMissing,
    updateNotes,
    assertCanUpdateNotes,
    deleteAppointment,
    patients,
    stored,
    time,
    service
  };
}

function createBoundary() {
  return createBoundService();
}

const PASSING_LIMITER = {
  assertAnonymousIntakeAllowed: () => Promise.resolve()
};

describe('AppointmentApplicationService', () => {
  it('maps a parsed command plus server identity, id and time to the domain', async () => {
    const { assertCanCreate, reserve, service } = createBoundary();

    await expect(service.create(COMMAND, AUTHENTICATION)).resolves.toEqual({
      appointmentId: 'appointment_server_001',
      status: 'confirmed',
      startsAt: '2026-07-25T04:00:00.000Z',
      endsAt: '2026-07-25T04:30:00.000Z'
    });

    expect(assertCanCreate).toHaveBeenCalledWith(AUTHENTICATION, COMMAND);
    expect(reserve).toHaveBeenCalledWith(
      {
        appointmentId: 'appointment_server_001',
        slotId: 'slot_001',
        patientId: 'patient_opaque_001',
        bookingKind: 'initial',
        itemId: 'service_consult',
        audit: {
          actorId: 'actor_verified_001',
          actorRole: 'test_front_desk',
          correlationId: 'corr_server_001',
          source: 'api',
          reasonCode: null,
          policyVersion: INTERNAL_TEST_PRIVACY_POLICY_VERSION
        },
        requestedAt: '2026-07-23T14:30:00.000Z',
        idempotency: createAppointmentIdempotency({
          key: 'booking_request_0001',
          actorId: 'actor_verified_001',
          patientId: 'patient_opaque_001',
          slotId: 'slot_001',
          bookingKind: 'initial',
          itemId: 'service_consult'
        })
      },
      undefined,
      { privacyNotice: expect.objectContaining({ channel: 'online' }) }
    );
  });

  it.each(['maintenance', 'runtime'] as const)(
    'passes the session usage class %s to the reserve write only (MAINTAINER-USAGE-2026-12-15)',
    async (usageClass) => {
      const { reserve, service } = createBoundary();

      await service.create(COMMAND, { ...AUTHENTICATION, usageClass });

      expect(reserve).toHaveBeenCalledTimes(1);
      expect(reserve).toHaveBeenCalledWith(
        expect.not.objectContaining({ usageClass: expect.anything() }),
        undefined,
        { usageClass, privacyNotice: expect.anything() }
      );
      expect(reserve.mock.calls[0]?.[0].audit).toEqual({
        actorId: 'actor_verified_001',
        actorRole: 'test_front_desk',
        correlationId: 'corr_server_001',
        source: 'api',
        reasonCode: null,
        policyVersion: INTERNAL_TEST_PRIVACY_POLICY_VERSION
      });
    }
  );

  it('rejects an unverified patient before policy or persistence', async () => {
    const { assertCanCreate, reserve, service } = createBoundary();

    await expect(
      service.create(COMMAND, {
        actorId: 'actor_verified_001',
        actorRole: 'test_front_desk'
      })
    ).rejects.toBeInstanceOf(MissingVerifiedPatientError);
    expect(assertCanCreate).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
  });

  it('lets staff create on behalf of an opaque patient id', async () => {
    const { assertCanCreate, reserve, service } = createBoundary();
    const staff: AuthenticationContext = {
      actorId: 'actor_verified_001',
      actorRole: 'test_front_desk'
    };
    const command = {
      ...COMMAND,
      onBehalfPatientId: 'patient_opaque_002'
    };

    await expect(service.create(command, staff)).resolves.toEqual({
      appointmentId: 'appointment_server_001',
      status: 'confirmed',
      startsAt: '2026-07-25T04:00:00.000Z',
      endsAt: '2026-07-25T04:30:00.000Z'
    });
    expect(assertCanCreate).toHaveBeenCalledWith(staff, command);
    expect(reserve.mock.calls[0]?.[0]).toMatchObject({
      patientId: 'patient_opaque_002'
    });
  });

  it('ignores a matching on-behalf id and refuses a different one', async () => {
    const { assertCanCreate, reserve, service } = createBoundary();

    await expect(
      service.create(
        { ...COMMAND, onBehalfPatientId: 'patient_opaque_001' },
        AUTHENTICATION
      )
    ).resolves.toEqual({
      appointmentId: 'appointment_server_001',
      status: 'confirmed',
      startsAt: '2026-07-25T04:00:00.000Z',
      endsAt: '2026-07-25T04:30:00.000Z'
    });
    expect(reserve.mock.calls[0]?.[0]).toMatchObject({
      patientId: 'patient_opaque_001'
    });

    await expect(
      service.create(
        { ...COMMAND, onBehalfPatientId: 'patient_opaque_002' },
        AUTHENTICATION
      )
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
    expect(assertCanCreate).toHaveBeenCalledTimes(1);
    expect(reserve).toHaveBeenCalledTimes(1);
  });

  it('trims the booking note and drops a blank one', () => {
    const context = {
      appointmentId: 'appointment_note_001',
      patientId: 'patient_opaque_001',
      requestedAt: '2026-07-23T14:30:00.000Z',
      audit: {
        actorId: 'actor_verified_001',
        actorRole: 'test_front_desk',
        correlationId: 'corr_note_001',
        source: 'api' as const,
        reasonCode: null,
        policyVersion: null
      }
    };
    expect(
      toBookingRequest({ ...COMMAND, patientNote: '  合成備註  ' }, context)
        .patientNote
    ).toBe('合成備註');
    expect(
      'patientNote' in
        toBookingRequest({ ...COMMAND, patientNote: '   ' }, context)
    ).toBe(false);
    // The note is advisory and not part of the retry fingerprint.
    expect(
      toBookingRequest({ ...COMMAND, patientNote: 'a' }, context).idempotency
    ).toEqual(
      toBookingRequest({ ...COMMAND, patientNote: 'b' }, context).idempotency
    );
  });

  it('stores the full multi-select only when several distinct items were chosen', () => {
    const context = {
      appointmentId: 'appointment_multi_001',
      patientId: 'patient_opaque_001',
      requestedAt: '2026-07-23T14:30:00.000Z',
      audit: {
        actorId: 'actor_verified_001',
        actorRole: 'test_front_desk',
        correlationId: 'corr_multi_001',
        source: 'api' as const,
        reasonCode: null,
        policyVersion: null
      }
    };
    const multi = toBookingRequest(
      { ...COMMAND, serviceIds: ['service_consult', 'procedure_septum'] },
      context
    );
    expect(multi.itemId).toBe('service_consult');
    expect(multi.itemIds).toEqual(['service_consult', 'procedure_septum']);
    expect(multi.idempotency.requestHash).not.toBe(
      toBookingRequest(COMMAND, context).idempotency.requestHash
    );
    const same = toBookingRequest(
      { ...COMMAND, serviceIds: ['service_consult'] },
      context
    );
    expect(same).not.toHaveProperty('itemIds');
    expect(same.idempotency).toEqual(
      toBookingRequest(COMMAND, context).idempotency
    );
  });

  it('keeps retry identity stable when server execution metadata changes', () => {
    const first = toBookingRequest(COMMAND, {
      appointmentId: 'appointment_server_001',
      patientId: 'patient_opaque_001',
      requestedAt: '2026-07-23T14:30:00.000Z',
      audit: {
        actorId: 'actor_verified_001',
        actorRole: 'test_front_desk',
        correlationId: 'corr_server_001',
        source: 'api',
        reasonCode: null,
        policyVersion: null
      }
    });
    const retry = toBookingRequest(COMMAND, {
      appointmentId: 'appointment_server_002',
      patientId: 'patient_opaque_001',
      requestedAt: '2026-07-23T14:31:00.000Z',
      audit: {
        ...first.audit,
        correlationId: 'corr_server_002'
      }
    });

    expect(retry.appointmentId).not.toBe(first.appointmentId);
    expect(retry.requestedAt).not.toBe(first.requestedAt);
    expect(retry.audit.correlationId).not.toBe(first.audit.correlationId);
    expect(retry.idempotency).toEqual(first.idempotency);
  });

  it('does not persist when authorization denies the command', async () => {
    const { assertCanCreate, reserve, service } = createBoundary();
    assertCanCreate.mockRejectedValueOnce(new Error('denied'));

    await expect(service.create(COMMAND, AUTHENTICATION)).rejects.toThrow(
      'denied'
    );
    expect(reserve).not.toHaveBeenCalled();
  });
});

describe('AppointmentApplicationService reschedule', () => {
  it('maps a parsed command plus server identity and time to the domain', async () => {
    const { assertCanReschedule, reschedule, service } = createBoundary();

    await expect(
      service.reschedule(
        'appointment_server_001',
        RESCHEDULE_COMMAND,
        AUTHENTICATION
      )
    ).resolves.toEqual({
      appointmentId: 'appointment_server_001',
      status: 'confirmed',
      startsAt: '2026-07-25T04:30:00.000Z',
      endsAt: '2026-07-25T05:00:00.000Z'
    });

    expect(assertCanReschedule).toHaveBeenCalledWith(AUTHENTICATION, {
      appointmentPatientId: 'patient_opaque_001'
    });
    expect(reschedule).toHaveBeenCalledWith({
      appointmentId: 'appointment_server_001',
      targetSlotId: 'slot_002',
      expectedPatientId: 'patient_opaque_001',
      audit: {
        actorId: 'actor_verified_001',
        actorRole: 'test_front_desk',
        correlationId: 'corr_server_001',
        source: 'api',
        reasonCode: null,
        policyVersion: null
      },
      requestedAt: '2026-07-23T14:30:00.000Z',
      idempotency: rescheduleAppointmentIdempotency({
        key: 'reschedule_request_0001',
        actorId: 'actor_verified_001',
        appointmentId: 'appointment_server_001',
        targetSlotId: 'slot_002'
      })
    });
  });

  it('lets staff reschedule without a verified patient identity', async () => {
    const { assertCanReschedule, reschedule, service } = createBoundary();
    const staff: AuthenticationContext = {
      actorId: 'actor_verified_001',
      actorRole: 'test_front_desk'
    };

    await expect(
      service.reschedule('appointment_server_001', RESCHEDULE_COMMAND, staff)
    ).resolves.toEqual({
      appointmentId: 'appointment_server_001',
      status: 'confirmed',
      startsAt: '2026-07-25T04:30:00.000Z',
      endsAt: '2026-07-25T05:00:00.000Z'
    });
    expect(assertCanReschedule).toHaveBeenCalledWith(staff, {
      appointmentPatientId: 'patient_opaque_001'
    });
    expect(reschedule.mock.calls[0]?.[0]).not.toHaveProperty(
      'expectedPatientId'
    );
  });

  it('rejects a patient after the appointment-day 10:00 cutoff', async () => {
    const { reschedule, service, stored } = createBoundary();
    stored.record = { ...OPEN_RECORD, startsAt: '2026-07-23T04:00:00.000Z' };

    await expect(
      service.reschedule(
        'appointment_server_001',
        RESCHEDULE_COMMAND,
        AUTHENTICATION
      )
    ).rejects.toMatchObject<Partial<DomainError>>({
      code: 'CANCELLATION_WINDOW_CLOSED'
    });
    // The transaction judges the window, so it is reached and refuses.
    expect(reschedule).toHaveBeenCalledOnce();
  });

  it('lets staff reschedule after the patient cutoff', async () => {
    const { reschedule, service, stored } = createBoundary();
    stored.record = { ...OPEN_RECORD, startsAt: '2026-07-23T04:00:00.000Z' };
    const staff: AuthenticationContext = {
      actorId: 'actor_verified_001',
      actorRole: 'test_front_desk'
    };

    await expect(
      service.reschedule('appointment_server_001', RESCHEDULE_COMMAND, staff)
    ).resolves.toEqual({
      appointmentId: 'appointment_server_001',
      status: 'confirmed',
      startsAt: '2026-07-25T04:30:00.000Z',
      endsAt: '2026-07-25T05:00:00.000Z'
    });
    expect(reschedule).toHaveBeenCalled();
  });

  it('keeps retry identity stable when server execution metadata changes', () => {
    const first = toRescheduleRequest(
      'appointment_server_001',
      RESCHEDULE_COMMAND,
      {
        expectedPatientId: 'patient_opaque_001',
        requestedAt: '2026-07-23T14:30:00.000Z',
        audit: {
          actorId: 'actor_verified_001',
          actorRole: 'test_front_desk',
          correlationId: 'corr_server_001',
          source: 'api',
          reasonCode: null,
          policyVersion: null
        }
      }
    );
    const retry = toRescheduleRequest(
      'appointment_server_001',
      RESCHEDULE_COMMAND,
      {
        expectedPatientId: 'patient_opaque_001',
        requestedAt: '2026-07-23T14:31:00.000Z',
        audit: {
          ...first.audit,
          correlationId: 'corr_server_002'
        }
      }
    );

    expect(retry.requestedAt).not.toBe(first.requestedAt);
    expect(retry.audit.correlationId).not.toBe(first.audit.correlationId);
    expect(retry.idempotency).toEqual(first.idempotency);
  });

  it('does not persist when authorization denies the command', async () => {
    const { assertCanReschedule, reschedule, service } = createBoundary();
    assertCanReschedule.mockRejectedValueOnce(new Error('denied'));

    await expect(
      service.reschedule(
        'appointment_server_001',
        RESCHEDULE_COMMAND,
        AUTHENTICATION
      )
    ).rejects.toThrow('denied');
    expect(reschedule).not.toHaveBeenCalled();
  });

  it('scopes reschedule authorization to the appointment owner', async () => {
    const { assertCanReschedule, read, reschedule, service } = createBoundary();
    read.mockResolvedValueOnce({
      ...OPEN_RECORD,
      patientId: 'patient_other'
    });
    assertCanReschedule.mockRejectedValueOnce(new Error('denied'));

    await expect(
      service.reschedule(
        'appointment_server_001',
        RESCHEDULE_COMMAND,
        AUTHENTICATION
      )
    ).rejects.toThrow('denied');
    expect(assertCanReschedule).toHaveBeenCalledWith(AUTHENTICATION, {
      appointmentPatientId: 'patient_other'
    });
    expect(reschedule).not.toHaveBeenCalled();
  });
});

describe('AppointmentApplicationService query', () => {
  it('returns opaque identifiers and computed end time', async () => {
    const { assertCanQuery, service } = createBoundary();

    await expect(
      service.get('appointment_server_001', AUTHENTICATION)
    ).resolves.toEqual({
      appointmentId: 'appointment_server_001',
      status: 'confirmed',
      startsAt: '2026-07-25T04:00:00.000Z',
      endsAt: '2026-07-25T04:30:00.000Z',
      bookingKind: 'initial',
      slotId: 'slot_001',
      patientId: 'patient_opaque_001'
    });
    expect(assertCanQuery).toHaveBeenCalledWith(AUTHENTICATION, {
      appointmentPatientId: 'patient_opaque_001'
    });
  });

  // 預約還在、只是缺開始時間：說「找不到」的話，日曆與客人都會當成被刪掉了。
  it('answers a row without a start time as a system failure, not as missing', async () => {
    const { read, service } = createBoundary();
    const row = await read('appointment_server_001');
    read.mockResolvedValueOnce({ ...row, startsAt: undefined } as never);
    const error: unknown = await service
      .get('appointment_server_001', AUTHENTICATION)
      .catch((reason: unknown) => reason);
    expect(mapErrorToApiResponse(error, 'corr_no_start')).toMatchObject({
      status: 500,
      body: { error: { code: 'INTERNAL_ERROR' } }
    });
  });

  it('does not reveal a missing row to a patient', async () => {
    const { assertCanQuery, read, service } = createBoundary();
    read.mockResolvedValueOnce(undefined);
    assertCanQuery.mockRejectedValueOnce(new Error('denied'));

    await expect(
      service.get('appointment_server_001', AUTHENTICATION)
    ).rejects.toThrow('denied');
  });
});

describe('AppointmentApplicationService cancel', () => {
  it('lets a patient cancel immediately before the day-10:00 cutoff', async () => {
    const { assertCanCancel, transition, service } = createBoundary();

    await expect(
      service.cancel('appointment_server_001', CANCEL_COMMAND, AUTHENTICATION)
    ).resolves.toEqual({
      appointmentId: 'appointment_server_001',
      status: 'cancelled'
    });
    expect(assertCanCancel).toHaveBeenCalledWith(AUTHENTICATION, {
      appointmentPatientId: 'patient_opaque_001'
    });
    expect(transition.mock.calls[0]?.[0]).toMatchObject({
      appointmentId: 'appointment_server_001',
      transition: 'cancel'
    });
  });

  it('rejects a patient after the appointment-day 10:00 cutoff', async () => {
    const { transition, service, stored } = createBoundary();
    stored.record = { ...OPEN_RECORD, startsAt: '2026-07-23T04:00:00.000Z' };

    await expect(
      service.cancel('appointment_server_001', CANCEL_COMMAND, AUTHENTICATION)
    ).rejects.toMatchObject<Partial<DomainError>>({
      code: 'CANCELLATION_WINDOW_CLOSED'
    });
    // The transaction judges the window, so it is reached and refuses.
    expect(transition).toHaveBeenCalledOnce();
  });

  it('hands the verified patient id to the transition for a patient and none for staff', async () => {
    const { transition, service } = createBoundary();
    const staff: AuthenticationContext = {
      actorId: 'actor_verified_001',
      actorRole: 'test_front_desk'
    };

    await service.cancel(
      'appointment_server_001',
      CANCEL_COMMAND,
      AUTHENTICATION
    );
    await service.cancel('appointment_server_001', CANCEL_COMMAND, staff);

    expect(transition.mock.calls[0]?.[0]).toMatchObject({
      expectedPatientId: 'patient_opaque_001'
    });
    expect(transition.mock.calls[1]?.[0]).not.toHaveProperty(
      'expectedPatientId'
    );
  });

  it('lets staff cancel after the patient cutoff', async () => {
    const { transition, service, stored } = createBoundary();
    stored.record = { ...OPEN_RECORD, startsAt: '2026-07-23T04:00:00.000Z' };
    const staff: AuthenticationContext = {
      actorId: 'actor_verified_001',
      actorRole: 'test_front_desk'
    };

    await expect(
      service.cancel('appointment_server_001', CANCEL_COMMAND, staff)
    ).resolves.toEqual({
      appointmentId: 'appointment_server_001',
      status: 'cancelled'
    });
    expect(transition).toHaveBeenCalled();
  });
});

describe('AppointmentApplicationService arrive, complete and no-show', () => {
  const STAFF: AuthenticationContext = {
    actorId: 'actor_verified_001',
    actorRole: 'test_front_desk'
  };

  it('lets staff mark a confirmed visit arrived', async () => {
    const { assertCanComplete, transition, service } = createBoundary();
    transition.mockResolvedValueOnce({
      appointmentId: 'appointment_server_001',
      replayed: false,
      status: 'arrived'
    });

    await expect(
      service.arrive('appointment_server_001', CANCEL_COMMAND, STAFF)
    ).resolves.toEqual({
      appointmentId: 'appointment_server_001',
      status: 'arrived'
    });
    expect(assertCanComplete).toHaveBeenCalledWith(STAFF, {
      appointmentPatientId: 'patient_opaque_001'
    });
    expect(transition.mock.calls[0]?.[0]).toMatchObject({
      appointmentId: 'appointment_server_001',
      transition: 'arrive'
    });
  });

  it('lets staff complete an arrived visit', async () => {
    const { assertCanComplete, transition, service } = createBoundary();
    transition.mockResolvedValueOnce({
      appointmentId: 'appointment_server_001',
      replayed: false,
      status: 'completed'
    });

    await expect(
      service.complete('appointment_server_001', CANCEL_COMMAND, STAFF)
    ).resolves.toEqual({
      appointmentId: 'appointment_server_001',
      status: 'completed'
    });
    expect(assertCanComplete).toHaveBeenCalledWith(STAFF, {
      appointmentPatientId: 'patient_opaque_001'
    });
    expect(transition.mock.calls[0]?.[0]).toMatchObject({
      appointmentId: 'appointment_server_001',
      transition: 'complete'
    });
  });

  it('lets staff complete without the NHI card under the complete authority', async () => {
    const { assertCanComplete, transition, service } = createBoundary();
    transition.mockResolvedValueOnce({
      appointmentId: 'appointment_server_001',
      replayed: false,
      status: 'completed'
    });

    await expect(
      service.completeWithoutCard(
        'appointment_server_001',
        CANCEL_COMMAND,
        STAFF
      )
    ).resolves.toEqual({
      appointmentId: 'appointment_server_001',
      status: 'completed'
    });
    expect(assertCanComplete).toHaveBeenCalledWith(STAFF, {
      appointmentPatientId: 'patient_opaque_001'
    });
    expect(transition.mock.calls[0]?.[0]).toMatchObject({
      transition: 'complete',
      nhiCardMissing: true
    });
  });

  it('keeps ordinary completion free of the NHI flag and hashes the two apart', async () => {
    const { transition, service } = createBoundary();
    transition.mockResolvedValue({
      appointmentId: 'appointment_server_001',
      replayed: false,
      status: 'completed'
    });

    await service.complete('appointment_server_001', CANCEL_COMMAND, STAFF);
    await service.completeWithoutCard(
      'appointment_server_001',
      CANCEL_COMMAND,
      STAFF
    );
    const requests = transition.mock.calls.map((call) => call[0]);
    const [ordinary, withoutCard] = requests;
    expect(ordinary).not.toHaveProperty('nhiCardMissing');
    expect(withoutCard?.idempotency.requestHash).not.toBe(
      ordinary?.idempotency.requestHash
    );
  });

  it('lets staff record no-show', async () => {
    const { assertCanComplete, transition, service } = createBoundary();
    transition.mockResolvedValueOnce({
      appointmentId: 'appointment_server_001',
      replayed: false,
      status: 'no_show'
    });

    await expect(
      service.markNoShow('appointment_server_001', CANCEL_COMMAND, STAFF)
    ).resolves.toEqual({
      appointmentId: 'appointment_server_001',
      status: 'no_show'
    });
    expect(assertCanComplete).toHaveBeenCalledWith(STAFF, {
      appointmentPatientId: 'patient_opaque_001'
    });
    expect(transition.mock.calls[0]?.[0]).toMatchObject({
      transition: 'no_show'
    });
  });

  it('does not persist complete when authorization denies', async () => {
    const { assertCanComplete, transition, service } = createBoundary();
    assertCanComplete.mockRejectedValueOnce(new Error('denied'));

    await expect(
      service.complete('appointment_server_001', CANCEL_COMMAND, STAFF)
    ).rejects.toThrow('denied');
    expect(transition).not.toHaveBeenCalled();
  });

  it('does not read the appointment when complete is denied by role', async () => {
    const { assertCanComplete, read, transition, service } = createBoundary();
    assertCanComplete.mockRejectedValueOnce(new Error('denied'));
    const patient: AuthenticationContext = {
      actorId: 'anonymous',
      actorRole: 'patient'
    };

    await expect(
      service.complete('appointment_server_001', CANCEL_COMMAND, patient)
    ).rejects.toThrow('denied');
    expect(assertCanComplete).toHaveBeenCalledWith(patient, {});
    expect(read).not.toHaveBeenCalled();
    expect(transition).not.toHaveBeenCalled();
  });

  it('lets staff record a follow-up decision after authorization', async () => {
    const { assertCanDecideFollowUp, recordFollowUp, service } =
      createBoundary();

    await expect(
      service.recordFollowUp('appointment_server_001', FOLLOW_UP_COMMAND, STAFF)
    ).resolves.toEqual({
      appointmentId: 'appointment_server_001',
      decision: 'required',
      dueAt: '2030-01-02T04:15:00.000Z'
    });
    expect(assertCanDecideFollowUp).toHaveBeenCalledWith(STAFF, {
      appointmentPatientId: 'patient_opaque_001'
    });
    expect(recordFollowUp.mock.calls[0]?.[0]).toMatchObject({
      appointmentId: 'appointment_server_001',
      decision: 'required',
      dueDate: '2030-01-02',
      dueTime: '12:15'
    });
  });

  it('does not persist follow-up when authorization denies', async () => {
    const { assertCanDecideFollowUp, recordFollowUp, service } =
      createBoundary();
    assertCanDecideFollowUp.mockRejectedValueOnce(new Error('denied'));

    await expect(
      service.recordFollowUp('appointment_server_001', FOLLOW_UP_COMMAND, STAFF)
    ).rejects.toThrow('denied');
    expect(recordFollowUp).not.toHaveBeenCalled();
  });

  it('lets staff update the counter note after role authorization', async () => {
    const { assertCanUpdateNotes, read, updateNotes, service } =
      createBoundary();

    await expect(
      service.updateNotes(
        'appointment_server_001',
        {
          idempotencyKey: 'notes_request_0001',
          noteTags: ['same_day'],
          noteText: '請提早到'
        },
        STAFF
      )
    ).resolves.toEqual({
      appointmentId: 'appointment_server_001',
      noteTags: ['same_day'],
      noteText: '請提早到'
    });
    expect(assertCanUpdateNotes).toHaveBeenCalledWith(STAFF);
    expect(read).not.toHaveBeenCalled();
    expect(updateNotes.mock.calls[0]?.[0]).toMatchObject({
      appointmentId: 'appointment_server_001',
      noteTags: ['same_day'],
      noteText: '請提早到'
    });
    expect(updateNotes.mock.calls[0]?.[0]).not.toHaveProperty('seenNotes');
  });

  it('passes the seen note through and binds it to the key', async () => {
    const { updateNotes, service } = createBoundary();
    const command = {
      idempotencyKey: 'notes_request_0001',
      noteTags: ['same_day' as const],
      noteText: '請提早到'
    };
    const seen = {
      noteTags: ['same_day' as const, 'overseas' as const],
      noteText: '舊備註'
    };
    const reordered = {
      noteTags: ['overseas' as const, 'same_day' as const],
      noteText: '舊備註'
    };

    for (const seenNotes of [
      seen,
      reordered,
      { ...seen, noteText: '另一則備註' }
    ]) {
      await service.updateNotes(
        'appointment_server_001',
        { ...command, seenNotes },
        STAFF
      );
    }
    await service.updateNotes('appointment_server_001', command, STAFF);

    const requests = updateNotes.mock.calls.map(
      (call) =>
        (
          call as unknown as [
            {
              seenNotes?: unknown;
              idempotency: { recordId: string; requestHash: string };
            }
          ]
        )[0]
    );
    expect(requests[0]?.seenNotes).toEqual(seen);
    expect(requests[1]?.seenNotes).toEqual(reordered);
    expect(requests[3]).not.toHaveProperty('seenNotes');
    const [first, sameTags, otherText, without] = requests.map(
      (request) => request.idempotency
    );
    expect(sameTags?.requestHash).toBe(first?.requestHash);
    expect(otherText?.recordId).toBe(first?.recordId);
    expect(otherText?.requestHash).not.toBe(first?.requestHash);
    // A request without the seen note keeps the three-part hash it always had.
    const scope = 'appointment:appointment_server_001:notes';
    const threePartHash = createHash('sha256')
      .update(
        JSON.stringify([
          'appointment-request-v1',
          scope,
          'appointment_server_001',
          'same_day',
          '請提早到'
        ])
      )
      .digest('hex');
    expect(without?.requestHash).toBe(threePartHash);
    expect(without).toEqual(
      notesAppointmentIdempotency({
        key: command.idempotencyKey,
        actorId: STAFF.actorId,
        appointmentId: 'appointment_server_001',
        noteTags: command.noteTags,
        noteText: command.noteText
      })
    );
    expect(first?.requestHash).not.toBe(without?.requestHash);
  });

  it('assigns and clears a consultant after role authorization, without reading the appointment', async () => {
    const { assertCanAssignConsultant, assignConsultant, read, service } =
      createBoundary();

    for (const consultantId of ['consultant_001', null]) {
      await expect(
        service.assignConsultant(
          'appointment_server_001',
          { consultantId, idempotencyKey: 'assign_request_0001' },
          STAFF
        )
      ).resolves.toEqual({
        appointmentId: 'appointment_server_001',
        consultantId
      });
    }
    expect(assertCanAssignConsultant).toHaveBeenCalledWith(STAFF);
    expect(read).not.toHaveBeenCalled();
    // Same key with other content must not share a fingerprint.
    const [assigned, cleared] = assignConsultant.mock.calls.map(
      ([request]) =>
        (
          request as unknown as {
            idempotency: { recordId: string; requestHash: string };
          }
        ).idempotency
    );
    expect(assigned?.recordId).toBe(cleared?.recordId);
    expect(assigned?.requestHash).not.toBe(cleared?.requestHash);
  });

  it('does not touch storage when consultant authorization denies', async () => {
    const { assertCanAssignConsultant, assignConsultant, reserve, service } =
      createBoundary();
    assertCanAssignConsultant.mockRejectedValue(new Error('denied'));

    await expect(
      service.assignConsultant(
        'appointment_server_001',
        {
          consultantId: 'consultant_001',
          idempotencyKey: 'assign_request_0001'
        },
        STAFF
      )
    ).rejects.toThrow('denied');
    // A create that names a consultant needs the same permission.
    await expect(
      service.create(
        { ...COMMAND, consultantId: 'consultant_001' },
        AUTHENTICATION
      )
    ).rejects.toThrow('denied');
    expect(assignConsultant).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
  });

  it('hands a create-time consultant to the transaction and binds it to the key', async () => {
    const { reserve, service } = createBoundary();
    await service.create(COMMAND, AUTHENTICATION);
    await service.create(
      { ...COMMAND, consultantId: 'consultant_001' },
      AUTHENTICATION
    );
    const [plain, named] = reserve.mock.calls as unknown as [
      [{ idempotency: { recordId: string; requestHash: string } }],
      [
        { idempotency: { recordId: string; requestHash: string } },
        unknown,
        unknown
      ]
    ];
    expect(named[2]).toMatchObject({ consultantId: 'consultant_001' });
    // The domain request feeds the outbox job, so it must not carry the id.
    expect(JSON.stringify(named[0])).not.toContain('consultant_001');
    expect(named[0].idempotency.recordId).toBe(plain[0].idempotency.recordId);
    expect(named[0].idempotency.requestHash).not.toBe(
      plain[0].idempotency.requestHash
    );
  });

  it('shows an assigned consultant to staff, inactive or not, and never to the patient', async () => {
    const patients = new InMemoryPatientDirectory();
    const row = {
      patientId: 'patient_opaque_001',
      slotId: 'slot_001',
      bookingKind: 'initial' as const,
      status: 'confirmed' as const
    };
    patients.appointments = [
      {
        ...row,
        appointmentId: 'appointment_named',
        startsAt: '2026-07-25T04:00:00.000Z',
        consultantId: 'consultant_inactive_001'
      },
      {
        ...row,
        appointmentId: 'appointment_unreadable',
        startsAt: '2026-07-25T04:30:00.000Z',
        consultantId: 'consultant_unreadable_001'
      },
      {
        ...row,
        appointmentId: 'appointment_plain',
        startsAt: '2026-07-25T05:00:00.000Z'
      }
    ];
    const { readConsultantNames, service } = createBoundService(patients);

    const clinic = await service.list('clinic', STAFF);
    expect(clinic.appointments.map((item) => item.consultant)).toEqual([
      { consultantId: 'consultant_inactive_001', displayName: '林虛構' },
      // Assigned but the name cannot be read: still told apart from none.
      { consultantId: 'consultant_unreadable_001' },
      undefined
    ]);
    expect(readConsultantNames).toHaveBeenCalledTimes(1);

    const mine = await service.list('mine', AUTHENTICATION);
    expect(mine.appointments).toHaveLength(3);
    expect(JSON.stringify(mine)).not.toMatch(/consultant|林虛構/);
    expect(readConsultantNames).toHaveBeenCalledTimes(1);
  });

  it('keeps the consultant out of a patient reading one appointment', async () => {
    const { read, service } = createBoundary();
    read.mockResolvedValueOnce({
      appointmentId: 'appointment_server_001',
      patientId: 'patient_opaque_001',
      slotId: 'slot_001',
      bookingKind: 'initial',
      status: 'confirmed',
      startsAt: '2026-07-25T04:00:00.000Z',
      consultantId: 'consultant_inactive_001'
    });
    expect(
      JSON.stringify(
        await service.get('appointment_server_001', AUTHENTICATION)
      )
    ).not.toMatch(/consultant|林虛構/);
  });

  it('sets and clears the patient flag after role authorization, without reading the appointment', async () => {
    const { assertCanSetPatientFlag, read, service, setPatientFlag } =
      createBoundary();
    for (const command of [
      {
        flagged: true as const,
        reason: '合成原因甲',
        idempotencyKey: 'flag_request_0001'
      },
      { flagged: false as const, idempotencyKey: 'flag_request_0001' }
    ])
      await expect(
        service.setPatientFlag('appointment_server_001', command, STAFF)
      ).resolves.toEqual({
        appointmentId: 'appointment_server_001',
        flagged: command.flagged
      });
    expect(assertCanSetPatientFlag).toHaveBeenCalledWith(STAFF);
    expect(read).not.toHaveBeenCalled();
    // The reason goes to storage with the mark, never into the audit context.
    const [setRequest, clearRequest] = setPatientFlag.mock.calls.map(
      ([request]) => request
    );
    expect(setRequest).toMatchObject({ flagged: true, reason: '合成原因甲' });
    expect(clearRequest).not.toHaveProperty('reason');
    expect(JSON.stringify(setRequest?.audit)).not.toContain('合成原因甲');
    // Same key with other content must not share a fingerprint.
    const [set, cleared] = [setRequest?.idempotency, clearRequest?.idempotency];
    expect(set?.recordId).toBe(cleared?.recordId);
    expect(set?.requestHash).not.toBe(cleared?.requestHash);
  });

  it('gives the same mark with another reason another fingerprint', async () => {
    const { service, setPatientFlag } = createBoundary();
    for (const reason of ['合成原因甲', '合成原因乙'])
      await service.setPatientFlag(
        'appointment_server_001',
        { flagged: true, reason, idempotencyKey: 'flag_request_0001' },
        STAFF
      );
    const [first, second] = setPatientFlag.mock.calls.map(
      ([request]) => request.idempotency
    );
    expect(first?.recordId).toBe(second?.recordId);
    expect(first?.requestHash).not.toBe(second?.requestHash);
  });

  it('does not touch storage when patient flag authorization denies', async () => {
    const { assertCanSetPatientFlag, read, service, setPatientFlag } =
      createBoundary();
    assertCanSetPatientFlag.mockRejectedValueOnce(new Error('denied'));
    await expect(
      service.setPatientFlag(
        'appointment_server_001',
        {
          flagged: true,
          reason: '合成原因甲',
          idempotencyKey: 'flag_request_0001'
        },
        STAFF
      )
    ).rejects.toThrow('denied');
    expect(setPatientFlag).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('settles an identity review after role authorization, returning no private field', async () => {
    const {
      assertCanResolveIdentityReview,
      read,
      resolveIdentityReview,
      service
    } = createBoundary();
    await expect(
      service.resolveIdentityReview(
        'appointment_server_001',
        {
          outcome: 'not_same_person',
          reasonCode: 'identity_never_visited',
          idempotencyKey: 'identity_review_0001'
        },
        STAFF
      )
    ).resolves.toStrictEqual({
      appointmentId: 'appointment_server_001',
      outcome: 'not_same_person'
    });
    expect(assertCanResolveIdentityReview).toHaveBeenCalledWith(STAFF);
    expect(read).not.toHaveBeenCalled();
    expect(resolveIdentityReview.mock.calls[0]?.[0]).toMatchObject({
      appointmentId: 'appointment_server_001',
      outcome: 'not_same_person',
      audit: { reasonCode: 'identity_never_visited' }
    });
  });

  it('gives the same identity review key another fingerprint for another outcome or reason', async () => {
    const { resolveIdentityReview, service } = createBoundary();
    const key = { idempotencyKey: 'identity_review_0001' };
    for (const command of [
      {
        ...key,
        outcome: 'not_same_person' as const,
        reasonCode: 'identity_never_visited' as const
      },
      {
        ...key,
        outcome: 'not_same_person' as const,
        reasonCode: 'identity_details_differ' as const
      },
      {
        ...key,
        outcome: 'old_record_deleted' as const,
        reasonCode: 'identity_deleted_on_request' as const
      }
    ])
      await service.resolveIdentityReview(
        'appointment_server_001',
        command,
        STAFF
      );
    const contexts = resolveIdentityReview.mock.calls.map(
      ([request]) => request.idempotency
    );
    expect(new Set(contexts.map((context) => context.recordId)).size).toBe(1);
    expect(new Set(contexts.map((context) => context.requestHash)).size).toBe(
      3
    );
  });

  it('does not touch storage when identity review authorization denies', async () => {
    const {
      assertCanResolveIdentityReview,
      read,
      resolveIdentityReview,
      service
    } = createBoundary();
    assertCanResolveIdentityReview.mockRejectedValueOnce(new Error('denied'));
    await expect(
      service.resolveIdentityReview(
        'appointment_server_001',
        {
          outcome: 'not_same_person',
          reasonCode: 'identity_never_visited',
          idempotencyKey: 'identity_review_0001'
        },
        STAFF
      )
    ).rejects.toThrow('denied');
    expect(resolveIdentityReview).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('shows the flag on every booking of the person to staff, never to the patient', async () => {
    const patients = new InMemoryPatientDirectory();
    const row = {
      slotId: 'slot_001',
      bookingKind: 'initial' as const,
      status: 'confirmed' as const
    };
    const person = { name: '合成患者甲', phoneDigits: '99999999' };
    patients.appointments = [
      ['appointment_1', 'patient_opaque_001'],
      ['appointment_2', 'patient_opaque_001'],
      ['appointment_3', 'patient_plain'],
      ['appointment_4', 'patient_nameless']
    ].map(([appointmentId, patientId], index) => ({
      ...row,
      appointmentId: appointmentId!,
      patientId: patientId!,
      startsAt: `2026-07-25T0${index + 4}:00:00.000Z`
    }));
    patients.patients.set('patient_plain', person);
    patients.patients.set('patient_opaque_001', person);
    const { service } = createBoundService(patients);
    const mineBefore = await service.list('mine', AUTHENTICATION);

    patients.patients.set('patient_opaque_001', {
      ...person,
      patientFlaggedAt: '2026-07-20T00:00:00.000Z',
      patientFlagReason: '合成原因甲'
    });
    const readContacts = vi.spyOn(patients, 'readContacts');
    const clinic = await service.list('clinic', STAFF);
    expect(
      clinic.appointments.map((item) => [
        item.patientFlagged,
        item.patientFlagReason,
        item.patient
      ])
    ).toEqual([
      [true, '合成原因甲', { name: '合成患者甲', phone: '99999999' }],
      [true, '合成原因甲', { name: '合成患者甲', phone: '99999999' }],
      [undefined, undefined, { name: '合成患者甲', phone: '99999999' }],
      [undefined, undefined, undefined]
    ]);
    expect(clinic.appointments[2]).not.toHaveProperty('patientFlagged');
    expect(clinic.appointments[2]).not.toHaveProperty('patientFlagReason');
    expect(readContacts).toHaveBeenCalledTimes(1);

    const mine = await service.list('mine', AUTHENTICATION);
    expect(mine.appointments).toHaveLength(2);
    expect(mine).toEqual(mineBefore);
    expect(JSON.stringify(mine)).not.toMatch(/flag|合成原因甲/i);
  });

  it('shows a mark made before reasons existed without a reason, and no reason without a mark', async () => {
    const patients = new InMemoryPatientDirectory();
    patients.appointments = [
      ['appointment_1', 'patient_old_mark'],
      ['appointment_2', 'patient_cleared']
    ].map(([appointmentId, patientId], index) => ({
      appointmentId: appointmentId!,
      patientId: patientId!,
      slotId: 'slot_001',
      bookingKind: 'initial' as const,
      status: 'confirmed' as const,
      startsAt: `2026-07-25T0${index + 4}:00:00.000Z`
    }));
    patients.patients.set('patient_old_mark', {
      name: '合成患者甲',
      patientFlaggedAt: '2026-07-20T00:00:00.000Z'
    });
    // A reason left on a record without its time is not shown.
    patients.patients.set('patient_cleared', {
      name: '合成患者乙',
      patientFlagReason: '合成原因甲'
    });
    const { service } = createBoundService(patients);
    const { appointments } = await service.list('clinic', STAFF);
    expect(appointments[0]).toMatchObject({ patientFlagged: true });
    expect(appointments[0]).not.toHaveProperty('patientFlagReason');
    expect(JSON.stringify(appointments[1])).not.toMatch(/flag|合成原因甲/i);
  });

  it('never puts a mark or its reason in what a patient gets back from a booking, a move or a read', async () => {
    const patients = new InMemoryPatientDirectory();
    patients.patients.set('patient_opaque_001', {
      name: '合成患者甲',
      phoneDigits: '99999999',
      patientFlaggedAt: '2026-07-20T00:00:00.000Z',
      patientFlagReason: '合成原因甲'
    });
    patients.appointments = [OPEN_RECORD];
    const { service } = createBoundService(patients);
    const answers = [
      await service.create(COMMAND, AUTHENTICATION),
      await service.reschedule(
        'appointment_server_001',
        RESCHEDULE_COMMAND,
        AUTHENTICATION
      ),
      await service.get('appointment_server_001', AUTHENTICATION),
      await service.list('mine', AUTHENTICATION)
    ];
    expect(answers[0]).toMatchObject({ status: 'confirmed' });
    expect(JSON.stringify(answers)).not.toMatch(/flag|合成原因甲/i);
  });

  it('records a missing card under the completion authority', async () => {
    const { assertCanComplete, setNhiCardMissing, service } = createBoundary();

    await expect(
      service.setNhiCardMissing(
        'appointment_server_001',
        { idempotencyKey: 'nhi_card_request_0001', nhiCardMissing: false },
        STAFF
      )
    ).resolves.toEqual({
      appointmentId: 'appointment_server_001',
      nhiCardMissing: false
    });
    expect(assertCanComplete).toHaveBeenCalled();
    expect(setNhiCardMissing.mock.calls[0]?.[0]).toMatchObject({
      appointmentId: 'appointment_server_001',
      nhiCardMissing: false
    });
  });

  it('does not touch storage when completion authority is denied', async () => {
    const { assertCanComplete, read, setNhiCardMissing, service } =
      createBoundary();
    assertCanComplete.mockRejectedValueOnce(new Error('denied'));

    await expect(
      service.setNhiCardMissing(
        'appointment_server_001',
        { idempotencyKey: 'nhi_card_request_0001', nhiCardMissing: true },
        STAFF
      )
    ).rejects.toThrow('denied');
    expect(read).not.toHaveBeenCalled();
    expect(setNhiCardMissing).not.toHaveBeenCalled();
  });

  it('does not touch storage when note authorization denies', async () => {
    const { assertCanUpdateNotes, updateNotes, service } = createBoundary();
    assertCanUpdateNotes.mockRejectedValueOnce(new Error('denied'));

    await expect(
      service.updateNotes(
        'appointment_server_001',
        { idempotencyKey: 'notes_request_0001', noteTags: [], noteText: '' },
        STAFF
      )
    ).rejects.toThrow('denied');
    expect(updateNotes).not.toHaveBeenCalled();
  });

  it('lets a manager delete with a closed reason code after authorization', async () => {
    const { assertCanDelete, deleteAppointment, service } = createBoundary();

    await expect(
      service.delete(
        'appointment_server_001',
        DELETE_COMMAND,
        'reauth_token_alpha',
        STAFF
      )
    ).resolves.toEqual({
      appointmentId: 'appointment_server_001',
      deleted: true,
      auditEventId: 'audit_appointment_server_001_deleted_key'
    });
    expect(assertCanDelete).toHaveBeenCalledWith(STAFF);
    expect(deleteAppointment.mock.calls[0]?.[0]).toMatchObject({
      appointmentId: 'appointment_server_001',
      audit: { reasonCode: 'created_in_error' }
    });
  });

  it.each([undefined, 'reauth_token_beta'])(
    'refuses a deletion with re-login token %j as 403 and writes nothing',
    async (token) => {
      const { deleteAppointment, service } = createBoundary();

      await expect(
        service.delete('appointment_server_001', DELETE_COMMAND, token, STAFF)
      ).rejects.toMatchObject({ apiCode: 'AUTHORIZATION_DENIED' });
      expect(deleteAppointment).not.toHaveBeenCalled();
    }
  );

  it('corrects a no-show with the server role, the closed reason and a scoped idempotency key', async () => {
    const { assertCanCorrectNoShow, correctNoShow, service } = createBoundary();
    const command = {
      idempotencyKey: 'correct_no_show_0001',
      restoreTo: 'confirmed' as const,
      reasonCode: 'no_show_staff_error' as const
    };

    await expect(
      service.correctNoShow('appointment_server_001', command, STAFF)
    ).resolves.toEqual({
      appointmentId: 'appointment_server_001',
      status: 'confirmed'
    });
    expect(assertCanCorrectNoShow).toHaveBeenCalledWith(STAFF);
    const request = correctNoShow.mock.calls[0]?.[0] as unknown as {
      audit: { actorRole: string; reasonCode: string };
      idempotency: { scope: string };
    };
    expect(request.audit).toMatchObject({
      actorRole: STAFF.actorRole,
      reasonCode: 'no_show_staff_error'
    });
    expect(request.idempotency.scope).toBe(
      'appointment:appointment_server_001:correct-no-show'
    );
    expect(NoShowCorrectionReasonSchema.options).toEqual([
      ...NO_SHOW_CORRECTION_REASONS
    ]);
  });

  it('does not touch storage when the no-show correction is denied', async () => {
    const { assertCanCorrectNoShow, correctNoShow, service } = createBoundary();
    assertCanCorrectNoShow.mockRejectedValueOnce(new Error('denied'));

    await expect(
      service.correctNoShow(
        'appointment_server_001',
        {
          idempotencyKey: 'correct_no_show_0002',
          restoreTo: 'arrived',
          reasonCode: 'no_show_patient_arrived_late'
        },
        STAFF
      )
    ).rejects.toThrow('denied');
    expect(correctNoShow).not.toHaveBeenCalled();
  });

  it('corrects an arrival with the server role, the closed reason and a scoped idempotency key', async () => {
    const { assertCanCorrectArrival, correctArrival, service } =
      createBoundary();
    const command = {
      idempotencyKey: 'correct_arrival_request',
      reasonCode: 'arrival_not_yet_here' as const
    };

    await expect(
      service.correctArrival('appointment_server_001', command, STAFF)
    ).resolves.toEqual({
      appointmentId: 'appointment_server_001',
      status: 'confirmed'
    });
    expect(assertCanCorrectArrival).toHaveBeenCalledWith(STAFF);
    const request = correctArrival.mock.calls[0]?.[0];
    expect(request?.audit).toMatchObject({
      actorRole: STAFF.actorRole,
      reasonCode: 'arrival_not_yet_here'
    });
    expect(request?.idempotency.scope).toBe(
      'appointment:appointment_server_001:correct-arrival'
    );
    expect([...ARRIVAL_CORRECTION_REASONS]).toEqual(
      ArrivalCorrectionReasonSchema.options
    );
  });

  it('passes on whether the arrival correction put a call back', async () => {
    const { correctArrival, service } = createBoundary();
    correctArrival.mockResolvedValueOnce({
      appointmentId: 'appointment_server_001',
      contactReopened: true,
      replayed: false,
      status: 'confirmed'
    });

    await expect(
      service.correctArrival(
        'appointment_server_001',
        {
          idempotencyKey: 'correct_arrival_contact',
          reasonCode: 'arrival_wrong_patient'
        },
        STAFF
      )
    ).resolves.toMatchObject({ contactReopened: true });
  });

  it('does not touch storage when the arrival correction is denied', async () => {
    const { assertCanCorrectArrival, correctArrival, service } =
      createBoundary();
    assertCanCorrectArrival.mockRejectedValueOnce(new Error('denied'));

    await expect(
      service.correctArrival(
        'appointment_server_001',
        {
          idempotencyKey: 'correct_arrival_denied',
          reasonCode: 'arrival_wrong_patient'
        },
        STAFF
      )
    ).rejects.toThrow('denied');
    expect(correctArrival).not.toHaveBeenCalled();
  });

  it('does not persist deletion when authorization denies', async () => {
    const { assertCanDelete, deleteAppointment, service } = createBoundary();
    assertCanDelete.mockRejectedValueOnce(new Error('denied'));

    await expect(
      service.delete(
        'appointment_server_001',
        DELETE_COMMAND,
        'reauth_token_alpha',
        STAFF
      )
    ).rejects.toThrow('denied');
    expect(deleteAppointment).not.toHaveBeenCalled();
  });
});

const SYNTHETIC_INTAKE = {
  name: '合成患者甲',
  phone: '0912000001',
  birthDate: '--01-15',
  nationality: 'domestic' as const,
  privacyConsent: true as const
};

describe('accountless intake, return lookup and follow-up lineage', () => {
  const anonymous = {
    actorId: 'anonymous',
    actorRole: 'patient'
  } as const;

  it('creates from intake without an account and reuses the same patientId', async () => {
    const patients = new InMemoryPatientDirectory();
    let n = 0;
    const { reserve, service } = createBoundService(
      patients,
      () => `opaque_${++n}`
    );

    await service.create({ ...COMMAND, intake: SYNTHETIC_INTAKE }, anonymous);
    await service.create(
      {
        ...COMMAND,
        idempotencyKey: 'booking_request_0002',
        intake: SYNTHETIC_INTAKE
      },
      anonymous
    );

    expect(patients.createdPatientCount).toBe(1);
    expect(reserve.mock.calls[0]?.[0]).toMatchObject({
      patientId: reserve.mock.calls[1]?.[0].patientId
    });
  });

  it.each(['authorization', 'reservation'] as const)(
    'does not persist prepared intake when %s fails (K2)',
    async (boundary) => {
      const patients = new InMemoryPatientDirectory();
      const prepareIntake = vi.spyOn(patients, 'prepareIntake');
      const resolveFromIntake = vi.spyOn(patients, 'resolveFromIntake');
      const { assertCanCreate, reserve, service } =
        createBoundService(patients);
      const failure = new Error('synthetic create failure');
      if (boundary === 'authorization') {
        assertCanCreate.mockRejectedValueOnce(failure);
      } else {
        reserve.mockRejectedValueOnce(failure);
      }

      await expect(
        service.create({ ...COMMAND, intake: SYNTHETIC_INTAKE }, anonymous)
      ).rejects.toBe(failure);

      // Authorization is judged before the identity is read (PAT-01).
      expect(prepareIntake).toHaveBeenCalledTimes(
        boundary === 'reservation' ? 1 : 0
      );
      expect(resolveFromIntake).not.toHaveBeenCalled();
      expect(patients.createdPatientCount).toBe(0);
      expect(patients.patients.size).toBe(0);
      expect(patients.lookup.size).toBe(0);
      expect(patients.sessions.size).toBe(0);
      expect(reserve).toHaveBeenCalledTimes(boundary === 'reservation' ? 1 : 0);
    }
  );

  it('retries a failed reservation without an orphan patient or index (K2)', async () => {
    const patients = new InMemoryPatientDirectory();
    let n = 0;
    const { reserve, service } = createBoundService(
      patients,
      () => `opaque_${++n}`
    );
    const command = { ...COMMAND, intake: SYNTHETIC_INTAKE };
    const failure = new Error('synthetic reservation failure');
    reserve.mockRejectedValueOnce(failure);

    await expect(service.create(command, anonymous)).rejects.toBe(failure);
    expect(patients.patients.size).toBe(0);
    expect(patients.lookup.size).toBe(0);

    await expect(service.create(command, anonymous)).resolves.toMatchObject({
      status: 'confirmed'
    });
    const patientId = reserve.mock.calls[1]?.[0].patientId;
    expect(reserve).toHaveBeenCalledTimes(2);
    expect(patients.createdPatientCount).toBe(1);
    expect([...patients.patients.keys()]).toEqual([patientId]);
    expect([...patients.lookup.values()]).toEqual([[patientId]]);
    expect(patients.sessions.size).toBe(0);
  });

  it('refuses an anonymous intake that cannot become a request before reading any patient', async () => {
    const patients = new InMemoryPatientDirectory();
    const prepareIntake = vi.spyOn(patients, 'prepareIntake');
    const { service } = createBoundService(patients);

    await expect(
      service.create(
        {
          ...COMMAND,
          intake: SYNTHETIC_INTAKE,
          serviceIds: ['a', 'b', 'c', 'd', 'e'].map((id) => `service_${id}`)
        },
        anonymous
      )
    ).rejects.toMatchObject({ code: 'INVALID_VALUE' });
    expect(prepareIntake).not.toHaveBeenCalled();
  });

  it('fails closed when an anonymous intake has no limiter', async () => {
    const patients = new InMemoryPatientDirectory();
    const prepareIntake = vi.spyOn(patients, 'prepareIntake');
    const service = new AppointmentApplicationService(
      {} as AppointmentRepositoryPort,
      createRbacAppointmentPolicy(() => 'patient'),
      { next: () => 'id' },
      { nowUtc: () => '2026-07-23T14:30:00.000Z' },
      { next: () => 'corr' },
      patients,
      undefined,
      firebaseModeGate()
    );

    await expect(
      service.create({ ...COMMAND, intake: SYNTHETIC_INTAKE }, anonymous)
    ).rejects.toMatchObject({ apiCode: 'SERVICE_UNAVAILABLE' });
    expect(prepareIntake).not.toHaveBeenCalled();
  });

  it('does not use matching intake as return identity even with entitlement (K2)', async () => {
    const patients = new InMemoryPatientDirectory();
    const { assertCanCreate, reserve, service, time } =
      createBoundService(patients);
    const patientId = await patients.resolveFromIntake(
      SYNTHETIC_INTAKE,
      time.nowUtc,
      () => 'patient_seed_001'
    );
    patients.followUp.set(patientId, {
      required: true,
      sourceAppointmentId: 'appointment_source_001',
      sourceFollowUpId: 'follow_up_001'
    });
    const prepareIntake = vi.spyOn(patients, 'prepareIntake');
    const resolveFromIntake = vi.spyOn(patients, 'resolveFromIntake');
    const readFollowUpState = vi.spyOn(patients, 'readFollowUpState');

    await expect(
      service.create(
        { ...COMMAND, bookingKind: 'follow_up', intake: SYNTHETIC_INTAKE },
        anonymous
      )
    ).rejects.toBeInstanceOf(MissingVerifiedPatientError);

    expect(prepareIntake).not.toHaveBeenCalled();
    expect(resolveFromIntake).not.toHaveBeenCalled();
    expect(readFollowUpState).not.toHaveBeenCalled();
    expect(assertCanCreate).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(patients.createdPatientCount).toBe(1);
    expect([...patients.patients.keys()]).toEqual([patientId]);
    expect([...patients.lookup.values()]).toEqual([[patientId]]);
    expect(patients.sessions.size).toBe(0);
  });

  it('answers a signed-in staff follow-up intake with a 4xx domain error, not 401', async () => {
    const patients = new InMemoryPatientDirectory();
    const { reserve, service } = createBoundService(patients);
    const staff: AuthenticationContext = {
      actorId: 'staff_opaque_001',
      actorRole: 'front_desk'
    };
    const failure = await service
      .create(
        { ...COMMAND, bookingKind: 'follow_up', intake: SYNTHETIC_INTAKE },
        staff
      )
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: 'BOOKING_KIND_MISMATCH',
      reason: 'FOLLOW_UP_NEEDS_PATIENT_LIST'
    });
    expect(failure).not.toBeInstanceOf(MissingVerifiedPatientError);
    expect(reserve).not.toHaveBeenCalled();
  });

  describe('a patient from before the system (OWNER-ANSWERS-2026-12-17)', () => {
    const PRE_LAUNCH = {
      ...COMMAND,
      bookingKind: 'follow_up' as const,
      intake: SYNTHETIC_INTAKE,
      preLaunchPatient: true as const
    };
    const counter = (actorRole: string): AuthenticationContext => ({
      actorId: 'staff_opaque_001',
      actorRole
    });

    it.each(['front_desk', 'manager', 'system_admin'])(
      'lets %s book a follow-up from intake, marked in the audit context and the options',
      async (role) => {
        const patients = new InMemoryPatientDirectory();
        const { reserve, service } = createBoundService(patients);
        await expect(
          service.create(PRE_LAUNCH, counter(role))
        ).resolves.toMatchObject({ status: 'confirmed' });
        expect(reserve).toHaveBeenCalledTimes(1);
        const [request, , options] = reserve.mock.calls[0] ?? [];
        expect(options).toMatchObject({ preLaunchPatient: true });
        expect(request?.audit.reasonCode).toBe('pre_launch_patient');
        expect(request?.bookingKind).toBe('follow_up');
        expect(patients.createdPatientCount).toBe(1);
        // The marker is a code: nothing about the person is in the audit.
        expect(JSON.stringify(request?.audit)).not.toMatch(/合成|0912|01-15/);
      }
    );

    it('keeps the ordinary create free of the marker', async () => {
      const { reserve, service } = createBoundService(
        new InMemoryPatientDirectory()
      );
      await service.create(
        { ...COMMAND, intake: SYNTHETIC_INTAKE },
        counter('front_desk')
      );
      const [request, , options] = reserve.mock.calls[0] ?? [];
      expect(request?.audit.reasonCode).toBeNull();
      expect(options).not.toHaveProperty('preLaunchPatient');
    });

    it('is a different request from the same key without the marker', () => {
      const base = {
        key: 'booking_request_0001',
        actorId: 'staff_opaque_001',
        patientId: 'patient_opaque_001',
        slotId: 'slot_001',
        bookingKind: 'follow_up' as const,
        itemId: 'service_consult'
      };
      const marked = createAppointmentIdempotency({
        ...base,
        preLaunchPatient: true
      });
      const plain = createAppointmentIdempotency(base);
      expect(marked.recordId).toBe(plain.recordId);
      expect(marked.requestHash).not.toBe(plain.requestHash);
    });

    it.each([
      ['a verified patient', { ...AUTHENTICATION, actorRole: 'patient' }],
      ['an anonymous caller', { actorId: 'anonymous', actorRole: 'patient' }]
    ])(
      'refuses %s before the directory, the role check or storage is touched',
      async (_name, caller) => {
        const patients = new InMemoryPatientDirectory();
        const prepareIntake = vi.spyOn(patients, 'prepareIntake');
        const { assertCanCreate, reserve, service } =
          createBoundService(patients);
        await expect(service.create(PRE_LAUNCH, caller)).rejects.toBeInstanceOf(
          AuthorizationDeniedError
        );
        expect(prepareIntake).not.toHaveBeenCalled();
        expect(assertCanCreate).not.toHaveBeenCalled();
        expect(reserve).not.toHaveBeenCalled();
      }
    );

    it('stops a role the policy refuses before the directory is read', async () => {
      const patients = new InMemoryPatientDirectory();
      const prepareIntake = vi.spyOn(patients, 'prepareIntake');
      const { assertCanCreate, reserve, service } =
        createBoundService(patients);
      assertCanCreate.mockRejectedValueOnce(new AuthorizationDeniedError());
      await expect(
        service.create(PRE_LAUNCH, counter('consultant'))
      ).rejects.toBeInstanceOf(AuthorizationDeniedError);
      expect(prepareIntake).not.toHaveBeenCalled();
      expect(reserve).not.toHaveBeenCalled();
    });

    it('does not stand in for an entitlement a recorded round has used up', async () => {
      const patients = new InMemoryPatientDirectory();
      const { service } = createBoundService(patients);
      await service.create(PRE_LAUNCH, counter('front_desk'));
      const [patientId] = [...patients.patients.keys()];
      patients.followUp.set(patientId ?? '', {
        required: false,
        sourceAppointmentId: 'appointment_recorded'
      });
      await expect(
        service.create(
          { ...PRE_LAUNCH, idempotencyKey: 'booking_request_0002' },
          counter('front_desk')
        )
      ).rejects.toMatchObject({ code: 'FOLLOW_UP_NOT_ENTITLED' });
    });
  });

  describe('taking over a hand-made Calendar event (O10-O12)', () => {
    const TAKEOVER = {
      ...COMMAND,
      intake: SYNTHETIC_INTAKE,
      calendarCandidateId: 'candidate_opaque_001'
    };
    const staff = (actorRole: string): AuthenticationContext => ({
      actorId: 'staff_opaque_001',
      actorRole
    });

    it.each(['front_desk', 'manager', 'system_admin'])(
      'lets %s name the candidate: it reaches the transaction as an option',
      async (role) => {
        const { reserve, service } = createBoundService(
          new InMemoryPatientDirectory()
        );
        await service.create(TAKEOVER, staff(role));
        const [, , options] = reserve.mock.calls[0] ?? [];
        expect(options).toMatchObject({
          calendarCandidateId: 'candidate_opaque_001'
        });
      }
    );

    it('keeps the ordinary create free of it', async () => {
      const { reserve, service } = createBoundService(
        new InMemoryPatientDirectory()
      );
      await service.create(
        { ...COMMAND, intake: SYNTHETIC_INTAKE },
        staff('front_desk')
      );
      const [, , options] = reserve.mock.calls[0] ?? [];
      expect(options).not.toHaveProperty('calendarCandidateId');
    });

    it.each([
      ['a verified patient', { ...AUTHENTICATION, actorRole: 'patient' }],
      ['an anonymous caller', { actorId: 'anonymous', actorRole: 'patient' }],
      ['a consultant', staff('consultant')],
      ['a booking assistant', staff('booking_assistant')],
      ['an unknown role', staff('unknown_role')]
    ])(
      'refuses %s before the directory, the role check or storage is touched',
      async (_name, caller) => {
        const patients = new InMemoryPatientDirectory();
        const prepareIntake = vi.spyOn(patients, 'prepareIntake');
        const { assertCanCreate, reserve, service } =
          createBoundService(patients);
        await expect(service.create(TAKEOVER, caller)).rejects.toBeInstanceOf(
          AuthorizationDeniedError
        );
        expect(prepareIntake).not.toHaveBeenCalled();
        expect(assertCanCreate).not.toHaveBeenCalled();
        expect(reserve).not.toHaveBeenCalled();
      }
    );

    it('is a different request from the same key for another event or none', () => {
      const base = {
        key: 'booking_request_0001',
        actorId: 'staff_opaque_001',
        patientId: 'patient_opaque_001',
        slotId: 'slot_001',
        bookingKind: 'initial' as const,
        itemId: 'service_consult'
      };
      const plain = createAppointmentIdempotency(base);
      const first = createAppointmentIdempotency({
        ...base,
        calendarCandidateId: 'candidate_opaque_001'
      });
      const second = createAppointmentIdempotency({
        ...base,
        calendarCandidateId: 'candidate_opaque_002'
      });
      expect(first.recordId).toBe(plain.recordId);
      expect(first.requestHash).not.toBe(plain.requestHash);
      expect(first.requestHash).not.toBe(second.requestHash);
    });
  });

  it('requires existing verified identity before resolving follow-up intake', async () => {
    const patients = new InMemoryPatientDirectory();
    const resolveFromIntake = vi.spyOn(patients, 'resolveFromIntake');
    const { reserve, service } = createBoundService(patients);
    await expect(
      service.create(
        { ...COMMAND, bookingKind: 'follow_up', intake: SYNTHETIC_INTAKE },
        anonymous
      )
    ).rejects.toBeInstanceOf(MissingVerifiedPatientError);
    expect(resolveFromIntake).not.toHaveBeenCalled();
    expect(patients.createdPatientCount).toBe(0);
    expect(reserve).not.toHaveBeenCalled();
  });

  it('rejects intake alongside a verified patient before resolution or reservation', async () => {
    const patients = new InMemoryPatientDirectory();
    const resolveFromIntake = vi.spyOn(patients, 'resolveFromIntake');
    const { assertCanCreate, reserve, service } = createBoundService(patients);
    const verifiedPatient: AuthenticationContext = {
      actorId: 'patient_opaque_001',
      actorRole: 'patient',
      verifiedPatientId: 'patient_opaque_001'
    };

    await expect(
      service.create({ ...COMMAND, intake: SYNTHETIC_INTAKE }, verifiedPatient)
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
    expect(resolveFromIntake).not.toHaveBeenCalled();
    expect(assertCanCreate).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
  });

  it('denies a signed-in actor without create permission before reading the directory', async () => {
    const staff: AuthenticationContext = {
      actorId: 'actor_verified_003',
      actorRole: 'test_unpermitted_role'
    };
    const outcomes: unknown[] = [];
    for (const seeded of [false, true]) {
      const patients = new InMemoryPatientDirectory();
      if (seeded) {
        // Same phone and month-day under another name: an anonymous intake
        // would answer 409 PATIENT_IDENTITY_AMBIGUOUS here.
        await patients.resolveFromIntake(
          { ...SYNTHETIC_INTAKE, name: '合成患者乙' },
          '2026-07-23T14:30:00.000Z',
          () => 'patient_seed_002'
        );
      }
      const before = {
        patients: patients.patients.size,
        lookup: patients.lookup.size
      };
      const prepareIntake = vi.spyOn(patients, 'prepareIntake');
      const resolveFromIntake = vi.spyOn(patients, 'resolveFromIntake');
      const { assertCanCreate, reserve, service } =
        createBoundService(patients);
      assertCanCreate.mockRejectedValue(new AuthorizationDeniedError());

      outcomes.push(
        await service
          .create({ ...COMMAND, intake: SYNTHETIC_INTAKE }, staff)
          .catch((error: unknown) => error)
      );
      expect(prepareIntake).not.toHaveBeenCalled();
      expect(resolveFromIntake).not.toHaveBeenCalled();
      expect(reserve).not.toHaveBeenCalled();
      expect({
        patients: patients.patients.size,
        lookup: patients.lookup.size
      }).toEqual(before);
    }
    expect(outcomes[0]).toBeInstanceOf(AuthorizationDeniedError);
    expect(outcomes[1]).toBeInstanceOf(AuthorizationDeniedError);
  });

  it('still resolves intake for a staff-only new booking', async () => {
    const patients = new InMemoryPatientDirectory();
    let n = 0;
    const { assertCanCreate, reserve, service } = createBoundService(
      patients,
      () => `opaque_${++n}`
    );
    const staff: AuthenticationContext = {
      actorId: 'actor_verified_002',
      actorRole: 'test_front_desk'
    };
    const command = { ...COMMAND, intake: SYNTHETIC_INTAKE };

    await expect(service.create(command, staff)).resolves.toMatchObject({
      status: 'confirmed'
    });

    expect(assertCanCreate).toHaveBeenCalledWith(
      { ...staff, verifiedPatientId: 'opaque_1' },
      command
    );
    expect(reserve).toHaveBeenCalledWith(
      expect.objectContaining({
        patientId: 'opaque_1',
        audit: expect.objectContaining({ actorId: 'actor_verified_002' })
      }),
      expect.objectContaining({
        patientId: 'opaque_1',
        intake: SYNTHETIC_INTAKE
      }),
      expect.anything()
    );
    expect(patients.createdPatientCount).toBe(1);
  });

  it('keeps a maintenance session class through a staff intake booking (MAINTAINER-USAGE-2026-12-15)', async () => {
    const patients = new InMemoryPatientDirectory();
    let n = 0;
    const { reserve, service } = createBoundService(
      patients,
      () => `opaque_${++n}`
    );
    const staff: AuthenticationContext = {
      actorId: 'actor_verified_002',
      actorRole: 'test_front_desk',
      usageClass: 'maintenance'
    };

    await service.create({ ...COMMAND, intake: SYNTHETIC_INTAKE }, staff);

    expect(reserve).toHaveBeenCalledWith(
      expect.objectContaining({ patientId: 'opaque_1' }),
      expect.objectContaining({ intake: SYNTHETIC_INTAKE }),
      expect.objectContaining({ usageClass: 'maintenance' })
    );
  });

  it('returns a generic miss for an unknown lookup and does not enumerate', async () => {
    const patients = new InMemoryPatientDirectory();
    const { service } = createBoundService(patients);
    const failures: string[] = [];

    await expect(
      service.lookupReturn(
        { phone: '0912000001', birthDate: '--01-15' },
        '198.51.100.10',
        {
          assertLookupAllowed: (id, ip, phoneId) => {
            failures.push(`${id}:${ip}:${phoneId}`);
            return Promise.resolve(() => Promise.resolve());
          },
          assertLookupFailure: (id, ip) => {
            failures.push(`${id}:${ip}`);
            return Promise.resolve();
          }
        }
      )
    ).rejects.toMatchObject({ code: 'APPOINTMENT_NOT_FOUND' });
    expect(failures).toHaveLength(2);
    expect(failures.join()).not.toMatch(/0912|01-15/);
  });

  it('releases the phone slot only after a found lookup and ignores a release error', async () => {
    const patients = new InMemoryPatientDirectory();
    let n = 0;
    const { service } = createBoundService(patients, () => `opaque_${++n}`);
    await service.create({ ...COMMAND, intake: SYNTHETIC_INTAKE }, anonymous);
    const patientId = [...patients.patients.keys()][0] ?? '';
    patients.followUp.set(patientId, { required: true });
    const release = vi.fn(() => Promise.reject(new Error('store unavailable')));
    const limiter = {
      assertLookupAllowed: () => Promise.resolve(release),
      assertLookupFailure: () => Promise.resolve()
    };
    const command = { phone: '0912000001', birthDate: '--01-15' };

    await expect(
      service.lookupReturn(command, '198.51.100.10', limiter)
    ).resolves.toMatchObject({ outcome: 'schedule' });
    expect(release).toHaveBeenCalledOnce();

    release.mockClear();
    vi.spyOn(patients, 'lookupReturn').mockRejectedValueOnce(
      new Error('directory unavailable')
    );
    await expect(
      service.lookupReturn(command, '198.51.100.10', limiter)
    ).rejects.toThrow('directory unavailable');
    expect(release).not.toHaveBeenCalled();
  });

  it('returns schedule when follow-up is required and unscheduled', async () => {
    const patients = new InMemoryPatientDirectory();
    let n = 0;
    const { service } = createBoundService(patients, () => `opaque_${++n}`);
    await service.create({ ...COMMAND, intake: SYNTHETIC_INTAKE }, anonymous);
    const patientId = [...patients.patients.keys()][0] ?? '';
    patients.followUp.set(patientId, {
      required: true,
      sourceAppointmentId: 'appointment_source_001',
      sourceFollowUpId: 'follow_up_001'
    });

    await expect(
      service.lookupReturn(
        { phone: '0912000001', birthDate: '--01-15' },
        '198.51.100.10'
      )
    ).resolves.toEqual(
      expect.objectContaining({
        outcome: 'schedule'
      })
    );
    await expect(
      service.lookupReturn(
        { phone: '0912000001', birthDate: '--01-15' },
        '198.51.100.10'
      )
    ).resolves.not.toHaveProperty('appointmentId');
  });

  it('returns the existing follow-up time and refuses a duplicate', async () => {
    const patients = new InMemoryPatientDirectory();
    let n = 0;
    const { service } = createBoundService(patients, () => `opaque_${++n}`);
    await service.create({ ...COMMAND, intake: SYNTHETIC_INTAKE }, anonymous);
    const patientId = [...patients.patients.keys()][0] ?? '';
    patients.followUp.set(patientId, {
      required: true,
      sourceAppointmentId: 'appointment_source_001',
      sourceFollowUpId: 'follow_up_001',
      activeFollowUpAppointmentId: 'appointment_follow_001'
    });
    patients.appointments.push({
      appointmentId: 'appointment_follow_001',
      patientId,
      slotId: 'slot_follow_001',
      bookingKind: 'follow_up',
      status: 'confirmed',
      startsAt: '2026-08-01T04:00:00.000Z'
    });

    await expect(
      service.lookupReturn(
        { phone: '0912000001', birthDate: '--01-15' },
        '198.51.100.10'
      )
    ).resolves.toMatchObject({
      outcome: 'existing',
      appointmentId: 'appointment_follow_001',
      startsAt: '2026-08-01T04:00:00.000Z'
    });

    const sessionId = (
      await service.lookupReturn(
        { phone: '0912000001', birthDate: '--01-15' },
        '198.51.100.10'
      )
    ).sessionId;
    const verified = {
      actorId: patientId,
      actorRole: 'patient' as const,
      verifiedPatientId: patientId
    };
    expect(
      await patients.readReturnSession(sessionId, '2026-07-23T14:30:00.000Z')
    ).toBe(patientId);
    await expect(
      service.create(
        {
          ...COMMAND,
          bookingKind: 'follow_up',
          idempotencyKey: 'booking_request_follow'
        },
        verified
      )
    ).rejects.toMatchObject({ code: 'FOLLOW_UP_ALREADY_SCHEDULED' });
  });

  it('creates a follow-up on the same patientId when required and unscheduled', async () => {
    const patients = new InMemoryPatientDirectory();
    let n = 0;
    const { reserve, service } = createBoundService(
      patients,
      () => `opaque_${++n}`
    );
    await service.create({ ...COMMAND, intake: SYNTHETIC_INTAKE }, anonymous);
    const patientId = [...patients.patients.keys()][0] ?? '';
    patients.followUp.set(patientId, {
      required: true,
      sourceAppointmentId: 'appointment_source_001',
      sourceFollowUpId: 'follow_up_001'
    });
    patients.appointments.push({
      appointmentId: 'appointment_server_001',
      patientId,
      slotId: 'slot_001',
      bookingKind: 'initial',
      status: 'confirmed',
      startsAt: '2026-07-25T04:00:00.000Z'
    });

    const listed = await service.list('mine', {
      actorId: patientId,
      actorRole: 'patient',
      verifiedPatientId: patientId
    });
    expect(
      listed.appointments.every((item) => item.patientId === undefined)
    ).toBe(true);

    await service.create(
      {
        ...COMMAND,
        bookingKind: 'follow_up',
        idempotencyKey: 'booking_request_follow'
      },
      {
        actorId: patientId,
        actorRole: 'patient',
        verifiedPatientId: patientId
      }
    );
    expect(reserve.mock.calls.at(-1)?.[0]).toMatchObject({
      patientId,
      bookingKind: 'follow_up'
    });
    expect(patients.createdPatientCount).toBe(1);
  });

  // ADR-0007: nationality is a staff-only visit fact. The clinic list carries
  // it for the Workbench; a patient's own list never does, same as patientId.
  it('returns the booking note on the staff clinic list only', async () => {
    const patients = new InMemoryPatientDirectory();
    const { service } = createBoundService(patients);
    patients.appointments.push({
      appointmentId: 'appointment_note_list_001',
      patientId: 'patient_opaque_102',
      slotId: 'slot_001',
      bookingKind: 'initial',
      status: 'confirmed',
      startsAt: '2026-07-25T04:00:00.000Z',
      patientNote: '合成備註'
    });
    const clinic = await service.list('clinic', {
      actorId: 'actor_verified_001',
      actorRole: 'test_front_desk'
    });
    expect(clinic.appointments[0]?.patientNote).toBe('合成備註');
  });

  it('returns intake nationality on the staff clinic list only', async () => {
    const patients = new InMemoryPatientDirectory();
    const { service } = createBoundService(patients);
    patients.appointments.push(
      {
        appointmentId: 'appointment_nationality_001',
        patientId: 'patient_opaque_101',
        slotId: 'slot_001',
        bookingKind: 'initial',
        status: 'confirmed',
        startsAt: '2026-07-25T04:00:00.000Z',
        intakeNationality: 'foreign',
        identityReviewRequired: true
      },
      {
        appointmentId: 'appointment_nationality_002',
        patientId: 'patient_opaque_101',
        slotId: 'slot_002',
        bookingKind: 'follow_up',
        status: 'confirmed',
        startsAt: '2026-07-26T04:15:00.000Z'
      }
    );

    const clinic = await service.list('clinic', {
      actorId: 'actor_verified_001',
      actorRole: 'test_front_desk'
    });
    expect(clinic.appointments[0]).toHaveProperty(
      'identityReviewRequired',
      true
    );
    expect(clinic.appointments[1]).not.toHaveProperty('identityReviewRequired');
    expect(clinic.appointments.map((item) => item.intakeNationality)).toEqual([
      'foreign',
      undefined
    ]);
    expect(
      clinic.appointments.every((item) => 'intakeNationality' in item)
    ).toBe(false);

    const mine = await service.list('mine', {
      actorId: 'patient_opaque_101',
      actorRole: 'patient',
      verifiedPatientId: 'patient_opaque_101'
    });
    expect(mine.appointments).toHaveLength(2);
    for (const item of mine.appointments) {
      expect(item).not.toHaveProperty('intakeNationality');
      expect(item).not.toHaveProperty('identityReviewRequired');
      expect(item).not.toHaveProperty('patientId');
    }
  });

  it('returns who cancelled, moved or booked online on the staff clinic list only', async () => {
    const patients = new InMemoryPatientDirectory();
    const { service } = createBoundService(patients);
    patients.appointments.push({
      appointmentId: 'appointment_self_cancel_001',
      patientId: 'patient_opaque_101',
      slotId: 'slot_001',
      bookingKind: 'initial',
      status: 'cancelled',
      startsAt: '2026-07-25T04:00:00.000Z',
      patientCancelledAt: '2026-07-24T04:00:00.000Z',
      patientRescheduledAt: '2026-07-23T04:00:00.000Z',
      bookedOnline: true
    });
    const clinic = await service.list('clinic', {
      actorId: 'actor_verified_001',
      actorRole: 'test_front_desk'
    });
    expect(clinic.appointments[0]).toMatchObject({
      patientCancelledAt: '2026-07-24T04:00:00.000Z',
      patientRescheduledAt: '2026-07-23T04:00:00.000Z',
      bookedOnline: true
    });
    const mine = await service.list('mine', {
      actorId: 'patient_opaque_101',
      actorRole: 'patient',
      verifiedPatientId: 'patient_opaque_101'
    });
    expect(mine.appointments[0]).not.toHaveProperty('patientCancelledAt');
    expect(mine.appointments[0]).not.toHaveProperty('patientRescheduledAt');
    expect(mine.appointments[0]).not.toHaveProperty('bookedOnline');
  });

  it('creates a follow-up when the stored active pointer names a cancelled follow-up', async () => {
    const patients = new InMemoryPatientDirectory();
    let n = 0;
    const { reserve, service } = createBoundService(
      patients,
      () => `opaque_${++n}`
    );
    await service.create({ ...COMMAND, intake: SYNTHETIC_INTAKE }, anonymous);
    const patientId = [...patients.patients.keys()][0] ?? '';
    patients.followUp.set(patientId, {
      required: true,
      sourceAppointmentId: 'appointment_source_001',
      activeFollowUpAppointmentId: 'appointment_follow_cancelled'
    });
    patients.appointments.push({
      appointmentId: 'appointment_follow_cancelled',
      patientId,
      slotId: 'slot_follow_001',
      bookingKind: 'follow_up',
      status: 'cancelled',
      startsAt: '2026-08-01T04:15:00.000Z'
    });

    await service.create(
      {
        ...COMMAND,
        bookingKind: 'follow_up',
        idempotencyKey: 'booking_request_follow_again'
      },
      { actorId: patientId, actorRole: 'patient', verifiedPatientId: patientId }
    );

    expect(reserve.mock.calls.at(-1)?.[0]).toMatchObject({
      patientId,
      bookingKind: 'follow_up'
    });
  });

  it('does not entitle an unmatched patient to create a return appointment', async () => {
    const patients = new InMemoryPatientDirectory();
    const { service } = createBoundService(patients);
    await expect(
      service.create(
        { ...COMMAND, bookingKind: 'follow_up' },
        {
          actorId: 'patient_other',
          actorRole: 'patient',
          verifiedPatientId: 'patient_other'
        }
      )
    ).rejects.toMatchObject({ code: 'FOLLOW_UP_NOT_ENTITLED' });
    expect(patients.createdPatientCount).toBe(0);
  });
});

describe('follow-up booking retried with the same idempotency key (AUD-08)', () => {
  const PATIENT_ID = 'patient_follow_retry_001';
  const patientAuthentication: AuthenticationContext = {
    actorId: PATIENT_ID,
    actorRole: 'patient',
    verifiedPatientId: PATIENT_ID
  };
  const FOLLOW_UP_BOOKING: CreateAppointmentRequest = {
    idempotencyKey: 'booking_follow_retry_0001',
    slotId: 'slot_follow_001',
    serviceId: 'service_consult',
    bookingKind: 'follow_up'
  };
  const FOLLOW_UP_STARTS_AT = '2026-07-25T04:15:00.000Z';

  /**
   * A repository stand-in with the ordering of the real transaction: a
   * recorded idempotency key is replayed (or rejected for other content)
   * before follow-up entitlement is judged, and a first booking moves the
   * patient's active follow-up pointer to itself.
   */
  function entitledPatientWithRecordingRepository() {
    const patients = new InMemoryPatientDirectory();
    patients.followUp.set(PATIENT_ID, {
      required: true,
      sourceAppointmentId: 'appointment_source_001',
      sourceFollowUpId: 'follow_up_001'
    });
    const recorded = new Map<string, PlannedIdempotencyRecord>();
    let n = 0;
    const bound = createBoundService(patients, () => `opaque_${++n}`);
    bound.reserve.mockImplementation(async (request) => {
      const replay = recorded.get(request.idempotency.recordId);
      if (replay !== undefined) {
        return {
          appointmentId: resolveIdempotencyReplay(replay, request.idempotency),
          replayed: true,
          startsAt: FOLLOW_UP_STARTS_AT
        };
      }
      assertFollowUpBookable(
        await patients.readFollowUpState(request.patientId),
        request.bookingKind
      );
      recorded.set(
        request.idempotency.recordId,
        planIdempotencyRecord(
          request.idempotency,
          request.appointmentId,
          request.requestedAt
        )
      );
      patients.appointments.push({
        appointmentId: request.appointmentId,
        patientId: request.patientId,
        slotId: request.slotId,
        bookingKind: request.bookingKind,
        status: 'confirmed',
        startsAt: FOLLOW_UP_STARTS_AT
      });
      patients.followUp.set(request.patientId, {
        required: true,
        sourceAppointmentId: 'appointment_source_001',
        sourceFollowUpId: 'follow_up_001',
        activeFollowUpAppointmentId: request.appointmentId
      });
      return {
        appointmentId: request.appointmentId,
        replayed: false,
        startsAt: FOLLOW_UP_STARTS_AT
      };
    });
    return { ...bound, patients, recorded };
  }

  it('replays the original result instead of refusing the retry', async () => {
    const { patients, recorded, reserve, service } =
      entitledPatientWithRecordingRepository();

    const first = await service.create(
      FOLLOW_UP_BOOKING,
      patientAuthentication
    );
    expect(first.appointmentId).toBe('opaque_1');
    // The state that used to turn the retry into FOLLOW_UP_ALREADY_SCHEDULED.
    expect(
      (await patients.readFollowUpState(PATIENT_ID))
        ?.activeFollowUpAppointmentId
    ).toBe('opaque_1');

    const retried = await service.create(
      FOLLOW_UP_BOOKING,
      patientAuthentication
    );

    expect(retried).toEqual(first);
    expect(reserve).toHaveBeenCalledTimes(2);
    expect(recorded.size).toBe(1);
    expect(patients.appointments).toHaveLength(1);
  });

  it('rejects the same key with different content as a reused key', async () => {
    const { patients, service } = entitledPatientWithRecordingRepository();
    await service.create(FOLLOW_UP_BOOKING, patientAuthentication);

    await expect(
      service.create(
        { ...FOLLOW_UP_BOOKING, slotId: 'slot_follow_002' },
        patientAuthentication
      )
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(patients.appointments).toHaveLength(1);
  });

  it('still refuses a second follow-up under a new key', async () => {
    const { patients, service } = entitledPatientWithRecordingRepository();
    await service.create(FOLLOW_UP_BOOKING, patientAuthentication);

    await expect(
      service.create(
        {
          ...FOLLOW_UP_BOOKING,
          idempotencyKey: 'booking_follow_retry_0002',
          slotId: 'slot_follow_002'
        },
        patientAuthentication
      )
    ).rejects.toMatchObject({ code: 'FOLLOW_UP_ALREADY_SCHEDULED' });
    expect(patients.appointments).toHaveLength(1);
  });

  it('fails closed when no patient directory is wired', async () => {
    const { reserve, service } = createBoundService();

    await expect(
      service.create(FOLLOW_UP_BOOKING, patientAuthentication)
    ).rejects.toMatchObject({ code: 'FOLLOW_UP_NOT_ENTITLED' });
    expect(reserve).not.toHaveBeenCalled();
  });
});

describe('patient self-reschedule retried with the same idempotency key', () => {
  const PATIENT_ID = 'patient_opaque_001';
  const patientAuthentication: AuthenticationContext = {
    actorId: PATIENT_ID,
    actorRole: 'patient',
    verifiedPatientId: PATIENT_ID
  };
  // 11:00 in Taipei on 2026-07-23: after that day's 10:00 cutoff, while the
  // appointment below (2026-07-25) is still inside its own window.
  const NOW_AFTER_CUTOFF = '2026-07-23T03:00:00.000Z';
  const SAME_DAY_MOVE: RescheduleAppointmentRequest = {
    idempotencyKey: 'reschedule_retry_0001',
    targetSlotId: 'slot_same_day_a'
  };

  /**
   * A repository stand-in with the ordering of the real transaction: a
   * recorded idempotency key is replayed (or rejected for other content)
   * before any rule is judged, and a first reschedule moves the stored row.
   */
  function recordingRepository() {
    const recorded = new Map<string, PlannedIdempotencyRecord>();
    const bound = createBoundService(
      undefined,
      () => 'appointment_server_001',
      NOW_AFTER_CUTOFF
    );
    bound.reschedule.mockImplementation((request) => {
      const replay = recorded.get(request.idempotency.recordId);
      if (replay !== undefined) {
        return Promise.resolve({
          appointmentId: resolveIdempotencyReplay(replay, request.idempotency),
          replayed: true,
          ...(bound.stored.record?.startsAt === undefined
            ? {}
            : { startsAt: bound.stored.record.startsAt })
        });
      }
      const plan = planStandInReschedule(request, bound.stored.record);
      recorded.set(request.idempotency.recordId, plan.idempotencyRecord);
      bound.stored.record = {
        ...OPEN_RECORD,
        slotId: plan.reserveSlotId,
        startsAt: plan.startsAt
      };
      return Promise.resolve({
        appointmentId: plan.appointmentId,
        replayed: false,
        startsAt: plan.startsAt
      });
    });
    return { ...bound, recorded };
  }

  it('replays the original result although the new time is already past the cutoff', async () => {
    const { recorded, reschedule, service, stored } = recordingRepository();

    const first = await service.reschedule(
      'appointment_server_001',
      SAME_DAY_MOVE,
      patientAuthentication
    );
    expect(first.startsAt).toBe('2026-07-23T07:00:00.000Z');
    // The state that used to turn the retry into CANCELLATION_WINDOW_CLOSED.
    expect(stored.record?.startsAt).toBe('2026-07-23T07:00:00.000Z');

    const retried = await service.reschedule(
      'appointment_server_001',
      SAME_DAY_MOVE,
      patientAuthentication
    );

    expect(retried).toEqual(first);
    expect(reschedule).toHaveBeenCalledTimes(2);
    expect(recorded.size).toBe(1);
    expect(stored.record?.slotId).toBe('slot_same_day_a');
  });

  it('rejects the same key with different content as a reused key', async () => {
    const { recorded, service, stored } = recordingRepository();
    await service.reschedule(
      'appointment_server_001',
      SAME_DAY_MOVE,
      patientAuthentication
    );

    await expect(
      service.reschedule(
        'appointment_server_001',
        { ...SAME_DAY_MOVE, targetSlotId: 'slot_same_day_b' },
        patientAuthentication
      )
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(recorded.size).toBe(1);
    expect(stored.record?.slotId).toBe('slot_same_day_a');
  });

  it('still closes the window for a new key once the appointment sits past the cutoff', async () => {
    const { recorded, service, stored } = recordingRepository();
    await service.reschedule(
      'appointment_server_001',
      SAME_DAY_MOVE,
      patientAuthentication
    );

    await expect(
      service.reschedule(
        'appointment_server_001',
        {
          idempotencyKey: 'reschedule_retry_0002',
          targetSlotId: 'slot_same_day_b'
        },
        patientAuthentication
      )
    ).rejects.toMatchObject({ code: 'CANCELLATION_WINDOW_CLOSED' });
    expect(recorded.size).toBe(1);
    expect(stored.record?.slotId).toBe('slot_same_day_a');
  });

  it('refuses a first request from a patient whose appointment is already inside the closed window, and leaves it unchanged', async () => {
    const { recorded, service, stored } = recordingRepository();
    stored.record = { ...OPEN_RECORD, startsAt: '2026-07-23T07:00:00.000Z' };

    await expect(
      service.reschedule(
        'appointment_server_001',
        SAME_DAY_MOVE,
        patientAuthentication
      )
    ).rejects.toMatchObject({ code: 'CANCELLATION_WINDOW_CLOSED' });
    expect(recorded.size).toBe(0);
    expect(stored.record.startsAt).toBe('2026-07-23T07:00:00.000Z');
  });

  it('fails closed for a patient when the stored appointment has no start time', async () => {
    const { recorded, service, stored } = recordingRepository();
    const { startsAt: _startsAt, ...withoutStart } = OPEN_RECORD;
    stored.record = withoutStart;

    await expect(
      service.reschedule(
        'appointment_server_001',
        SAME_DAY_MOVE,
        patientAuthentication
      )
    ).rejects.toMatchObject({ code: 'CANCELLATION_WINDOW_CLOSED' });
    expect(recorded.size).toBe(0);
  });

  it('does not apply the patient window to a staff retry or a staff first request', async () => {
    const { recorded, service, stored } = recordingRepository();
    const staff: AuthenticationContext = {
      actorId: 'actor_verified_001',
      actorRole: 'test_front_desk'
    };
    stored.record = { ...OPEN_RECORD, startsAt: '2026-07-23T04:00:00.000Z' };

    const first = await service.reschedule(
      'appointment_server_001',
      SAME_DAY_MOVE,
      staff
    );
    await expect(
      service.reschedule('appointment_server_001', SAME_DAY_MOVE, staff)
    ).resolves.toEqual(first);
    expect(recorded.size).toBe(1);
  });
});

describe('patient self-cancel retried with the same idempotency key', () => {
  const PATIENT_ID = 'patient_opaque_001';
  const patientAuthentication: AuthenticationContext = {
    actorId: PATIENT_ID,
    actorRole: 'patient',
    verifiedPatientId: PATIENT_ID
  };
  const STAFF: AuthenticationContext = {
    actorId: 'actor_verified_001',
    actorRole: 'test_front_desk'
  };
  // The appointment is at 12:00 in Taipei on 2026-07-23; that day's 10:00
  // self-service cutoff is 02:00 UTC.
  const APPOINTMENT_STARTS_AT = '2026-07-23T04:00:00.000Z';
  const BEFORE_CUTOFF = '2026-07-23T01:59:00.000Z';
  const AFTER_CUTOFF = '2026-07-23T03:00:00.000Z';

  /**
   * A repository stand-in with the ordering of the real transaction: a
   * recorded idempotency key is replayed (or rejected for other content)
   * before any rule is judged, and a first cancellation changes the stored row.
   */
  function recordingRepository() {
    const recorded = new Map<string, PlannedIdempotencyRecord>();
    const bound = createBoundService(
      undefined,
      () => 'appointment_server_001',
      BEFORE_CUTOFF
    );
    bound.stored.record = {
      ...OPEN_RECORD,
      startsAt: APPOINTMENT_STARTS_AT
    };
    bound.transition.mockImplementation((request) => {
      const replay = recorded.get(request.idempotency.recordId);
      if (replay !== undefined) {
        return Promise.resolve({
          appointmentId: resolveIdempotencyReplay(replay, request.idempotency),
          replayed: true,
          status: bound.stored.record?.status ?? 'cancelled'
        });
      }
      const plan = planStandInTransition(request, bound.stored.record);
      recorded.set(request.idempotency.recordId, plan.idempotencyRecord);
      if (bound.stored.record !== undefined) {
        bound.stored.record = {
          ...bound.stored.record,
          status: plan.nextStatus
        };
      }
      return Promise.resolve({
        appointmentId: plan.appointmentId,
        replayed: false,
        status: plan.nextStatus
      });
    });
    return { ...bound, recorded };
  }

  it('replays the original result although the cutoff has passed since', async () => {
    const { recorded, service, stored, time, transition } =
      recordingRepository();

    const first = await service.cancel(
      'appointment_server_001',
      CANCEL_COMMAND,
      patientAuthentication
    );
    expect(first).toEqual({
      appointmentId: 'appointment_server_001',
      status: 'cancelled'
    });
    // The state that used to turn the retry into CANCELLATION_WINDOW_CLOSED.
    time.nowUtc = AFTER_CUTOFF;

    const retried = await service.cancel(
      'appointment_server_001',
      CANCEL_COMMAND,
      patientAuthentication
    );

    expect(retried).toEqual(first);
    expect(transition).toHaveBeenCalledTimes(2);
    expect(recorded.size).toBe(1);
    expect(stored.record?.status).toBe('cancelled');
  });

  it('still closes the window for a new key once the cutoff has passed', async () => {
    const { recorded, service, stored, time } = recordingRepository();
    await service.cancel(
      'appointment_server_001',
      CANCEL_COMMAND,
      patientAuthentication
    );
    time.nowUtc = AFTER_CUTOFF;

    await expect(
      service.cancel(
        'appointment_server_001',
        { idempotencyKey: 'cancel_request_0002' },
        patientAuthentication
      )
    ).rejects.toMatchObject({ code: 'CANCELLATION_WINDOW_CLOSED' });
    expect(recorded.size).toBe(1);
    expect(stored.record?.status).toBe('cancelled');
  });

  it('refuses a first request made after the cutoff, and leaves the appointment unchanged', async () => {
    const { recorded, service, stored, time } = recordingRepository();
    time.nowUtc = AFTER_CUTOFF;

    await expect(
      service.cancel(
        'appointment_server_001',
        CANCEL_COMMAND,
        patientAuthentication
      )
    ).rejects.toMatchObject({ code: 'CANCELLATION_WINDOW_CLOSED' });
    expect(recorded.size).toBe(0);
    expect(stored.record?.status).toBe('confirmed');
  });

  it('fails closed for a patient when the stored appointment has no start time', async () => {
    const { recorded, service, stored } = recordingRepository();
    const { startsAt: _startsAt, ...withoutStart } = OPEN_RECORD;
    stored.record = withoutStart;

    await expect(
      service.cancel(
        'appointment_server_001',
        CANCEL_COMMAND,
        patientAuthentication
      )
    ).rejects.toMatchObject({ code: 'CANCELLATION_WINDOW_CLOSED' });
    expect(recorded.size).toBe(0);
  });

  it('does not apply the patient window to a staff retry or a staff first request', async () => {
    const { recorded, service, stored, time } = recordingRepository();
    time.nowUtc = AFTER_CUTOFF;

    const first = await service.cancel(
      'appointment_server_001',
      CANCEL_COMMAND,
      STAFF
    );
    await expect(
      service.cancel('appointment_server_001', CANCEL_COMMAND, STAFF)
    ).resolves.toEqual(first);
    expect(recorded.size).toBe(1);
    expect(stored.record?.status).toBe('cancelled');
  });

  it('keeps another patient’s appointment out of reach when the transaction is reached', async () => {
    const { recorded, service, stored, time } = recordingRepository();
    time.nowUtc = AFTER_CUTOFF;
    stored.record = {
      ...OPEN_RECORD,
      startsAt: APPOINTMENT_STARTS_AT,
      patientId: 'patient_other'
    };

    await expect(
      service.cancel(
        'appointment_server_001',
        CANCEL_COMMAND,
        patientAuthentication
      )
    ).rejects.toMatchObject({ code: 'APPOINTMENT_NOT_FOUND' });
    expect(recorded.size).toBe(0);
  });
});

describe('AppointmentApplicationService canonical UTC admission', () => {
  const INVALID_TIMESTAMPS = [
    'Jul 25 2026 Z',
    '2026-02-30T04:00:00Z',
    '2026-07-25T12:00:00+08:00',
    '2026-07-25T04:00:00',
    '2026-07-25T24:00:00Z',
    'not-a-timestamp'
  ];

  it.each(INVALID_TIMESTAMPS)(
    'rejects clock %s before directory reads or reservation',
    async (nowUtc) => {
      const patients = new InMemoryPatientDirectory();
      const { reserve, service, time } = createBoundService(patients);
      const listClinic = vi.spyOn(patients, 'listClinic');
      const listByPatient = vi.spyOn(patients, 'listByPatient');
      time.nowUtc = nowUtc;

      await expect(
        service.list('clinic', AUTHENTICATION)
      ).rejects.toMatchObject({
        code: 'INVALID_TIMESTAMP'
      });
      await expect(service.list('mine', AUTHENTICATION)).rejects.toMatchObject({
        code: 'INVALID_TIMESTAMP'
      });
      await expect(
        service.create(COMMAND, AUTHENTICATION)
      ).rejects.toMatchObject({
        code: 'INVALID_TIMESTAMP'
      });
      expect(listClinic).not.toHaveBeenCalled();
      expect(listByPatient).not.toHaveBeenCalled();
      expect(reserve).not.toHaveBeenCalled();
    }
  );

  it.each(INVALID_TIMESTAMPS)(
    'rejects a directory row with startsAt %s before projection',
    async (startsAt) => {
      const patients = new InMemoryPatientDirectory();
      const { service } = createBoundService(patients);
      const records = [{ ...OPEN_RECORD, startsAt }];
      // Exercise the application boundary even if an adapter ignores its window.
      vi.spyOn(patients, 'listClinic').mockResolvedValue({ records });
      vi.spyOn(patients, 'listByPatient').mockResolvedValue({ records });

      await expect(
        service.list('clinic', AUTHENTICATION)
      ).rejects.toMatchObject({
        code: 'INVALID_TIMESTAMP'
      });
      await expect(service.list('mine', AUTHENTICATION)).rejects.toMatchObject({
        code: 'INVALID_TIMESTAMP'
      });
    }
  );

  it.each([
    '2024-02-29T04:00:00Z',
    '2026-07-25T04:00:00.000Z',
    '2026-07-25T04:00:00.123456789Z'
  ])('preserves valid UTC %s in both list projections', async (timestamp) => {
    const patients = new InMemoryPatientDirectory();
    const { service, time } = createBoundService(patients);
    time.nowUtc = timestamp;
    patients.appointments.push({ ...OPEN_RECORD, startsAt: timestamp });

    for (const scope of ['clinic', 'mine'] as const) {
      await expect(service.list(scope, AUTHENTICATION)).resolves.toMatchObject({
        appointments: [{ startsAt: timestamp }]
      });
    }
  });
});

describe('AppointmentApplicationService list reads only the rows it will return', () => {
  // The clock is 2026-07-23T14:30:00.000Z: the list shows appointments from
  // seven days before it onward, with no upper bound.
  const WINDOW = { from: '2026-07-16T14:30:00.000Z' };
  const STAFF: AuthenticationContext = {
    actorId: 'actor_verified_001',
    actorRole: 'test_front_desk'
  };

  function oldAppointments(count: number, patientId: string) {
    return Array.from({ length: count }, (_, index) => ({
      appointmentId: `appointment_old_${index}`,
      patientId,
      slotId: `slot_old_${index}`,
      bookingKind: 'initial' as const,
      status: 'completed' as const,
      startsAt: new Date(
        Date.parse('2026-01-01T04:00:00.000Z') + index * 30 * 60_000
      ).toISOString()
    }));
  }

  const inWindow = (patientId: string): AppointmentRecord[] => [
    {
      appointmentId: 'appointment_now_a',
      patientId,
      slotId: 'slot_now_a',
      bookingKind: 'initial',
      status: 'confirmed',
      startsAt: '2026-07-24T04:00:00.000Z'
    },
    {
      appointmentId: 'appointment_now_b',
      patientId,
      slotId: 'slot_now_b',
      bookingKind: 'initial',
      status: 'confirmed',
      startsAt: '2026-07-25T04:00:00.000Z'
    }
  ];

  it('passes the window it applies to the clinic list query', async () => {
    const patients = new InMemoryPatientDirectory();
    const listClinic = vi.spyOn(patients, 'listClinic');
    const { service } = createBoundService(patients);

    await service.list('clinic', STAFF);

    // The page is 50 rows; the directory is asked for one more to know
    // whether the page was cut.
    expect(listClinic).toHaveBeenCalledWith(51, WINDOW, undefined);
  });

  it('labels only the authoritative follow-up source as current on the staff list', async () => {
    const patientId = 'patient_opaque_lineage';
    const patients = new InMemoryPatientDirectory();
    for (const [index, appointmentId] of [
      'old_source',
      'current_source'
    ].entries()) {
      patients.appointments.push({
        appointmentId,
        patientId,
        slotId: `slot_${index}`,
        bookingKind: 'initial',
        status: 'completed',
        startsAt: `2026-07-2${index}T04:00:00.000Z`,
        followUp: { decision: 'required', dueAt: null }
      });
    }
    patients.appointments.push({
      appointmentId: 'scheduled_follow_up',
      patientId,
      slotId: 'slot_3',
      bookingKind: 'follow_up',
      status: 'confirmed',
      startsAt: '2026-07-25T04:15:00.000Z'
    });
    patients.followUp.set(patientId, {
      required: true,
      sourceAppointmentId: 'current_source',
      activeFollowUpAppointmentId: 'scheduled_follow_up'
    });
    const { service } = createBoundService(patients);
    const clinic = await service.list('clinic', STAFF);
    expect(clinic.appointments[0]?.followUp).toEqual({
      decision: 'required',
      dueAt: null,
      current: false
    });
    expect(clinic.appointments[1]?.followUp).toEqual({
      decision: 'required',
      dueAt: null,
      current: true,
      scheduledAppointmentId: 'scheduled_follow_up'
    });
    const mine = await service.list('mine', {
      actorId: patientId,
      actorRole: 'patient',
      verifiedPatientId: patientId
    });
    expect(mine.appointments.every((item) => item.followUp === undefined)).toBe(
      true
    );
  });

  it('passes the same window to the patient list query', async () => {
    const patients = new InMemoryPatientDirectory();
    const listByPatient = vi.spyOn(patients, 'listByPatient');
    const { service } = createBoundService(patients);

    await service.list('mine', {
      actorId: 'patient_opaque_001',
      actorRole: 'patient',
      verifiedPatientId: 'patient_opaque_001'
    });

    expect(listByPatient).toHaveBeenCalledWith(
      'patient_opaque_001',
      51,
      WINDOW,
      undefined
    );
  });

  it('lists the appointments in the window although more than a page of older ones exist', async () => {
    const patients = new InMemoryPatientDirectory();
    patients.appointments.push(
      ...oldAppointments(60, 'patient_opaque_101'),
      ...inWindow('patient_opaque_101')
    );
    const { service } = createBoundService(patients);

    const clinic = await service.list('clinic', STAFF);
    const mine = await service.list('mine', {
      actorId: 'patient_opaque_101',
      actorRole: 'patient',
      verifiedPatientId: 'patient_opaque_101'
    });

    const expected = ['appointment_now_a', 'appointment_now_b'];
    expect(clinic.appointments.map((item) => item.appointmentId)).toEqual(
      expected
    );
    expect(mine.appointments.map((item) => item.appointmentId)).toEqual(
      expected
    );
  });

  it('still drops a row outside the window that a directory returned anyway', async () => {
    const patients = new InMemoryPatientDirectory();
    patients.appointments.push(
      ...oldAppointments(1, 'patient_opaque_101'),
      ...inWindow('patient_opaque_101')
    );
    // A directory that ignores the window, like the in-memory one before.
    vi.spyOn(patients, 'listClinic').mockImplementation(() =>
      Promise.resolve({ records: [...patients.appointments] })
    );
    const { service } = createBoundService(patients);

    const clinic = await service.list('clinic', STAFF);

    expect(clinic.appointments.map((item) => item.appointmentId)).toEqual([
      'appointment_now_a',
      'appointment_now_b'
    ]);
  });
});

// The week before today used to share one ordered list with the days after it,
// so a full week of past visits pushed today's and later bookings off the end.
// The clock is 2026-07-23T14:30:00Z, which is 22:30 on 23 July in Taipei.
describe('AppointmentApplicationService list ranges', () => {
  const STAFF: AuthenticationContext = {
    actorId: 'actor_verified_001',
    actorRole: 'test_front_desk'
  };
  const pastRows = (count: number): AppointmentRecord[] =>
    Array.from({ length: count }, (_, index) => ({
      appointmentId: `appointment_past_${String(index).padStart(3, '0')}`,
      patientId: 'patient_opaque_101',
      slotId: `slot_past_${index}`,
      bookingKind: 'initial' as const,
      status: 'completed' as const,
      startsAt: new Date(
        Date.parse('2026-07-17T00:00:00.000Z') + index * 30 * 60_000
      ).toISOString()
    }));
  const upcomingRows: AppointmentRecord[] = [
    // 00:00 Taipei today, i.e. the first instant of the upcoming range.
    ['appointment_today_early', '2026-07-22T16:00:00.000Z'],
    ['appointment_today_late', '2026-07-23T14:30:00.000Z'],
    ['appointment_next_month', '2026-08-20T04:00:00.000Z'],
    // 80 days ahead: beyond the old 31-day window.
    ['appointment_far', '2026-10-11T04:00:00.000Z']
  ].map(([appointmentId, startsAt]) => ({
    appointmentId: appointmentId as string,
    patientId: 'patient_opaque_101',
    slotId: `slot_${appointmentId}`,
    bookingKind: 'initial' as const,
    status: 'confirmed' as const,
    startsAt: startsAt as string
  }));

  function seeded() {
    const patients = new InMemoryPatientDirectory();
    patients.appointments.push(...pastRows(120), ...upcomingRows);
    return { patients, ...createBoundService(patients) };
  }

  it('lists every upcoming row even when the past week fills more than a page', async () => {
    const { service } = seeded();

    const page = await service.listPage('clinic', STAFF, {
      range: 'upcoming'
    });

    expect(
      page.response.appointments.map((item) => item.appointmentId)
    ).toEqual(upcomingRows.map((row) => row.appointmentId));
    expect(page.nextCursor).toBeUndefined();
  });

  it('lists the past week on its own, newest rows reachable by cursor', async () => {
    const { service } = seeded();
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await service.listPage('clinic', STAFF, {
        range: 'past',
        ...(cursor === undefined ? {} : { cursor })
      });
      ids.push(...page.response.appointments.map((item) => item.appointmentId));
      cursor = page.nextCursor;
    } while (cursor !== undefined);

    expect(ids).toEqual(pastRows(120).map((row) => row.appointmentId));
  });

  it('asks the directory for Taipei-midnight-split windows', async () => {
    const { patients, service } = seeded();
    const listClinic = vi.spyOn(patients, 'listClinic');

    await service.listPage('clinic', STAFF, { range: 'upcoming' });
    await service.listPage('clinic', STAFF, { range: 'past' });

    expect(listClinic).toHaveBeenNthCalledWith(
      1,
      51,
      { from: '2026-07-22T16:00:00.000Z' },
      undefined
    );
    expect(listClinic).toHaveBeenNthCalledWith(
      2,
      51,
      { from: '2026-07-16T14:30:00.000Z', to: '2026-07-22T15:59:59.999Z' },
      undefined
    );
  });

  describe('unfinished visits older than the week', () => {
    const old = (
      appointmentId: string,
      startsAt: string,
      extra: Partial<AppointmentRecord> = {}
    ): AppointmentRecord => ({
      appointmentId,
      patientId: `patient_${appointmentId}`,
      slotId: `slot_${appointmentId}`,
      bookingKind: 'initial',
      status: 'confirmed',
      startsAt,
      ...extra
    });
    // The lookback starts at 2026-07-16T14:30:00.000Z.
    const eightDaysAgo = '2026-07-15T04:00:00.000Z';
    const twoWeeksAgo = '2026-07-09T04:00:00.000Z';

    function backlog() {
      const patients = new InMemoryPatientDirectory();
      patients.appointments.push(
        old('overdue_a', twoWeeksAgo, { noteText: 'synthetic note' }),
        old('overdue_b', eightDaysAgo, { status: 'arrived' }),
        old('edge', '2026-07-16T14:30:00.000Z'),
        old('undecided_a', twoWeeksAgo, { status: 'completed' }),
        old('undecided_b', eightDaysAgo, { status: 'completed' }),
        old('decided', eightDaysAgo, {
          status: 'completed',
          followUp: { decision: 'not_required', dueAt: null }
        }),
        old('no_show', eightDaysAgo, { status: 'no_show' }),
        old('cancelled', eightDaysAgo, { status: 'cancelled' })
      );
      return { patients, ...createBoundService(patients) };
    }

    it('lists the ones without an outcome, oldest first and whole', async () => {
      const { service } = backlog();
      const page = await service.listPage('clinic', STAFF, {
        range: 'overdue'
      });
      expect(
        page.response.appointments.map((item) => item.appointmentId)
      ).toEqual(['overdue_a', 'overdue_b']);
      // The card saves notes back, so the row must carry the stored ones.
      expect(page.response.appointments[0]?.noteText).toBe('synthetic note');
      expect(page.nextCursor).toBeUndefined();
    });

    it('lists completed visits without an instruction, latest first, in pages', async () => {
      const { service } = backlog();
      const first = await service.listPage('clinic', STAFF, {
        range: 'undecided',
        limit: 1
      });
      expect(
        first.response.appointments.map((item) => item.appointmentId)
      ).toEqual(['undecided_b']);
      const second = await service.listPage('clinic', STAFF, {
        range: 'undecided',
        limit: 1,
        cursor: first.nextCursor
      });
      expect(
        second.response.appointments.map((item) => item.appointmentId)
      ).toEqual(['undecided_a']);
      expect(second.nextCursor).toBeUndefined();
    });

    it('leaves out a visit whose instruction the server would refuse', async () => {
      const { patients, service } = backlog();
      patients.appointments.push(
        old('later_visit', '2026-07-20T04:00:00.000Z', {
          patientId: 'patient_undecided_a',
          status: 'completed',
          followUp: { decision: 'required', dueAt: null }
        })
      );
      patients.followUp.set('patient_undecided_a', {
        required: true,
        sourceAppointmentId: 'later_visit'
      });
      const page = await service.listPage('clinic', STAFF, {
        range: 'undecided'
      });
      expect(
        page.response.appointments.map((item) => item.appointmentId)
      ).toEqual(['undecided_b']);
    });

    it('is refused on a patient list and to a role that cannot read bookings', async () => {
      const { patients, service } = backlog();
      const listBacklog = vi.spyOn(patients, 'listBacklog');
      for (const range of ['overdue', 'undecided'] as const) {
        await expect(
          service.listPage(
            'mine',
            {
              actorId: 'actor_verified_001',
              actorRole: 'patient',
              verifiedPatientId: 'patient_overdue_a'
            },
            { range }
          )
        ).rejects.toMatchObject({ code: 'INVALID_VALUE' });
      }
      expect(listBacklog).not.toHaveBeenCalled();
    });
  });

  it('shows a patient her own booking 80 days ahead', async () => {
    const { service } = seeded();
    const mine = await service.listPage(
      'mine',
      {
        actorId: 'patient_opaque_101',
        actorRole: 'patient',
        verifiedPatientId: 'patient_opaque_101'
      },
      { range: 'upcoming' }
    );
    expect(
      mine.response.appointments.map((item) => item.appointmentId)
    ).toContain('appointment_far');
  });

  describe('month filter', () => {
    const at = (
      appointmentId: string,
      startsAt: string
    ): AppointmentRecord => ({
      appointmentId,
      patientId: 'patient_opaque_101',
      slotId: `slot_${appointmentId}`,
      bookingKind: 'initial',
      status: 'confirmed',
      startsAt
    });
    const monthIds = async (month: string) => {
      const patients = new InMemoryPatientDirectory();
      patients.appointments.push(
        at('before_lookback', '2026-07-10T04:00:00.000Z'),
        at('in_lookback', '2026-07-17T04:00:00.000Z'),
        at('jul_last_minute', '2026-07-31T15:59:59.999Z'),
        at('aug_first_minute', '2026-07-31T16:00:00.000Z'),
        at('aug_last_minute', '2026-08-31T15:59:59.999Z'),
        at('sep_first_minute', '2026-08-31T16:00:00.000Z'),
        at('dec_far', '2026-12-20T04:00:00.000Z')
      );
      const listClinic = vi.spyOn(patients, 'listClinic');
      const { service } = createBoundService(patients);
      const page = await service.listPage('clinic', STAFF, { month });
      return {
        ids: page.response.appointments.map((item) => item.appointmentId),
        window: listClinic.mock.calls[0]?.[1]
      };
    };

    it('cuts at Taipei midnight on both ends', async () => {
      const aug = await monthIds('2026-08');
      expect(aug.ids).toEqual(['aug_first_minute', 'aug_last_minute']);
      expect(aug.window).toEqual({
        from: '2026-07-31T16:00:00.000Z',
        to: '2026-08-31T15:59:59.999Z'
      });
    });

    it('never reaches before the seven-day lookback', async () => {
      const jul = await monthIds('2026-07');
      expect(jul.ids).toEqual(['in_lookback', 'jul_last_minute']);
      expect(jul.window?.from).toBe('2026-07-16T14:30:00.000Z');
    });

    it('reaches a month far ahead', async () => {
      expect((await monthIds('2026-12')).ids).toEqual(['dec_far']);
    });
  });

  it('returns the item ids to staff and keeps them off the patient list', async () => {
    const patients = new InMemoryPatientDirectory();
    patients.appointments.push({
      ...upcomingRows[0]!,
      itemId: 'procedure_septum',
      itemIds: ['procedure_septum', 'procedure_soft_palate']
    });
    const { service } = createBoundService(patients);

    const clinic = await service.list('clinic', STAFF);
    const mine = await service.list('mine', {
      actorId: 'patient_opaque_101',
      actorRole: 'patient',
      verifiedPatientId: 'patient_opaque_101'
    });

    expect(clinic.appointments[0]).toMatchObject({
      serviceId: 'procedure_septum',
      serviceIds: ['procedure_septum', 'procedure_soft_palate']
    });
    expect(mine.appointments[0]).not.toHaveProperty('serviceId');
    expect(mine.appointments[0]).not.toHaveProperty('serviceIds');
  });
});

// K7 (SOL-LIST): the list used to stop at 50 rows with nothing to say that
// more existed. A page now says so with a cursor and the next call continues
// after the last row, with no omission or repeat, whatever the scope.
describe('AppointmentApplicationService list continuation', () => {
  const STAFF: AuthenticationContext = {
    actorId: 'actor_verified_001',
    actorRole: 'test_front_desk'
  };
  const MINE = (patientId: string): AuthenticationContext => ({
    actorId: patientId,
    actorRole: 'patient',
    verifiedPatientId: patientId
  });

  /** `count` rows in the list window; every third row shares a start time. */
  function rows(count: number, patientId = 'patient_opaque_101') {
    return Array.from({ length: count }, (_, index) => ({
      appointmentId: `appointment_page_${String(index).padStart(3, '0')}`,
      patientId,
      slotId: `slot_page_${index}`,
      bookingKind: 'initial' as const,
      status: 'confirmed' as const,
      startsAt: new Date(
        Date.parse('2026-07-24T04:00:00.000Z') +
          Math.floor(index / 3) * 30 * 60_000
      ).toISOString()
    }));
  }

  async function readAll(
    service: AppointmentApplicationService,
    scope: 'clinic' | 'mine',
    authentication: AuthenticationContext,
    limit?: number
  ) {
    const pages: string[][] = [];
    const cursors: Array<string | undefined> = [];
    let cursor: string | undefined;
    do {
      const page = await service.listPage(scope, authentication, {
        ...(limit === undefined ? {} : { limit }),
        ...(cursor === undefined ? {} : { cursor })
      });
      pages.push(page.response.appointments.map((item) => item.appointmentId));
      cursors.push(page.nextCursor);
      cursor = page.nextCursor;
    } while (cursor !== undefined && pages.length < 20);
    return { pages, cursors };
  }

  it('pages 120 rows with equal start times without omissions or repeats', async () => {
    const patients = new InMemoryPatientDirectory();
    patients.appointments.push(...rows(120));
    const { service } = createBoundService(patients);

    const { pages, cursors } = await readAll(service, 'clinic', STAFF);

    expect(pages.map((page) => page.length)).toEqual([50, 50, 20]);
    expect(cursors.map((cursor) => cursor !== undefined)).toEqual([
      true,
      true,
      false
    ]);
    expect(pages.flat()).toEqual(rows(120).map((row) => row.appointmentId));
  });

  it('does not report more for exactly one full page, and does for one more row', async () => {
    const exact = new InMemoryPatientDirectory();
    exact.appointments.push(...rows(50));
    const exactPage = await createBoundService(exact).service.listPage(
      'clinic',
      STAFF
    );
    expect(exactPage.response.appointments).toHaveLength(50);
    expect(exactPage.nextCursor).toBeUndefined();

    const over = new InMemoryPatientDirectory();
    over.appointments.push(...rows(51));
    const { service } = createBoundService(over);
    const first = await service.listPage('clinic', STAFF);
    expect(first.response.appointments).toHaveLength(50);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await service.listPage('clinic', STAFF, {
      cursor: first.nextCursor as string
    });
    expect(
      second.response.appointments.map((item) => item.appointmentId)
    ).toEqual(['appointment_page_050']);
    expect(second.nextCursor).toBeUndefined();
  });

  it('honours a smaller limit and refuses more than 50', async () => {
    const patients = new InMemoryPatientDirectory();
    patients.appointments.push(...rows(30));
    const { service } = createBoundService(patients);

    const { pages } = await readAll(service, 'clinic', STAFF, 10);

    expect(pages.map((page) => page.length)).toEqual([10, 10, 10]);
    await expect(
      service.listPage('clinic', STAFF, { limit: 51 })
    ).rejects.toMatchObject({ code: 'INVALID_VALUE' });
    await expect(
      service.listPage('clinic', STAFF, { limit: 0 })
    ).rejects.toMatchObject({ code: 'INVALID_VALUE' });
  });

  it('keeps the patient scope on every page, even with a cursor taken from the clinic list', async () => {
    const patients = new InMemoryPatientDirectory();
    patients.appointments.push(
      ...rows(60, 'patient_opaque_101'),
      ...rows(60, 'patient_opaque_202').map((row) => ({
        ...row,
        appointmentId: row.appointmentId.replace('page', 'other')
      }))
    );
    const { service } = createBoundService(patients);

    const mine = await readAll(service, 'mine', MINE('patient_opaque_101'));
    expect(mine.pages.flat()).toEqual(rows(60).map((row) => row.appointmentId));

    const clinicFirst = await service.listPage('clinic', STAFF);
    const borrowed = await service.listPage(
      'mine',
      MINE('patient_opaque_101'),
      {
        cursor: clinicFirst.nextCursor as string
      }
    );
    expect(borrowed.response.appointments.length).toBeGreaterThan(0);
    for (const item of borrowed.response.appointments) {
      expect(item.appointmentId).toMatch(/^appointment_page_/);
    }
  });

  it('rejects a malformed cursor as a validation error, and only after authorization', async () => {
    const patients = new InMemoryPatientDirectory();
    patients.appointments.push(...rows(3));
    const { assertCanQuery, service } = createBoundService(patients);

    for (const cursor of ['not-a-cursor', 'e30', 'W10']) {
      await expect(
        service.listPage('clinic', STAFF, { cursor })
      ).rejects.toMatchObject({ code: 'INVALID_VALUE' });
    }
    // An unauthorised caller learns nothing about cursor validity.
    assertCanQuery.mockRejectedValueOnce(new AuthorizationDeniedError());
    await expect(
      service.listPage('clinic', STAFF, { cursor: 'not-a-cursor' })
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
  });

  it('leaves the response body untouched for a client that ignores headers', async () => {
    const patients = new InMemoryPatientDirectory();
    patients.appointments.push(...rows(60));
    const { service } = createBoundService(patients);

    const body = await service.list('clinic', STAFF);

    expect(Object.keys(body)).toEqual(['appointments']);
    expect(body.appointments).toHaveLength(50);
  });

  it('carries a cursor on a short or empty page when the scan bound cut the call', async () => {
    const patients = new InMemoryPatientDirectory();
    const resumeAfter = {
      startsAt: '2026-07-24T05:00:00.000Z',
      appointmentId: 'appointment_scanned_last'
    };
    const listClinic = vi
      .spyOn(patients, 'listClinic')
      .mockResolvedValueOnce({ records: [], resumeAfter })
      .mockResolvedValueOnce({ records: rows(2) });
    const { service } = createBoundService(patients);

    const first = await service.listPage('clinic', STAFF);

    expect(first.response.appointments).toEqual([]);
    expect(first.nextCursor).toBe(encodeListCursor(resumeAfter));
    await service.listPage('clinic', STAFF, { cursor: first.nextCursor });
    expect(listClinic).toHaveBeenLastCalledWith(
      51,
      expect.anything(),
      resumeAfter
    );
  });
});

// STAFF-LIST-PATIENT-DISPLAY-2026-11-23: the staff clinic list carries the
// patient's full name and phone; the permission check is the real RBAC policy.
describe('staff clinic list patient display', () => {
  const SYNTHETIC = {
    appointmentId: 'appointment_display_001',
    patientId: 'patient_display_001',
    slotId: 'slot_001',
    bookingKind: 'initial' as const,
    status: 'confirmed' as const,
    startsAt: '2026-07-25T04:00:00.000Z'
  };

  function serviceFor(role: CandidateRole) {
    const patients = new InMemoryPatientDirectory();
    patients.patients.set('patient_display_001', {
      name: '測試甲',
      phoneDigits: '0900000001',
      birthMonthDay: '--05-20'
    });
    patients.appointments.push(SYNTHETIC);
    const service = new AppointmentApplicationService(
      {} as AppointmentRepositoryPort,
      createRbacAppointmentPolicy(() => role),
      { next: () => 'id' },
      { nowUtc: () => '2026-07-23T14:30:00.000Z' },
      { next: () => 'corr' },
      patients,
      undefined,
      firebaseModeGate()
    );
    return service;
  }

  it.each(['front_desk', 'manager', 'system_admin'] as const)(
    'gives %s the name and phone, never the birth date',
    async (role) => {
      const listed = await serviceFor(role).list('clinic', {
        actorId: 'actor_001',
        actorRole: 'opaque'
      });
      expect(listed.appointments[0]?.patient).toEqual({
        name: '測試甲',
        phone: '0900000001'
      });
      expect(JSON.stringify(listed)).not.toContain('--05-20');
    }
  );

  it.each(['patient', 'physician', 'consultant', 'auditor'] as const)(
    'refuses the clinic list to %s',
    async (role) => {
      await expect(
        serviceFor(role).list('clinic', {
          actorId: 'actor_001',
          actorRole: 'opaque'
        })
      ).rejects.toBeDefined();
    }
  );

  it("never puts the patient block on a patient's own list", async () => {
    const mine = await serviceFor('patient').list('mine', {
      actorId: 'patient_display_001',
      actorRole: 'opaque',
      verifiedPatientId: 'patient_display_001'
    });
    expect(mine.appointments).toHaveLength(1);
    expect(mine.appointments[0]).not.toHaveProperty('patient');
  });
});

describe('privacy notice record (C-05)', () => {
  const staff: AuthenticationContext = {
    actorId: 'actor_staff_001',
    actorRole: 'test_front_desk'
  };
  const onBehalf = { ...COMMAND, onBehalfPatientId: 'patient_opaque_002' };

  it('records online and the current version for an anonymous intake', async () => {
    let n = 0;
    const { reserve, service } = createBoundService(
      new InMemoryPatientDirectory(),
      () => `opaque_${++n}`
    );

    await service.create(
      { ...COMMAND, intake: SYNTHETIC_INTAKE },
      { actorId: 'anonymous', actorRole: 'patient' }
    );

    const [request, , options] = reserve.mock.calls[0] ?? [];
    expect(options?.privacyNotice).toEqual({
      version: CURRENT_PRIVACY_NOTICE_VERSION,
      channel: 'online',
      presentedAt: request?.requestedAt
    });
  });

  it('records online without recordedBy for a verified patient', async () => {
    const { reserve, service } = createBoundary();

    await service.create(COMMAND, AUTHENTICATION);

    expect(reserve.mock.calls[0]?.[2]?.privacyNotice).toEqual({
      version: CURRENT_PRIVACY_NOTICE_VERSION,
      channel: 'online',
      presentedAt: '2026-07-23T14:30:00.000Z'
    });
  });

  it('takes recordedBy from authentication, not the request body', async () => {
    const { reserve, service } = createBoundary();

    await service.create(
      {
        ...onBehalf,
        noticeChannel: 'phone',
        // A forged body value must never reach the record.
        recordedBy: { actorId: 'forged', role: 'forged' }
      } as typeof onBehalf & { noticeChannel: 'phone' },
      staff
    );

    expect(reserve.mock.calls[0]?.[2]?.privacyNotice).toEqual({
      version: CURRENT_PRIVACY_NOTICE_VERSION,
      channel: 'phone',
      presentedAt: '2026-07-23T14:30:00.000Z',
      recordedBy: { actorId: 'actor_staff_001', role: 'test_front_desk' }
    });
  });

  it('records staff_unspecified when staff name no channel', async () => {
    const { reserve, service } = createBoundary();

    await service.create(onBehalf, staff);

    expect(reserve.mock.calls[0]?.[2]?.privacyNotice?.channel).toBe(
      'staff_unspecified'
    );
  });

  it.each([
    ['verified patient', COMMAND, AUTHENTICATION],
    [
      'anonymous intake',
      { ...COMMAND, intake: SYNTHETIC_INTAKE },
      { actorId: 'anonymous', actorRole: 'patient' }
    ]
  ])('denies noticeChannel from a %s', async (_label, command, auth) => {
    const { reserve, service } = createBoundary();

    await expect(
      service.create({ ...command, noticeChannel: 'phone' }, auth)
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
    expect(reserve).not.toHaveBeenCalled();
  });

  it('sets the audit policyVersion to the notice version', async () => {
    const { reserve, service } = createBoundary();

    await service.create(onBehalf, staff);

    expect(reserve.mock.calls[0]?.[0].audit.policyVersion).toBe(
      reserve.mock.calls[0]?.[2]?.privacyNotice?.version
    );
  });
});

describe('changeRequestedBy on reschedule and cancel (CONTACT-TASKS-2026-12-17)', () => {
  const staff: AuthenticationContext = {
    actorId: 'actor_staff_001',
    actorRole: 'test_front_desk'
  };
  const anonymous: AuthenticationContext = {
    actorId: 'anonymous',
    actorRole: 'patient'
  };

  it.each([
    ['reschedule', 'patient'],
    ['reschedule', 'clinic'],
    ['cancel', 'patient'],
    ['cancel', 'clinic']
  ] as const)(
    'refuses a verified patient or anonymous caller naming it on %s (%s)',
    async (route, changeRequestedBy) => {
      const { reschedule, transition, service } = createBoundary();
      for (const caller of [AUTHENTICATION, anonymous]) {
        const call =
          route === 'reschedule'
            ? service.reschedule(
                'appointment_server_001',
                { ...RESCHEDULE_COMMAND, changeRequestedBy },
                caller
              )
            : service.cancel(
                'appointment_server_001',
                { ...CANCEL_COMMAND, changeRequestedBy },
                caller
              );
        await expect(call).rejects.toBeInstanceOf(AuthorizationDeniedError);
      }
      expect(reschedule).not.toHaveBeenCalled();
      expect(transition).not.toHaveBeenCalled();
    }
  );

  it('passes staff naming it to the request, the hash and the audit reason', async () => {
    const { reschedule, transition, service } = createBoundary();
    await service.reschedule(
      'appointment_server_001',
      { ...RESCHEDULE_COMMAND, changeRequestedBy: 'patient' },
      staff
    );
    await service.cancel(
      'appointment_server_001',
      { ...CANCEL_COMMAND, changeRequestedBy: 'clinic' },
      staff
    );
    expect(reschedule.mock.calls[0]?.[0]).toMatchObject({
      changeRequestedBy: 'patient',
      audit: { reasonCode: 'change_requested_by_patient' }
    });
    expect(transition.mock.calls[0]?.[0]).toMatchObject({
      transition: 'cancel',
      changeRequestedBy: 'clinic',
      audit: { reasonCode: 'change_requested_by_clinic' }
    });
  });

  it('treats staff who say nothing as the clinic and keeps the old hash and null reason', async () => {
    const { reschedule, transition, service } = createBoundary();
    await service.reschedule(
      'appointment_server_001',
      RESCHEDULE_COMMAND,
      staff
    );
    await service.cancel('appointment_server_001', CANCEL_COMMAND, staff);
    const moved = reschedule.mock.calls[0]?.[0];
    const cancelled = transition.mock.calls[0]?.[0];
    expect(moved).not.toHaveProperty('changeRequestedBy');
    expect(cancelled).not.toHaveProperty('changeRequestedBy');
    expect(moved?.audit.reasonCode).toBeNull();
    expect(cancelled?.audit.reasonCode).toBeNull();
    expect(moved?.idempotency.requestHash).toBe(
      rescheduleAppointmentIdempotency({
        key: RESCHEDULE_COMMAND.idempotencyKey,
        actorId: staff.actorId,
        appointmentId: 'appointment_server_001',
        targetSlotId: RESCHEDULE_COMMAND.targetSlotId
      }).requestHash
    );
    expect(cancelled?.idempotency.requestHash).toBe(
      transitionAppointmentIdempotency({
        key: CANCEL_COMMAND.idempotencyKey,
        actorId: staff.actorId,
        appointmentId: 'appointment_server_001',
        transition: 'cancel'
      }).requestHash
    );
  });

  it('never lets arrive, complete or no-show carry it', async () => {
    const { transition, service } = createBoundary();
    transition.mockResolvedValueOnce({
      appointmentId: 'appointment_server_001',
      replayed: false,
      status: 'arrived'
    });
    await service.arrive('appointment_server_001', CANCEL_COMMAND, staff);
    expect(transition.mock.calls[0]?.[0]).not.toHaveProperty(
      'changeRequestedBy'
    );
  });
});
