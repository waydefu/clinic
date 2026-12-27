import { afterEach, describe, expect, it, vi } from 'vitest';

import { renderAppointments } from '../public/modules/admin-view.js';
import { renderAudit } from '../public/modules/settings-view.js';
import { PERMISSIONS } from '../public/modules/constants.js';
import {
  CONSULTANT_AUDIT_LABELS,
  DEACTIVATE_NOTE,
  NAME_UNREADABLE,
  UNASSIGNED,
  bookingFieldHtml,
  consultantCell,
  cellFor,
  mayAssign,
  mayManage,
  mount,
  picked,
  rosterPanelHtml,
  sync
} from '../public/modules/consultant-ui.js';
import { managedCardHtml } from '../public/modules/patient-booking-cards.js';
import { permissionsFor } from '../public/modules/permissions.js';
import { initialState } from '../public/modules/state-schema.js';
import { phrase } from '../public/modules/ui-format.js';

type Row = Record<string, unknown>;

const ROSTER = [
  { consultantId: 'consultant_a', displayName: '合成諮詢師甲', active: true },
  { consultantId: 'consultant_b', displayName: '合成諮詢師乙', active: true },
  { consultantId: 'consultant_off', displayName: '合成諮詢師丙', active: false }
];
const FRONT_DESK = [PERMISSIONS.CREATE_BOOKING];
const MANAGER = [PERMISSIONS.CREATE_BOOKING, PERMISSIONS.DELETE_APPOINTMENT];

function appt(id: string, extra: Row = {}): Row {
  return {
    id,
    slotId: id,
    startsAt: '2030-01-02T04:00:00.000Z',
    patientId: 'p1',
    bookingKind: 'initial',
    status: 'confirmed',
    itemIds: [],
    itemLabel: '合成療程',
    ...extra
  };
}

function build(
  appointments: Row[],
  permissions: string[],
  consultants: unknown = ROSTER
) {
  // `null` means the roster could not be read at all.
  return {
    ...initialState(),
    online: true,
    appointments,
    followUps: [],
    ...(consultants === null ? {} : { consultants }),
    session: { permissions }
  };
}

function render(state: any) {
  const filters = { status: 'all', kind: 'all', query: '' };
  return {
    plain: renderAppointments(state, filters),
    decorated: renderAppointments(
      state,
      filters,
      undefined,
      new Set(),
      {},
      { cell: cellFor(state) }
    )
  };
}

describe('the consultant column', () => {
  it('adds one more column, between the status and 打開, in the header and in every row', () => {
    const state = build([appt('a1')], FRONT_DESK);
    const { plain, decorated } = render(state);
    const head = (html: string) =>
      [
        ...(
          html.match(/<div class="appt-head[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? ''
        ).matchAll(/<span>([^<]*)<\/span>/g)
      ].map((m) => m[1]);
    expect(head(plain)).toEqual([
      '',
      '日期時間',
      '客人',
      '電話',
      '看診',
      '狀態',
      ''
    ]);
    expect(head(decorated)).toEqual([
      '',
      '日期時間',
      '客人',
      '電話',
      '看診',
      '狀態',
      '諮詢師',
      ''
    ]);
    expect(decorated).toContain('class="appt-list is-find has-consultant"');
    // the consultant cell sits right after the status and before 打開
    expect(decorated).toMatch(
      /class="appt-status[\s\S]*<span class="appt-consultant">[\s\S]*<\/span><button class="appt-open"/
    );
  });

  it('leaves the plain list alone when nothing is decorated (local mode never loads this)', () => {
    const state = build([appt('a1')], FRONT_DESK);
    expect(render(state).plain).not.toContain('諮詢師');
  });
});

describe('who can still change the consultant', () => {
  const cellFor = (
    appointment: Row,
    permissions = FRONT_DESK,
    roster: unknown = ROSTER
  ) => consultantCell(build([appointment], permissions, roster), appointment);

  it.each(['confirmed', 'arrived'])(
    'offers a native select with 還沒指派 and the active consultants only while %s',
    (status) => {
      const html = cellFor(appt('a1', { status }));
      expect(html).toContain('<select');
      expect(html).toContain(`>${UNASSIGNED}</option>`);
      expect(html).toContain('合成諮詢師甲');
      expect(html).toContain('合成諮詢師乙');
      expect(html).not.toContain('合成諮詢師丙');
    }
  );

  it.each(['completed', 'cancelled', 'no_show', 'cancellation_requested'])(
    'shows only the name once the appointment is %s',
    (status) => {
      const html = cellFor(
        appt('a1', {
          status,
          consultant: {
            consultantId: 'consultant_a',
            displayName: '合成諮詢師甲'
          }
        })
      );
      expect(html).not.toContain('<select');
      expect(html).toContain('合成諮詢師甲');
    }
  );

  it('shows only the name without the assign permission, and without a loaded roster', () => {
    const current = {
      consultant: { consultantId: 'consultant_a', displayName: '合成諮詢師甲' }
    };
    expect(cellFor(appt('a1', current), [])).not.toContain('<select');
    const unloaded = cellFor(appt('a1', current), FRONT_DESK, null);
    expect(unloaded).not.toContain('<select');
    expect(unloaded).toContain('合成諮詢師甲');
  });

  it('keeps an inactive current consultant, by name, selected in the select', () => {
    const html = cellFor(
      appt('a1', {
        consultant: {
          consultantId: 'consultant_off',
          displayName: '合成諮詢師丙'
        }
      })
    );
    expect(html).toMatch(
      /<option value="consultant_off" selected>合成諮詢師丙<\/option>/
    );
    expect(html).toContain('data-current="consultant_off"');
  });

  it('tells assigned-but-unreadable apart from not assigned', () => {
    const unreadable = { consultant: { consultantId: 'consultant_gone' } };
    const select = cellFor(appt('a1', unreadable));
    expect(select).toContain(
      `value="consultant_gone" selected>${NAME_UNREADABLE}`
    );
    expect(select).not.toMatch(/value="" selected/);
    const readOnly = cellFor(
      appt('a1', { ...unreadable, status: 'completed' })
    );
    expect(readOnly).toContain(NAME_UNREADABLE);
    expect(readOnly).not.toContain(UNASSIGNED);
    const none = cellFor(appt('a1', { status: 'completed' }));
    expect(none).toContain(UNASSIGNED);
    expect(none).not.toContain(NAME_UNREADABLE);
  });

  it('falls back to the roster name when the list row carries only the id', () => {
    const html = cellFor(
      appt('a1', {
        status: 'completed',
        consultant: { consultantId: 'consultant_b' }
      })
    );
    expect(html).toContain('合成諮詢師乙');
  });
});

describe('the attention flag', () => {
  const flagged = appt('a1', { patientFlagged: true });

  it('shows the word 注意 on the row, not only a colour', () => {
    const { decorated } = render(build([flagged], FRONT_DESK));
    expect(decorated).toMatch(/appt-chip is-attn[^>]*>[^<]*注意</);
    expect(render(build([appt('a1')], FRONT_DESK)).decorated).not.toMatch(
      /is-attn/
    );
  });
});

describe('roster maintenance and the booking form', () => {
  it('lists every entry with its state, and says what stopping one does', () => {
    const html = rosterPanelHtml(ROSTER);
    expect(html).toContain('使用中');
    expect(html).toContain('已停用');
    expect(html).toContain('恢復使用');
    expect(html).toContain(DEACTIVATE_NOTE);
    expect(html).toContain('data-consultant-add');
    const unread = rosterPanelHtml(undefined);
    expect(unread).toContain('暫時讀不到');
    expect(unread).toContain('role="status"');
  });

  it('leaves the booking field out when no consultant is active', () => {
    expect(bookingFieldHtml([])).toBe('');
    expect(bookingFieldHtml([ROSTER[2]])).toBe('');
    const html = bookingFieldHtml(ROSTER);
    expect(html).toContain(`諮詢師${phrase('（可以不選）')}`);
    expect(html).not.toContain('合成諮詢師丙');
  });

  it('reads the chosen consultant, and nothing when the field is absent or unset', () => {
    const doc = (value?: string) => ({
      getElementById: () => (value === undefined ? null : { value })
    });
    expect(picked(doc('consultant_a') as any)).toBe('consultant_a');
    expect(picked(doc('') as any)).toBeUndefined();
    expect(picked(doc() as any)).toBeUndefined();
  });

  it('builds the booking field and the roster panel only for the permitted roles', () => {
    const created: Row[] = [];
    const host = {
      querySelector: () => ({ after: (el: Row) => created.push(el) })
    };
    const noticeField = {
      insertAdjacentHTML: vi.fn(),
      previousElementSibling: { dataset: {}, querySelector: () => ({}) }
    };
    const fake = (id: string) =>
      ({ 'accounts-section': host, 'booking-notice-channel': noticeField })[
        id
      ] ?? null;
    vi.stubGlobal('document', {
      getElementById: fake,
      createElement: () => ({
        dataset: {},
        contains: () => false,
        remove: vi.fn(),
        querySelectorAll: () => []
      }),
      activeElement: null
    });
    sync(build([], FRONT_DESK));
    expect(created).toHaveLength(0);
    expect(noticeField.insertAdjacentHTML).toHaveBeenCalledTimes(1);
    sync(build([], MANAGER));
    expect(created).toHaveLength(1);
    expect((created[0] as any).innerHTML).toContain('data-consultant-add');
    vi.unstubAllGlobals();
  });
});

describe('an unreadable roster', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the booking field, so a chosen consultant does not vanish', () => {
    const field = { dataset: { html: 'drawn earlier' }, remove: vi.fn() };
    vi.stubGlobal('document', {
      getElementById: (id: string) =>
        id === 'booking-consultant-field' ? field : null
    });
    const state: any = build([], FRONT_DESK);
    delete state.consultants;
    sync(state);
    expect(field.remove).not.toHaveBeenCalled();
  });
});

describe('who sees the entrances', () => {
  const sessionFor = (role: string) => ({
    session: {
      permissions: permissionsFor({
        workspace: {
          authenticated: true,
          currentAccountId: 'u',
          accounts: [{ id: 'u', role, status: 'active' }]
        }
      })
    }
  });
  it('lets the front desk assign only, and the managers and the maintainer also manage and flag', () => {
    expect([
      mayAssign(sessionFor('front_desk')),
      mayManage(sessionFor('front_desk'))
    ]).toEqual([true, false]);
    for (const role of ['manager', 'system_admin'])
      expect([
        mayAssign(sessionFor(role)),
        mayManage(sessionFor(role))
      ]).toEqual([true, true]);
    expect([mayAssign({}), mayManage({})]).toEqual([false, false]);
  });
});

describe('saving an assignment', () => {
  function setup(runUiAction: (options: any) => Promise<boolean>) {
    const handlers: Record<string, (event: unknown) => void> = {};
    const body = {};
    vi.stubGlobal('document', {
      body,
      activeElement: body,
      querySelector: () => ({}),
      createElement: () => ({ dataset: {} }),
      head: { append: vi.fn() },
      addEventListener: vi.fn()
    });
    const post = vi.fn(() => Promise.resolve());
    const week: string[] = [];
    mount({
      elements: {
        appointments: {
          addEventListener: (type: string, fn: any) => (handlers[type] = fn)
        },
        'today-list': { addEventListener: vi.fn() },
        'week-view': { addEventListener: (type: string) => week.push(type) }
      },
      message: vi.fn(),
      post,
      runUiAction,
      state: build([], FRONT_DESK)
    });
    const status = { textContent: '' };
    const select: any = {
      value: 'consultant_b',
      disabled: false,
      focus: vi.fn(),
      get selectedOptions() {
        return [{ textContent: `名字 ${select.value}` }];
      },
      dataset: { consultantSelect: 'a1', current: 'consultant_a' },
      nextElementSibling: status,
      closest: () => select
    };
    return {
      select,
      status,
      post,
      week,
      // 存檔在事件處理之後才完成：等一輪再看結果。
      change: async () => {
        handlers.change({ target: select });
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
      key: async (key: string) => {
        handlers.keydown({ target: select, key, preventDefault: vi.fn() });
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
      press: (target: object) => handlers.pointerdown({ target }),
      leave: () => handlers.focusout({ target: select })
    };
  }

  it('also listens on the week page, whose open card carries the same select and 解除注意', () => {
    const { week } = setup(() => Promise.resolve(true));
    expect(week).toEqual(
      expect.arrayContaining(['change', 'keydown', 'focusout', 'click'])
    );
  });

  it('disables the select and shows progress while saving, then sends the chosen consultant', async () => {
    const seen: Row[] = [];
    const { select, status, post, change } = setup(async (options) => {
      seen.push({ disabled: select.disabled, progress: status.textContent });
      await options.action();
      return true;
    });
    await change();
    expect(seen).toEqual([{ disabled: true, progress: '儲存中…' }]);
    expect(post).toHaveBeenCalledWith('/bookings/a1/consultant', {
      consultantId: 'consultant_b'
    });
    expect(select.disabled).toBe(false);
    expect(status.textContent).toBe('');
  });

  it('sends null for 還沒指派', async () => {
    const { select, post, change } = setup(
      async (options) => (await options.action(), true)
    );
    select.value = '';
    await change();
    expect(post).toHaveBeenCalledWith('/bookings/a1/consultant', {
      consultantId: null
    });
  });

  it('puts the previous value back and explains when the save fails', async () => {
    let failureMessage = '';
    const { select, change } = setup((options) => {
      failureMessage = options.failureMessage({
        message: '這位諮詢師已停用或不在名單上，請重新選擇。'
      });
      return Promise.resolve(false);
    });
    await change();
    expect(select.value).toBe('consultant_a');
    expect(select.disabled).toBe(false);
    expect(failureMessage).toContain('這位諮詢師已停用或不在名單上');
    expect(select.focus).toHaveBeenCalled();
  });

  it('keyboard: arrows only preview, Enter or leaving saves once, Escape puts it back', async () => {
    const ok = async (options: any) => (await options.action(), true);
    const entered = setup(ok);
    await entered.key('ArrowDown');
    await entered.change();
    expect(entered.post).not.toHaveBeenCalled();
    expect(entered.status.textContent).toBe('按 Enter 儲存');
    await entered.key('Enter');
    expect(entered.post).toHaveBeenCalledTimes(1);
    entered.leave();
    expect(entered.post).toHaveBeenCalledTimes(1);

    const left = setup(ok);
    await left.key('ArrowDown');
    await left.change();
    left.leave();
    expect(left.post).toHaveBeenCalledTimes(1);

    // 滑鼠按清單裡別的地方：按下比離開早發生，仍要存一次。
    const clicked = setup(ok);
    await clicked.key('ArrowDown');
    await clicked.change();
    clicked.press({ closest: () => null });
    clicked.leave();
    expect(clicked.post).toHaveBeenCalledTimes(1);

    const escaped = setup(ok);
    await escaped.key('ArrowDown');
    await escaped.change();
    await escaped.key('Escape');
    expect(escaped.select.value).toBe('consultant_a');
    escaped.leave();
    expect(escaped.post).not.toHaveBeenCalled();
  });
});

describe('nothing reaches the patient side or the audit list unlabelled', () => {
  it('keeps the consultant and the mark out of the patient booking card', () => {
    const html = managedCardHtml(
      {
        id: 'appointment_test_001',
        startsAt: '2026-12-18T06:00:00Z',
        status: 'confirmed',
        bookingKind: 'follow_up',
        itemLabel: '一般門診',
        slotId: 'slot_old',
        consultant: {
          consultantId: 'consultant_a',
          displayName: '合成諮詢師甲'
        },
        patientFlagged: true
      },
      {
        state: undefined,
        canManage: true,
        busy: false,
        nowMs: Date.parse('2026-12-11T02:00:00Z')
      }
    );
    expect(html).not.toMatch(/諮詢師|注意|consultant|patientFlagged/);
  });

  it('turns every new audit action into plain words', () => {
    const actions = [
      'appointment_consultant_assigned',
      'consultant_created',
      'consultant_updated',
      'patient_flag_set',
      'patient_flag_cleared'
    ];
    expect(Object.keys(CONSULTANT_AUDIT_LABELS).sort()).toEqual(
      [...actions].sort()
    );
    const html = renderAudit(
      {
        ...initialState(),
        auditEvents: actions.map((action, index) => ({
          action,
          appointmentId: 'a1',
          occurredAt: `2030-01-0${index + 1}T04:00:00.000Z`
        }))
      },
      'all'
    );
    for (const action of actions)
      expect(html).not.toContain(`<strong>${action}</strong>`);
    for (const label of Object.values(CONSULTANT_AUDIT_LABELS))
      expect(html).toContain(`<strong>${String(label)}</strong>`);
  });
});

afterEach(() => vi.unstubAllGlobals());
