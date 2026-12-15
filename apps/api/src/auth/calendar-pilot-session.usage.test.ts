import { describe, expect, it } from 'vitest';

import {
  actorRefForUid,
  staffUsageCaptureGapDocumentId
} from '../business-delivery/usage-events.js';
import { CalendarPilotSessionService } from './calendar-pilot-session.js';
import { AuthenticationRequiredError } from '../platform/errors/api-error.js';

const NOW = '2030-10-01T01:00:00.000Z';
const EMAIL = 'staff.runtime@example.test';
const MAINTENANCE_EMAIL = 'staff.maintenance@example.test';
const MAINTAINER_EMAIL = 'staff.maintainer@example.test';
const UID = 'uid_usage_fixture_001';
const ID_TOKEN = 'id_token_usage_fixture';
const COOKIE = 'session_cookie_usage_fixture';

type Write = { readonly path: string; readonly data: Record<string, unknown> };

/** Minimal transactional fake: writes become visible only on commit. */
function fakeDb(options: { existing?: string[]; failCommit?: boolean } = {}) {
  const stored = new Map<string, Record<string, unknown>>();
  for (const path of options.existing ?? [])
    stored.set(path, { existing: true });
  const plainCreates: string[] = [];
  let transactionCalls = 0;
  const db = {
    stored,
    plainCreates,
    get transactionCalls() {
      return transactionCalls;
    },
    collection(name: string) {
      return {
        doc(id: string) {
          const path = `${name}/${id}`;
          return {
            path,
            create(data: Record<string, unknown>) {
              plainCreates.push(path);
              stored.set(path, data);
              return Promise.resolve();
            }
          };
        }
      };
    },
    async runTransaction(
      body: (transaction: {
        get(ref: { path: string }): Promise<{ exists: boolean }>;
        create(ref: { path: string }, data: Record<string, unknown>): void;
      }) => Promise<void>
    ) {
      transactionCalls += 1;
      const pending: Write[] = [];
      await body({
        get: (ref) => Promise.resolve({ exists: stored.has(ref.path) }),
        create: (ref, data) => {
          pending.push({ path: ref.path, data });
        }
      });
      if (options.failCommit === true) throw new Error('commit failed');
      for (const write of pending) {
        if (stored.has(write.path)) throw new Error('already exists');
        stored.set(write.path, write.data);
      }
    }
  };
  return db;
}

function fakeAuth(email: string, proofTime = NOW) {
  return {
    verifyIdToken: () =>
      Promise.resolve({
        uid: UID,
        email,
        email_verified: true,
        auth_time: Date.parse(proofTime) / 1000,
        firebase: {
          sign_in_provider: 'google.com',
          sign_in_second_factor: 'totp'
        }
      }),
    getUser: () => Promise.resolve({ disabled: false }),
    createSessionCookie: () => Promise.resolve(COOKIE)
  };
}

const ENVIRONMENT = {
  CALENDAR_PILOT_MANAGER_EMAILS: `${EMAIL},${MAINTENANCE_EMAIL}`,
  CALENDAR_PILOT_FRONT_DESK_EMAILS: '',
  BUSINESS_DELIVERY_MAINTENANCE_EMAILS: MAINTENANCE_EMAIL
} as NodeJS.ProcessEnv;

function service(
  db: ReturnType<typeof fakeDb>,
  email = EMAIL,
  record = true,
  environment: NodeJS.ProcessEnv = ENVIRONMENT,
  proofTime = NOW
): CalendarPilotSessionService {
  return new CalendarPilotSessionService(
    fakeAuth(email, proofTime) as never,
    db as never,
    environment,
    undefined,
    record
  );
}

function usageEvents(db: ReturnType<typeof fakeDb>) {
  return [...db.stored.entries()].filter(([path]) =>
    path.startsWith('bd_usage_events/')
  );
}

describe('CalendarPilotSessionService usage ingress', () => {
  it('keeps the single session create when ingress is off', async () => {
    const db = fakeDb();
    await service(db, EMAIL, false).create(ID_TOKEN, NOW);
    expect(db.plainCreates).toHaveLength(1);
    expect(db.plainCreates[0]).toMatch(/^calendar_pilot_sessions\//);
    expect(usageEvents(db)).toEqual([]);
  });

  it('commits session, staff_login event and trial start together', async () => {
    const db = fakeDb();
    await service(db).create(ID_TOKEN, NOW);
    expect(db.plainCreates).toEqual([]);
    const events = usageEvents(db);
    expect(events).toHaveLength(1);
    const [, event] = events[0]!;
    expect(event).toEqual({
      schemaVersion: 1,
      eventId: expect.stringMatching(/^sl_[a-f0-9]{32}$/),
      kind: 'staff_login',
      eventClass: 'runtime',
      occurredAt: NOW,
      actorRef: actorRefForUid(UID)
    });
    expect(db.stored.get('bd_milestones/first_eligible_use')).toEqual({
      schemaVersion: 1,
      occurredAt: NOW,
      eventId: event['eventId']
    });
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain(UID);
    expect(serialized).not.toContain(EMAIL);
  });

  it('never moves an existing trial start', async () => {
    const db = fakeDb({ existing: ['bd_milestones/first_eligible_use'] });
    await service(db).create(ID_TOKEN, NOW);
    expect(db.stored.get('bd_milestones/first_eligible_use')).toEqual({
      existing: true
    });
    expect(usageEvents(db)).toHaveLength(1);
  });

  it('classifies a maintenance account and does not let it start the trial', async () => {
    const db = fakeDb();
    await service(db, MAINTENANCE_EMAIL).create(ID_TOKEN, NOW);
    const [, event] = usageEvents(db)[0]!;
    expect(event['eventClass']).toBe('maintenance');
    expect(db.transactionCalls).toBe(1);
    expect(db.stored.has('bd_milestones/first_eligible_use')).toBe(false);
  });

  it.each<[string, string | undefined]>([
    ['valid and not listing the maintainer', MAINTENANCE_EMAIL],
    [
      'valid and also listing the maintainer',
      `${MAINTENANCE_EMAIL},${MAINTAINER_EMAIL}`
    ],
    ['missing', undefined],
    ['malformed', 'not-an-email']
  ])(
    'classifies a system_admin login as maintenance when the maintenance allowlist is %s (MAINTAINER-ROLE-2026-12-15)',
    async (_label, maintenanceAllowlist) => {
      const db = fakeDb();
      const environment = {
        CALENDAR_PILOT_MANAGER_EMAILS: EMAIL,
        CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS: MAINTAINER_EMAIL,
        BUSINESS_DELIVERY_MAINTENANCE_EMAILS: maintenanceAllowlist
      } as NodeJS.ProcessEnv;
      const created = await service(
        db,
        MAINTAINER_EMAIL,
        true,
        environment
      ).create(ID_TOKEN, NOW);
      expect(created.authentication.actorRole).toBe('system_admin');
      const events = usageEvents(db);
      expect(events).toHaveLength(1);
      expect(events[0]![1]['eventClass']).toBe('maintenance');
      expect(db.stored.has('bd_milestones/first_eligible_use')).toBe(false);
      expect(
        db.stored.has(
          `bd_milestones/${staffUsageCaptureGapDocumentId('2030-10')}`
        )
      ).toBe(false);
    }
  );

  it('creates sessions without login usage when the maintenance allowlist is not ready', async () => {
    const roleEnvironment = {
      CALENDAR_PILOT_MANAGER_EMAILS: `${EMAIL},${MAINTENANCE_EMAIL}`,
      CALENDAR_PILOT_FRONT_DESK_EMAILS: ''
    } as NodeJS.ProcessEnv;
    const environments: Array<[string, NodeJS.ProcessEnv]> = [
      ['missing', roleEnvironment],
      [
        'undefined',
        { ...roleEnvironment, BUSINESS_DELIVERY_MAINTENANCE_EMAILS: undefined }
      ],
      ['empty', { ...ENVIRONMENT, BUSINESS_DELIVERY_MAINTENANCE_EMAILS: '' }],
      ['blank', { ...ENVIRONMENT, BUSINESS_DELIVERY_MAINTENANCE_EMAILS: '  ' }],
      [
        'malformed address',
        {
          ...ENVIRONMENT,
          BUSINESS_DELIVERY_MAINTENANCE_EMAILS: `${MAINTENANCE_EMAIL},not-an-email`
        }
      ],
      [
        'malformed delimiter',
        {
          ...ENVIRONMENT,
          BUSINESS_DELIVERY_MAINTENANCE_EMAILS: `${MAINTENANCE_EMAIL},`
        }
      ]
    ];

    for (const [label, environment] of environments) {
      const db = fakeDb();
      await service(db, EMAIL, true, environment).create(ID_TOKEN, NOW);
      expect(db.plainCreates, label).toEqual([]);
      expect(db.transactionCalls, label).toBe(1);
      expect(usageEvents(db), label).toEqual([]);
      expect(db.stored.has('bd_milestones/first_eligible_use'), label).toBe(
        false
      );
      const gap = db.stored.get(
        `bd_milestones/${staffUsageCaptureGapDocumentId('2030-10')}`
      );
      expect(gap, label).toEqual({
        schemaVersion: 1,
        month: '2030-10',
        firstObservedAt: NOW,
        reason: 'maintenance_allowlist_unready'
      });
      expect(
        [...db.stored.keys()].some((path) =>
          path.startsWith('calendar_pilot_sessions/')
        ),
        label
      ).toBe(true);
    }
  });

  it('uses the Taipei month at the UTC month boundary for the capture gap', async () => {
    const db = fakeDb();
    const environment = {
      CALENDAR_PILOT_MANAGER_EMAILS: `${EMAIL},${MAINTENANCE_EMAIL}`,
      CALENDAR_PILOT_FRONT_DESK_EMAILS: ''
    } as NodeJS.ProcessEnv;
    const now = '2030-09-30T16:00:00.000Z';
    await service(db, EMAIL, true, environment, now).create(ID_TOKEN, now);
    expect(
      db.stored.get(
        `bd_milestones/${staffUsageCaptureGapDocumentId('2030-10')}`
      )
    ).toEqual({
      schemaVersion: 1,
      month: '2030-10',
      firstObservedAt: now,
      reason: 'maintenance_allowlist_unready'
    });
    expect(
      db.stored.has(
        `bd_milestones/${staffUsageCaptureGapDocumentId('2030-09')}`
      )
    ).toBe(false);
  });

  it('does not overwrite the first capture-gap observation', async () => {
    const gapPath = `bd_milestones/${staffUsageCaptureGapDocumentId('2030-10')}`;
    const db = fakeDb({ existing: [gapPath] });
    const environment = {
      CALENDAR_PILOT_MANAGER_EMAILS: `${EMAIL},${MAINTENANCE_EMAIL}`,
      CALENDAR_PILOT_FRONT_DESK_EMAILS: ''
    } as NodeJS.ProcessEnv;
    await service(db, EMAIL, true, environment).create(ID_TOKEN, NOW);
    expect(db.stored.get(gapPath)).toEqual({ existing: true });
    expect(
      [...db.stored.keys()].some((path) =>
        path.startsWith('calendar_pilot_sessions/')
      )
    ).toBe(true);
  });

  it('records valid runtime login when the report gate is off', async () => {
    const db = fakeDb();
    const environment = {
      ...ENVIRONMENT,
      BUSINESS_DELIVERY_ENABLED: 'false'
    } as NodeJS.ProcessEnv;
    await service(db, EMAIL, true, environment).create(ID_TOKEN, NOW);
    expect(db.plainCreates).toEqual([]);
    expect(db.transactionCalls).toBe(1);
    const events = usageEvents(db);
    expect(events).toHaveLength(1);
    expect(events[0]![1]['eventClass']).toBe('runtime');
    expect(db.stored.has('bd_milestones/first_eligible_use')).toBe(true);
  });

  it('writes nothing when the transaction fails', async () => {
    const db = fakeDb({ failCommit: true });
    await expect(service(db).create(ID_TOKEN, NOW)).rejects.toThrow(
      'commit failed'
    );
    expect(db.transactionCalls).toBe(1);
    expect(db.plainCreates).toEqual([]);
    expect(db.stored.size).toBe(0);
  });

  it('does not persist a session or capture gap when the gap transaction fails', async () => {
    const db = fakeDb({ failCommit: true });
    const environment = {
      CALENDAR_PILOT_MANAGER_EMAILS: `${EMAIL},${MAINTENANCE_EMAIL}`,
      CALENDAR_PILOT_FRONT_DESK_EMAILS: ''
    } as NodeJS.ProcessEnv;
    await expect(
      service(db, EMAIL, true, environment).create(ID_TOKEN, NOW)
    ).rejects.toThrow('commit failed');
    expect(db.transactionCalls).toBe(1);
    expect(db.plainCreates).toEqual([]);
    expect(db.stored.size).toBe(0);
  });
});

function storedSession(db: ReturnType<typeof fakeDb>) {
  const sessions = [...db.stored.entries()].filter(([path]) =>
    path.startsWith('calendar_pilot_sessions/')
  );
  expect(sessions).toHaveLength(1);
  return sessions[0]![1];
}

/** Reads one stored session row back through `authenticate`. */
function authenticateAgainst(
  row: Record<string, unknown>,
  email = MAINTENANCE_EMAIL
) {
  const db = {
    collection: () => ({ doc: (id: string) => ({ id }) }),
    runTransaction: <T>(
      work: (transaction: unknown) => Promise<T>
    ): Promise<T> =>
      work({
        get: () => Promise.resolve({ exists: true, data: () => row }),
        update: () => undefined
      })
  };
  const auth = {
    verifySessionCookie: () =>
      Promise.resolve({
        uid: UID,
        email,
        email_verified: true,
        auth_time: Date.parse(NOW) / 1000,
        firebase: {
          sign_in_provider: 'google.com',
          sign_in_second_factor: 'totp'
        }
      }),
    getUser: () => Promise.resolve({ disabled: false })
  };
  return new CalendarPilotSessionService(
    auth as never,
    db as never,
    ENVIRONMENT
  ).authenticate(COOKIE, NOW);
}

describe('CalendarPilotSessionService usage class (MAINTAINER-USAGE-2026-12-15)', () => {
  it.each([
    [MAINTENANCE_EMAIL, 'maintenance'],
    [EMAIL, 'runtime']
  ])(
    'stores the login classification of %s on the session and returns it from authenticate',
    async (email, usageClass) => {
      const db = fakeDb();
      const created = await service(db, email).create(ID_TOKEN, NOW);
      expect(created.authentication).toEqual({
        actorId: UID,
        actorRole: 'manager'
      });
      const row = storedSession(db);
      expect(row['usageClass']).toBe(usageClass);
      expect(usageEvents(db)[0]![1]['eventClass']).toBe(usageClass);
      expect(JSON.stringify(row)).not.toContain(email);
      await expect(authenticateAgainst(row, email)).resolves.toMatchObject({
        actorId: UID,
        actorRole: 'manager',
        usageClass
      });
    }
  );

  it('omits the class when the maintenance allowlist cannot classify the login', async () => {
    const db = fakeDb();
    await service(db, MAINTENANCE_EMAIL, true, {
      ...ENVIRONMENT,
      BUSINESS_DELIVERY_MAINTENANCE_EMAILS: 'not-an-email'
    } as NodeJS.ProcessEnv).create(ID_TOKEN, NOW);
    expect(storedSession(db)).not.toHaveProperty('usageClass');
  });

  it('omits the class when usage ingress is off', async () => {
    const db = fakeDb();
    await service(db, MAINTENANCE_EMAIL, false).create(ID_TOKEN, NOW);
    expect(storedSession(db)).not.toHaveProperty('usageClass');
  });

  it('authenticates a session stored before the field existed, unclassified', async () => {
    const db = fakeDb();
    await service(db, MAINTENANCE_EMAIL, false).create(ID_TOKEN, NOW);
    const authentication = await authenticateAgainst(storedSession(db));
    expect(authentication).toMatchObject({
      actorId: UID,
      actorRole: 'manager'
    });
    expect(authentication).not.toHaveProperty('usageClass');
  });

  it.each([['admin'], [''], [null], [1], [{ eventClass: 'maintenance' }]])(
    'rejects a stored session whose class is %j',
    async (bogus) => {
      const db = fakeDb();
      await service(db, MAINTENANCE_EMAIL).create(ID_TOKEN, NOW);
      await expect(
        authenticateAgainst({ ...storedSession(db), usageClass: bogus })
      ).rejects.toBeInstanceOf(AuthenticationRequiredError);
    }
  );
});
