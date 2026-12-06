import { describe, expect, it } from 'vitest';

import {
  renderNextUp,
  renderReleases,
  renderSchedule
} from '../public/modules/admin-view.js';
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
      Date.parse('2029-12-31T00:00:00.000Z')
    );
    expect(html).toContain('（未留姓名）');
    expect(html).not.toMatch(/[0-9a-f]{32}|term_|_001|409：|末 4 碼/);
  });
});

describe('W12 plain-language copy', () => {
  it('schedule says Taipei time in Chinese and has no TIME ZONE label', () => {
    const html = renderSchedule(
      { weeklyAvailability: [], dateExceptions: [], blockedTimes: {} },
      true
    );
    expect(html).toContain('時間以台北時間為準');
    expect(html).not.toContain('TIME ZONE');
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
