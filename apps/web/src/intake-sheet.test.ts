import { describe, expect, it } from 'vitest';

import { renderIntakeSheet } from '../public/modules/intake-sheet.js';
import { initialState } from '../public/modules/state-schema.js';

const sheet = (birthDate: string | undefined, bookingKind = 'initial') =>
  renderIntakeSheet(
    {
      ...initialState(),
      patients: [{ id: 'p1', name: '王美玲', phone: '0912345678', birthDate }],
      appointments: [
        {
          id: 'a1',
          patientId: 'p1',
          bookingKind,
          startsAt: '2030-12-18T15:00:00.000+08:00'
        }
      ]
    } as any,
    'a1'
  );
const BLANK = '<span class="intake-blank intake-blank-sm"></span>';
const count = (html: string, part: string) => html.split(part).length - 1;

// #864 web-booking-modules-6
describe('到診單的生日與初診日期', () => {
  it('沒有生日：年、月、日各留一格可以寫，正反兩面都是', () => {
    expect(count(sheet(undefined), `${BLANK} 年 ${BLANK} 月 ${BLANK} 日`)).toBe(
      2
    );
  });

  it('只有月日：年留空格；有年份就整個印出來', () => {
    expect(count(sheet('--05-20'), `${BLANK} 年 05 月 20 日`)).toBe(2);
    expect(count(sheet('1990-05-20'), '1990 年 05 月 20 日')).toBe(2);
  });

  it('初診印當天；回診那天不是初診日期，留空白', () => {
    expect(sheet('--05-20')).toContain('2030年12月18日');
    const follow = sheet('--05-20', 'follow_up');
    expect(follow).toContain(
      '初診日期：<span class="intake-value"><span class="intake-blank'
    );
    expect(follow).not.toContain('2030年12月18日');
  });
});
