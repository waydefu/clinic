import { describe, expect, it } from 'vitest';

import { renderNextUp } from '../public/modules/admin-view.js';
import {
  renderBlocked,
  renderClosures,
  renderReleases,
  renderWeekly,
  sameClosure
} from '../public/modules/settings-view.js';
import { formatFullDate } from '../public/modules/ui-format.js';

const HEX_ID = '92bf75e6a1b24c3d8e5f60718293a4b5';

describe('staff next-up card without a patient record', () => {
  it('shows a plain label instead of any id fragment', () => {
    const html = renderNextUp(
      {
        patients: [],
        appointments: [
          {
            id: HEX_ID,
            patientId: '0123456789abcdef0123456789abc_001',
            status: 'confirmed',
            startsAt: '2030-01-01T02:00:00.000+08:00',
            bookingKind: 'initial'
          }
        ]
      },
      Date.parse('2029-12-31T17:00:00.000Z')
    );
    expect(html).toContain('（未留姓名）');
    expect(html.replace(/<[^>]*>/g, '')).not.toMatch(
      /[0-9a-f]{32}|term_|_001|409：|末 4 碼/
    );
  });

  it('names the consultant from the roster when the list only carries the id', () => {
    const state = {
      patients: [],
      consultants: [
        { consultantId: 'consultant_a', displayName: '合成諮詢師' }
      ],
      appointments: [
        {
          id: HEX_ID,
          patientId: 'patient_a',
          status: 'confirmed',
          startsAt: '2030-01-01T02:00:00.000+08:00',
          bookingKind: 'initial',
          consultant: { consultantId: 'consultant_a' }
        }
      ]
    };
    const now = Date.parse('2029-12-31T17:00:00.000Z');
    expect(renderNextUp(state, now)).toContain('諮詢師 合成諮詢師');
    // 名單讀不到就不寫，不露出編號。
    const html = renderNextUp({ ...state, consultants: undefined }, now);
    expect(html).not.toContain('諮詢師');
    expect(html).not.toContain('consultant_a');
  });
});

describe('W12 plain-language copy', () => {
  it('draws the week as seven bars that read out day and time and can be edited, with a delete beside each', () => {
    const html = renderWeekly({
      weeklyAvailability: [
        {
          weekday: 3,
          intervals: [{ startLocalTime: '12:00', endLocalTime: '20:00' }]
        }
      ]
    });
    expect(html.match(/class="st-day"/g)).toHaveLength(7);
    expect(html).toContain('aria-label="改週三 12:00–20:00"');
    expect(html).toContain('aria-label="週日 休診"');
    expect(html).toContain('data-remove-weekly="3:0"');
    expect(html).not.toContain('TIME ZONE');
  });

  it('lists closures with date, span, Chinese reason and a delete button', () => {
    const schedule = {
      closures: [
        {
          date: '2030-01-02',
          startLocalTime: '14:00',
          endLocalTime: '15:00',
          reason: 'training'
        },
        {
          date: '2030-01-09',
          startLocalTime: '09:00',
          endLocalTime: '10:30',
          reason: 'leave',
          calendarBlockId: 'blk_1'
        }
      ]
    };
    const html = renderClosures(schedule);
    expect(html.match(/Google 日曆/g)).toHaveLength(1);
    expect(html).toContain('1月2日（三）');
    expect(html).toContain('14:00–15:00');
    expect(html).toContain('教育訓練');
    expect(html).toContain('休假');
    expect(html).toContain('data-remove-closure="0"');
    expect(html).toContain('data-remove-closure="1"');
    // 沒有時寫清楚；舊資料沒有這個欄位也不壞。
    expect(renderClosures({ closures: [] })).toContain('沒有。');
    expect(renderClosures({})).toContain('沒有。');
  });

  it('shows fixed blocked times as chips, one delete each, and says none when empty', () => {
    const schedule = { blockedTimes: { initial: ['10:00', '11:30'] } };
    const html = renderBlocked(schedule, 'initial');
    expect(html).toContain('data-remove-blocked="initial:10:00"');
    expect(html).toContain('data-remove-blocked="initial:11:30"');
    expect(renderBlocked(schedule, 'follow_up')).toContain('沒有。');
  });

  it('a manual closure and a Google one at the same time stay two entries', () => {
    const manual = {
      date: '2030-01-02',
      startLocalTime: '14:00',
      endLocalTime: '15:00',
      reason: 'meeting'
    };
    expect(sameClosure(manual, { ...manual, reason: 'leave' })).toBe(true);
    expect(sameClosure(manual, { ...manual, endLocalTime: '16:00' })).toBe(
      false
    );
    expect(sameClosure(manual, { ...manual, calendarBlockId: 'blk_1' })).toBe(
      false
    );
  });

  it('release list shows the summary, never the preview-x.y version', () => {
    const html = renderReleases({
      releases: [
        {
          version: 'preview-6.1',
          summary: '更新營業時間',
          publishedAt: '2030-01-01T02:00:00.000+08:00'
        }
      ]
    });
    expect(html).toContain('更新營業時間');
    expect(html).not.toMatch(/preview-/);
  });

  it('date-exception confirm sentence uses the written-out date', () => {
    // 與 admin-bootstrap.js 刪除日期例外的確認句相同的格式化呼叫。
    expect(formatFullDate('2030-12-31T00:00:00+08:00')).toContain(
      '2030年12月31日'
    );
  });
});
