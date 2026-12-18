import { describe, expect, it } from 'vitest';
import { followUpCount } from '../public/modules/admin-view.js';
import { initialState } from '../public/modules/state-schema.js';

function stateWith(appointments: any[], followUps: any[], online = false) {
  const state: any = initialState();
  state.appointments = appointments;
  state.followUps = followUps;
  state.online = online;
  return state;
}

describe('followUpCount (menu badge beside 回診)', () => {
  it('counts completed visits that have no decision yet', () => {
    const state = stateWith(
      [
        { id: 'a1', status: 'completed' },
        { id: 'a2', status: 'confirmed' }
      ],
      []
    );
    expect(followUpCount(state)).toBe(1);
  });

  it('counts a required follow-up that is not booked, and skips the booked or declined ones', () => {
    const state = stateWith(
      [
        { id: 'a1', status: 'completed' },
        { id: 'a2', status: 'completed' },
        { id: 'a3', status: 'completed' }
      ],
      [
        { appointmentId: 'a1', status: 'required' },
        {
          appointmentId: 'a2',
          status: 'required',
          scheduledAppointmentId: 'b1'
        },
        { appointmentId: 'a3', status: 'not_needed' }
      ]
    );
    expect(followUpCount(state)).toBe(1);
  });

  it('online mode only counts the current decision', () => {
    const state = stateWith(
      [{ id: 'a1', status: 'completed' }],
      [{ appointmentId: 'a1', status: 'required' }],
      true
    );
    expect(followUpCount(state)).toBe(0);
    state.followUps[0].current = true;
    expect(followUpCount(state)).toBe(1);
  });
});
