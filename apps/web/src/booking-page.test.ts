import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  bindBookingPage,
  bookContact,
  failedField,
  forgetContact,
  openTakeover,
  renderBookingPage,
  resetBooking,
  mayRegister,
  returningRows,
  samePhoneBooking
} from '../public/modules/booking-page.js';

const NOW = Date.parse('2026-12-18T02:00:00Z');
const patients = [
  { id: 'patient_1', name: '合成客人甲', phone: '0912-000-111' },
  { id: 'patient_2', name: '合成客人乙', phone: '0912000222' }
];
const booking = (extra: Record<string, unknown> = {}) => ({
  id: 'appointment_1',
  patientId: 'patient_1',
  status: 'confirmed',
  startsAt: '2026-12-20T06:00:00Z',
  ...extra
});

describe('one open booking per phone number', () => {
  const find = (appointments: unknown[], phone = '0912000111') =>
    samePhoneBooking({ patients, appointments } as any, phone, NOW);

  it('names the future booking on the same number, whatever its spacing', () => {
    expect(find([booking()])).toMatchObject({
      id: 'appointment_1',
      name: '合成客人甲'
    });
    expect(find([booking()], '0912 000 111')?.id).toBe('appointment_1');
    expect(find([booking({ status: 'cancellation_requested' })])?.id).toBe(
      'appointment_1'
    );
  });

  it('stays quiet for past, finished or other people’s bookings', () => {
    expect(find([booking({ startsAt: '2026-12-17T06:00:00Z' })])).toBe(
      undefined
    );
    expect(find([booking({ status: 'cancelled' })])).toBe(undefined);
    expect(find([booking({ patientId: 'patient_2' })])).toBe(undefined);
  });

  it('waits for enough digits instead of matching an empty field', () => {
    const blank = {
      patients: [{ id: 'patient_1', name: '合成客人丙' }],
      appointments: [booking()]
    };
    expect(samePhoneBooking(blank as any, '', NOW)).toBe(undefined);
    expect(find([booking()], '0912')).toBe(undefined);
  });
});

describe('which field a refused booking points at', () => {
  it('reads the reason or the code, however deep it is wrapped', () => {
    const refused = (key: 'reason' | 'code', value: string) =>
      Object.assign(new Error('refused'), { [key]: value });
    expect(failedField(refused('reason', 'SLOT_TAKEN'))).toBe(
      'booking-slot-group'
    );
    expect(failedField(refused('code', 'PHONE_ACTIVE_BOOKING_LIMIT'))).toBe(
      'booking-phone'
    );
    expect(
      failedField(
        new Error('outer', {
          cause: new Error('middle', {
            cause: refused('reason', 'CONSULTANT_UNAVAILABLE')
          })
        })
      )
    ).toBe('booking-consultant');
  });

  it('leaves everything else to the bar at the bottom', () => {
    expect(failedField(new Error('network'))).toBe(undefined);
    expect(
      failedField(Object.assign(new Error('x'), { code: 'toString' }))
    ).toBe(undefined);
    expect(failedField(undefined)).toBe(undefined);
  });
});

describe('customers who need a return visit', () => {
  it('lists the earliest wished date first and the ones without a date last', () => {
    const visit = (id: string, patientId: string) => ({
      id,
      patientId,
      status: 'completed',
      startsAt: '2026-12-10T06:00:00Z',
      bookingKind: 'initial',
      itemLabel: '止鼾'
    });
    const state = {
      patients,
      appointments: [
        visit('visit_none', 'patient_1'),
        visit('visit_late', 'patient_2'),
        visit('visit_soon', 'patient_1')
      ],
      followUps: [
        { appointmentId: 'visit_none', status: 'required' },
        {
          appointmentId: 'visit_late',
          status: 'required',
          dueDate: '2027-01-09'
        },
        {
          appointmentId: 'visit_soon',
          status: 'required',
          dueDate: '2026-12-30'
        }
      ]
    };
    expect(returningRows(state as any).map((row: any) => row.id)).toEqual([
      'visit_soon',
      'visit_late',
      'visit_none'
    ]);
  });
});

describe('who may register a customer from before launch', () => {
  const staff = (role: string, online = true) =>
    ({
      online,
      workspace: {
        authenticated: true,
        currentAccountId: 'account_1',
        accounts: [{ id: 'account_1', role, status: 'active' }]
      }
    }) as any;

  it('is the front desk, the manager and the maintainer, online only', () => {
    expect(mayRegister(staff('front_desk'))).toBe(true);
    expect(mayRegister(staff('manager'))).toBe(true);
    expect(mayRegister(staff('system_admin'))).toBe(true);
    expect(mayRegister(staff('front_desk', false))).toBe(false);
    expect(mayRegister(staff('booking_assistant'))).toBe(false);
  });
});

// 只做這一頁用得到的幾個 DOM 動作，讓欄位的清除不開瀏覽器就能驗。
const control = (group: string, extra: Record<string, unknown> = {}): any => ({
  checked: false,
  value: '',
  dataset: {},
  closest(selector: string) {
    return selector.includes(`#${group}`) ? this : null;
  },
  ...extra
});

function host(id: string, inputs: any[] = []): any {
  const listeners: Record<string, ((event: unknown) => unknown)[]> = {};
  const none = () => {};
  return Object.assign(control(id), {
    id,
    hidden: false,
    textContent: '',
    firstElementChild: {},
    classList: { toggle: none },
    insertAdjacentHTML: none,
    append: none,
    replaceChildren: none,
    matches: () => false,
    setAttribute: none,
    removeAttribute: none,
    hasAttribute: () => false,
    focus: none,
    querySelector: (selector: string) =>
      selector === ':checked'
        ? (inputs.find((input) => input.checked) ?? null)
        : null,
    querySelectorAll: (selector: string) =>
      selector.startsWith(':checked')
        ? inputs.filter((input) => input.checked)
        : inputs,
    addEventListener(type: string, listener: (event: unknown) => unknown) {
      (listeners[type] ??= []).push(listener);
    },
    async fire(type: string, target: unknown) {
      for (const listener of listeners[type] ?? [])
        await listener({ target, preventDefault: none });
    }
  });
}

describe('visit fields when another person is booked', () => {
  const items = [
    control('booking-items', { dataset: { bookingItem: 'item_a' } }),
    control('booking-items', { dataset: { bookingItem: 'item_b' } })
  ];
  const channel = control('booking-notice-channel', { value: 'phone' });
  const tag = control('booking-tags');
  const note = host('booking-note');
  const consultant = host('booking-consultant');
  const elements: Record<string, any> = {
    'booking-items': host('booking-items', items),
    'booking-notice-channel': host('booking-notice-channel', [channel]),
    'booking-tags': host('booking-tags', [tag]),
    'booking-note': note
  };
  for (const id of [
    'booking-form',
    'booking-kind',
    'booking-returning',
    'booking-slot-group',
    'booking-details',
    'booking-dock',
    'booking-patient',
    'booking-nationality',
    'booking-name',
    'booking-phone',
    'booking-phone-hint',
    'booking-birth-month',
    'booking-birth-day',
    'booking-slot-hint',
    'booking-suggestion',
    'booking-suggestion-label',
    'booking-suggestion-clear',
    'booking-draft',
    'booking-draft-clear',
    'booking-heading',
    'booking-leave',
    'booking-done',
    'booking-workflow',
    'booking-form-status',
    'slots'
  ])
    elements[id] = host(id);
  elements['booking-form'].reset = () => {
    for (const input of [...items, channel, tag]) input.checked = false;
    note.value = consultant.value = '';
  };
  const confirm = vi.fn(() => Promise.resolve(true));
  const none = () => {};
  const ctx: any = {
    state: {
      online: false,
      patients: [{ id: 'patient_1', name: '合成客人甲' }],
      slots: [],
      followUps: [{ appointmentId: 'visit_1', status: 'required' }],
      appointments: [
        {
          id: 'visit_1',
          patientId: 'patient_1',
          status: 'completed',
          itemIds: ['item_a']
        }
      ]
    },
    elements,
    confirm,
    open: none,
    showFieldError: none,
    message: none,
    clearStatus: none,
    picker: none,
    isActive: () => false
  };
  bindBookingPage(ctx);
  afterAll(() => vi.unstubAllGlobals());
  beforeEach(() => {
    vi.stubGlobal('document', {
      createElement: () => host('created'),
      getElementById: (id: string) =>
        id === 'booking-consultant' ? consultant : null
    });
    resetBooking(ctx);
    confirm.mockClear();
  });

  const change = async (target: unknown) => {
    for (const type of ['input', 'change'])
      await elements['booking-form'].fire(type, target);
  };
  const choose = (kind: string) =>
    change({ name: 'bookingKind', value: kind, closest: () => null });
  const press = async (attribute: string) => {
    await elements['booking-returning'].fire('click', {
      closest: (selector: string) =>
        selector === attribute ? { dataset: { bookingPick: 'visit_1' } } : null
    });
  };
  const pick = () => press('[data-booking-pick]');
  const fill = async () => {
    items[1].checked = channel.checked = tag.checked = true;
    note.value = '合成備註';
    consultant.value = 'consultant_alpha';
    for (const target of [items[1], channel, tag, note, consultant])
      await change(target);
  };
  const filled = () => ({
    items: items.filter((input) => input.checked).length,
    channel: channel.checked,
    tag: tag.checked,
    note: note.value,
    consultant: consultant.value
  });
  const EMPTY = {
    items: 0,
    channel: false,
    tag: false,
    note: '',
    consultant: ''
  };

  it('does not bring a contact back after the page was left before it opened', async () => {
    const contact = {
      target: { id: 'patient_2' },
      patient: { name: '合成客人乙', phone: '0912000222' },
      serviceIds: ['item_a']
    };
    const opened = async () => {
      renderBookingPage(ctx, true);
      await Promise.resolve();
      return String(elements['booking-returning'].innerHTML).includes(
        '合成客人乙'
      );
    };
    bookContact(contact as any);
    forgetContact();
    expect(await opened()).toBe(false);
    // The same path without leaving does carry the customer.
    bookContact(contact as any);
    expect(await opened()).toBe(true);
  });

  it('asks nothing on the way from 回診 to a picked person', async () => {
    await choose('follow_up');
    await pick();
    expect(confirm).not.toHaveBeenCalled();
    expect(filled().items).toBe(1);
  });

  it('empties them on 換一位, and the next pick asks nothing', async () => {
    await choose('follow_up');
    await pick();
    await fill();
    await press('[data-booking-change]');
    expect(filled()).toEqual(EMPTY);
    await pick();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('empties them when a carried person is switched to 初診', async () => {
    await choose('follow_up');
    await pick();
    await fill();
    await choose('initial');
    expect(filled()).toEqual(EMPTY);
  });

  it('keeps what was typed when no person was carried in', async () => {
    await fill();
    await choose('initial');
    expect(filled().note).toBe('合成備註');
  });

  it('asks once before a pick replaces what was typed', async () => {
    await fill();
    await choose('follow_up');
    confirm.mockResolvedValueOnce(false);
    await pick();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(filled().note).toBe('合成備註');
    confirm.mockClear();
    await pick();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(filled().note).toBe('');
  });

  it('keeps the calendar takeover while the person is changed', async () => {
    await openTakeover(ctx, {
      candidateId: 'candidate_1',
      startsAt: '2026-12-20T06:00:00Z'
    });
    await choose('follow_up');
    await pick();
    await press('[data-booking-change]');
    await choose('initial');
    expect(elements['booking-suggestion'].hidden).toBe(false);
  });
});
