import { describe, expect, it } from 'vitest';
import {
  buildGoogleCalendarUrl,
  buildSummary,
  googleCalendarTarget
} from '../public/modules/calendar-export.js';

const appointment = {
  id: 'appointment_001',
  startsAt: '2030-01-02T04:00:00.000Z',
  kindLabel: '初診'
};

const DETAILS =
  '看診請攜帶健保卡；未攜帶者本次看診須全額自費。要更改或取消，請來電 02-2577-1314。';

describe('buildSummary', () => {
  it('names the clinic and the visit type only', () => {
    expect(buildSummary(appointment)).toBe('一森渼診所 初診');
  });
});

describe('buildGoogleCalendarUrl', () => {
  const url = new URL(buildGoogleCalendarUrl(appointment));

  it('targets the Google Calendar template action', () => {
    expect(url.origin + url.pathname).toBe(
      'https://calendar.google.com/calendar/render'
    );
    expect(url.searchParams.get('action')).toBe('TEMPLATE');
  });

  // dates 必填且成對，因此起訖同一時間點——Google 會建立零長度事件。
  it('passes a zero-length window', () => {
    expect(url.searchParams.get('dates')).toBe(
      '20300102T040000Z/20300102T040000Z'
    );
  });

  // 每位客人都一樣的一句話：帶健保卡、要改或取消打哪支電話。
  it('says to bring the NHI card and which number to call', () => {
    expect(url.searchParams.get('details')).toBe(DETAILS);
  });

  // 預填網址沒有提醒時間的參數：不猜、不加。
  it('sends only documented parameters', () => {
    expect([...url.searchParams.keys()].sort()).toEqual([
      'action',
      'dates',
      'details',
      'location',
      'text'
    ]);
  });

  it('carries nothing that tells one patient from another', () => {
    const raw = decodeURIComponent(
      buildGoogleCalendarUrl({
        ...appointment,
        name: '王測試',
        phone: '0912345678',
        serviceLabel: '止鼾'
      })
    );
    for (const secret of [
      '王測試',
      '0912345678',
      '678',
      '止鼾',
      appointment.id
    ])
      expect(raw).not.toContain(secret);
  });
});

describe('googleCalendarTarget', () => {
  const pageUrl = 'https://book.example.test/booking?lang=zh#old';
  const chrome =
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36';
  const web = buildGoogleCalendarUrl(appointment);

  it('opens the https link in a new tab on iPhone and desktop', () => {
    for (const userAgent of [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0 Safari/537.36'
    ])
      expect(googleCalendarTarget(appointment, { userAgent, pageUrl })).toEqual(
        { href: web, target: '_blank' }
      );
  });

  it('keeps the https link inside Android in-app browsers', () => {
    for (const userAgent of [
      `${chrome.replace('Pixel 8)', 'Pixel 8; wv)')}`,
      `${chrome} Line/14.0.0`,
      `${chrome} [FBAN/FB4A;FBAV/450.0]`,
      `${chrome} Instagram 330.0`
    ])
      expect(googleCalendarTarget(appointment, { userAgent, pageUrl })).toEqual(
        { href: web, target: '_blank' }
      );
  });

  it('uses an intent link in the same tab on an ordinary Android browser', () => {
    const target = googleCalendarTarget(appointment, {
      userAgent: chrome,
      pageUrl
    });
    expect(target.target).toBe('_self');
    const [head, tail] = target.href.split('#Intent;');
    expect(head).toBe(`intent://${web.replace('https://', '')}`);
    // 說明裡的分號與標點都編碼過，不會把 intent 切斷。
    expect(head).not.toMatch(/[;#]/);
    expect(
      new URL(head.replace('intent://', 'https://')).searchParams.get('details')
    ).toBe(DETAILS);
    expect(tail).toContain('scheme=https;');
    expect(tail).toContain('package=com.google.android.calendar;');
    const fallback = /S\.browser_fallback_url=([^;]*);end$/.exec(tail)?.[1];
    expect(decodeURIComponent(fallback ?? '')).toBe(
      'https://book.example.test/booking?lang=zh#calendar-app-missing'
    );
  });

  it('puts nothing but the page address in the fallback', () => {
    const { href } = googleCalendarTarget(appointment, {
      userAgent: chrome,
      pageUrl: 'https://book.example.test/booking'
    });
    expect(decodeURIComponent(href.split('browser_fallback_url=')[1])).toBe(
      'https://book.example.test/booking#calendar-app-missing;end'
    );
  });
});
