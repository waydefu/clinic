import { describe, expect, it } from 'vitest';

import { calendarEventIdForAppointment } from '@beauessence/domain';
import { GoogleCalendarClient } from './google-calendar.js';

const KEY = calendarEventIdForAppointment('appointment_001');

describe('GoogleCalendarClient event dates', () => {
  it('PATCH 明確清掉整天事件的 date，insert 不帶', async () => {
    const calls: { method: string; body: string }[] = [];
    const client = new GoogleCalendarClient({
      calendarId: 'calendar_001',
      getAccessToken: () => Promise.resolve('fake-token'),
      fetchImpl: (_url, init) => {
        calls.push({ method: init.method, body: init.body ?? '' });
        return Promise.resolve({
          status: calls.length === 1 ? 409 : 200,
          text: () =>
            Promise.resolve(JSON.stringify({ id: KEY, status: 'confirmed' }))
        });
      }
    });

    await client.project({
      idempotencyKey: KEY,
      correlationId: 'corr_calendar_001',
      causationId: 'audit_appointment_001_confirmed',
      action: 'upsert',
      appointmentId: 'appointment_001',
      appointmentStatus: 'confirmed',
      startsAt: '2030-01-02T04:00:00.000Z',
      endsAt: '2030-01-02T05:00:00.000Z',
      colorId: '10',
      bookingKind: 'initial'
    });

    expect(calls.map((call) => call.method)).toEqual(['POST', 'PATCH']);
    // PATCH 是合併：員工把事件改成整天時留下的 date 要明確清掉。
    expect(JSON.parse(calls[1]?.body ?? '{}')).toMatchObject({
      start: { date: null },
      end: { date: null }
    });
    expect(calls[0]?.body).not.toContain('"date"');
  });
});
