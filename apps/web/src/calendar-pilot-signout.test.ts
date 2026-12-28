import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The real entry module; only the Firebase SDK calls and browser storage are
// synthetic. Every request is refused, as during maintenance or offline.
const sdk = vi.hoisted(() => ({ instance: {}, signedOut: [] as unknown[] }));
vi.mock('firebase/app', () => ({
  getApps: () => [{ name: 'calendar-pilot' }]
}));
vi.mock('firebase/auth', async (importOriginal) =>
  Object.assign({}, await importOriginal(), {
    getAuth: () => sdk.instance,
    signOut: (auth: unknown) => {
      sdk.signedOut.push(auth);
      return Promise.resolve();
    },
    onAuthStateChanged: (_auth: unknown, next: (user: null) => void) => {
      queueMicrotask(() => next(null));
      return () => {};
    },
    getRedirectResult: () => Promise.resolve(null)
  })
);

const DB = 'firebaseLocalStorageDb';
const STORE = 'firebaseLocalStorage';
const USER_KEY = 'firebase:authUser:synthetic-key:calendar-pilot';
const REDIRECT_KEY = 'firebase:redirectUser:synthetic-key:calendar-pilot';

/** Just enough IndexedDB for one object store; `abort` fails the write. */
function databaseWith(records: string[], abort = false) {
  const rows = new Set(records);
  const calls = { opened: [] as string[], closed: 0 };
  const database = {
    objectStoreNames: { contains: (name: string) => name === STORE },
    close: () => {
      calls.closed += 1;
    },
    transaction: (name: string, mode: string) => {
      expect([name, mode]).toEqual([STORE, 'readwrite']);
      const transaction = {
        error: new Error('synthetic abort'),
        oncomplete: undefined as (() => void) | undefined,
        onabort: undefined as (() => void) | undefined,
        objectStore: () => ({
          clear: () => {
            setTimeout(() => {
              if (abort) {
                transaction.onabort?.();
                return;
              }
              rows.clear();
              transaction.oncomplete?.();
            }, 0);
          }
        })
      };
      return transaction;
    }
  };
  return {
    rows,
    calls,
    indexedDB: {
      open: (name: string) => {
        calls.opened.push(name);
        const request = {
          result: database,
          onsuccess: undefined as (() => void) | undefined
        };
        setTimeout(() => request.onsuccess?.(), 0);
        return request;
      }
    }
  };
}

function storageWith(values: Record<string, string>) {
  // Stored keys are own enumerable properties, as on a real Storage object.
  return Object.defineProperties(
    { ...values },
    {
      getItem: {
        value(this: Record<string, string>, key: string) {
          return this[key] ?? null;
        }
      },
      removeItem: {
        value(this: Record<string, string>, key: string) {
          delete this[key];
        }
      }
    }
  );
}

async function loadEntry(options: {
  readonly configAvailable: boolean;
  readonly database: ReturnType<typeof databaseWith>;
}) {
  vi.resetModules();
  const local = storageWith({ [USER_KEY]: 'x', unrelated: 'kept' });
  const session = storageWith({ [REDIRECT_KEY]: 'x', calPilotOut: '1' });
  const element = {
    addEventListener: vi.fn(),
    querySelector: (): unknown => element,
    innerHTML: ''
  };
  const net = { available: options.configAvailable };
  const fetch = vi.fn(() =>
    net.available
      ? Promise.resolve({ ok: true, json: () => Promise.resolve({}) })
      : Promise.reject(new TypeError('Failed to fetch'))
  );
  vi.stubGlobal('location', { pathname: '/staff', search: '' });
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('localStorage', local);
  vi.stubGlobal('sessionStorage', session);
  vi.stubGlobal('indexedDB', options.database.indexedDB);
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('document', {
    addEventListener() {},
    querySelector: () => null,
    head: { append() {} },
    documentElement: { classList: { add: vi.fn(), remove: vi.fn() } },
    createElement: () => element,
    body: { append: vi.fn() }
  });
  if (options.configAvailable) session.removeItem('calPilotOut');
  const entry = (await import('./calendar-pilot-entry.js')) as {
    signOutCalendarPilotFirebase: () => Promise<void>;
  };
  return { entry, local, session, fetch, net };
}

describe('sign out completes locally', () => {
  beforeEach(() => {
    sdk.signedOut.length = 0;
  });

  it('signs out the existing Firebase instance when config is unavailable', async () => {
    const database = databaseWith([USER_KEY]);
    const page = await loadEntry({ configAvailable: true, database });
    await vi.waitFor(() =>
      expect(
        (window as { __beauessenceReauthBridgeReady?: boolean })
          .__beauessenceReauthBridgeReady
      ).toBe(true)
    );
    page.net.available = false;
    page.fetch.mockClear();
    await page.entry.signOutCalendarPilotFirebase();
    expect(sdk.signedOut).toEqual([sdk.instance]);
    expect(page.fetch).not.toHaveBeenCalled();
  });

  it('clears the saved Firebase sign-in when there is no instance and no config', async () => {
    const database = databaseWith([USER_KEY]);
    const page = await loadEntry({ configAvailable: false, database });
    await page.entry.signOutCalendarPilotFirebase();
    expect([...database.rows]).toEqual([]);
    expect(database.calls).toEqual({ opened: [DB], closed: 1 });
    expect(Object.keys(page.local)).toEqual(['unrelated']);
    // The logout lock is this tab's own and stays until the server confirms.
    expect(Object.keys(page.session)).toEqual(['calPilotOut']);
  });

  it('reports a failure when the saved sign-in could not be removed', async () => {
    const database = databaseWith([USER_KEY], true);
    const page = await loadEntry({ configAvailable: false, database });
    await expect(page.entry.signOutCalendarPilotFirebase()).rejects.toThrow(
      'synthetic abort'
    );
    expect(database.calls.closed).toBe(1);
  });

  it('finishes when the browser offers no IndexedDB', async () => {
    const page = await loadEntry({
      configAvailable: false,
      database: databaseWith([])
    });
    vi.stubGlobal('indexedDB', undefined);
    await page.entry.signOutCalendarPilotFirebase();
    expect(Object.keys(page.local)).toEqual(['unrelated']);
  });

  it('gives up instead of waiting forever for a blocked database', async () => {
    const page = await loadEntry({
      configAvailable: false,
      database: databaseWith([])
    });
    vi.stubGlobal('indexedDB', { open: () => ({}) });
    vi.useFakeTimers();
    try {
      const result = expect(
        page.entry.signOutCalendarPilotFirebase()
      ).rejects.toThrow('indexedDB open timed out');
      await vi.advanceTimersByTimeAsync(5_000);
      await result;
    } finally {
      vi.useRealTimers();
    }
  });

  it('still matches where the installed Firebase SDK saves the sign-in', () => {
    const resolve = createRequire(import.meta.url).resolve;
    const auth = createRequire(resolve('firebase/auth')).resolve(
      '@firebase/auth'
    );
    const dist = join(dirname(auth), '..');
    const bundle = /from '\.\/(index-[^']+\.js)'/.exec(
      readFileSync(join(dist, 'esm', 'index.js'), 'utf8')
    )?.[1];
    const source = readFileSync(join(dist, 'esm', bundle ?? ''), 'utf8');
    expect(source).toContain(`const DB_NAME = '${DB}'`);
    expect(source).toContain(`const DB_OBJECTSTORE_NAME = '${STORE}'`);
    expect(source).toContain(`const DB_DATA_KEYPATH = 'fbase_key'`);
    expect(source).toMatch(
      /return `\$\{"firebase"[^}]*\}:\$\{key\}:\$\{apiKey\}:\$\{appName\}`/
    );
  });
});
