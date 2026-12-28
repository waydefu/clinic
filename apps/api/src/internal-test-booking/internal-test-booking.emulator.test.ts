import 'reflect-metadata';
import { syntheticOpenMaintenanceControl } from '../../../../tests/helpers/synthetic-maintenance.js';

import {
  deleteApp,
  getApp,
  getApps,
  initializeApp,
  type App
} from 'firebase-admin/app';
import type { Auth, DecodedIdToken } from 'firebase-admin/auth';
import {
  getFirestore,
  type DocumentData,
  type Firestore
} from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Module } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication
} from '@nestjs/platform-fastify';

import { INTERNAL_TEST_PRIVACY_POLICY_VERSION } from '@beauessence/contracts';
import { LOOKUP_FAILURE_THRESHOLD } from '@beauessence/domain';

import {
  CALENDAR_PILOT_COOKIE,
  CalendarPilotSessionService
} from '../auth/calendar-pilot-session.js';
import { ApiExceptionFilter } from '../platform/errors/api-exception.filter.js';
import { ApiSafetyModule } from '../firestore/api-safety.module.js';
import { RATE_LIMIT_COLLECTION } from '../firestore/rate-limit.repository.js';
import { COLLECTIONS } from '../firestore/booking.repository.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../../../packages/config/src/index.js';
import { InMemoryCalendar } from '../../../worker/src/calendar-port.js';
import { createInternalTestOutboxRuntime } from '../../../worker/src/internal-test-outbox-runtime.js';
import { InternalTestBookingModule } from './internal-test-booking.module.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const projectId = LOCAL_FIREBASE_PROJECT_ID;
const NOW = '2029-12-15T09:00:00.000Z';
const SLOT_ID = 'slot_20300102_1200';
// The visit (SLOT_ID, 12:00 Taipei on 2030-01-02) is arrived at 11:45 and
// completed at 12:30 that day; neither is recorded before the visit day.
const VISIT_ARRIVED_AT = '2030-01-02T03:45:00.000Z';
const VISIT_COMPLETED_AT = '2030-01-02T04:30:00.000Z';
const EXPIRES_AT = '2099-01-01T00:00:00.000Z';
const MANAGER_EMAIL = 'manager@example.com';
const MANAGER_UID = 'pilot_user_001';
const PATIENT_EMAIL = 'patient@example.com';
const PATIENT_UID = 'patient_001';

const PUBLISH_BODY = {
  idempotencyKey: 'schedule_publish_0010',
  expectedVersion: 0,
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
} as const;

const CREATE_BODY = {
  idempotencyKey: 'booking-idempotency-0010',
  slotId: SLOT_ID,
  serviceId: 'service_consult',
  bookingKind: 'initial'
} as const;

interface FakeAccount {
  uid: string;
  email: string;
  totp: boolean;
  disabled: boolean;
  refreshTokensRevoked: boolean;
}

/** firebase-admin rejects with a coded error; the API reads the code. */
const sdkError = (code: string) => Object.assign(new Error(code), { code });

/**
 * Deterministic in-memory Firebase Auth stand-in. No network, no real
 * accounts: cookie/id-token strings map to accounts created per test.
 */
class FakeAuth {
  private accounts = new Map<string, FakeAccount>();
  private idTokens = new Map<string, { uid: string; authTime?: number }>();
  private sessionCookies = new Map<string, string>();
  private minted = 0;

  addAccount(account: FakeAccount): void {
    this.accounts.set(account.uid, account);
  }

  /** `signedInAt` fixes when the sign-in behind the token happened. */
  mintIdToken(uid: string, signedInAt?: string): string {
    const token = `id_token_${uid}_${this.minted}`;
    this.minted += 1;
    this.idTokens.set(token, {
      uid,
      ...(signedInAt === undefined
        ? {}
        : { authTime: Date.parse(signedInAt) / 1000 })
    });
    return token;
  }

  private decodedFor(uid: string, authTime?: number): DecodedIdToken {
    const account = this.accounts.get(uid);
    if (account === undefined) throw new Error(`unknown account ${uid}`);
    return {
      uid,
      email: account.email,
      email_verified: true,
      // 往前一秒：session 的 now 在 await verifyIdToken 之前取得，若剛好跨秒，
      // auth_time 會晚於 now 而被 proofLifetime 拒絕（B-20）。
      auth_time: authTime ?? Math.floor(Date.now() / 1000) - 1,
      firebase: {
        sign_in_provider: 'google.com',
        sign_in_second_factor: account.totp ? 'totp' : undefined
      }
    } as unknown as DecodedIdToken;
  }

  verifyIdToken(idToken: string): Promise<DecodedIdToken> {
    const minted = this.idTokens.get(idToken);
    if (minted === undefined) return Promise.reject(new Error('invalid token'));
    return Promise.resolve(this.decodedFor(minted.uid, minted.authTime));
  }

  verifySessionCookie(
    cookieValue: string,
    checkRevoked: boolean
  ): Promise<DecodedIdToken> {
    const uid = this.sessionCookies.get(cookieValue);
    if (uid === undefined)
      return Promise.reject(sdkError('auth/argument-error'));
    const account = this.accounts.get(uid);
    if (account === undefined)
      return Promise.reject(sdkError('auth/user-not-found'));
    if (checkRevoked && account.refreshTokensRevoked)
      return Promise.reject(sdkError('auth/session-cookie-revoked'));
    return Promise.resolve(this.decodedFor(uid));
  }

  getUser(uid: string): Promise<{ disabled: boolean }> {
    const account = this.accounts.get(uid);
    if (account === undefined)
      return Promise.reject(sdkError('auth/user-not-found'));
    return Promise.resolve({ disabled: account.disabled });
  }

  createSessionCookie(): Promise<string> {
    const cookie = `session_cookie_${this.minted}`;
    this.minted += 1;
    return Promise.resolve(cookie);
  }

  linkSessionCookie(cookieValue: string, uid: string): void {
    this.sessionCookies.set(cookieValue, uid);
  }
}

let nowUtc = NOW;
const clock = { nowUtc: () => nowUtc };

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

type LogicalSnapshot = Record<
  string,
  readonly { readonly id: string; readonly data: DocumentData }[]
>;

async function wipeCollections(db: Firestore): Promise<void> {
  for (const collection of Object.values(COLLECTIONS)) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

async function takeLogicalSnapshot(db: Firestore): Promise<LogicalSnapshot> {
  return Object.fromEntries(
    await Promise.all(
      Object.values(COLLECTIONS).map(async (collection) => {
        const documents = await db.collection(collection).get();
        return [
          collection,
          documents.docs.map((document) => ({
            id: document.id,
            data: document.data()
          }))
        ] as const;
      })
    )
  );
}

async function restoreLogicalSnapshot(
  db: Firestore,
  snapshot: LogicalSnapshot
): Promise<void> {
  const batch = db.batch();
  for (const [collection, documents] of Object.entries(snapshot)) {
    for (const document of documents) {
      batch.create(db.collection(collection).doc(document.id), document.data);
    }
  }
  await batch.commit();
}

function composingModule(auth: Auth, sessions: CalendarPilotSessionService) {
  @Module({
    providers: [{ provide: APP_FILTER, useClass: ApiExceptionFilter }],
    imports: [
      ApiSafetyModule,
      InternalTestBookingModule.register({
        clock,
        auth,
        sessions
      })
    ]
  })
  class InternalTestBookingComposingModule {}

  return InternalTestBookingComposingModule;
}

describe('InternalTestBookingModule composing HTTP occupancy', () => {
  let firebaseApp: App;
  let db: Firestore;
  let nestApp: NestFastifyApplication | undefined;
  let fake: FakeAuth;
  let sessions: CalendarPilotSessionService;
  let managerCookie: string;
  let managerCsrf: string;
  let managerSessionId: string;
  let patientToken: string;
  const previousEnv = {
    enabled: process.env['INTERNAL_TEST_BOOKING_ENABLED'],
    expires: process.env['INTERNAL_TEST_BOOKING_EXPIRES_AT_UTC'],
    managers: process.env['CALENDAR_PILOT_MANAGER_EMAILS']
  };

  beforeAll(async () => {
    process.env['INTERNAL_TEST_BOOKING_ENABLED'] = 'true';
    process.env['INTERNAL_TEST_BOOKING_EXPIRES_AT_UTC'] = EXPIRES_AT;
    process.env['CALENDAR_PILOT_MANAGER_EMAILS'] = MANAGER_EMAIL;
    firebaseApp = getApps().some((app) => app.name === '[DEFAULT]')
      ? getApp()
      : initializeApp({ projectId });
    db = getFirestore(firebaseApp);
    fake = new FakeAuth();
    fake.addAccount({
      uid: MANAGER_UID,
      email: MANAGER_EMAIL,
      totp: true,
      disabled: false,
      refreshTokensRevoked: false
    });
    fake.addAccount({
      uid: PATIENT_UID,
      email: PATIENT_EMAIL,
      totp: false,
      disabled: false,
      refreshTokensRevoked: false
    });
    sessions = new CalendarPilotSessionService(
      fake as unknown as Auth,
      db,
      process.env
    );
    const created = await sessions.create(fake.mintIdToken(MANAGER_UID));
    fake.linkSessionCookie(created.cookieValue, MANAGER_UID);
    managerCookie = `${CALENDAR_PILOT_COOKIE}=${created.cookieValue}`;
    managerCsrf = created.csrfToken;
    const authentication = await sessions.authenticate(created.cookieValue);
    managerSessionId = authentication.sessionId;
    patientToken = fake.mintIdToken(PATIENT_UID);
  });

  afterAll(async () => {
    await nestApp?.close();
    nestApp = undefined;
    if (firebaseApp.name === '[DEFAULT]') await deleteApp(firebaseApp);
    restoreEnv('INTERNAL_TEST_BOOKING_ENABLED', previousEnv.enabled);
    restoreEnv('INTERNAL_TEST_BOOKING_EXPIRES_AT_UTC', previousEnv.expires);
    restoreEnv('CALENDAR_PILOT_MANAGER_EMAILS', previousEnv.managers);
  });

  beforeEach(async () => {
    nowUtc = NOW;
    await wipeCollections(db);
    await db
      .collection('patients')
      .doc(PATIENT_UID)
      .set({ patientId: PATIENT_UID, phoneDigits: '0900000001' });
    // These independent scenarios deliberately reuse the same synthetic
    // credentials. Fresh limiter state needs both the durable emulator rows
    // and a fresh Nest process-local burst limiter; never reset either during
    // a scenario, including the logical restore performed inside a test.
    await nestApp?.close();
    nestApp = undefined;
    const limiterRows = await db
      .collection(RATE_LIMIT_COLLECTION)
      .listDocuments();
    await Promise.all(limiterRows.map((row) => row.delete()));
    const instance = await NestFactory.create<NestFastifyApplication>(
      composingModule(fake as unknown as Auth, sessions),
      new FastifyAdapter({ logger: false }),
      { logger: false }
    );
    instance.setGlobalPrefix('v1');
    await instance.init();
    await instance.getHttpAdapter().getInstance().ready();
    nestApp = instance;
    // Explicit synthetic trusted association for this injected SDK harness.
    // Production has no UID association adapter and therefore fails closed.
    Object.assign(instance.get('PatientDirectory'), {
      readVerifiedPatientId: (uid: string) =>
        Promise.resolve(uid === PATIENT_UID ? PATIENT_UID : undefined)
    });
  });

  function requireHarness(): NestFastifyApplication {
    if (nestApp === undefined) throw new Error('Nest harness was not started.');
    return nestApp;
  }

  function managerHeaders(csrf = true): Record<string, string> {
    return {
      cookie: managerCookie,
      ...(csrf ? { 'x-csrf-token': managerCsrf } : {})
    };
  }

  function patientHeaders(): Record<string, string> {
    return { authorization: `Bearer ${patientToken}` };
  }

  it('opens the IP-001 gate to authentication, not an unauthenticated write', async () => {
    const unauthenticated = await requireHarness().inject({
      method: 'POST',
      url: '/v1/bookings',
      payload: CREATE_BODY
    });
    expect(unauthenticated.statusCode).toBe(401);
  });

  it('enforces the auth failure lock within one independent scenario', async () => {
    const harness = requireHarness();
    for (let attempt = 0; attempt < LOOKUP_FAILURE_THRESHOLD; attempt += 1) {
      const denied = await harness.inject({
        method: 'POST',
        url: '/v1/schedule/publish',
        headers: managerHeaders(false),
        payload: PUBLISH_BODY
      });
      expect(denied.statusCode).toBe(401);
    }
    const locked = await harness.inject({
      method: 'POST',
      url: '/v1/schedule/publish',
      headers: managerHeaders(),
      payload: PUBLISH_BODY
    });
    expect(locked.statusCode).toBe(429);
    expect(locked.headers['retry-after']).toMatch(/^\d+$/);
  });

  it.each(['missing', 'invalid'])(
    'denies staff writes with %s CSRF',
    async (state: string) => {
      const harness = requireHarness();
      const accepted = await harness.inject({
        method: 'POST',
        url: '/v1/schedule/publish',
        headers: managerHeaders(),
        payload: PUBLISH_BODY
      });
      expect(accepted.statusCode).toBe(201);
      const before = await takeLogicalSnapshot(db);
      const headers = managerHeaders(false);
      if (state === 'invalid') {
        headers['x-csrf-token'] = 'invalid-invalid-invalid-invalid';
      }
      const denied = await harness.inject({
        method: 'POST',
        url: '/v1/schedule/publish',
        headers,
        payload: {
          ...PUBLISH_BODY,
          idempotencyKey: 'schedule-schedule-schedule-schedule-schedule',
          expectedVersion: 1
        }
      });
      expect(denied.statusCode).toBe(401);
      expect(await takeLogicalSnapshot(db)).toEqual(before);
    }
  );

  it.each([
    { disabled: true, refreshTokensRevoked: false },
    { disabled: false, refreshTokensRevoked: true }
  ])('denies staff writes after account state changes %j', async (state) => {
    const harness = requireHarness();
    const accepted = await harness.inject({
      method: 'POST',
      url: '/v1/schedule/publish',
      headers: managerHeaders(),
      payload: PUBLISH_BODY
    });
    expect(accepted.statusCode).toBe(201);
    const before = await takeLogicalSnapshot(db);
    const session = db
      .collection('calendar_pilot_sessions')
      .doc(managerSessionId);
    fake.addAccount({
      uid: MANAGER_UID,
      email: MANAGER_EMAIL,
      totp: true,
      ...state
    });
    try {
      const denied = await harness.inject({
        method: 'POST',
        url: '/v1/schedule/publish',
        headers: managerHeaders(),
        payload: {
          ...PUBLISH_BODY,
          idempotencyKey: 'schedule-schedule-schedule-schedule-schedule',
          expectedVersion: 1
        }
      });
      expect(denied.statusCode).toBe(401);
      expect(await takeLogicalSnapshot(db)).toEqual(before);
    } finally {
      fake.addAccount({
        uid: MANAGER_UID,
        email: MANAGER_EMAIL,
        totp: true,
        disabled: false,
        refreshTokensRevoked: false
      });
      // A stopped account loses its sessions for good; the next tests share
      // this one, so put it back as it was.
      const ended = (await session.get()).data()?.['revokedAt'] as unknown;
      expect(ended !== null).toBe(state.disabled);
      await session.update({ revokedAt: null });
    }
  });

  it.each(['expired', 'revoked'])(
    'denies staff writes when the stored session is %s',
    async (state: string) => {
      const harness = requireHarness();
      const accepted = await harness.inject({
        method: 'POST',
        url: '/v1/schedule/publish',
        headers: managerHeaders(),
        payload: PUBLISH_BODY
      });
      expect(accepted.statusCode).toBe(201);
      const before = await takeLogicalSnapshot(db);
      const session = db
        .collection('calendar_pilot_sessions')
        .doc(managerSessionId);
      const previous = (await session.get()).data();
      if (previous === undefined) throw new Error('synthetic session missing');
      try {
        const inactiveAt = new Date().toISOString();
        await session.update(
          state === 'expired'
            ? { expiresAt: inactiveAt }
            : { revokedAt: inactiveAt }
        );
        const denied = await harness.inject({
          method: 'POST',
          url: '/v1/schedule/publish',
          headers: managerHeaders(),
          payload: {
            ...PUBLISH_BODY,
            idempotencyKey: 'schedule-schedule-schedule-schedule-schedule',
            expectedVersion: 1
          }
        });
        expect(denied.statusCode).toBe(401);
        expect(await takeLogicalSnapshot(db)).toEqual(before);
      } finally {
        await session.set(previous);
      }
      expect((await session.get()).data()).toEqual(previous);
    }
  );

  it('publishes, books, stamps privacy-v1, and projects calendar outbox in memory', async () => {
    const harness = requireHarness();

    const published = await harness.inject({
      method: 'POST',
      url: '/v1/schedule/publish',
      headers: managerHeaders(),
      payload: PUBLISH_BODY
    });
    expect(published.statusCode).toBe(201);

    const listed = await harness.inject({
      method: 'GET',
      url: '/v1/slots?kind=initial',
      headers: patientHeaders()
    });
    expect(listed.statusCode).toBe(200);
    const listedBody = JSON.parse(listed.payload) as {
      slots: Array<{ slotId: string; available: boolean }>;
    };
    expect(
      listedBody.slots.some((slot) => slot.slotId === SLOT_ID && slot.available)
    ).toBe(true);
    await expect(
      db.collection(COLLECTIONS.slots).doc(SLOT_ID).get()
    ).resolves.toMatchObject({ exists: false });

    const created = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      headers: patientHeaders(),
      payload: CREATE_BODY
    });
    expect(created.statusCode).toBe(201);
    const createdBody = JSON.parse(created.payload) as {
      appointmentId: string;
      status: string;
      startsAt: string;
      endsAt: string;
    };
    expect(createdBody).toMatchObject({
      status: 'confirmed',
      startsAt: '2030-01-02T04:00:00.000Z',
      endsAt: '2030-01-02T04:30:00.000Z'
    });
    expect(createdBody.appointmentId).toMatch(/^[0-9a-f]{32}$/);

    const slot = await db.collection(COLLECTIONS.slots).doc(SLOT_ID).get();
    expect(slot.data()?.['reservationId']).toBe(createdBody.appointmentId);

    const audits = await db.collection(COLLECTIONS.auditEvents).get();
    const confirmed = audits.docs
      .map((document) => document.data())
      .find((event) => event['action'] === 'appointment_confirmed');
    expect(confirmed).toMatchObject({
      policyVersion: INTERNAL_TEST_PRIVACY_POLICY_VERSION,
      occurredAt: NOW,
      actorRole: 'patient',
      actorId: PATIENT_UID
    });

    const jobs = await db.collection(COLLECTIONS.outboxJobs).get();
    expect(jobs.size).toBe(1);
    const job = jobs.docs[0]?.data();
    expect(job).toMatchObject({
      type: 'calendar_projection_requested',
      appointmentId: createdBody.appointmentId,
      appointmentStatus: 'confirmed',
      status: 'pending'
    });
    expect(job).not.toHaveProperty('patientName');
    expect(job).not.toHaveProperty('nationalId');

    const calendar = new InMemoryCalendar();
    const outbox = createInternalTestOutboxRuntime({
      db,
      maintenanceControl: syntheticOpenMaintenanceControl(),
      calendar,
      clock: () => NOW,
      random: () => 0.5
    });
    await expect(outbox.run()).resolves.toMatchObject({
      summary: { claimed: 1, completed: 1 },
      snapshot: { pending: 0, deadLettered: 0 },
      alerts: []
    });
    const [event] = [...calendar.events.values()];
    expect(event).toMatchObject({
      appointmentId: createdBody.appointmentId,
      appointmentStatus: 'confirmed',
      bookingKind: 'initial',
      startsAt: '2030-01-02T04:00:00.000Z'
    });
    expect(event).not.toHaveProperty('patientName');
    expect(event).not.toHaveProperty('nationalId');

    const cancelled = await harness.inject({
      method: 'POST',
      url: `/v1/bookings/${createdBody.appointmentId}/cancel`,
      headers: patientHeaders(),
      payload: { idempotencyKey: 'booking-idempotency-0011' }
    });
    expect(cancelled.statusCode).toBe(201);
    await expect(outbox.run()).resolves.toMatchObject({
      summary: { claimed: 1, completed: 1 }
    });
    // The event stays, free and marked as cancelled.
    expect([...calendar.events.values()]).toMatchObject([
      { appointmentStatus: 'cancelled', transparency: 'transparent' }
    ]);
    expect(calendar.cancelCount).toBe(0);
  });

  it('serves the published grid and booking after a logical restore', async () => {
    const harness = requireHarness();
    const published = await harness.inject({
      method: 'POST',
      url: '/v1/schedule/publish',
      headers: managerHeaders(),
      payload: {
        ...PUBLISH_BODY,
        idempotencyKey: 'schedule_publish_0011'
      }
    });
    expect(published.statusCode).toBe(201);

    const created = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      headers: patientHeaders(),
      payload: {
        ...CREATE_BODY,
        idempotencyKey: 'booking-idempotency-0012'
      }
    });
    expect(created.statusCode).toBe(201);
    const createdBody = JSON.parse(created.payload) as {
      appointmentId: string;
      status: string;
      startsAt: string;
    };

    const beforeIncident = await takeLogicalSnapshot(db);
    await wipeCollections(db);
    expect((await db.collection(COLLECTIONS.appointments).get()).size).toBe(0);
    await restoreLogicalSnapshot(db, beforeIncident);

    const queried = await harness.inject({
      method: 'GET',
      url: `/v1/bookings/${createdBody.appointmentId}`,
      headers: patientHeaders()
    });
    expect(queried.statusCode).toBe(200);
    expect(JSON.parse(queried.payload)).toMatchObject({
      appointmentId: createdBody.appointmentId,
      status: 'confirmed',
      startsAt: createdBody.startsAt
    });

    const listed = await harness.inject({
      method: 'GET',
      url: '/v1/slots?kind=initial',
      headers: patientHeaders()
    });
    expect(listed.statusCode).toBe(200);
    const listedBody = JSON.parse(listed.payload) as {
      slots: Array<{ slotId: string; available: boolean }>;
    };
    expect(
      listedBody.slots.some(
        (slot) => slot.slotId === SLOT_ID && slot.available === false
      )
    ).toBe(true);

    const calendar = new InMemoryCalendar();
    const outbox = createInternalTestOutboxRuntime({
      db,
      maintenanceControl: syntheticOpenMaintenanceControl(),
      calendar,
      clock: () => NOW,
      random: () => 0.5
    });
    await expect(outbox.run()).resolves.toMatchObject({
      summary: { claimed: 1, completed: 1 }
    });
    expect([...calendar.events.values()][0]).toMatchObject({
      appointmentId: createdBody.appointmentId,
      appointmentStatus: 'confirmed'
    });
    expect([...calendar.events.values()][0]).not.toHaveProperty('patientName');
  });

  it('records a follow-up decision and projects the reminder outbox in memory', async () => {
    const harness = requireHarness();
    const published = await harness.inject({
      method: 'POST',
      url: '/v1/schedule/publish',
      headers: managerHeaders(),
      payload: {
        ...PUBLISH_BODY,
        idempotencyKey: 'schedule_publish_0012'
      }
    });
    expect(published.statusCode).toBe(201);

    const created = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      headers: patientHeaders(),
      payload: {
        ...CREATE_BODY,
        idempotencyKey: 'booking-idempotency-0013'
      }
    });
    expect(created.statusCode).toBe(201);
    const createdBody = JSON.parse(created.payload) as {
      appointmentId: string;
    };

    nowUtc = VISIT_ARRIVED_AT;
    const arrived = await harness.inject({
      method: 'POST',
      url: `/v1/bookings/${createdBody.appointmentId}/arrive`,
      headers: managerHeaders(),
      payload: { idempotencyKey: 'arrive-idempotency-0013' }
    });
    expect(arrived.statusCode).toBe(201);

    nowUtc = VISIT_COMPLETED_AT;
    const completed = await harness.inject({
      method: 'POST',
      url: `/v1/bookings/${createdBody.appointmentId}/complete`,
      headers: managerHeaders(),
      payload: { idempotencyKey: 'complete-idempotency-0013' }
    });
    expect(completed.statusCode).toBe(201);
    // The follow-up steps below keep the suite baseline; the outbox runtime
    // further down runs on that same NOW.
    nowUtc = NOW;

    const denied = await harness.inject({
      method: 'POST',
      url: `/v1/bookings/${createdBody.appointmentId}/follow-up`,
      headers: patientHeaders(),
      payload: {
        idempotencyKey: 'follow-up-idempotency-denied',
        decision: 'required',
        dueDate: '2030-01-02',
        dueTime: '12:15'
      }
    });
    expect(denied.statusCode).toBe(403);

    const recorded = await harness.inject({
      method: 'POST',
      url: `/v1/bookings/${createdBody.appointmentId}/follow-up`,
      headers: managerHeaders(),
      payload: {
        idempotencyKey: 'follow-up-idempotency-0013',
        decision: 'required',
        dueDate: '2030-01-02',
        dueTime: '12:15'
      }
    });
    expect(recorded.statusCode).toBe(201);
    expect(JSON.parse(recorded.payload)).toEqual({
      appointmentId: createdBody.appointmentId,
      decision: 'required',
      dueAt: '2030-01-02T04:15:00.000Z'
    });

    const replayed = await harness.inject({
      method: 'POST',
      url: `/v1/bookings/${createdBody.appointmentId}/follow-up`,
      headers: managerHeaders(),
      payload: {
        idempotencyKey: 'follow-up-idempotency-0013',
        decision: 'required',
        dueDate: '2030-01-02',
        dueTime: '12:15'
      }
    });
    expect(replayed.statusCode).toBe(201);
    expect(JSON.parse(replayed.payload)).toEqual({
      appointmentId: createdBody.appointmentId,
      decision: 'required',
      dueAt: '2030-01-02T04:15:00.000Z'
    });

    const followUp = await db
      .collection(COLLECTIONS.followUps)
      .doc(createdBody.appointmentId)
      .get();
    expect(followUp.data()).toMatchObject({
      decision: 'required',
      dueAt: '2030-01-02T04:15:00.000Z',
      patientId: PATIENT_UID
    });

    // The staff clinic list reads the decision back from the appointment row.
    const stored = await db
      .collection(COLLECTIONS.appointments)
      .doc(createdBody.appointmentId)
      .get();
    expect(stored.data()).toMatchObject({
      followUpDecision: 'required',
      followUpDueAt: '2030-01-02T04:15:00.000Z'
    });

    const audits = await db.collection(COLLECTIONS.auditEvents).get();
    expect(
      audits.docs.some(
        (document) => document.data()['action'] === 'follow_up_decided'
      )
    ).toBe(true);

    const calendar = new InMemoryCalendar();
    const outbox = createInternalTestOutboxRuntime({
      db,
      maintenanceControl: syntheticOpenMaintenanceControl(),
      calendar,
      clock: () => NOW,
      random: () => 0.5
    });
    await outbox.run();
    expect(
      [...calendar.events.values()].some(
        (event) => event.appointmentStatus === 'follow_up_required'
      )
    ).toBe(true);
  });

  // AUD-08: the patient books the follow-up the clinic asked for, and the same
  // request is sent again (lost response, double tap). The second response must
  // be the first one, not a conflict raised by the booking the first one made.
  it('replays a follow-up booking retried with the same key and rejects other content', async () => {
    const harness = requireHarness();
    expect(
      (
        await harness.inject({
          method: 'POST',
          url: '/v1/schedule/publish',
          headers: managerHeaders(),
          payload: { ...PUBLISH_BODY, idempotencyKey: 'schedule_publish_0014' }
        })
      ).statusCode
    ).toBe(201);
    const initial = JSON.parse(
      (
        await harness.inject({
          method: 'POST',
          url: '/v1/bookings',
          headers: patientHeaders(),
          payload: {
            ...CREATE_BODY,
            idempotencyKey: 'booking-idempotency-0017'
          }
        })
      ).payload
    ) as { appointmentId: string };
    for (const step of ['arrive', 'complete'] as const) {
      nowUtc = step === 'arrive' ? VISIT_ARRIVED_AT : VISIT_COMPLETED_AT;
      expect(
        (
          await harness.inject({
            method: 'POST',
            url: `/v1/bookings/${initial.appointmentId}/${step}`,
            headers: managerHeaders(),
            payload: { idempotencyKey: `${step}-idempotency-0017` }
          })
        ).statusCode
      ).toBe(201);
    }
    // Back to the baseline: the follow-up bookings below need the 2-hour lead.
    nowUtc = NOW;
    expect(
      (
        await harness.inject({
          method: 'POST',
          url: `/v1/bookings/${initial.appointmentId}/follow-up`,
          headers: managerHeaders(),
          payload: {
            idempotencyKey: 'follow-up-idempotency-0017',
            decision: 'required',
            dueDate: '2030-01-02',
            dueTime: '12:15'
          }
        })
      ).statusCode
    ).toBe(201);

    const followUpBody = {
      idempotencyKey: 'booking-idempotency-0018',
      slotId: 'slot_20300102_1215',
      serviceId: 'service_consult',
      bookingKind: 'follow_up'
    } as const;
    const first = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      headers: patientHeaders(),
      payload: followUpBody
    });
    expect(first.statusCode).toBe(201);
    const firstBody = JSON.parse(first.payload) as { appointmentId: string };
    const slotAfterFirst = await db
      .collection(COLLECTIONS.slots)
      .doc('slot_20300102_1215')
      .get();
    expect(slotAfterFirst.data()?.['reservationId']).toBe(
      firstBody.appointmentId
    );

    const retried = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      headers: patientHeaders(),
      payload: followUpBody
    });
    expect(retried.statusCode).toBe(201);
    expect(JSON.parse(retried.payload)).toEqual(JSON.parse(first.payload));

    const otherContent = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      headers: patientHeaders(),
      payload: { ...followUpBody, slotId: 'slot_20300102_1245' }
    });
    expect(otherContent.statusCode).toBe(409);
    expect(JSON.parse(otherContent.payload)).toMatchObject({
      error: { code: 'IDEMPOTENCY_MISMATCH' }
    });

    const secondFollowUp = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      headers: patientHeaders(),
      payload: {
        ...followUpBody,
        idempotencyKey: 'booking-idempotency-0019',
        slotId: 'slot_20300102_1245'
      }
    });
    expect(secondFollowUp.statusCode).toBe(409);
    expect(JSON.parse(secondFollowUp.payload)).toMatchObject({
      error: { code: 'CONFLICT' }
    });

    const followUps = (
      await db
        .collection(COLLECTIONS.appointments)
        .where('bookingKind', '==', 'follow_up')
        .get()
    ).docs;
    expect(followUps.map((document) => document.id)).toEqual([
      firstBody.appointmentId
    ]);
  });

  // The reschedule sibling of AUD-08: a patient moves an appointment that is
  // still inside its self-service window to a same-day slot, after that day's
  // 10:00 Taipei cutoff. The same request sent again must be answered with the
  // first result, not judged against the new time.
  it('replays a patient self-reschedule retried with the same key after the move put it past the cutoff', async () => {
    const harness = requireHarness();
    expect(
      (
        await harness.inject({
          method: 'POST',
          url: '/v1/schedule/publish',
          headers: managerHeaders(),
          payload: { ...PUBLISH_BODY, idempotencyKey: 'schedule_publish_0030' }
        })
      ).statusCode
    ).toBe(201);
    const booked = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      headers: patientHeaders(),
      payload: {
        ...CREATE_BODY,
        idempotencyKey: 'booking-idempotency-0030',
        slotId: 'slot_20300109_1200'
      }
    });
    expect(booked.statusCode).toBe(201);
    const { appointmentId } = JSON.parse(booked.payload) as {
      appointmentId: string;
    };

    // 11:00 in Taipei on 2030-01-02.
    nowUtc = '2030-01-02T03:00:00.000Z';
    const moveBody = {
      idempotencyKey: 'booking-idempotency-0031',
      targetSlotId: 'slot_20300102_1400'
    };
    const reschedule = (payload: object) =>
      harness.inject({
        method: 'POST',
        url: `/v1/bookings/${appointmentId}/reschedule`,
        headers: patientHeaders(),
        payload
      });

    const first = await reschedule(moveBody);
    expect(first.statusCode).toBe(201);
    expect(JSON.parse(first.payload)).toMatchObject({
      appointmentId,
      startsAt: '2030-01-02T06:00:00.000Z'
    });

    const retried = await reschedule(moveBody);
    expect(retried.statusCode).toBe(201);
    expect(JSON.parse(retried.payload)).toEqual(JSON.parse(first.payload));

    const otherContent = await reschedule({
      ...moveBody,
      targetSlotId: 'slot_20300102_1430'
    });
    expect(otherContent.statusCode).toBe(409);
    expect(JSON.parse(otherContent.payload)).toMatchObject({
      error: { code: 'IDEMPOTENCY_MISMATCH' }
    });

    // A new request is still judged by the window: the appointment now sits
    // past that day's cutoff.
    const newKey = await reschedule({
      idempotencyKey: 'booking-idempotency-0032',
      targetSlotId: 'slot_20300102_1430'
    });
    expect(newKey.statusCode).toBe(409);
    expect(JSON.parse(newKey.payload)).toMatchObject({
      error: { code: 'CONFLICT' }
    });

    const appointment = await db
      .collection(COLLECTIONS.appointments)
      .doc(appointmentId)
      .get();
    expect(appointment.data()).toMatchObject({
      slotId: 'slot_20300102_1400',
      startsAt: '2030-01-02T06:00:00.000Z'
    });
  });

  // The cancel sibling of the reschedule retry above: a patient cancels before
  // the appointment day's 10:00 Taipei cutoff and the same request is sent
  // again after it. The retry must be answered with the first result, while a
  // first-time cancel after the cutoff is still refused.
  it('replays a patient self-cancel retried with the same key after the cutoff has passed', async () => {
    const harness = requireHarness();
    expect(
      (
        await harness.inject({
          method: 'POST',
          url: '/v1/schedule/publish',
          headers: managerHeaders(),
          payload: { ...PUBLISH_BODY, idempotencyKey: 'schedule_publish_0040' }
        })
      ).statusCode
    ).toBe(201);
    const book = async (idempotencyKey: string, slotId: string) => {
      const booked = await harness.inject({
        method: 'POST',
        url: '/v1/bookings',
        headers: patientHeaders(),
        payload: { ...CREATE_BODY, idempotencyKey, slotId }
      });
      expect(booked.statusCode).toBe(201);
      return (JSON.parse(booked.payload) as { appointmentId: string })
        .appointmentId;
    };
    // 12:00 in Taipei on 2030-01-02; that day's cutoff is 10:00.
    const appointmentId = await book(
      'booking-idempotency-0040',
      'slot_20300102_1200'
    );
    const cancel = (id: string, idempotencyKey: string) =>
      harness.inject({
        method: 'POST',
        url: `/v1/bookings/${id}/cancel`,
        headers: patientHeaders(),
        payload: { idempotencyKey }
      });

    // 09:59 in Taipei: still inside the window.
    nowUtc = '2030-01-02T01:59:00.000Z';
    const first = await cancel(appointmentId, 'booking-idempotency-0042');
    expect(first.statusCode).toBe(201);
    expect(JSON.parse(first.payload)).toEqual({
      appointmentId,
      status: 'cancelled'
    });
    // The cancellation freed the phone for one more appointment (OR-22).
    nowUtc = NOW;
    const otherAppointmentId = await book(
      'booking-idempotency-0041',
      'slot_20300102_1230'
    );

    // 11:00 in Taipei: after the cutoff.
    nowUtc = '2030-01-02T03:00:00.000Z';
    const retried = await cancel(appointmentId, 'booking-idempotency-0042');
    expect(retried.statusCode).toBe(201);
    expect(JSON.parse(retried.payload)).toEqual(JSON.parse(first.payload));

    // A new request is still judged by the window.
    const newKey = await cancel(appointmentId, 'booking-idempotency-0043');
    expect(newKey.statusCode).toBe(409);
    expect(JSON.parse(newKey.payload)).toMatchObject({
      error: { code: 'CONFLICT' }
    });
    const lateFirst = await cancel(
      otherAppointmentId,
      'booking-idempotency-0044'
    );
    expect(lateFirst.statusCode).toBe(409);
    expect(JSON.parse(lateFirst.payload)).toMatchObject({
      error: { code: 'CONFLICT' }
    });

    const cancelled = await db
      .collection(COLLECTIONS.appointments)
      .doc(appointmentId)
      .get();
    expect(cancelled.data()).toMatchObject({
      status: 'cancelled',
      patientCancelledAt: '2030-01-02T01:59:00.000Z'
    });
    const untouched = await db
      .collection(COLLECTIONS.appointments)
      .doc(otherAppointmentId)
      .get();
    expect(untouched.data()).toMatchObject({ status: 'confirmed' });
  });

  it('deletes a booking with a closed reason and projects the cancel outbox in memory', async () => {
    const harness = requireHarness();
    const published = await harness.inject({
      method: 'POST',
      url: '/v1/schedule/publish',
      headers: managerHeaders(),
      payload: {
        ...PUBLISH_BODY,
        idempotencyKey: 'schedule_publish_0013'
      }
    });
    expect(published.statusCode).toBe(201);

    const created = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      headers: patientHeaders(),
      payload: {
        ...CREATE_BODY,
        idempotencyKey: 'booking-idempotency-0014'
      }
    });
    expect(created.statusCode).toBe(201);
    const createdBody = JSON.parse(created.payload) as {
      appointmentId: string;
    };
    const calendar = new InMemoryCalendar();
    const outbox = createInternalTestOutboxRuntime({
      db,
      maintenanceControl: syntheticOpenMaintenanceControl(),
      calendar,
      clock: () => NOW,
      random: () => 0.5
    });
    // On the calendar first, so the delete has an event to take away.
    await outbox.run();
    expect(
      [...calendar.events.values()].map((event) => event.appointmentId)
    ).toContain(createdBody.appointmentId);

    const denied = await harness.inject({
      method: 'POST',
      url: `/v1/bookings/${createdBody.appointmentId}/delete`,
      headers: patientHeaders(),
      payload: {
        idempotencyKey: 'booking-idempotency-0015',
        reasonCode: 'created_in_error'
      }
    });
    expect(denied.statusCode).toBe(403);

    // No re-login, or one that is too old: 403, and nothing is written.
    const before = await takeLogicalSnapshot(db);
    for (const extra of [
      {},
      {
        'x-reauth-id-token': fake.mintIdToken(
          MANAGER_UID,
          '2029-12-15T08:49:59.000Z'
        )
      }
    ]) {
      const refused = await harness.inject({
        method: 'POST',
        url: `/v1/bookings/${createdBody.appointmentId}/delete`,
        headers: { ...managerHeaders(), ...extra },
        payload: {
          idempotencyKey: 'booking-idempotency-0016',
          reasonCode: 'created_in_error'
        }
      });
      expect(refused.statusCode).toBe(403);
    }
    expect(await takeLogicalSnapshot(db)).toEqual(before);

    const headers = {
      ...managerHeaders(),
      'x-reauth-id-token': fake.mintIdToken(MANAGER_UID, NOW)
    };
    const deleted = await harness.inject({
      method: 'POST',
      url: `/v1/bookings/${createdBody.appointmentId}/delete`,
      headers,
      payload: {
        idempotencyKey: 'booking-idempotency-0016',
        reasonCode: 'created_in_error'
      }
    });
    expect(deleted.statusCode).toBe(201);
    const deletedBody = JSON.parse(deleted.payload) as {
      appointmentId: string;
      deleted: boolean;
      auditEventId: string;
    };
    expect(deletedBody).toMatchObject({
      appointmentId: createdBody.appointmentId,
      deleted: true
    });
    expect(deletedBody.auditEventId).toMatch(/^audit_/);

    const replayed = await harness.inject({
      method: 'POST',
      url: `/v1/bookings/${createdBody.appointmentId}/delete`,
      headers,
      payload: {
        idempotencyKey: 'booking-idempotency-0016',
        reasonCode: 'created_in_error'
      }
    });
    expect(replayed.statusCode).toBe(201);
    expect(JSON.parse(replayed.payload)).toEqual(deletedBody);

    const appointment = await db
      .collection(COLLECTIONS.appointments)
      .doc(createdBody.appointmentId)
      .get();
    expect(appointment.exists).toBe(false);

    const audits = await db.collection(COLLECTIONS.auditEvents).get();
    expect(
      audits.docs.some(
        (document) => document.data()['action'] === 'appointment_deleted'
      )
    ).toBe(true);

    await outbox.run();
    expect(calendar.cancelCount).toBeGreaterThanOrEqual(1);
    expect(
      [...calendar.events.values()].some(
        (event) => event.appointmentId === createdBody.appointmentId
      )
    ).toBe(false);
  });

  it('stores a counter note in one transaction, replays it, and keeps it out of the audit event', async () => {
    const harness = requireHarness();
    const published = await harness.inject({
      method: 'POST',
      url: '/v1/schedule/publish',
      headers: managerHeaders(),
      payload: { ...PUBLISH_BODY, idempotencyKey: 'schedule_publish_0017' }
    });
    expect(published.statusCode).toBe(201);
    const created = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      headers: patientHeaders(),
      payload: { ...CREATE_BODY, idempotencyKey: 'booking-idempotency-0018' }
    });
    expect(created.statusCode).toBe(201);
    const { appointmentId } = JSON.parse(created.payload) as {
      appointmentId: string;
    };
    const note = {
      idempotencyKey: 'booking-idempotency-0019',
      noteTags: ['same_day', 'overseas'],
      noteText: '請提早十分鐘到'
    };

    const denied = await harness.inject({
      method: 'POST',
      url: `/v1/bookings/${appointmentId}/notes`,
      headers: patientHeaders(),
      payload: note
    });
    expect(denied.statusCode).toBe(403);

    const updated = await harness.inject({
      method: 'POST',
      url: `/v1/bookings/${appointmentId}/notes`,
      headers: managerHeaders(),
      payload: note
    });
    expect(updated.statusCode).toBe(201);
    const expected = {
      appointmentId,
      noteTags: ['same_day', 'overseas'],
      noteText: '請提早十分鐘到'
    };
    expect(JSON.parse(updated.payload)).toEqual(expected);

    const replayed = await harness.inject({
      method: 'POST',
      url: `/v1/bookings/${appointmentId}/notes`,
      headers: managerHeaders(),
      payload: note
    });
    expect(replayed.statusCode).toBe(201);
    expect(JSON.parse(replayed.payload)).toEqual(expected);

    const stored = await db
      .collection(COLLECTIONS.appointments)
      .doc(appointmentId)
      .get();
    expect(stored.data()).toMatchObject({
      noteTags: ['same_day', 'overseas'],
      noteText: '請提早十分鐘到'
    });
    const audits = (await db.collection(COLLECTIONS.auditEvents).get()).docs
      .map((document) => document.data())
      .filter((event) => event['action'] === 'appointment_notes_updated');
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits)).not.toContain('請提早十分鐘到');
    expect(JSON.stringify(audits)).not.toContain('same_day');
  });

  it('completes an arrived visit without the NHI card and flags it once', async () => {
    const harness = requireHarness();
    const published = await harness.inject({
      method: 'POST',
      url: '/v1/schedule/publish',
      headers: managerHeaders(),
      payload: { ...PUBLISH_BODY, idempotencyKey: 'schedule_publish_0020' }
    });
    expect(published.statusCode).toBe(201);
    const created = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      headers: patientHeaders(),
      payload: { ...CREATE_BODY, idempotencyKey: 'booking-idempotency-0021' }
    });
    const { appointmentId } = JSON.parse(created.payload) as {
      appointmentId: string;
    };
    const post = (action: string, key: string, headers = managerHeaders()) =>
      harness.inject({
        method: 'POST',
        url: `/v1/bookings/${appointmentId}/${action}`,
        headers,
        payload: { idempotencyKey: key }
      });

    const noCard = (key: string, headers = managerHeaders()) =>
      post('complete-without-card', key, headers);

    // Not arrived yet: the arrived-only rule of `complete` still applies.
    const early = await noCard('booking-idempotency-0022');
    expect(early.statusCode).toBe(409);
    nowUtc = VISIT_ARRIVED_AT;
    const arrived = await post('arrive', 'booking-idempotency-0023');
    expect(arrived.statusCode).toBe(201);
    nowUtc = VISIT_COMPLETED_AT;
    const denied = await noCard('booking-idempotency-0024', patientHeaders());
    expect(denied.statusCode).toBe(403);
    const done = await noCard('booking-idempotency-0025');
    expect(done.statusCode).toBe(201);
    expect(JSON.parse(done.payload)).toEqual({
      appointmentId,
      status: 'completed'
    });
    const replayed = await noCard('booking-idempotency-0025');
    expect(replayed.statusCode).toBe(201);

    const stored = await db
      .collection(COLLECTIONS.appointments)
      .doc(appointmentId)
      .get();
    expect(stored.data()).toMatchObject({
      status: 'completed',
      nhiCardMissing: true,
      completedAt: VISIT_COMPLETED_AT
    });
    const actions = (await db.collection(COLLECTIONS.auditEvents).get()).docs
      .map((document) => document.data()['action'])
      .filter((action) => String(action).startsWith('appointment_completed'));
    expect(actions).toEqual(['appointment_completed_without_nhi_card']);

    // NHI-CARD-CORRECTION-2026-12-27: the mark can be taken off and put back.
    const setCard = (
      nhiCardMissing: boolean,
      key: string,
      headers = managerHeaders()
    ) =>
      harness.inject({
        method: 'POST',
        url: `/v1/bookings/${appointmentId}/nhi-card`,
        headers,
        payload: { idempotencyKey: key, nhiCardMissing }
      });
    const reread = () =>
      db.collection(COLLECTIONS.appointments).doc(appointmentId).get();
    const cardOutbox = async () =>
      (await db.collection(COLLECTIONS.outboxJobs).get()).size;
    const jobsBefore = await cardOutbox();
    expect(
      (await setCard(false, 'booking-idempotency-0026', patientHeaders()))
        .statusCode
    ).toBe(403);
    const cleared = await setCard(false, 'booking-idempotency-0027');
    expect(cleared.statusCode).toBe(201);
    expect(JSON.parse(cleared.payload)).toEqual({
      appointmentId,
      nhiCardMissing: false
    });
    expect((await reread()).data()).not.toHaveProperty('nhiCardMissing');
    expect((await setCard(true, 'booking-idempotency-0028')).statusCode).toBe(
      201
    );
    expect((await reread()).data()).toMatchObject({
      status: 'completed',
      nhiCardMissing: true,
      completedAt: VISIT_COMPLETED_AT
    });
    expect((await setCard(false, 'booking-idempotency-0028')).statusCode).toBe(
      409
    );
    const corrections = (
      await db.collection(COLLECTIONS.auditEvents).get()
    ).docs
      .map((document) => String(document.data()['action']))
      .filter((action) => action.startsWith('appointment_nhi_card'));
    expect(corrections.sort()).toEqual([
      'appointment_nhi_card_missing_cleared',
      'appointment_nhi_card_missing_recorded'
    ]);
    expect(await cardOutbox()).toBe(jobsBefore);
  });
});
