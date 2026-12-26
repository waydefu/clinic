import 'reflect-metadata';

import { Module, RequestMethod } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication
} from '@nestjs/platform-fastify';
import { calendarEventIdForAppointment, type Role } from '@beauessence/domain';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { controllerRoutes } from '../../../../tests/helpers/controller-routes.js';
import {
  MemoryFirestore,
  type MemoryCollections,
  type MemoryDocument
} from '../../../../tests/helpers/memory-firestore.js';
import { CalendarPilotSessionGuard } from '../auth/calendar-pilot.guard.js';
import { FirestoreBookingRepository } from '../firestore/booking.repository.js';
import { FirestoreCalendarPilotRepository } from '../firestore/calendar-pilot.repository.js';
import { FirestoreClinicCalendarCandidateStore } from '../firestore/clinic-calendar-review.repository.js';
import { ApiExceptionFilter } from '../platform/errors/api-exception.filter.js';
import { WP_B2_RATE_LIMITER } from '../platform/runtime/wp-b2-rate-limiter.js';
import { CalendarPilotSyntheticSurfaceGuard } from './calendar-pilot-synthetic-surface.guard.js';
import { CalendarPilotApplicationService } from './calendar-pilot.application-service.js';
import { CalendarPilotController } from './calendar-pilot.controller.js';
import {
  CALENDAR_PILOT_APPLICATION,
  CALENDAR_PILOT_SESSIONS
} from './calendar-pilot.tokens.js';
import { ClinicCalendarReviewApplicationService } from './clinic-calendar-review.application-service.js';

// Every route answers from stored documents through the real controller,
// application services and Firestore repositories, wired as in
// CalendarPilotModule. The controller admits each body through its response
// schema, so a mapping that drifts from the contract is a 500 here. Only the
// database and the session lookup are doubles.

const NOW = '2029-12-15T09:00:00.000Z';
const EARLIER = '2029-12-15T08:00:00.000Z';
const EXPIRES = '2030-01-31T00:00:00.000Z';
const ACTIVE = 'calendar_source_001';
const STANDBY = 'calendar_source_002';
const VERSION = 3;
// 2030-01-02 is a Wednesday; 04:30Z is 12:30 in Taipei.
const AT_1200 = '2030-01-02T04:00:00.000Z';
const AT_1230 = '2030-01-02T04:30:00.000Z';
const AT_1300 = '2030-01-02T05:00:00.000Z';
const AT_1330 = '2030-01-02T05:30:00.000Z';
const ETAG = 'etag_synthetic_001';

const PILOT = {
  configuration: 'calendar_pilot_configuration',
  sources: 'calendar_pilot_sources',
  preflights: 'calendar_pilot_preflights',
  candidates: 'calendar_pilot_candidates',
  mirrors: 'calendar_pilot_mirrors',
  blocks: 'calendar_pilot_availability_blocks',
  appointments: 'calendar_pilot_appointments',
  patients: 'calendar_pilot_patients'
} as const;

const BARE_CONFIGURATION = {
  activeSourceId: ACTIVE,
  version: VERSION,
  expiresAt: EXPIRES,
  health: 'healthy',
  inboundEnabled: true,
  outboundEnabled: true
};
const CONFIGURATION = {
  ...BARE_CONFIGURATION,
  previousSourceId: STANDBY,
  lastSuccessfulSyncAt: EARLIER,
  nextScheduledSyncAt: NOW
};
const SYNCED_SOURCE = {
  displayName: 'CAL-PILOT 合成來源甲',
  enabled: true,
  state: 'error',
  syncToken: 'synthetic_sync_token',
  lastSyncedAt: EARLIER,
  lastErrorCode: 'sync_token_expired'
};
const BARE_SOURCE = { displayName: 'CAL-PILOT 合成來源乙', enabled: true };

const configured = (
  configuration: MemoryDocument = CONFIGURATION
): MemoryCollections => ({ [PILOT.configuration]: { active: configuration } });

const sourceSummary = (
  sourceId: string,
  source: MemoryDocument,
  over: MemoryDocument
) => ({
  sourceId,
  displayName: source['displayName'],
  state: 'standby',
  active: false,
  previous: false,
  version: VERSION,
  lastSyncedAt: source['lastSyncedAt'] ?? null,
  lastErrorCode: source['lastErrorCode'] ?? null,
  ...over
});

const preflight = (
  sourceId: string,
  over: MemoryDocument = {}
): MemoryDocument => ({
  preflightId: 'preflight_001',
  sourceId,
  expectedVersion: VERSION,
  status: 'passed',
  readable: true,
  writable: true,
  scannedEvents: 4,
  validEvents: 3,
  invalidEvents: 1,
  completedAt: EARLIER,
  expiresAt: '2029-12-15T09:15:00.000Z',
  ...over
});

const PARSED_APPOINTMENT = {
  ok: true,
  kind: 'appointment',
  patientCode: 'A17',
  bookingKind: 'initial',
  serviceId: 'service_snoring',
  displayLabel: 'A17，初診，止鼾',
  startsAt: AT_1230,
  endsAt: AT_1300
};
const PARSED_BUSY = {
  ok: true,
  kind: 'busy',
  busyReason: 'meeting',
  displayLabel: '忙碌：會議',
  startsAt: AT_1230,
  endsAt: AT_1300
};
const UNREADABLE = { ok: false, errors: ['title_format_invalid'] };

/** The public half of a stored candidate; what the list and reviews return. */
const CANDIDATE = {
  candidateId: 'candidate_001',
  kind: 'create_appointment',
  status: 'pending',
  displayLabel: PARSED_APPOINTMENT.displayLabel,
  startsAt: AT_1230,
  endsAt: AT_1300,
  sourceVersion: VERSION,
  expectedVersion: 1,
  validationErrors: [],
  createdAt: EARLIER,
  before: null
};
/** The same candidate as the sync worker stores it, internal fields included. */
const storedCandidate = (over: MemoryDocument = {}): MemoryDocument => ({
  ...CANDIDATE,
  mirrorId: 'mirror_001',
  expectedEtag: ETAG,
  sourceId: ACTIVE,
  parsed: PARSED_APPOINTMENT,
  appointmentId: null,
  ...over
});
const UNMATCHED = {
  candidateId: 'candidate_003',
  kind: 'unmatched',
  status: 'unmatched',
  displayLabel: '未對應事件'
};
const INVALID_FORMAT = {
  kind: 'invalid_format',
  displayLabel: '格式需修正',
  startsAt: null,
  endsAt: null,
  validationErrors: ['title_format_invalid']
};
const mirror = (over: MemoryDocument = {}): MemoryDocument => ({
  mirrorId: 'mirror_001',
  sourceId: ACTIVE,
  externalEventId: 'synthetic_event_001',
  etag: ETAG,
  externalStatus: 'confirmed',
  sourceVersion: VERSION,
  parsed: UNREADABLE,
  localDirty: false,
  updatedAt: EARLIER,
  ...over
});
// Adopting a busy event publishes closures, so a clinic schedule must exist.
const PUBLISHED_SCHEDULE = {
  schemaVersion: 1,
  publishedVersion: 1,
  publishedAt: EARLIER,
  schedule: {
    timeZone: 'Asia/Taipei',
    weeklyAvailability: [],
    dateExceptions: []
  }
};
const candidateStore = (
  candidate: MemoryDocument,
  mirrorOver: MemoryDocument = {}
): MemoryCollections => ({
  ...configured(),
  [PILOT.candidates]: { candidate_001: candidate },
  [PILOT.mirrors]: { mirror_001: mirror(mirrorOver) },
  [PILOT.patients]: { A17: { enabled: true } },
  schedules: { current: PUBLISHED_SCHEDULE }
});

const PROJECTED_APPOINTMENT = {
  projectionId: expect.any(String),
  kind: 'appointment',
  displayLabel: PARSED_APPOINTMENT.displayLabel,
  startsAt: AT_1230,
  endsAt: AT_1300,
  sourceVersion: VERSION,
  bookingKind: 'initial',
  serviceId: 'service_snoring',
  busyReason: null
};
const PROJECTED_BUSY = {
  ...PROJECTED_APPOINTMENT,
  kind: 'busy',
  displayLabel: PARSED_BUSY.displayLabel,
  bookingKind: null,
  serviceId: null,
  busyReason: 'meeting'
};

// A clinic booking whose Google event moved from 12:00 to 12:30.
const CLINIC_ID = 'appointment_001';
const CLINIC_PUBLIC = {
  kind: 'update_appointment',
  displayLabel: '診所預約',
  appointmentId: CLINIC_ID,
  changedFields: ['startsAt', 'endsAt']
};
const CLINIC_BEFORE = {
  kind: 'appointment',
  displayLabel: '診所預約',
  startsAt: AT_1200,
  endsAt: AT_1230
};
const CLINIC_CANDIDATE = storedCandidate({
  ...CLINIC_PUBLIC,
  localRecordId: CLINIC_ID,
  parsed: UNREADABLE,
  appointmentStatusAtDetection: 'confirmed',
  appointmentStartsAtAtDetection: AT_1200
});
const clinicStore = (
  candidate: MemoryDocument = CLINIC_CANDIDATE,
  slots: Record<string, MemoryDocument> = {}
): MemoryCollections => ({
  ...candidateStore(candidate, {
    externalEventId: calendarEventIdForAppointment(CLINIC_ID),
    linkId: CLINIC_ID
  }),
  schedules: {
    current: {
      schemaVersion: 1,
      publishedVersion: 1,
      publishedAt: EARLIER,
      schedule: {
        timeZone: 'Asia/Taipei',
        weeklyAvailability: [
          {
            weekday: 3,
            intervals: [{ startLocalTime: '12:00', endLocalTime: '20:30' }]
          }
        ],
        dateExceptions: []
      }
    }
  },
  slots: {
    slot_20300102_1200: {
      kind: 'initial',
      startsAt: AT_1200,
      reservationId: CLINIC_ID
    },
    ...slots
  },
  appointments: {
    [CLINIC_ID]: {
      slotId: 'slot_20300102_1200',
      startsAt: AT_1200,
      patientId: 'patient_001',
      bookingKind: 'initial',
      status: 'confirmed'
    }
  },
  patients: {
    patient_001: { name: '合成患者甲', phoneDigits: '0900000001' }
  },
  patient_booking_guards: {
    patient_001: {
      activeAppointmentId: CLINIC_ID,
      status: 'confirmed',
      updatedAt: EARLIER
    }
  }
});

const PILOT_APPOINTMENT = {
  appointmentId: 'pilot_appointment_001',
  patientCode: 'A17',
  bookingKind: 'initial',
  serviceId: 'service_snoring',
  startsAt: AT_1200,
  endsAt: AT_1230,
  status: 'confirmed',
  version: 1
};
const pilotAppointments = (
  ...appointments: readonly (typeof PILOT_APPOINTMENT & MemoryDocument)[]
): MemoryCollections => ({
  ...configured(),
  [PILOT.appointments]: Object.fromEntries(
    appointments.map((item) => [item.appointmentId, item])
  )
});

const KEY = { idempotencyKey: 'calendar_response_0001', expectedVersion: 1 };
const SWITCH = { ...KEY, expectedVersion: VERSION };
const CREATE = {
  ...KEY,
  expectedVersion: 0,
  patientCode: 'A17',
  bookingKind: 'initial',
  serviceId: 'service_snoring',
  startsAt: AT_1230
};

interface ResponseCase {
  /** As the controller declares it. */
  readonly route: string;
  readonly name: string;
  readonly url?: string;
  readonly store: MemoryCollections;
  readonly body?: object;
  /** Sent this many times; the last answer is checked. */
  readonly sends?: number;
  readonly expected: unknown;
}

const accepted = (over: MemoryDocument = {}) => ({
  ...CANDIDATE,
  status: 'accepted',
  expectedVersion: 2,
  ...over
});

const CASES: readonly ResponseCase[] = [
  {
    route: 'GET /calendar/status',
    name: 'with a synced active source and both sync clocks',
    store: {
      ...configured(),
      [PILOT.sources]: { [ACTIVE]: SYNCED_SOURCE },
      [PILOT.candidates]: {
        candidate_001: storedCandidate(),
        candidate_002: storedCandidate({ status: 'conflict' }),
        candidate_003: storedCandidate({ status: 'rejected' })
      }
    },
    expected: {
      health: 'healthy',
      activeSource: sourceSummary(ACTIVE, SYNCED_SOURCE, {
        state: 'active',
        active: true
      }),
      lastSuccessfulSyncAt: EARLIER,
      nextScheduledSyncAt: NOW,
      pendingCandidateCount: 1,
      conflictCount: 1,
      expiresAt: EXPIRES
    }
  },
  {
    route: 'GET /calendar/status',
    name: 'with no sync clock and no source document',
    store: configured(BARE_CONFIGURATION),
    expected: {
      health: 'healthy',
      activeSource: null,
      lastSuccessfulSyncAt: null,
      nextScheduledSyncAt: null,
      pendingCandidateCount: 0,
      conflictCount: 0,
      expiresAt: EXPIRES
    }
  },
  {
    route: 'GET /calendar/sources',
    name: 'with and without the last sync time and error code',
    store: {
      ...configured({
        ...CONFIGURATION,
        previousSourceId: ACTIVE,
        activeSourceId: STANDBY
      }),
      [PILOT.sources]: { [ACTIVE]: SYNCED_SOURCE, [STANDBY]: BARE_SOURCE }
    },
    expected: [
      sourceSummary(ACTIVE, SYNCED_SOURCE, { state: 'error', previous: true }),
      sourceSummary(STANDBY, BARE_SOURCE, { state: 'active', active: true })
    ]
  },
  {
    route: 'POST /calendar/sources/:sourceId/preflight',
    name: 'for a queued preflight',
    url: `/calendar/sources/${STANDBY}/preflight`,
    store: { ...configured(), [PILOT.sources]: { [STANDBY]: BARE_SOURCE } },
    body: SWITCH,
    expected: preflight(STANDBY, {
      preflightId: expect.any(String),
      status: 'queued',
      readable: false,
      writable: false,
      scannedEvents: 0,
      validEvents: 0,
      invalidEvents: 0,
      completedAt: NOW
    })
  },
  ...(
    [
      ['the previous source', SYNCED_SOURCE],
      ['no previous source document', undefined]
    ] as const
  ).flatMap(([name, previous]): ResponseCase[] => {
    const expected = {
      activeSource: sourceSummary(STANDBY, BARE_SOURCE, {
        state: 'active',
        active: true,
        version: VERSION + 1
      }),
      previousSource:
        previous === undefined
          ? null
          : sourceSummary(ACTIVE, previous, {
              state: 'error',
              previous: true,
              version: VERSION + 1
            }),
      version: VERSION + 1
    };
    const store = {
      ...configured(),
      [PILOT.sources]: {
        [STANDBY]: BARE_SOURCE,
        ...(previous === undefined ? {} : { [ACTIVE]: previous })
      },
      [PILOT.preflights]: { preflight_001: preflight(STANDBY) }
    };
    const body = { ...SWITCH, preflightId: 'preflight_001' };
    return [
      {
        route: 'POST /calendar/sources/:sourceId/activate',
        name: `with ${name}`,
        url: `/calendar/sources/${STANDBY}/activate`,
        store,
        body,
        expected
      },
      {
        route: 'POST /calendar/sources/rollback',
        name: `with ${name}`,
        store,
        body,
        expected
      }
    ];
  }),
  ...(['passed', 'failed'] as const).map((status): ResponseCase => ({
    route: 'GET /calendar/sources/preflights/:preflightId',
    name: `for a ${status} preflight`,
    url: '/calendar/sources/preflights/preflight_001',
    store: {
      ...configured(),
      [PILOT.preflights]: { preflight_001: preflight(STANDBY, { status }) }
    },
    expected: preflight(STANDBY, { status })
  })),
  {
    route: 'GET /calendar/candidates',
    name: 'with the linked booking, its patient name and a patient suggestion',
    store: {
      ...clinicStore(),
      [PILOT.candidates]: {
        candidate_001: CLINIC_CANDIDATE,
        candidate_003: storedCandidate({
          ...UNMATCHED,
          parsed: UNREADABLE,
          suggestedPatientId: 'patient_001',
          suggestionMethod: 'phone_month_day'
        })
      }
    },
    expected: [
      {
        ...CANDIDATE,
        ...CLINIC_PUBLIC,
        appointmentPatientName: '合成患者甲',
        before: CLINIC_BEFORE
      },
      {
        ...CANDIDATE,
        ...UNMATCHED,
        appointmentId: null,
        suggestedPatientId: 'patient_001',
        suggestedPatientName: '合成患者甲',
        suggestionMethod: 'phone_month_day'
      }
    ]
  },
  {
    route: 'GET /calendar/candidates',
    name: 'with no optional field stored',
    store: {
      ...configured(),
      [PILOT.candidates]: {
        candidate_001: storedCandidate({
          ...INVALID_FORMAT,
          parsed: UNREADABLE,
          appointmentId: undefined
        })
      }
    },
    expected: [{ ...CANDIDATE, ...INVALID_FORMAT }]
  },
  {
    route: 'POST /calendar/candidates/:candidateId/accept',
    name: 'for a new pilot appointment, with its projection',
    store: candidateStore(storedCandidate()),
    body: KEY,
    expected: { candidate: accepted(), projection: PROJECTED_APPOINTMENT }
  },
  {
    route: 'POST /calendar/candidates/:candidateId/accept',
    name: 'for a moved clinic booking, without a projection',
    store: clinicStore(),
    body: KEY,
    expected: { candidate: accepted(CLINIC_PUBLIC), projection: null }
  },
  {
    route: 'POST /calendar/candidates/:candidateId/accept',
    name: 'for a refused clinic move, with the refusal reason',
    store: clinicStore(CLINIC_CANDIDATE, {
      slot_20300102_1230: {
        kind: 'initial',
        startsAt: AT_1230,
        reservationId: 'appointment_002'
      }
    }),
    body: KEY,
    expected: {
      candidate: accepted({ ...CLINIC_PUBLIC, status: 'conflict' }),
      projection: null,
      refusalReason: 'slot_occupied'
    }
  },
  {
    route: 'POST /calendar/candidates/:candidateId/reject',
    name: 'for a clinic booking, with its link and changed fields',
    store: clinicStore({ ...CLINIC_CANDIDATE, before: CLINIC_BEFORE }),
    body: KEY,
    expected: {
      candidate: accepted({
        ...CLINIC_PUBLIC,
        status: 'rejected',
        before: CLINIC_BEFORE
      }),
      projection: null
    }
  },
  {
    route: 'POST /calendar/candidates/:candidateId/reject',
    name: 'for an unreadable title, with no time or earlier entry',
    store: candidateStore(
      storedCandidate({ ...INVALID_FORMAT, parsed: UNREADABLE })
    ),
    body: KEY,
    expected: {
      candidate: accepted({ ...INVALID_FORMAT, status: 'rejected' }),
      projection: null
    }
  },
  {
    route: 'POST /calendar/candidates/:candidateId/resolve',
    name: 'adopting the Google entry, with its projection',
    store: candidateStore(
      storedCandidate({
        kind: 'conflict',
        status: 'conflict',
        displayLabel: PARSED_BUSY.displayLabel,
        parsed: PARSED_BUSY
      })
    ),
    body: { ...KEY, resolution: 'google' },
    expected: {
      candidate: accepted({
        kind: 'conflict',
        displayLabel: PARSED_BUSY.displayLabel
      }),
      projection: PROJECTED_BUSY
    }
  },
  {
    route: 'POST /calendar/candidates/:candidateId/resolve',
    name: 'keeping the clinic time, without a projection',
    store: clinicStore({
      ...CLINIC_CANDIDATE,
      kind: 'conflict',
      status: 'conflict'
    }),
    body: { ...KEY, resolution: 'system' },
    expected: {
      candidate: accepted({
        ...CLINIC_PUBLIC,
        kind: 'conflict',
        status: 'rejected'
      }),
      projection: null
    }
  },
  {
    route: 'POST /calendar/candidates/:candidateId/correct',
    name: 'to an appointment, with booking kind and service',
    store: candidateStore(
      storedCandidate({ ...INVALID_FORMAT, parsed: UNREADABLE })
    ),
    body: {
      ...KEY,
      kind: 'appointment',
      patientCode: 'A17',
      bookingKind: 'initial',
      serviceId: 'service_snoring',
      startsAt: AT_1230
    },
    expected: { candidate: accepted(), projection: PROJECTED_APPOINTMENT }
  },
  {
    route: 'POST /calendar/candidates/:candidateId/correct',
    name: 'to an all-day block, with neither',
    store: candidateStore(
      storedCandidate({ ...INVALID_FORMAT, parsed: UNREADABLE })
    ),
    body: {
      ...KEY,
      kind: 'busy',
      busyReason: 'meeting',
      timeRange: {
        kind: 'all_day',
        startDate: '2030-01-02',
        endDate: '2030-01-03'
      }
    },
    expected: {
      candidate: accepted({
        kind: 'create_block',
        displayLabel: PARSED_BUSY.displayLabel,
        startsAt: '2030-01-01T16:00:00.000Z',
        endsAt: '2030-01-02T16:00:00.000Z'
      }),
      projection: {
        ...PROJECTED_BUSY,
        startsAt: '2030-01-01T16:00:00.000Z',
        endsAt: '2030-01-02T16:00:00.000Z'
      }
    }
  },
  {
    route: 'GET /calendar/availability',
    name: 'with a booking kind on an appointment and none on a busy block',
    store: {
      ...configured(),
      [PILOT.blocks]: {
        block_001: {
          kind: 'appointment',
          bookingKind: 'initial',
          startsAt: AT_1200,
          endsAt: AT_1230,
          displayLabel: 'A17，合成預約',
          sourceVersion: VERSION
        },
        block_002: {
          kind: 'busy',
          startsAt: AT_1230,
          endsAt: AT_1300,
          displayLabel: PARSED_BUSY.displayLabel,
          sourceVersion: VERSION
        }
      }
    },
    expected: {
      generatedAt: NOW,
      sourceVersion: VERSION,
      blocks: [
        {
          blockId: 'block_001',
          kind: 'appointment',
          bookingKind: 'initial',
          startsAt: AT_1200,
          endsAt: AT_1230,
          displayLabel: 'A17，合成預約'
        },
        {
          blockId: 'block_002',
          kind: 'busy',
          bookingKind: null,
          startsAt: AT_1230,
          endsAt: AT_1300,
          displayLabel: PARSED_BUSY.displayLabel
        }
      ]
    }
  },
  ...[1, 2].map((sends): ResponseCase => ({
    route: 'POST /calendar/synthetic-appointments',
    name: sends === 1 ? 'for a new appointment' : 'for a replayed request',
    store: configured(),
    body: CREATE,
    sends,
    expected: {
      appointment: {
        ...PILOT_APPOINTMENT,
        appointmentId: expect.any(String),
        startsAt: AT_1230,
        endsAt: AT_1300
      },
      replayed: sends === 2
    }
  })),
  {
    route: 'GET /calendar/synthetic-appointments',
    name: 'with and without updatedAt, dropping unlisted stored fields',
    store: pilotAppointments(
      { ...PILOT_APPOINTMENT, syntheticInternalOnly: 'synthetic marker' },
      {
        ...PILOT_APPOINTMENT,
        appointmentId: 'pilot_appointment_002',
        startsAt: AT_1230,
        endsAt: AT_1300,
        updatedAt: EARLIER
      }
    ),
    expected: [
      PILOT_APPOINTMENT,
      {
        ...PILOT_APPOINTMENT,
        appointmentId: 'pilot_appointment_002',
        startsAt: AT_1230,
        endsAt: AT_1300,
        updatedAt: EARLIER
      }
    ]
  },
  {
    route: 'GET /calendar/synthetic-patients',
    name: 'with enabled patients only',
    store: {
      [PILOT.patients]: {
        A17: { enabled: true, note: 'synthetic marker' },
        A18: { enabled: false }
      }
    },
    expected: [{ patientCode: 'A17' }]
  },
  ...[{}, { updatedAt: EARLIER }].flatMap((extra): ResponseCase[] => {
    const name = 'updatedAt' in extra ? 'with updatedAt' : 'without updatedAt';
    // Present, whichever time the write keeps.
    const returned =
      'updatedAt' in extra ? { updatedAt: expect.any(String) } : {};
    const store = pilotAppointments({ ...PILOT_APPOINTMENT, ...extra });
    return [
      {
        route:
          'POST /calendar/synthetic-appointments/:appointmentId/reschedule',
        name,
        url: '/calendar/synthetic-appointments/pilot_appointment_001/reschedule',
        store,
        body: { ...KEY, startsAt: AT_1300 },
        expected: {
          appointment: {
            ...PILOT_APPOINTMENT,
            ...returned,
            startsAt: AT_1300,
            endsAt: AT_1330,
            version: 2
          },
          replayed: false
        }
      },
      {
        route: 'POST /calendar/synthetic-appointments/:appointmentId/cancel',
        name,
        url: '/calendar/synthetic-appointments/pilot_appointment_001/cancel',
        store,
        body: KEY,
        expected: {
          appointment: {
            ...PILOT_APPOINTMENT,
            ...returned,
            status: 'cancelled',
            version: 2
          },
          replayed: false
        }
      }
    ];
  })
];

// The services keep one Firestore handle; each case replaces its documents.
const db = new MemoryFirestore();
const firestore = db.asFirestore();

const MAINTAINER: Role = 'system_admin';

@Module({
  controllers: [CalendarPilotController],
  providers: [
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
    {
      provide: CALENDAR_PILOT_SESSIONS,
      useValue: {
        authenticate: () =>
          Promise.resolve({
            actorId: 'staff_synthetic_001',
            actorRole: MAINTAINER,
            sessionId: 'session_synthetic_001'
          }),
        assertCsrf: () => Promise.resolve()
      }
    },
    {
      provide: WP_B2_RATE_LIMITER,
      useValue: {
        authenticateAttempt: (_i: unknown, verify: () => Promise<unknown>) =>
          verify(),
        assertRequest: () => Promise.resolve()
      }
    },
    CalendarPilotSessionGuard,
    CalendarPilotSyntheticSurfaceGuard,
    {
      provide: CALENDAR_PILOT_APPLICATION,
      useFactory: () =>
        new CalendarPilotApplicationService(
          new FirestoreCalendarPilotRepository(firestore),
          { nowUtc: () => NOW },
          new ClinicCalendarReviewApplicationService(
            new FirestoreClinicCalendarCandidateStore(
              firestore,
              new FirestoreBookingRepository(firestore)
            ),
            () => NOW,
            () => undefined
          )
        )
    }
  ]
})
class CalendarResponseHarnessModule {}

describe('CalendarPilotController responses from stored documents', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'beauessence-clinic-stg-c1a01');
    vi.stubEnv('FIRESTORE_EMULATOR_HOST', '');
    app = await NestFactory.create<NestFastifyApplication>(
      CalendarResponseHarnessModule,
      new FastifyAdapter({ logger: false }),
      { logger: false }
    );
    await app.init();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await app?.close();
  });

  it('has a populated response case for every route of the controller', () => {
    expect([...new Set(CASES.map((item) => item.route))].sort()).toEqual(
      controllerRoutes(CalendarPilotController, RequestMethod).sort()
    );
  });

  it.each(
    CASES.map((item) => [`${item.route} answers ${item.name}`, item] as const)
  )('%s', async (_title, item) => {
    db.collections = structuredClone(item.store);
    const [method, path] = item.route.split(' ') as ['GET' | 'POST', string];
    const url = item.url ?? path.replace(':candidateId', 'candidate_001');
    expect(url).not.toContain(':');
    const send = () =>
      app.inject({
        method,
        url,
        headers: {
          cookie: '__session=synthetic',
          'x-csrf-token': 'synthetic'
        },
        ...(item.body === undefined ? {} : { payload: item.body })
      });
    for (let sent = 1; sent < (item.sends ?? 1); sent += 1) await send();
    const response = await send();
    expect({ status: response.statusCode, body: response.json() }).toEqual({
      status: method === 'GET' ? 200 : 201,
      body: item.expected
    });
  });
});
