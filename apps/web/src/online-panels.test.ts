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

describe('online follow-up inference', () => {
  it.each(['confirmed', 'arrived', 'cancellation_requested'])(
    'a %s follow-up after the source counts as scheduled',
    (status) => {
      const state = applyOnlineStateLimits(build([SRC, FU(status)]));
      expect(state.followUps[0].scheduledAppointmentId).toBe('fu');
    }
  );

  it.each(['completed', 'cancelled', 'no_show'])(
    'a %s follow-up does not count',
    (status) => {
      const state = applyOnlineStateLimits(build([SRC, FU(status)]));
      expect(state.followUps[0].scheduledAppointmentId).toBeUndefined();
    }
  );

  it('ignores earlier, other-patient and initial bookings, and clears stale marks', () => {
    const state = build([
      SRC,
      FU('confirmed', '2029-12-01T02:00:00.000Z'),
      { ...FU('confirmed'), id: 'x', patientId: 'p2' },
      { ...FU('confirmed'), id: 'y', bookingKind: 'initial' }
    ]);
    (state.followUps[0] as Row).scheduledAppointmentId = 'stale';
    applyOnlineStateLimits(state);
    expect(state.followUps[0]).not.toHaveProperty('scheduledAppointmentId');
  });

  it('hides the source row once a follow-up is booked', () => {
    const render = (rows: Row[]) =>
      renderAppointments(
        applyOnlineStateLimits({
          ...initialState(),
          ...build(rows),
          session: {
            permissions: [PERMISSIONS.MANAGE_FOLLOW_UP],
            delegatable: []
          }
        }),
        { status: 'all', kind: 'all', query: '' }
      );
    expect(render([SRC])).toContain('改為不需回診');
    expect(render([SRC, FU('confirmed')])).not.toContain(
      'data-follow-up-pending'
    );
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
    expect(state.session.delegatable).toEqual(['other']);
    expect(state.session.permissions).toContain(
      PERMISSIONS.DELETE_APPOINTMENT
    );
    expect(state.online).toBe(true);
  });
});

describe('not-required prompt', () => {
  it('only warns when an open follow-up exists', () => {
    expect(notRequiredPrompt(build([SRC]), 'src')).not.toContain('回診預約');
    const text = notRequiredPrompt(build([SRC, FU('confirmed')]), 'src');
    expect(text).toContain(
      '這位患者還有一筆回診預約（01/08 10:00），請另外取消。'
    );
    expect(text).not.toContain('取消這筆回診安排');
  });

  it('finds the nearest open follow-up', () => {
    const state = build([
      SRC,
      FU('confirmed', '2030-02-01T02:00:00.000Z'),
      { ...FU('confirmed'), id: 'near' }
    ]);
    expect(scheduledFollowUp(state, 'src')?.id).toBe('near');
  });
});
