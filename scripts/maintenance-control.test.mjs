import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { MemoryFirestore } from '../tests/helpers/memory-firestore.ts';
import { ISOLATED_C1_PROJECT_ID } from './internal-test-c1-identity.mjs';
import {
  describeControl,
  MAX_OPEN_DAYS,
  parse,
  runMaintenanceControl
} from './maintenance-control.mjs';

const NOW = '2031-03-01T00:00:00.000Z';
const LATER = '2031-03-01T08:00:00.000Z';
const OPEN = { underMaintenance: false, expiresAtUtc: LATER };
const clock = () => NOW;

const storeWith = (control, rest = {}) =>
  new MemoryFirestore({
    ...(control === undefined
      ? {}
      : { platform_controls: { maintenance: control } }),
    ...rest
  }).asFirestore();
const controlIn = async (db) =>
  (await db.collection('platform_controls').doc('maintenance').get()).data();
/** The memory store has collections only. */
const withPaths = (db) =>
  Object.assign(Object.create(db), {
    collection: (name) => db.collection(name),
    doc: (path) => {
      const [collection, id] = path.split('/');
      return db.collection(collection).doc(id);
    }
  });

describe('arguments', () => {
  it('write nothing unless --apply is given', () => {
    expect(parse(['status'], NOW)).toEqual({ command: 'status' });
    expect(parse(['close'], NOW)).toEqual({ command: 'close', apply: false });
    expect(parse(['close', '--apply'], NOW).apply).toBe(true);
    expect(
      parse(['open', '--until', '2031-03-01T08:00:00Z', '--apply'], NOW)
    ).toEqual({ command: 'open', apply: true, until: LATER });
    expect(parse(['open', '--until', LATER], NOW).apply).toBe(false);
  });

  it.each([
    [[]],
    [['status', '--apply']],
    [['close', '--until', LATER]],
    [['close', 'now']],
    [['open', '--until', LATER, '--until', LATER]]
  ])('refuse %j', (argv) => {
    expect(() => parse(argv, NOW)).toThrow(/Usage/);
  });

  it('take a future UTC time within the limit only', () => {
    const until = (value) => () => parse(['open', '--until', value], NOW);
    const days = (count) =>
      new Date(Date.parse(NOW) + count * 86_400_000).toISOString();
    for (const value of ['', '--apply', '2031-03-01T08:00:00+08:00', 'Mar 2'])
      expect(until(value)).toThrow(/UTC time/);
    expect(() => parse(['open', '--apply'], NOW)).toThrow(/UTC time/);
    expect(until(NOW)).toThrow(/future/);
    expect(until(days(-1))).toThrow(/future/);
    expect(until(days(MAX_OPEN_DAYS))).not.toThrow();
    expect(until(days(MAX_OPEN_DAYS + 0.001))).toThrow(/90 days/);
  });
});

describe('the state it reports', () => {
  it.each([
    ['open', OPEN],
    ['paused', { underMaintenance: true, expiresAtUtc: NOW }],
    ['blocked', undefined],
    ['blocked', { underMaintenance: true }],
    ['blocked', { underMaintenance: false, expiresAtUtc: NOW }]
  ])('is %s', (state, control) => {
    expect(describeControl(control, NOW).state).toBe(state);
  });
});

describe('running it', () => {
  it('only says what it would write without --apply', async () => {
    const db = withPaths(storeWith(OPEN));
    await expect(
      runMaintenanceControl(db, { command: 'close', apply: false }, clock)
    ).resolves.toEqual({
      mode: 'dry_run',
      state: 'open',
      expiresAtUtc: LATER,
      wouldWrite: { underMaintenance: true, expiresAtUtc: NOW },
      verified: false
    });
    expect(await controlIn(db)).toEqual(OPEN);
  });

  it('fails when what it reads back is not what it wrote', async () => {
    const lost = {
      doc: () => ({
        get: () => Promise.resolve({ data: () => OPEN }),
        set: () => Promise.resolve()
      })
    };
    await expect(
      runMaintenanceControl(lost, { command: 'close', apply: true }, clock)
    ).resolves.toMatchObject({ state: 'open', verified: false });
    await expect(
      runMaintenanceControl(
        lost,
        { command: 'open', apply: true, until: '2031-03-02T00:00:00.000Z' },
        clock
      )
    ).resolves.toMatchObject({ verified: false });
  });
});

describe('the project', () => {
  const run = (environment) =>
    spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('./maintenance-control.mjs', import.meta.url)),
        'status'
      ],
      { env: { PATH: process.env['PATH'], ...environment }, encoding: 'utf8' }
    );

  it('is the isolated one, and never an emulator', () => {
    const other = run({ GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-staging' });
    expect(other.status).toBe(1);
    expect(other.stderr).toMatch(/Refusing to run/);
    const emulated = run({
      GOOGLE_CLOUD_PROJECT: ISOLATED_C1_PROJECT_ID,
      FIRESTORE_EMULATOR_HOST: '127.0.0.1:1'
    });
    expect(emulated.status).toBe(1);
    expect(emulated.stderr).toMatch(/FIRESTORE_EMULATOR_HOST/);
  });
});
