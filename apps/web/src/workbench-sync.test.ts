import { describe, expect, it, vi } from 'vitest';

import { applyEditWrite } from '../public/modules/internal-test-booking-transport.js';
import {
  createWorkbenchSync,
  hasUnsentEdits
} from '../public/modules/workbench-sync.js';

function setup(editing = false) {
  const state = { editing };
  const read = vi.fn(() => Promise.resolve({ rows: 2 }));
  const apply = vi.fn();
  const onStatus = vi.fn();
  const sync = createWorkbenchSync({
    read,
    apply,
    isEditing: () => state.editing,
    enabled: () => true,
    onStatus
  });
  return { state, read, apply, onStatus, sync };
}

describe('workbench sync', () => {
  it('holds fresh data while a form is open and redraws once it closes', async () => {
    const { state, apply, sync } = setup(true);
    await sync.refresh();
    expect(apply).not.toHaveBeenCalled();
    state.editing = false;
    sync.flush();
    expect(apply).toHaveBeenCalledWith({ rows: 2 });
  });

  it('寫入開始到畫好之間讀到的先不換上，也不說有新資料；兩筆都畫好才換', async () => {
    const { apply, onStatus, sync } = setup();
    const first = sync.hold();
    const second = sync.hold();
    await sync.refresh();
    sync.flush();
    first();
    expect(apply).not.toHaveBeenCalled();
    expect(onStatus).not.toHaveBeenCalled();
    second();
    expect(apply).toHaveBeenCalledTimes(1);
    expect(onStatus).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ waiting: true })
    );
  });

  it('寫入沒成功、又正在填：讀到的留著，畫好那一刻才說有新資料', async () => {
    const { state, apply, onStatus, sync } = setup(true);
    const done = sync.hold();
    await sync.refresh();
    done();
    expect(apply).not.toHaveBeenCalled();
    expect(onStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({ waiting: true })
    );
    state.editing = false;
    sync.flush();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('does not move the shown time forward until the new data is on screen', async () => {
    const state = { editing: false };
    let clock = 1_000;
    const onStatus = vi.fn();
    const sync = createWorkbenchSync({
      read: () => Promise.resolve({}),
      apply: vi.fn(),
      isEditing: () => state.editing,
      enabled: () => true,
      onStatus,
      now: () => clock
    });
    await sync.refresh();
    expect(onStatus).toHaveBeenLastCalledWith({ ok: true, at: 1_000 });
    state.editing = true;
    clock = 2_000;
    await sync.refresh();
    expect(onStatus).toHaveBeenLastCalledWith({
      ok: true,
      at: 1_000,
      waiting: true
    });
    // 稍後才填完：寫的是資料讀到的時間，不是換上畫面的時間。
    clock = 3_000;
    state.editing = false;
    sync.flush();
    expect(onStatus).toHaveBeenLastCalledWith({ ok: true, at: 2_000 });
    // 自己送出後丟掉等著的資料：不能再說「有新資料」。
    state.editing = true;
    await sync.refresh();
    sync.discard();
    expect(onStatus).toHaveBeenLastCalledWith({ ok: true, at: 2_000 });
  });

  it('redraws at once when nothing is being edited', async () => {
    const { apply, sync } = setup();
    await sync.refresh();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('never runs two reads at the same time', async () => {
    const { read, sync } = setup();
    await Promise.all([sync.refresh(), sync.refresh()]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('rereads after a 409 conflict but not after other errors', async () => {
    const { read, sync } = setup();
    await sync.afterFailure({ code: 'VALIDATION_FAILED' });
    expect(read).not.toHaveBeenCalled();
    await sync.afterFailure({ code: 'CONFLICT' });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('409 的時候正在讀：讀完再讀一次，那一次才知道沒有收下', async () => {
    const { read, apply, sync } = setup();
    const first = sync.refresh();
    await Promise.all([first, sync.afterFailure({ code: 'CONFLICT' })]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it('keeps the screen and says so when the read fails', async () => {
    const apply = vi.fn();
    const onStatus = vi.fn();
    const failing = createWorkbenchSync({
      read: () => Promise.reject(new Error('down')),
      apply,
      isEditing: () => false,
      enabled: () => true,
      onStatus
    });
    await failing.refresh();
    expect(apply).not.toHaveBeenCalled();
    expect(onStatus).toHaveBeenCalledWith({ ok: false, at: 0 });
  });

  it('recovers after read throws synchronously', async () => {
    const apply = vi.fn();
    const onStatus = vi.fn();
    const read = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('sync boom');
      })
      .mockImplementationOnce(() => Promise.resolve({ rows: 7 }));
    const sync = createWorkbenchSync({
      read,
      apply,
      isEditing: () => false,
      enabled: () => true,
      onStatus
    });
    await sync.refresh();
    await sync.refresh();
    expect(read).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith({ rows: 7 });
    expect(onStatus.mock.calls[0][0].ok).toBe(false);
  });

  it('only rereads on visibility when the last read is older than the limit', async () => {
    let clock = 1_000_000;
    const read = vi.fn(() => Promise.resolve({}));
    const sync = createWorkbenchSync({
      read,
      apply: vi.fn(),
      isEditing: () => false,
      enabled: () => true,
      onStatus: vi.fn(),
      now: () => clock
    });
    await sync.refresh();
    clock += 10_000;
    await sync.refreshIfStale(30_000);
    expect(read).toHaveBeenCalledTimes(1);
    clock += 25_000;
    await sync.refreshIfStale(30_000);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('drops a read that a local write overtook and reads again', async () => {
    const replies = [{ n: 'old' }, { n: 'new' }];
    const apply = vi.fn();
    const holder: { sync?: ReturnType<typeof createWorkbenchSync> } = {};
    const read = vi.fn(() => {
      if (read.mock.calls.length === 1) holder.sync?.discard();
      return Promise.resolve(replies.shift());
    });
    holder.sync = createWorkbenchSync({
      read,
      apply,
      isEditing: () => false,
      enabled: () => true,
      onStatus: vi.fn()
    });
    await holder.sync.refresh();
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith({ n: 'new' });
  });
});

describe('applyEditWrite', () => {
  const make = () => ({
    appointments: [{ id: 'a1', status: 'confirmed', noteTags: [] }]
  });

  it('applies saved notes to the card', () => {
    const state = make();
    const handled = applyEditWrite(
      state,
      '/bookings/a1/notes',
      { noteTags: ['x'], noteText: ' hi ' },
      { appointmentId: 'a1', noteTags: ['x'], noteText: 'hi' },
      'T'
    );
    expect(handled).toBe(true);
    expect(state.appointments[0]).toMatchObject({
      noteTags: ['x'],
      noteText: 'hi',
      updatedAt: 'T'
    });
  });

  it('marks a visit completed without the NHI card', () => {
    const state = make();
    applyEditWrite(
      state,
      '/bookings/a1/complete-without-card',
      {},
      { appointmentId: 'a1' },
      'T'
    );
    expect(state.appointments[0]).toMatchObject({
      status: 'completed',
      nhiCardMissing: true
    });
  });

  it('adds and removes the no-card mark from the answer', () => {
    const state = make() as {
      appointments: Array<{ status: string; nhiCardMissing?: true }>;
    };
    const apply = (nhiCardMissing: boolean) =>
      applyEditWrite(
        state,
        '/bookings/a1/nhi-card',
        { nhiCardMissing },
        { appointmentId: 'a1', nhiCardMissing },
        'T'
      );
    expect(apply(true)).toBe(true);
    expect(state.appointments[0]?.nhiCardMissing).toBe(true);
    expect(apply(false)).toBe(true);
    expect(state.appointments[0]).not.toHaveProperty('nhiCardMissing');
    expect(state.appointments[0]?.status).toBe('confirmed');
  });

  it('leaves other paths to the caller', () => {
    expect(applyEditWrite(make(), '/bookings/a1/cancel', {}, {}, 'T')).toBe(
      false
    );
  });
});

describe('hasUnsentEdits with select elements', () => {
  const fakeDoc = (select: object) =>
    ({
      activeElement: null,
      querySelector: () => null,
      querySelectorAll: () => [
        { querySelectorAll: () => [{ tagName: 'SELECT', ...select }] }
      ]
    }) as unknown as Document;
  const options = (flags: boolean[]) =>
    flags.map((defaultSelected) => ({ defaultSelected }));

  it('does not treat the browser auto-selected first option as an edit', () => {
    expect(
      hasUnsentEdits(fakeDoc({ selectedIndex: 0, options: options([false]) }))
    ).toBe(false);
  });

  // 本週頁打開的卡片也有備註、諮詢師欄位，背景更新不能蓋掉。
  it('looks at every list a card can be open in, the week page included', () => {
    const querySelectorAll = vi.fn(() => []);
    hasUnsentEdits({
      activeElement: null,
      querySelector: () => null,
      querySelectorAll
    });
    expect(querySelectorAll).toHaveBeenCalledWith(
      expect.stringContaining('#week-view')
    );
  });

  // 「之後才要打的」在另一塊：選了哪天再打、還沒送出，背景同步也要先等。
  it('looks at the customers to call later too', () => {
    const querySelectorAll = vi.fn(() => []);
    hasUnsentEdits({
      activeElement: null,
      querySelector: () => null,
      querySelectorAll
    });
    expect(querySelectorAll).toHaveBeenCalledWith(
      expect.stringContaining('#contact-later')
    );
  });

  it('treats a changed choice as an unsent edit', () => {
    expect(
      hasUnsentEdits(
        fakeDoc({ selectedIndex: 1, options: options([false, false]) })
      )
    ).toBe(true);
  });

  it('compares against the option marked selected in the markup', () => {
    expect(
      hasUnsentEdits(
        fakeDoc({ selectedIndex: 1, options: options([false, true]) })
      )
    ).toBe(false);
  });
});
