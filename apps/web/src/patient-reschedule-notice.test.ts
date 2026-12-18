import { describe, expect, it } from 'vitest';

import { patientRescheduledAppointments } from '../public/modules/case-management.js';
import { dailyNoticeItems } from '../public/modules/daily-notice.js';

describe('patientRescheduledAppointments (P25)', () => {
  const now = Date.parse('2026-12-18T04:00:00.000Z');
  const item = (id: string, extra: Record<string, unknown>) => ({
    id,
    status: 'confirmed',
    startsAt: '2026-12-25T04:00:00.000Z',
    ...extra
  });
  it('lists the ones the patient moved within 72 hours, not past, not the clinic’s own change', () => {
    const state: any = {
      appointments: [
        item('fresh', { patientRescheduledAt: '2026-12-17T04:00:00.000Z' }),
        item('stale', { patientRescheduledAt: '2026-12-14T04:00:00.000Z' }),
        item('gone', {
          patientRescheduledAt: '2026-12-17T04:00:00.000Z',
          startsAt: '2026-12-17T04:00:00.000Z'
        }),
        item('clinic', {}),
        item('cancelled', {
          status: 'cancelled',
          patientRescheduledAt: '2026-12-17T04:00:00.000Z'
        })
      ]
    };
    expect(patientRescheduledAppointments(state, now)).toEqual(['fresh']);
  });

  it('puts it in the once-a-day notice, and leaves the line out when there is none', () => {
    const counts = { today: 0, overdue: 0, patientCancelled: 0 };
    expect(dailyNoticeItems({ ...counts, patientRescheduled: 2 })).toContain(
      '2 筆預約患者已自行改期'
    );
    expect(
      dailyNoticeItems({ ...counts, patientRescheduled: 0 }).join()
    ).not.toContain('改期');
  });
});
