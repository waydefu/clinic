import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  buildRecoveryManifest,
  outsideRepository,
  parse,
  writeManifest
} from './recovery-manifest.mjs';

const NOW = '2031-03-08T00:00:30.000Z';
const READ_TIME = '2031-03-07T12:34:00.000Z';
const ROOT = fileURLToPath(new URL('..', import.meta.url));

let folder;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'recovery-manifest-'));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const argsWith = (changes = {}) =>
  Object.entries({
    '--project': 'beauessence-clinic-stg-c1a01',
    '--database': '(default)',
    '--read-time': '2031-03-07T12:34:00Z',
    '--out': join(folder, 'manifest.json'),
    ...changes
  }).flat();

/** Records every read: which query, in which transaction, at which time. */
function fakeDb(data) {
  const reads = [];
  const query = (name, state) => ({
    orderBy: () => query(name, state),
    select: (...fields) => query(name, { ...state, fields }),
    limit: (limit) => query(name, { ...state, limit }),
    startAfter: (after) => query(name, { ...state, after }),
    run: () => {
      const all = (data[name] ?? []).filter(
        ({ id }) => state.after === undefined || id > state.after
      );
      return {
        docs: all
          .slice(0, state.limit)
          .map(({ id, ...fields }) => ({ id, data: () => fields }))
      };
    }
  });
  return {
    reads,
    collection: (name) => query(name, {}),
    runTransaction: (work, options) =>
      work({
        get: (wanted) => {
          reads.push(options);
          return Promise.resolve(wanted.run());
        }
      })
  };
}

const bookings = (count) =>
  Array.from({ length: count }, (_, index) => ({
    id: `appointment_${String(index).padStart(4, '0')}`,
    status: 'confirmed'
  }));

describe('arguments', () => {
  it('take the source database, one past minute and a file', () => {
    expect(parse(argsWith(), NOW)).toEqual({
      project: 'beauessence-clinic-stg-c1a01',
      database: '(default)',
      readTime: READ_TIME,
      out: join(folder, 'manifest.json')
    });
  });

  it('refuse another project, a missing value and an unknown flag', () => {
    expect(() =>
      parse(argsWith({ '--project': 'beauessence-clinic-staging' }), NOW)
    ).toThrow(/isolated C1/);
    expect(() => parse(argsWith().slice(0, 6), NOW)).toThrow(/Usage/);
    expect(() => parse(argsWith({ '--database': '--out' }), NOW)).toThrow(
      /Usage/
    );
    expect(() => parse([...argsWith(), '--force', 'x'], NOW)).toThrow(/Usage/);
  });

  it('refuse a time that Firestore would not read', () => {
    const at = (value) => () => parse(argsWith({ '--read-time': value }), NOW);
    expect(at('2031-03-07T12:34:01Z')).toThrow(/whole UTC minute/);
    expect(at('2031-02-30T12:34:00Z')).toThrow(/whole UTC minute/);
    expect(at('2031-03-08T00:01:00Z')).toThrow(/seven days/);
    expect(at('2031-03-01T00:00:00Z')).toThrow(/seven days/);
    expect(at('2031-03-01T00:01:00Z')).not.toThrow();
  });

  it('refuse a file inside a repository', () => {
    for (const path of ['manifest.json', 'docs/manifest.json'])
      expect(() => outsideRepository(join(ROOT, path))).toThrow(/outside/);
    mkdirSync(join(folder, 'checkout/.git'), { recursive: true });
    expect(() => outsideRepository(join(folder, 'checkout/a.json'))).toThrow(
      /outside/
    );
    expect(() => outsideRepository(join(folder, 'absent/a.json'))).toThrow(
      /does not exist/
    );
  });
});

const AUDIT = [{ id: 'audit_1', occurredAt: '2031-03-01T00:00:00.000Z' }];

describe('reading', () => {
  it('reads every page at the given time, in read-only transactions', async () => {
    const db = fakeDb({
      appointments: bookings(1_001),
      audit_events: AUDIT
    });
    const manifest = await buildRecoveryManifest(db, READ_TIME);
    expect(manifest.expectedCounts.appointments).toBe(1_001);
    // Three pages of appointments and one of each other collection.
    expect(db.reads).toHaveLength(8);
    for (const options of db.reads) {
      expect(options.readOnly).toBe(true);
      expect(options.readTime.toDate().toISOString()).toBe(READ_TIME);
    }
  });

  it('stops when it cannot make a manifest that checks anything', async () => {
    await expect(
      buildRecoveryManifest(
        fakeDb({ appointments: bookings(9), audit_events: AUDIT }),
        READ_TIME
      )
    ).rejects.toThrow(/9 appointments/);
    await expect(
      buildRecoveryManifest(
        fakeDb({
          appointments: bookings(10).map(({ id }) => ({ id, status: 1 })),
          audit_events: AUDIT
        }),
        READ_TIME
      )
    ).rejects.toThrow(/not readable/);
    await expect(
      buildRecoveryManifest(
        fakeDb({
          appointments: bookings(10),
          audit_events: [{ id: 'audit_1', occurredAt: 'yesterday' }]
        }),
        READ_TIME
      )
    ).rejects.toThrow(/1 audit events/);
  });

  it('stops at a moment that has bookings but no audit events', async () => {
    await expect(
      buildRecoveryManifest(fakeDb({ appointments: bookings(10) }), READ_TIME)
    ).rejects.toThrow(/10 appointments but no audit events/);
  });
});

describe('the file', () => {
  it('has the hash that sha256sum gives, and is never overwritten', () => {
    const path = join(folder, 'manifest.json');
    const hash = writeManifest(path, { schemaVersion: 1 });
    expect(createHash('sha256').update(readFileSync(path)).digest('hex')).toBe(
      hash
    );
    expect(() => writeManifest(path, {})).toThrow(/EEXIST/);
  });
});
