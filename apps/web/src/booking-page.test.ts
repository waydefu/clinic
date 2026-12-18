import { describe, expect, it } from 'vitest';

import {
  failedField,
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
