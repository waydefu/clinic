import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { INVALID_FIRESTORE_DATABASE_ID } from '@beauessence/domain/firestore-database.node';
import type * as AdminFirestore from 'firebase-admin/firestore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bootstrap } from './main.js';

const { opened } = vi.hoisted(() => ({ opened: [] as unknown[] }));
vi.mock('firebase-admin/firestore', async (importOriginal) => {
  const actual = await importOriginal<typeof AdminFirestore>();
  return {
    ...actual,
    // Every call in the process is recorded, whoever makes it.
    getFirestore: (...args: Parameters<typeof actual.getFirestore>) => {
      opened.push(args[1]);
      return actual.getFirestore(...args);
    }
  };
});

let app: NestFastifyApplication | undefined;
let lines: string[] = [];

beforeEach(() => {
  opened.length = 0;
  lines = [];
  // Wires every module for real; nothing connects until a request comes in.
  for (const [name, value] of Object.entries({
    HOST: '127.0.0.1',
    PORT: '0',
    GOOGLE_CLOUD_PROJECT: 'synthetic-database-setting',
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:1',
    BUSINESS_DELIVERY_ENABLED: 'true',
    BUSINESS_DELIVERY_POLICY_VERSION: 'BD-POLICY-2026-11-24',
    BUSINESS_DELIVERY_SCOPE: 'internal_synthetic',
    BUSINESS_DELIVERY_OBSERVED_SINCE: '2026-12-01T00:00:00Z'
  }))
    vi.stubEnv(name, value);
  vi.spyOn(process.stdout, 'write').mockImplementation((line) => {
    lines.push(String(line));
    return true;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  app = undefined;
  vi.unstubAllEnvs();
});

const openedLine = () =>
  lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter(({ event }) => event === 'firestore_database_opened');

describe('FIRESTORE_DATABASE_ID at API startup', () => {
  it.each([
    ['unset', undefined, '(default)'],
    ['empty', '', '(default)'],
    ['a restored database', 'restore-synthetic', 'restore-synthetic']
  ])(
    'opens one and the same database everywhere when it is %s',
    async (_name, configured, databaseId) => {
      vi.stubEnv('FIRESTORE_DATABASE_ID', configured);
      app = await bootstrap();
      // One call per wired store: the maintenance control alone is not enough.
      expect(opened.length).toBeGreaterThan(15);
      expect(new Set(opened)).toEqual(new Set([databaseId]));
      expect(openedLine()).toEqual([
        {
          severity: 'INFO',
          service: 'api',
          event: 'firestore_database_opened',
          databaseId
        }
      ]);
    }
  );

  it('does not start on a malformed id', async () => {
    vi.stubEnv('FIRESTORE_DATABASE_ID', 'Restore Synthetic');
    await expect(bootstrap()).rejects.toThrow(INVALID_FIRESTORE_DATABASE_ID);
    expect(opened).toEqual([]);
    expect(openedLine()).toEqual([]);
  });
});
