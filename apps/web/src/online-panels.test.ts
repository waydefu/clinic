import { describe, expect, it } from 'vitest';

import { renderAppointments } from '../public/modules/admin-view.js';
import { PERMISSIONS } from '../public/modules/constants.js';
import {
  applyOnlineStateLimits,
  notRequiredPrompt,
  scheduledFollowUp
} from '../public/modules/online-panels.js';
import { initialState } from '../public/modules/state-schema.js';

type Row = Record<string, unknown>;

function appt(id: string, startsAt: string, extra: Row = {}): Row {
  return {
    id,
    slotId: id,
    startsAt,
    patientId: 'p1',
    bookingKind: 'initial',
    status: 'completed',
    ...extra
  };
}

function build(appointments: Row[]) {
  return {
    appointments,
    followUps: [{ appointmentId: 'src', status: 'required' }],
    workspace: initialState().workspace,
    session: {
      permissions: [PERMISSIONS.DELETE_APPOINTMENT],
      delegatable: [PERMISSIONS.DELETE_APPOINTMENT, 'other']
    }
  };
}

const SRC = appt('src', '2030-01-01T02:00:00.000Z');
const FU = (status: string, startsAt = '2030-01-08T02:00:00.000Z') =>
  appt('fu', startsAt, { bookingKind: 'follow_up', status });

describe('authoritative online follow-up lineage', () => {
  const render = (current?: boolean, scheduledAppointmentId?: string) =>
    renderAppointments(
      applyOnlineStateLimits({
        ...initialState(),
        ...build([SRC, FU('confirmed')]),
        followUps: [
          {
            appointmentId: 'src',
            status: 'required',
            current,
            scheduledAppointmentId
          }
        ],
        session: {
          permissions: [PERMISSIONS.MANAGE_FOLLOW_UP],
          delegatable: []
        }
      }),
      { status: 'all', kind: 'all', query: '' }
    );

  it('never infers a live entitlement from historical or missing lineage', () => {
    for (const current of [undefined, false]) {
      const html = render(current);
      expect(html).not.toContain('data-follow-up-pending');
      expect(html).toContain('data-appointment-card="src"');
    }
  });

  it('shows pending only for a current unscheduled entitlement', () => {
    expect(render(true)).toContain('data-follow-up-pending="src"');
    const scheduled = render(true, 'fu');
    expect(scheduled).not.toContain('data-follow-up-pending');
    expect(scheduled).toContain('data-appointment-card="src"');
  });
});

describe('online state limits', () => {
  it('drops local announcement, maintenance and the delete delegation', () => {
    const input = build([SRC]);
    input.workspace.announcement = {
      ...input.workspace.announcement,
      body: '本機自訂'
    };
    input.workspace.maintenance = {
      ...input.workspace.maintenance,
      enabled: true
    };
    const state = applyOnlineStateLimits({
      ...input,
      maintenanceActive: true
    }) as typeof input & { maintenanceActive: boolean; online: boolean };
    expect(state.maintenanceActive).toBe(false);
    expect(state.workspace.maintenance.enabled).toBe(false);
    expect(state.workspace.announcement.body).not.toBe('本機自訂');
    // F-1201-12: the local-mode default says data stays on this device.
    expect(state.workspace.announcement.body).toBe(
      '目前為測試版本，輸入的資料會送到診所的測試伺服器。'
    );
    expect(state.session.delegatable).toEqual(['other']);
    expect(state.session.permissions).toContain(PERMISSIONS.DELETE_APPOINTMENT);
    expect(state.online).toBe(true);
  });
});

describe('not-required prompt', () => {
  it('warns only for the authoritative scheduled appointment', () => {
    const input = build([SRC, FU('confirmed')]);
    expect(notRequiredPrompt(input, 'src')).not.toContain('回診預約');
    Object.assign(input.followUps[0], {
      current: true,
      scheduledAppointmentId: 'fu'
    });
    const text = notRequiredPrompt(input, 'src');
    expect(text).toContain(
      '這位患者還有一筆回診預約（01/08 10:00），請另外取消。'
    );
    expect(scheduledFollowUp(input, 'src')?.id).toBe('fu');
    input.appointments.pop();
    expect(notRequiredPrompt(input, 'src')).toContain(
      '這位患者還有一筆回診預約，請另外取消。'
    );
  });
});
