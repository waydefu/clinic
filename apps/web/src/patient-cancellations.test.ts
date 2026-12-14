import { describe, expect, it } from 'vitest';
import { patientCancelledAppointments } from '../public/modules/case-management.js';
import { appointmentPage, renderTasks } from '../public/modules/admin-view.js';

// 2026-12-11 12:00 台北時間。
const NOW = Date.parse('2026-12-11T04:00:00.000Z');
const HOUR = 3_600_000;

function item(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    status: 'cancelled',
    startsAt: '2026-12-12T02:00:00.000Z',
    patientCancelledAt: new Date(NOW - HOUR).toISOString(),
    ...overrides
  };
}

describe('patientCancelledAppointments (C-07)', () => {
  it('lists a patient cancellation inside 72 hours', () => {
    expect(
      patientCancelledAppointments({ appointments: [item('a')] }, NOW)
    ).toEqual(['a']);
  });

  it('drops it once 72 hours have passed', () => {
    const edge = new Date(NOW - 72 * HOUR).toISOString();
    const over = new Date(NOW - 72 * HOUR - 1).toISOString();
    const state = {
      appointments: [
        item('at-edge', { patientCancelledAt: edge }),
        item('over', { patientCancelledAt: over })
      ]
    };
    expect(patientCancelledAppointments(state, NOW)).toEqual(['at-edge']);
  });

  it('keeps it on the original appointment day, drops it the next Taipei day', () => {
    const sameDay = item('same-day', {
      startsAt: '2026-12-11T01:00:00.000Z'
    });
    const yesterday = item('yesterday', {
      startsAt: '2026-12-10T15:59:00.000Z'
    });
    expect(
      patientCancelledAppointments({ appointments: [sameDay, yesterday] }, NOW)
    ).toEqual(['same-day']);
  });

  it('ignores staff cancellations, other statuses and bad timestamps', () => {
    const state = {
      appointments: [
        item('staff', { patientCancelledAt: undefined }),
        item('confirmed', { status: 'confirmed' }),
        item('garbage', { patientCancelledAt: 'not-a-time' })
      ]
    };
    expect(patientCancelledAppointments(state, NOW)).toEqual([]);
  });
});

describe('patient cancellation task card', () => {
  it('renders a warning card with its task key', () => {
    const html = renderTasks({
      session: { permissions: [] },
      tasks: { patientCancellations: ['a', 'b'] }
    });
    expect(html).toContain('data-task-key="patientCancellations"');
    expect(html).toContain('患者已自行取消');
    expect(html).toContain('task-warning');
    expect(html).toContain('<strong>2</strong>');
  });
});

describe('overdue card target (C-07 review)', () => {
  it("the active filter keeps today's overdue visit on page 1 behind many old rows", () => {
    const old = Array.from({ length: 24 }, (_, n) =>
      item(`old-${n}`, {
        status: 'completed',
        startsAt: new Date(NOW - (5 + (n % 5)) * 24 * HOUR).toISOString(),
        patientCancelledAt: undefined
      })
    );
    const overdue = item('late', {
      status: 'confirmed',
      startsAt: new Date(NOW - 11 * 60_000).toISOString(),
      patientCancelledAt: undefined
    });
    const state = {
      appointments: [...old, overdue],
      session: {},
      patients: [],
      followUps: [],
      caseAssignments: []
    };
    const page = (status: string) =>
      appointmentPage(state, { status, kind: 'all', query: '' }, undefined, {
        page: 1,
        pageSize: 20
      });
    expect(page('all').allIds.indexOf('late')).toBeGreaterThanOrEqual(20);
    expect(page('active').allIds.indexOf('late')).toBeLessThan(20);
  });
});
