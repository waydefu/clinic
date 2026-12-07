import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const firestore = vi.hoisted(() => ({
  calls: [],
  initialized: []
}));

vi.mock('firebase-admin/app', () => ({
  getApps: () => [],
  initializeApp: (options) => firestore.initialized.push(options)
}));
vi.mock('firebase-admin/firestore', () => {
  const query = {
    collection: (name) => {
      firestore.calls.push(['collection', name]);
      return query;
    },
    where: (...args) => {
      firestore.calls.push(['where', ...args]);
      return query;
    },
    orderBy: (...args) => {
      firestore.calls.push(['orderBy', ...args]);
      return query;
    },
    limit: (count) => {
      firestore.calls.push(['limit', count]);
      return query;
    },
    get: async () => {
      firestore.calls.push(['get']);
      return { empty: true };
    }
  };
  return { getFirestore: () => query };
});

const project = process.env['GOOGLE_CLOUD_PROJECT'];

beforeEach(() => {
  firestore.calls = [];
  firestore.initialized = [];
  vi.resetModules();
});
afterEach(() => {
  if (project === undefined) delete process.env['GOOGLE_CLOUD_PROJECT'];
  else process.env['GOOGLE_CLOUD_PROJECT'] = project;
  vi.restoreAllMocks();
});

describe('CAL-PILOT worker lease index probe', () => {
  it('queries the expired-processing index in staging and reports ready', async () => {
    process.env['GOOGLE_CLOUD_PROJECT'] = 'beauessence-clinic-staging';
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await import('./check-cal-pilot-worker-lease-index.mjs');
    expect(firestore.initialized).toEqual([
      { projectId: 'beauessence-clinic-staging' }
    ]);
    expect(firestore.calls.map(([name]) => name)).toEqual([
      'collection',
      'where',
      'where',
      'orderBy',
      'limit',
      'get'
    ]);
    expect(firestore.calls[0]).toEqual(['collection', 'calendar_pilot_outbox']);
    expect(write).toHaveBeenCalledWith(
      'CAL-PILOT expired-processing recovery index is ready.\n'
    );
  });

  it.each([undefined, 'beauessence-clinic-production'])(
    'refuses to run against project %s without touching Firestore',
    async (value) => {
      if (value === undefined) delete process.env['GOOGLE_CLOUD_PROJECT'];
      else process.env['GOOGLE_CLOUD_PROJECT'] = value;
      await expect(
        import('./check-cal-pilot-worker-lease-index.mjs')
      ).rejects.toThrow(
        'Refusing to inspect outside beauessence-clinic-staging.'
      );
      expect(firestore.initialized).toEqual([]);
      expect(firestore.calls).toEqual([]);
    }
  );
});
