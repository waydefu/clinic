import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  assertClinicCalendarPayloadAllowlist,
  buildClinicCalendarEventBody,
  CALENDAR_FORBIDDEN_PAYLOAD_KEYS,
  calendarPayloadForbiddenKeys,
  formatClinicAppointmentTitle
} from '../packages/domain/src/calendar-projection.ts';

// 邊界 (d)：日曆只投影 ADR-0002 核准的標題欄位。這裡是違規樣本：讓不該出現的
// 欄位真的進到投影輸入，確認護欄會擋、或根本不會輸出。

const baseEvent = {
  eventId: 'abcdefghij0123456abc',
  appointmentId: 'appointment_001',
  appointmentStatus: 'confirmed',
  bookingKind: 'initial',
  startsAt: '2026-12-08T02:00:00.000Z',
  endsAt: '2026-12-08T02:30:00.000Z',
  colorId: '1',
  clinicName: '合成診所',
  clinicAddress: '合成地址',
  correlationId: 'correlation_001'
};

describe('boundary (d): Calendar projects only ADR-0002 title fields', () => {
  it.each(CALENDAR_FORBIDDEN_PAYLOAD_KEYS)(
    'rejects a payload that carries %s, even nested in extendedProperties',
    (key) => {
      const body = buildClinicCalendarEventBody(baseEvent);
      const leaked = {
        ...body,
        extendedProperties: {
          private: { ...body.extendedProperties.private, [key]: 'synthetic' }
        }
      };
      expect(calendarPayloadForbiddenKeys(leaked)).toEqual([key]);
      expect(() => assertClinicCalendarPayloadAllowlist(leaked)).toThrow(
        'forbidden fields'
      );
    }
  );

  it('rejects a top-level key outside the event allowlist', () => {
    const body = { ...buildClinicCalendarEventBody(baseEvent), reminders: {} };
    expect(() => assertClinicCalendarPayloadAllowlist(body)).toThrow(
      'outside the event allowlist'
    );
  });

  it('writes no guests and nothing that is public', () => {
    const body = buildClinicCalendarEventBody(baseEvent);
    expect(body).toMatchObject({ attendees: [], visibility: 'default' });
    expect(() => assertClinicCalendarPayloadAllowlist(body)).not.toThrow();
  });

  it.each([
    [{ attendees: [{ email: 'guest@example.invalid' }] }, 'guests'],
    [{ attendees: 'guest@example.invalid' }, 'guests'],
    [{ attendees: null }, 'guests'],
    [{ visibility: 'public' }, 'who sees'],
    [{ visibility: 'private' }, 'who sees']
  ])('rejects a payload with %j', (change, message) => {
    const body = { ...buildClinicCalendarEventBody(baseEvent), ...change };
    expect(() => assertClinicCalendarPayloadAllowlist(body)).toThrow(message);
  });

  it('does not copy forbidden fields passed to the title or the body builder', () => {
    const forbiddenInput = {
      birthDate: '1990-05-20',
      nationality: 'synthetic-nationality',
      nationalId: 'SYNTHETIC-ID-0001',
      diagnosis: 'synthetic-diagnosis',
      paymentAmount: 987654
    };
    const title = formatClinicAppointmentTitle({
      bookingKind: 'initial',
      name: '合成患者甲',
      phoneDigits: '99999999',
      birthMonthDay: '--05-20',
      ...forbiddenInput
    });
    const body = buildClinicCalendarEventBody({
      ...baseEvent,
      title,
      ...forbiddenInput
    });
    const serialized = JSON.stringify(body);
    for (const value of [
      '1990',
      'synthetic-nationality',
      'SYNTHETIC-ID-0001',
      'synthetic-diagnosis',
      '987654'
    ])
      expect(serialized).not.toContain(value);
    expect(() => assertClinicCalendarPayloadAllowlist(body)).not.toThrow();
  });

  it('keeps the allowlist assertion on the worker send path', () => {
    const source = readFileSync(
      fileURLToPath(
        new URL('../apps/worker/src/google-calendar.ts', import.meta.url)
      ),
      'utf8'
    );
    expect(source).toContain('assertClinicCalendarPayloadAllowlist(');
  });
});
