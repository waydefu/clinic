import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { REAUTH_TOTP_MESSAGES } from './reauth-totp-dialog.js';

// Real entry, boot, bridge, authority and code dialog modules; only Firebase and
// the DOM are synthetic. Like the real SDK, finishing the MFA step rewrites the
// same user object to whichever account was picked.
const google = vi.hoisted(() => ({
  user: { uid: 'uid_a' },
  picked: 'uid_a',
  popups: [] as unknown[],
  beforeFinish: undefined as (() => void) | undefined,
  hold: undefined as Promise<void> | undefined,
  resolved: 0,
  wrongCodes: 0,
  redirectNeedsCode: false,
  libraryFails: '',
  // 每一次開視窗的結果；沒有就照舊要求驗證碼。
  popup: undefined as (() => Promise<unknown>) | undefined,
  refresh: undefined as (() => Promise<string>) | undefined,
  watchers: [] as Array<(user: { uid: string } | null) => void>
}));
const calls = vi.hoisted(() => ({
  ended: [] as string[],
  signOut: 0,
  deleted: 0,
  deleteFails: false,
  reloads: 0,
  posts: [] as unknown[],
  postHeaders: [] as Record<string, string>[],
  session: { csrfToken: 'synthetic_new_csrf', role: 'manager' },
  me: { actorId: 'uid_a', actorRole: 'manager' }
}));

vi.mock('firebase/app', () => ({
  getApps: () => [{ name: 'calendar-pilot' }]
}));
vi.mock('firebase/auth', async (importOriginal) =>
  Object.assign({}, await importOriginal(), {
    getAuth: () => {
      if (google.libraryFails === 'start') throw new Error('library');
      return { currentUser: google.user };
    },
    onAuthStateChanged: (_auth: unknown, callback: (user: null) => void) => {
      if (google.libraryFails === 'state') throw new Error('library');
      google.watchers.push(callback as (typeof google.watchers)[number]);
      callback(null);
      return () => {};
    },
    getRedirectResult: () =>
      google.redirectNeedsCode
        ? Promise.reject(
            Object.assign(new Error('mfa'), {
              code: 'auth/multi-factor-auth-required'
            })
          )
        : Promise.resolve(null),
    signOut: () => {
      calls.signOut += 1;
      return Promise.resolve();
    },
    reauthenticateWithPopup: (
      _user: unknown,
      provider: { getCustomParameters: () => unknown }
    ) => {
      google.popups.push(provider.getCustomParameters());
      if (google.popup !== undefined) return google.popup();
      return Promise.reject(
        Object.assign(new Error('mfa'), {
          code: 'auth/multi-factor-auth-required'
        })
      );
    },
    getMultiFactorResolver: () => ({
      hints: [{ factorId: 'totp', uid: 'factor_1' }],
      resolveSignIn: async () => {
        if (google.wrongCodes > 0) {
          google.wrongCodes -= 1;
          throw Object.assign(new Error('raw'), {
            code: 'auth/invalid-verification-code'
          });
        }
        google.beforeFinish?.();
        await google.hold;
        google.user.uid = google.picked;
        const uid = google.picked;
        google.resolved += 1;
        return {
          user: { uid, getIdToken: () => Promise.resolve(`token_${uid}`) }
        };
      }
    }),
    TotpMultiFactorGenerator: {
      FACTOR_ID: 'totp',
      assertionForSignIn: () => ({})
    }
  })
);
vi.mock('../public/modules/session-ended.js', () => ({
  showSessionEnded: (reason: string) => calls.ended.push(reason)
}));

// Just enough DOM for the code dialog, the sign-in card and the start-up status.
class Fake extends EventTarget {
  [key: string]: unknown;
  children: Fake[] = [];
  parent: Fake | undefined;
  found = new Map<string, Fake>();
  dataset: Record<string, string> = {};
  attributes: Record<string, string> = {};
  value = '';
  textContent = '';
  innerHTML = '';
  hidden = false;
  disabled = false;
  focus = vi.fn();
  append(...nodes: (Fake | string)[]) {
    for (const node of nodes) {
      if (typeof node === 'string') continue;
      node.parent = this;
      this.children.push(node);
    }
  }
  remove() {
    const siblings = this.parent?.children;
    siblings?.splice(siblings.indexOf(this), 1);
    this.parent = undefined;
  }
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }
  querySelector(selector: string) {
    if (!this.found.has(selector)) this.found.set(selector, new Fake());
    return this.found.get(selector)!;
  }
  querySelectorAll() {
    return [];
  }
  showModal() {
    queueMicrotask(() => {
      const form = this.children[0]!;
      find(form, (node) => node['name'] === 'code')!.value = '123456';
      form.dispatchEvent(new Event('submit', { cancelable: true }));
    });
  }
}

function find(node: Fake, match: (node: Fake) => boolean): Fake | undefined {
  if (match(node)) return node;
  for (const child of node.children) {
    const hit = find(child, match);
    if (hit) return hit;
  }
  return undefined;
}

const CANCEL = 'beauessence:reauth-cancel';
let sequence = 0;

/** One press in the business area: same events as business-reauth.js. */
function press(picked: string, { cancelAfterCode = false } = {}) {
  google.picked = picked;
  sequence += 1;
  const requestId = `request_${sequence}`;
  google.beforeFinish = cancelAfterCode
    ? () =>
        window.dispatchEvent(new CustomEvent(CANCEL, { detail: { requestId } }))
    : undefined;
  return new Promise<{ idToken?: string; error?: string }>((resolve) => {
    window.addEventListener(
      'beauessence:reauth-result',
      (event) => resolve((event as CustomEvent<{ idToken?: string }>).detail),
      { once: true }
    );
    window.dispatchEvent(
      new CustomEvent('beauessence:reauth-request', { detail: { requestId } })
    );
    if (cancelAfterCode) setTimeout(() => resolve({ error: 'cancelled' }), 0);
  });
}

describe('workbench reauthentication keeps the server-verified account', () => {
  beforeAll(async () => {
    const values: Record<string, string> = {
      calPilotCsrf: 'synthetic_csrf',
      calPilotRole: 'manager'
    };
    const classList = { add: vi.fn(), remove: vi.fn() };
    const root = { addEventListener: vi.fn(), remove: vi.fn(), innerHTML: '' };
    vi.stubGlobal('location', {
      pathname: '/staff',
      search: '',
      reload: () => {
        calls.reloads += 1;
      }
    });
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => values[key] ?? null,
      setItem: (key: string, value: string) => {
        values[key] = value;
      },
      removeItem: (key: string) => {
        delete values[key];
      }
    });
    vi.stubGlobal('document', {
      addEventListener() {},
      querySelector: () => null,
      head: { append() {} },
      documentElement: { classList },
      title: '',
      createElement: () => root,
      body: new Fake()
    });
    vi.stubGlobal(
      'fetch',
      (
        _url: string,
        options?: {
          method?: string;
          body?: string;
          headers?: Record<string, string>;
        }
      ) => {
        const deleting = options?.method === 'DELETE';
        if (deleting) calls.deleted += 1;
        const posting = options?.method === 'POST';
        if (posting) {
          calls.posts.push(JSON.parse(options.body!));
          calls.postHeaders.push({ ...options.headers });
        }
        const ok = !(deleting && calls.deleteFails);
        return Promise.resolve({
          ok,
          status: ok ? 200 : 503,
          json: () => Promise.resolve(posting ? calls.session : calls.me)
        });
      }
    );
    await import('./calendar-pilot-entry.js');
    await vi.waitFor(() => expect(root.remove).toHaveBeenCalledOnce());
    Object.assign(document, { createElement: () => new Fake() });
  });

  // Each case starts signed in again: the wrong-account cases end the session.
  beforeEach(async () => {
    const { approveCalendarPilotAuthority } =
      await import('../public/modules/calendar-pilot-authority.js');
    window.dispatchEvent(new Event('beauessence:reauth-discard'));
    sessionStorage.removeItem('calPilotOut');
    sessionStorage.setItem('calPilotCsrf', 'synthetic_csrf');
    sessionStorage.setItem('calPilotRole', 'manager');
    approveCalendarPilotAuthority({
      actorId: 'uid_a',
      actorRole: 'manager',
      csrfToken: 'synthetic_csrf'
    });
    google.user.uid = 'uid_a';
    google.popups.length = 0;
    Object.assign(calls, {
      ended: [],
      signOut: 0,
      deleted: 0,
      deleteFails: false,
      reloads: 0
    });
  });

  it.each([false, true])(
    'signs out when another account was picked (cancelled afterwards: %s)',
    async (cancelAfterCode) => {
      expect(await press('uid_b', { cancelAfterCode })).toHaveProperty('error');
      await vi.waitFor(() => expect(calls.signOut).toBe(1));
      expect(calls.deleted).toBe(1);
      expect(calls.ended).toEqual([expect.stringContaining('登出')]);
      expect(calls.reloads).toBe(0);
      expect(sessionStorage.getItem('calPilotCsrf')).toBeNull();
      // No verified actor is left, so nothing can open Google again.
      google.popups.length = 0;
      expect(await press('uid_a')).toHaveProperty('error');
      expect(google.popups).toHaveLength(0);
    }
  );

  it.each(['the cancel button', 'Escape', 'the cancel event'])(
    'checks the account after sign-in completes, cancelled by %s',
    async (how) => {
      for (const picked of ['uid_b', 'uid_a']) {
        let release!: () => void;
        google.hold = new Promise<void>((done) => (release = done));
        google.picked = picked;
        google.beforeFinish = undefined;
        Object.assign(calls, { ended: [], signOut: 0, deleted: 0 });
        sessionStorage.setItem('calPilotCsrf', 'synthetic_csrf');
        const resolved = google.resolved;
        const requestId = `request_${how}_${picked}`;
        window.dispatchEvent(
          new CustomEvent('beauessence:reauth-request', {
            detail: { requestId }
          })
        );
        const body = document.body as unknown as Fake;
        const open = () => body.children.filter((node) => node instanceof Fake);
        await vi.waitFor(() => expect(open()).toHaveLength(1));
        const dialog = open()[0]!;
        await Promise.resolve();
        if (how === 'the cancel button')
          find(dialog, (node) => node.textContent === '取消')!.dispatchEvent(
            new Event('click')
          );
        else if (how === 'Escape') dialog.dispatchEvent(new Event('close'));
        else
          window.dispatchEvent(
            new CustomEvent(CANCEL, { detail: { requestId } })
          );
        // Cancel closes the dialog without waiting for sign-in.
        expect(open()).toHaveLength(0);
        await new Promise((done) => setTimeout(done, 0));
        expect(calls.ended).toEqual([]);
        release();
        await vi.waitFor(() => expect(google.resolved).toBe(resolved + 1));
        await new Promise((done) => setTimeout(done, 0));
        const other = picked !== 'uid_a';
        expect(calls.ended).toHaveLength(other ? 1 : 0);
        expect(calls.signOut).toBe(other ? 1 : 0);
        expect(calls.deleted).toBe(other ? 1 : 0);
        expect(sessionStorage.getItem('calPilotCsrf')).toBe(
          other ? null : 'synthetic_csrf'
        );
        google.hold = undefined;
        const { approveCalendarPilotAuthority } =
          await import('../public/modules/calendar-pilot-authority.js');
        google.user.uid = 'uid_a';
        sessionStorage.setItem('calPilotCsrf', 'synthetic_csrf');
        sessionStorage.setItem('calPilotRole', 'manager');
        approveCalendarPilotAuthority({
          actorId: 'uid_a',
          actorRole: 'manager',
          csrfToken: 'synthetic_csrf'
        });
      }
    }
  );

  it('reloads into the retry screen when the sign-out does not finish', async () => {
    calls.deleteFails = true;
    await press('uid_b');
    await vi.waitFor(() => expect(calls.reloads).toBe(1));
    expect(sessionStorage.getItem('calPilotOut')).toBe('1');
  });

  it('keeps the session when the same account is picked', async () => {
    expect(await press('uid_a')).toMatchObject({ idToken: 'token_uid_a' });
    expect(calls).toMatchObject({ ended: [], signOut: 0, deleted: 0 });
  });

  it('always shows the Google account chooser', async () => {
    await press('uid_a');
    expect(google.popups).toEqual([{ prompt: 'select_account' }]);
  });

  it('opens no Google window once the verified session is gone', async () => {
    const { invalidateCalendarPilotAuthority } =
      await import('../public/modules/calendar-pilot-authority.js');
    invalidateCalendarPilotAuthority();
    expect(await press('uid_a')).toHaveProperty('error');
    expect(google.popups).toHaveLength(0);
  });
});

describe('登入過期後，同一個人在同一頁重新登入', () => {
  type Entry = {
    resumeCalendarPilotSignIn: (options: {
      actorId: string;
      role: string;
      open?: () => boolean;
    }) => Promise<void>;
    watchCalendarPilotSignOut: (
      actorId: string,
      onGone: () => void
    ) => Promise<(() => void) | undefined>;
  };
  const entry = () =>
    import('./calendar-pilot-entry.js') as unknown as Promise<Entry>;
  const signedInAs = (uid: string) => () =>
    Promise.resolve({
      user: { uid, getIdToken: () => Promise.resolve(`token_${uid}`) }
    });
  const mismatch = () =>
    Promise.reject(
      Object.assign(new Error('raw'), { code: 'auth/user-mismatch' })
    );

  beforeEach(() => {
    google.user.uid = 'uid_a';
    google.popup = undefined;
    google.beforeFinish = undefined;
    google.popups.length = 0;
    Object.assign(google.user, {
      getIdToken: () => google.refresh?.() ?? Promise.resolve('token')
    });
    google.refresh = undefined;
    Object.assign(calls, {
      ended: [],
      signOut: 0,
      posts: [],
      session: { csrfToken: 'synthetic_new_csrf', role: 'manager' },
      me: { actorId: 'uid_a', actorRole: 'manager' }
    });
    sessionStorage.removeItem('calPilotCsrf');
    sessionStorage.removeItem('calPilotRole');
  });

  it.each(['Google 視窗', '驗證碼'])(
    '同一個人用%s登入：換到新的登入，由伺服器確認過',
    async (how) => {
      google.picked = 'uid_a';
      if (how === 'Google 視窗') google.popup = signedInAs('uid_a');
      await (
        await entry()
      ).resumeCalendarPilotSignIn({ actorId: 'uid_a', role: 'manager' });
      expect(calls.posts).toEqual([{ idToken: 'token_uid_a' }]);
      expect(sessionStorage.getItem('calPilotCsrf')).toBe('synthetic_new_csrf');
      expect(sessionStorage.getItem('calPilotRole')).toBe('manager');
      const { calendarPilotVerifiedActor } =
        await import('../public/modules/calendar-pilot-authority.js');
      expect(calendarPilotVerifiedActor()).toMatchObject({
        actorId: 'uid_a',
        actorRole: 'manager'
      });
    }
  );

  it.each(['Google 視窗', '驗證碼'])(
    '在%s換成別的帳號：只丟錯，不送出登入，也不自己出說明卡',
    async (how) => {
      google.picked = 'uid_b';
      if (how === 'Google 視窗') google.popup = mismatch;
      await expect(
        (await entry()).resumeCalendarPilotSignIn({
          actorId: 'uid_a',
          role: 'manager'
        })
      ).rejects.toMatchObject({ code: 'auth/user-mismatch' });
      expect(calls).toMatchObject({ posts: [], ended: [], signOut: 0 });
      expect(sessionStorage.getItem('calPilotCsrf')).toBeNull();
    }
  );

  it('主管變成櫃台：不留下新的登入資料', async () => {
    google.popup = signedInAs('uid_a');
    calls.session = { csrfToken: 'synthetic_new_csrf', role: 'front_desk' };
    calls.me = { actorId: 'uid_a', actorRole: 'front_desk' };
    await expect(
      (await entry()).resumeCalendarPilotSignIn({
        actorId: 'uid_a',
        role: 'manager'
      })
    ).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
    expect(sessionStorage.getItem('calPilotCsrf')).toBeNull();
  });

  it.each([
    ['編號', { actorId: 'uid_b', actorRole: 'manager' }],
    ['角色', { actorId: 'uid_a', actorRole: 'front_desk' }]
  ])('伺服器回的%s不同：丟錯，登入資料清掉', async (_name, me) => {
    google.popup = signedInAs('uid_a');
    calls.me = me;
    await expect(
      (await entry()).resumeCalendarPilotSignIn({
        actorId: 'uid_a',
        role: 'manager'
      })
    ).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
    expect(sessionStorage.getItem('calPilotCsrf')).toBeNull();
  });

  it('換登入之前：等人的時候送出去的請求算舊的，舊的 CSRF 也不帶', async () => {
    const { calendarPilotAuthenticationGeneration } =
      await import('../public/modules/calendar-pilot-authority.js');
    google.popup = signedInAs('uid_a');
    const resume = async () =>
      (await entry()).resumeCalendarPilotSignIn({
        actorId: 'uid_a',
        role: 'manager'
      });
    await resume();
    calls.postHeaders = [];
    const waiting = calendarPilotAuthenticationGeneration();
    await resume();
    expect(calendarPilotAuthenticationGeneration()).not.toBe(waiting);
    expect(calls.postHeaders).toHaveLength(1);
    expect(JSON.stringify(calls.postHeaders)).not.toMatch(/csrf/i);
  });

  it('選好帳號時已經過了期限：不送出登入', async () => {
    google.popup = signedInAs('uid_a');
    await expect(
      (await entry()).resumeCalendarPilotSignIn({
        actorId: 'uid_a',
        role: 'manager',
        open: () => false
      })
    ).rejects.toBeDefined();
    expect(calls.posts).toEqual([]);
  });

  it('剛驗證過也不沿用：一定再開一次 Google 視窗', async () => {
    const { approveCalendarPilotAuthority } =
      await import('../public/modules/calendar-pilot-authority.js');
    google.popup = signedInAs('uid_a');
    sessionStorage.setItem('calPilotCsrf', 'synthetic_csrf');
    sessionStorage.setItem('calPilotRole', 'manager');
    approveCalendarPilotAuthority({
      actorId: 'uid_a',
      actorRole: 'manager',
      csrfToken: 'synthetic_csrf'
    });
    // 商務區的重新登入：這一次之後 8 分鐘內本來會沿用。
    expect(await press('uid_a')).toMatchObject({ idToken: 'token_uid_a' });
    expect(google.popups).toHaveLength(1);
    await (
      await entry()
    ).resumeCalendarPilotSignIn({ actorId: 'uid_a', role: 'manager' });
    expect(google.popups).toHaveLength(2);
    // 接著填之後的敏感操作也要自己再驗一次。
    await press('uid_a');
    expect(google.popups).toHaveLength(3);
  });

  it('先換新的憑證才開始看；登出或換人就叫一次', async () => {
    const { watchCalendarPilotSignOut } = await entry();
    const gone = vi.fn();
    google.refresh = () =>
      Promise.reject(
        Object.assign(new Error('raw'), { code: 'auth/user-token-expired' })
      );
    google.watchers.length = 0;
    await expect(watchCalendarPilotSignOut('uid_a', gone)).rejects.toThrow();
    expect(google.watchers).toHaveLength(0);

    google.refresh = undefined;
    google.user.uid = 'uid_b';
    await watchCalendarPilotSignOut('uid_a', gone);
    expect(gone).toHaveBeenCalledOnce();

    google.user.uid = 'uid_a';
    gone.mockClear();
    await watchCalendarPilotSignOut('uid_a', gone);
    gone.mockClear();
    const tell = google.watchers.at(-1)!;
    tell({ uid: 'uid_a' });
    expect(gone).not.toHaveBeenCalled();
    tell({ uid: 'uid_b' });
    tell(null);
    expect(gone).toHaveBeenCalledTimes(2);
  });
});

describe('workbench sign-in start-up messages', () => {
  beforeEach(() => {
    Object.assign(google, {
      libraryFails: '',
      redirectNeedsCode: false,
      wrongCodes: 0
    });
  });

  async function start() {
    const root = new Fake();
    const status = new Fake();
    const frames: (() => void)[] = [];
    const classes = new Set<string>();
    const reload = vi.fn();
    vi.stubGlobal('location', { pathname: '/staff', search: '', reload });
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('sessionStorage', {
      getItem: () => null,
      setItem: vi.fn(),
      removeItem: vi.fn()
    });
    vi.stubGlobal('requestAnimationFrame', (run: () => void) =>
      frames.push(run)
    );
    let elements = 0;
    const body = new Fake();
    vi.stubGlobal('document', {
      addEventListener() {},
      querySelector: () => null,
      head: { append() {} },
      documentElement: {
        classList: {
          add: (name: string) => classes.add(name),
          remove: (name: string) => classes.delete(name)
        }
      },
      createElement: () => (elements++ === 0 ? root : new Fake()),
      getElementById: () => status,
      body
    });
    vi.stubGlobal('fetch', () =>
      Promise.resolve({ ok: true, json: () => Promise.resolve({}) })
    );
    vi.resetModules();
    await import('./calendar-pilot-entry.js');
    return { root, status, frames, classes, body, reload };
  }

  it.each(['start', 'state'] as const)(
    'says the workbench cannot open when the sign-in library fails (%s)',
    async (stage) => {
      google.libraryFails = stage;
      const page = await start();
      await vi.waitFor(() =>
        expect(page.status.textContent).toBe(
          '工作臺打不開，請檢查網路後重新整理'
        )
      );
      expect(page.classes.size).toBe(0);
      expect(page.body.children).toHaveLength(0);
      page.status.children[0]!.dispatchEvent(new Event('click'));
      expect(page.reload).toHaveBeenCalledOnce();
    }
  );

  it('explains a wrong code when the prompt is shown again', async () => {
    google.redirectNeedsCode = true;
    google.wrongCodes = 1;
    const page = await start();
    vi.stubGlobal(
      'FormData',
      class {
        get() {
          return '123456';
        }
      }
    );
    const region = () => page.root.querySelector('[data-otp-region]');
    const form = () => region().querySelector('[data-otp-form]');
    const alert = () => region().querySelector('[data-otp-error]');
    const code = () => region().querySelector('[name="code"]');
    await vi.waitFor(() => expect(code().focus).toHaveBeenCalledTimes(1));
    expect(page.frames).toHaveLength(0);
    alert().hidden = true;
    const submit = new Event('submit', { cancelable: true });
    form().dispatchEvent(submit);
    await vi.waitFor(() => expect(code().focus).toHaveBeenCalledTimes(2));
    // Shown empty first, written on a later frame so it is announced.
    expect(alert().hidden).toBe(false);
    expect(alert().textContent).toBe('');
    while (page.frames.length > 0) page.frames.shift()!();
    expect(alert().textContent).toBe(REAUTH_TOTP_MESSAGES.wrong);
    expect(code().attributes['aria-invalid']).toBe('true');
  });
});
