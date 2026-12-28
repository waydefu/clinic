import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  definedTokens,
  planTokenReview
} from '../../../scripts/check-design-tokens.mjs';
import {
  allClear,
  allDayParts,
  byDate,
  candidateCategory,
  candidateDetail,
  candidateGroup,
  candidateHeadline,
  candidateSubject,
  compareRows,
  displayTime,
  emptyListText,
  eventStart,
  googleDayUrl,
  isHandmade,
  needsBooking,
  outcomeMessage,
  patientLabel,
  rangeParts,
  readableLabel,
  incompleteListNotice,
  oldestWait,
  shownCandidate,
  staleSyncNotice,
  syncMetrics,
  taipeiClock,
  taipeiDay,
  takeoverBlock,
  whenChunks,
  sentencesOf
} from './calendar-pilot-review.js';
import {
  slotDays,
  sourceLabel,
  sourceLabels
} from '../public/modules/calendar-pilot-tools.js';
import {
  deliveryFailureLines as failureLines,
  takeoverNoticeLines as noticeLines
} from '../public/modules/calendar-notices.js';

// Synthetic candidates only (CAL-UI-2).
const base = {
  candidateId: 'cand_synthetic_001',
  status: 'pending',
  displayLabel: 'A17 初診 止鼾',
  startsAt: '2030-09-09T02:00:00.000Z',
  endsAt: '2030-09-09T02:30:00.000Z',
  before: null as null | {
    displayLabel: string;
    startsAt: string;
    endsAt: string;
  }
};

it('一段話切成一句一句：連著自己的句號，最後一句沒有句號也留著', () => {
  for (const [text, sentences] of [
    ['客人約不到這段時間。', ['客人約不到這段時間。']],
    [
      '會寫回 Google。客人約不到這段時間。',
      ['會寫回 Google。', '客人約不到這段時間。']
    ],
    ['已經存好了。請再看一次', ['已經存好了。', '請再看一次']],
    ['沒有句號', ['沒有句號']],
    ['', ['']]
  ] as const)
    expect(sentencesOf(text), text).toEqual(sentences);
});

describe('calendar review time wording', () => {
  it('writes a same-day range with one date and keeps date and time as separate unbreakable parts', () => {
    expect(
      rangeParts('2030-09-09T02:00:00.000Z', '2030-09-09T02:30:00.000Z')
    ).toEqual(['9月9日（一）', '10:00–10:30']);
  });

  it('gives each side of an overnight range its own Taipei date', () => {
    expect(
      rangeParts('2030-09-04T15:30:00.000Z', '2030-09-04T16:30:00.000Z')
    ).toEqual(['9月4日（三）', '23:30–', '9月5日（四）', '00:30']);
  });

  it('splits each part into small pieces that a line may break between, never inside', () => {
    expect(whenChunks('9月4日（三）')).toEqual(['9月4日', '（三）']);
    expect(whenChunks('09:00–09:30')).toEqual(['09:00', '–09:30']);
    // The start of an overnight range keeps its dash; a bare time stays whole.
    expect(whenChunks('23:30–')).toEqual(['23:30–']);
    expect(whenChunks('00:30')).toEqual(['00:30']);
  });

  it('uses one spelling without a stray space and never writes midnight as 24:00', () => {
    expect(displayTime('2030-09-04T16:00:00.000Z')).toBe('9月5日（四）00:00');
  });
});

describe('calendar review per-field comparison', () => {
  it('puts the clinic and Google times side by side and marks the difference', () => {
    const [time, ...rest] = compareRows({
      ...base,
      kind: 'update_appointment',
      before: {
        displayLabel: 'A17 初診 止鼾',
        startsAt: '2030-09-08T06:00:00.000Z',
        endsAt: '2030-09-08T06:30:00.000Z'
      }
    });
    expect(time).toEqual({
      field: '時間',
      clinic: ['9月8日（日）', '14:00'],
      google: ['9月9日（一）', '10:00'],
      same: false
    });
    // The title is already the card heading when both sides agree.
    expect(rest).toEqual([]);
  });

  it('writes the end time for busy blocks, and whenever a booking is not one slot long', () => {
    const before = {
      displayLabel: base.displayLabel,
      startsAt: base.startsAt,
      endsAt: base.endsAt
    };
    // Same start, longer on Google: hiding the end would show two equal times.
    const [longer] = compareRows({
      ...base,
      kind: 'update_appointment',
      endsAt: '2030-09-09T03:00:00.000Z',
      before
    });
    expect(longer).toMatchObject({
      clinic: ['9月9日（一）', '10:00–10:30'],
      google: ['9月9日（一）', '10:00–11:00'],
      same: false
    });
    const [busy] = compareRows({
      ...base,
      kind: 'update_block',
      displayLabel: '忙碌：會議',
      before: { ...before, displayLabel: '忙碌：會議' }
    });
    expect(busy?.google).toEqual(['9月9日（一）', '10:00–10:30']);
  });

  it('lists the title as its own row only when the two sides differ', () => {
    const rows = compareRows({
      ...base,
      kind: 'conflict',
      before: {
        displayLabel: 'A17 回診 止鼾',
        startsAt: base.startsAt,
        endsAt: base.endsAt
      }
    });
    expect(rows[0]?.same).toBe(true);
    expect(rows[1]).toEqual({
      field: '內容',
      clinic: '測試患者 17 回診 止鼾',
      google: '測試患者 17 初診 止鼾',
      same: false
    });
  });

  it('compares the instants, so the same month and day a year apart is a difference', () => {
    const [time] = compareRows({
      ...base,
      kind: 'update_appointment',
      before: {
        displayLabel: base.displayLabel,
        startsAt: '2024-09-09T02:00:00.000Z',
        endsAt: '2024-09-09T02:30:00.000Z'
      }
    });
    // Same text on screen (no year), different instants.
    expect(time?.clinic).toEqual(time?.google);
    expect(time?.same).toBe(false);
  });

  it('says plainly when one side has nothing to compare', () => {
    expect(compareRows({ ...base, kind: 'create_block' })[0]).toMatchObject({
      clinic: '診所沒有這筆',
      same: false
    });
    expect(
      compareRows({
        ...base,
        kind: 'cancel_appointment',
        startsAt: null,
        endsAt: null,
        before: {
          displayLabel: 'A22 初診 醫美',
          startsAt: base.startsAt,
          endsAt: base.endsAt
        }
      })[0]
    ).toMatchObject({
      clinic: ['9月9日（一）', '10:00'],
      google: '已刪除'
    });
    expect(
      compareRows({
        ...base,
        kind: 'invalid_format',
        startsAt: null,
        endsAt: null
      })[0]?.google
    ).toBe('讀不到時間');
  });

  // OWNER-ANSWERS-2026-12-27：整天的事件寫出是哪一天。
  it('names the days of an all-day event, and keeps the old words for a card stored without them', () => {
    const allDayCard = {
      ...base,
      kind: 'unmatched',
      status: 'unmatched',
      startsAt: null,
      endsAt: null
    };
    expect(
      compareRows({ ...allDayCard, allDay: { startDate: '2026-12-27' } })[0]
    ).toMatchObject({
      clinic: '診所沒有這筆',
      google: ['12月27日（日）', '整天'],
      same: false
    });
    // Google 的結束日不含當天：寫到前一天為止。
    expect(
      compareRows({
        ...allDayCard,
        allDay: { startDate: '2026-12-27', endDate: '2026-12-30' }
      })[0]?.google
    ).toEqual(['12月27日（日）–12月29日（二）', '整天']);
    expect(compareRows(allDayCard)[0]?.google).toBe('讀不到時間');
    // 診所那一邊照舊寫幾點，兩邊同一天也不算相同。
    expect(
      compareRows({
        ...allDayCard,
        kind: 'update_appointment',
        status: 'pending',
        allDay: { startDate: '2030-09-09' },
        before: {
          displayLabel: base.displayLabel,
          startsAt: base.startsAt,
          endsAt: base.endsAt
        }
      })[0]
    ).toMatchObject({
      clinic: ['9月9日（一）', '10:00'],
      google: ['9月9日（一）', '整天'],
      same: false
    });
    // 有幾點的照舊寫幾點。
    expect(compareRows({ ...base, kind: 'unmatched' })[0]?.google).toEqual([
      '9月9日（一）',
      '10:00'
    ]);
  });

  it('crosses a month and a year without losing a day', () => {
    expect(allDayParts({ startDate: '2027-01-01' })).toEqual([
      '1月1日（五）',
      '整天'
    ]);
    expect(
      allDayParts({ startDate: '2026-12-31', endDate: '2027-01-02' })
    ).toEqual(['12月31日（四）–1月1日（五）', '整天']);
  });

  it('never says the clinic has no record for a linked clinic appointment (F-W12-02)', () => {
    for (const kind of ['update_appointment', 'cancel_appointment'])
      expect(
        compareRows({ ...base, kind, appointmentId: 'apt_opaque_001' })[0]
          ?.clinic
      ).toBe('現在讀不到時間');
    expect(
      compareRows({ ...base, kind: 'conflict', appointmentId: 'apt_1' })[0]
        ?.clinic
    ).toBe('現在讀不到時間');
    // Only a new event, or an unmatched one without a link, has no clinic side.
    for (const kind of ['create_appointment', 'create_block', 'unmatched'])
      expect(
        compareRows({ ...base, kind, appointmentId: null })[0]?.clinic
      ).toBe('診所沒有這筆');
  });
});

describe('沒加進診所就在 Google 上刪掉的忙碌', () => {
  const before = {
    displayLabel: '忙碌：會議',
    startsAt: '2030-09-08T06:00:00.000Z',
    endsAt: '2030-09-08T06:30:00.000Z'
  };
  const released = {
    ...base,
    kind: 'release_block',
    displayLabel: '忙碌：會議',
    appointmentId: null,
    before
  };
  const google = ['9月8日（日）', '14:00–14:30'];

  it('時間寫明是 Google 日曆「原本」的；事件自己不帶時間時，用刪掉前的時間', () => {
    for (const gone of [
      released,
      // 刪掉的事件常常只剩編號：讀不出標題與時間。
      { ...released, displayLabel: '診所預約', startsAt: null, endsAt: null }
    ]) {
      const shown = shownCandidate(
        gone.startsAt === null ? gone : { ...gone, ...before },
        undefined
      );
      expect(shown).toMatchObject({ kind: 'release_block', before: null });
      expect(shown.displayLabel).toBe('忙碌：會議');
      expect(compareRows(shown)).toMatchObject([
        { source: 'Google 日曆原本', clinic: '診所沒有這筆', google }
      ]);
    }
  });

  it('兩邊的時間都讀不到時只寫已刪除，不說「原本已刪除」；診所有的那一種不變', () => {
    const unknown = { ...released, startsAt: null, endsAt: null, before: null };
    expect(compareRows(shownCandidate(unknown, undefined))[0]).toMatchObject({
      google: '已刪除'
    });
    expect(
      compareRows(shownCandidate(unknown, undefined))[0]?.source
    ).toBeUndefined();
    expect(
      compareRows({ ...released, appointmentId: 'block_1' })[0]?.source
    ).toBeUndefined();
  });
});

describe('candidate headline: one sentence for every kind', () => {
  const named = { ...base, appointmentPatientName: '許雅慧' };
  // 清單帶得到診所那筆的時間（平常的樣子）。
  const before = {
    displayLabel: 'A17 初診 止鼾',
    startsAt: '2030-09-08T06:00:00.000Z',
    endsAt: '2030-09-08T06:30:00.000Z'
  };
  const busy = { ...base, displayLabel: '忙碌：會議' };
  const cases: [string, Record<string, unknown>, string, boolean][] = [
    ['update_appointment', named, '許雅慧的時間被改了', false],
    ['cancel_appointment', named, '許雅慧的預約在 Google 日曆被刪除了', true],
    ['create_appointment', base, '日曆上多了一筆預約', false],
    ['create_block', busy, '日曆上多了忙碌時段', false],
    ['update_block', busy, '忙碌時段的時間被改了', false],
    ['release_block', busy, '忙碌時段被刪了', true],
    ['conflict', named, '許雅慧的時間兩邊都改過', false],
    ['invalid_format', base, '這個事件要看一下', false],
    ['unmatched', base, '這個事件找不到是哪位客人', false]
  ];
  it.each(cases)(
    '%s reads as one plain sentence',
    (kind, item, sentence, deleted) => {
      const line = candidateHeadline({ ...item, kind });
      expect(line.before + line.mark).toBe(sentence);
      expect(line.deleted).toBe(deleted);
      expect(sentence.replace('Google 日曆', '')).not.toMatch(
        /[A-Za-z_]|候選|衝突|投影/
      );
    }
  );

  it('reads as a new booking when the hand-made title says who', () => {
    const read = {
      ...base,
      kind: 'unmatched',
      status: 'unmatched',
      displayLabel: '未對應事件',
      titlePrefill: { bookingKind: 'follow_up', name: '合成患者甲' }
    };
    const line = candidateHeadline(read);
    expect(line.before + line.mark).toBe('日曆上多了一筆預約');
    expect(candidateDetail(read)).toBe('標題寫的是合成患者甲，回診。');
    const unread = { ...read, titlePrefill: undefined };
    expect(candidateDetail(unread, true)).toContain('按「新增這筆預約」');
    expect(candidateDetail(unread)).toContain('到工作臺幫客人約');
  });

  it('a deleted booking the clinic also changed is still a deleted one, and says where to cancel', () => {
    const item = {
      ...base,
      kind: 'cancel_appointment',
      status: 'conflict',
      displayLabel: 'A22 初診 醫美',
      before
    };
    const line = candidateHeadline(item);
    expect(line.before + line.mark).toBe(
      '「測試患者 22 初診 醫美」的預約在 Google 日曆被刪除了'
    );
    expect(line.deleted).toBe(true);
    expect(candidateDetail(item)).toBe(
      '以診所的為準，要取消請到工作臺取消；已完成的不能取消。'
    );
  });

  it('writes the calendar title only when the headline does not', () => {
    const label = { ...base, displayLabel: 'A17 初診 止鼾', before };
    expect(candidateDetail({ ...label, kind: 'update_appointment' })).toBe('');
    expect(candidateDetail({ ...label, kind: 'create_appointment' })).toBe(
      '日曆上寫的是「測試患者 17 初診 止鼾」。'
    );
  });

  it('never writes a generic clinic title in the detail, whatever its wording', () => {
    for (const displayLabel of ['診所預約', '門診預約'])
      for (const kind of ['update_appointment', 'cancel_appointment'])
        for (const person of [{}, { appointmentPatientName: '合成患者甲' }])
          expect(
            candidateDetail({ ...base, ...person, before, kind, displayLabel })
          ).toBe('');
  });

  it('offers a new booking for a hand-made event only, not for a clinic booking it cannot read', () => {
    const handmade = {
      ...base,
      kind: 'unmatched',
      status: 'unmatched',
      displayLabel: '未對應事件',
      titlePrefill: { name: '合成患者甲', bookingKind: 'initial' }
    };
    const headline = (item: object) => {
      const { before, mark } = candidateHeadline(shownCandidate(item));
      return before + mark;
    };
    expect(isHandmade(shownCandidate(handmade))).toBe(true);
    expect(headline(handmade)).toBe('日曆上多了一筆預約');

    // 連著診所一筆預約的：那筆是診所自己的，再新增會多一筆。
    const unread = { ...handmade, appointmentId: 'apt_opaque_001' };
    const shown = shownCandidate(unread);
    expect(isHandmade(shown)).toBe(false);
    expect(isHandmade(unread)).toBe(false);
    expect(headline(unread)).toBe('診所自己的一筆預約現在讀不到');
    expect(candidateGroup(shown)).toBe('look');
    expect(candidateDetail(shown)).toBe(
      '這是診所自己的預約，現在讀不到它的資料。請先通知維護者，再按「標記已處理」。'
    );
    expect(
      shownCandidate({ ...unread, suggestedPatientId: 'patient_1' })
        .suggestedPatientId
    ).toBeUndefined();
  });

  it('says an unknown event was deleted instead of asking staff to change it', () => {
    const gone = {
      ...base,
      kind: 'unmatched',
      status: 'unmatched',
      displayLabel: 'Google 上已刪除的事件',
      startsAt: null,
      endsAt: null
    };
    const line = candidateHeadline(gone);
    expect(line.before + line.mark).toBe('日曆上有一筆被刪掉了');
    expect(candidateDetail(gone)).toBe('診所這邊沒有這筆預約，不用另外處理。');
    expect(compareRows(gone)[0]?.google).toBe('已刪除');
  });

  it('does not say nobody was found on a card that names a likely customer', () => {
    const line = candidateHeadline({
      ...base,
      kind: 'unmatched',
      status: 'unmatched',
      displayLabel: '未對應事件',
      suggestedPatientId: 'patient_opaque_001'
    });
    expect(line.before + line.mark).toBe('日曆上多了一筆預約');
  });

  it('never writes a quoted patient name when the clinic booking has none', () => {
    const generic = { ...base, displayLabel: '診所預約' };
    expect(
      candidateHeadline({ ...generic, kind: 'update_appointment' })
    ).toMatchObject({
      before: '這筆預約的時間'
    });
    expect(
      candidateHeadline({ ...generic, kind: 'cancel_appointment' })
    ).toMatchObject({
      before: '這筆預約在 Google 日曆'
    });
  });

  it('puts the six kinds into three filter groups', () => {
    const group = (kind: string, status = 'pending') =>
      candidateGroup({ ...base, kind, status });
    expect(group('update_appointment')).toBe('appointment');
    expect(group('create_block')).toBe('busy');
    for (const kind of ['invalid_format', 'unmatched'])
      expect(group(kind)).toBe('look');
    // Changed on both sides, or deleted in Google: still a booking
    // (UI-RESCORE-FIXES-2026-12-25). A busy time stays a busy time.
    for (const kind of ['conflict', 'cancel_appointment'])
      for (const status of ['pending', 'conflict'])
        expect(group(kind, status)).toBe('appointment');
    expect(
      candidateGroup({ ...busy, kind: 'conflict', status: 'conflict' })
    ).toBe('busy');
    // A typed title that reads as a person is a booking, as its headline says.
    expect(
      candidateGroup({
        ...base,
        kind: 'unmatched',
        status: 'unmatched',
        titlePrefill: { name: '合成客人', bookingKind: 'initial' }
      })
    ).toBe('appointment');
    // An approval the server turned into a conflict is still that booking.
    expect(group('update_appointment', 'conflict')).toBe('appointment');
    expect(candidateCategory({ ...base, kind: 'release_block' })).toBe('busy');
  });

  it('a busy event edited before anyone adopted it reads as a new one, without a clinic time', () => {
    const edited = {
      ...busy,
      kind: 'update_block',
      // The worker's "before" is the previous Google time, not a clinic one.
      before: {
        displayLabel: busy.displayLabel,
        startsAt: '2030-09-08T06:00:00.000Z',
        endsAt: '2030-09-08T06:30:00.000Z'
      }
    };
    for (const appointmentId of [null, undefined]) {
      const shown = shownCandidate({ ...edited, appointmentId });
      const line = candidateHeadline(shown);
      expect(line.before + line.mark).toBe('日曆上多了忙碌時段');
      expect(candidateDetail(shown)).toContain('新增後');
      expect(compareRows(shown)[0]?.clinic).toBe('診所沒有這筆');
      expect(shown.candidateId).toBe(edited.candidateId);
    }
    // Adopted before: the clinic has a time to keep.
    const adopted = { ...edited, appointmentId: 'block_opaque_001' };
    expect(shownCandidate(adopted)).toBe(adopted);
  });

  it('says a visit that already started keeps its time, and only asks about ones that may have', () => {
    const now = Date.parse('2030-09-09T01:00:00.000Z');
    const moved = {
      ...named,
      kind: 'update_appointment',
      displayLabel: '診所預約',
      appointmentId: 'apt_opaque_001',
      before: {
        displayLabel: '診所預約',
        startsAt: '2030-09-08T06:00:00.000Z',
        endsAt: '2030-09-08T06:30:00.000Z'
      }
    };
    expect(
      candidateDetail(shownCandidate(moved, { status: 'completed' }))
    ).toBe('已經看完，時間不能再改。');
    expect(candidateDetail(shownCandidate(moved, { status: 'arrived' }))).toBe(
      '已經到診，時間不能再改。'
    );
    // Still open, or not readable: the card stays as it was.
    for (const booking of [{ status: 'confirmed' }, undefined])
      expect(shownCandidate(moved, booking)).toBe(moved);
    expect(needsBooking(moved, now)).toBe(true);
    const later = {
      ...moved.before,
      startsAt: '2030-09-12T06:00:00.000Z'
    };
    for (const other of [
      { ...moved, before: later },
      { ...moved, kind: 'cancel_appointment' },
      { ...moved, status: 'conflict' },
      { ...moved, displayLabel: 'A17 初診 止鼾' }
    ])
      expect(needsBooking(other, now)).toBe(false);
  });

  it('fills a clinic time the list left out, but never from a closed booking', () => {
    const missing = {
      ...named,
      kind: 'update_appointment',
      displayLabel: '診所預約',
      appointmentId: 'apt_opaque_001',
      before: null
    };
    const at = {
      startsAt: '2030-09-08T06:00:00.000Z',
      endsAt: '2030-09-08T06:30:00.000Z'
    };
    for (const kind of ['update_appointment', 'cancel_appointment', 'conflict'])
      expect(needsBooking({ ...missing, kind })).toBe(true);
    expect(needsBooking({ ...missing, appointmentId: null })).toBe(false);
    const clinicTime = (booking: unknown, kind = 'update_appointment') =>
      compareRows(shownCandidate({ ...missing, kind }, booking))[0]?.clinic;
    for (const status of ['confirmed', 'arrived', 'completed'])
      expect(clinicTime({ status, ...at })).toEqual(['9月8日（日）', '14:00']);
    for (const status of ['cancelled', 'no_show'])
      expect(clinicTime({ status, ...at })).toBe('現在讀不到時間');
    expect(clinicTime(undefined)).toBe('現在讀不到時間');
    // 「時間不能再改」 is only about a moved time, not about a deleted event.
    expect(
      shownCandidate(
        { ...missing, kind: 'cancel_appointment' },
        { status: 'completed', ...at }
      )
    ).not.toHaveProperty('visit');
  });

  it('opens Google Calendar on the Taipei day of the event', () => {
    // 16:00 UTC is already the next day in Taipei.
    expect(googleDayUrl('2030-09-04T16:00:00.000Z')).toBe(
      'https://calendar.google.com/calendar/r/day/2030/9/5'
    );
    expect(googleDayUrl(null)).toBe('https://calendar.google.com/calendar/r');
  });

  it('opens Google Calendar on the first day of an all-day event', () => {
    const untimed = { ...base, startsAt: null, endsAt: null };
    expect(
      googleDayUrl(
        eventStart({
          ...untimed,
          allDay: { startDate: '2026-12-27', endDate: '2026-12-30' }
        })
      )
    ).toBe('https://calendar.google.com/calendar/r/day/2026/12/27');
    // 舊的卡片沒有日期：只打開日曆。
    expect(googleDayUrl(eventStart(untimed))).toBe(
      'https://calendar.google.com/calendar/r'
    );
    expect(eventStart(base)).toBe(base.startsAt);
  });

  it('says why a busy block matters to customers, and reads the reason', () => {
    expect(candidateDetail({ ...busy, kind: 'create_block' })).toBe(
      '原因：會議。新增後，客人約不到這一天的這段時間。'
    );
    // Each day of a series is an event of its own.
    expect(candidateDetail({ ...busy, kind: 'update_block' })).toBe(
      '原因：會議。採用後，客人約不到的時間只改這一天；每週重複的話，其他天各有一張卡片。'
    );
    // A leave of three days closes all three, however Google writes it.
    const leave = {
      ...busy,
      startsAt: '2030-09-01T16:00:00.000Z',
      endsAt: '2030-09-04T16:00:00.000Z'
    };
    const adding = '原因：會議。新增後，客人約不到這幾天的這段時間。';
    expect(candidateDetail({ ...leave, kind: 'create_block' })).toBe(adding);
    const untimed = { ...leave, startsAt: null, endsAt: null };
    const allDay = { startDate: '2030-09-02', endDate: '2030-09-05' };
    expect(candidateDetail({ ...untimed, allDay, kind: 'create_block' })).toBe(
      adding
    );
    // One whole day ends at midnight, which is not a second day.
    const oneDay = { ...leave, endsAt: '2030-09-02T16:00:00.000Z' };
    expect(candidateDetail({ ...oneDay, kind: 'create_block' })).toContain(
      '約不到這一天的這段時間'
    );
    const changing =
      '原因：會議。採用後，客人約不到的時間只改這幾天；每週重複的話，其他週各有一張卡片。';
    const edited = { ...leave, before: oneDay, kind: 'update_block' };
    expect(candidateDetail(edited)).toBe(changing);
    // Shortened to one day: the others open again.
    expect(candidateDetail({ ...edited, ...oneDay, before: leave })).toBe(
      changing
    );
    const released = { ...busy, kind: 'release_block' };
    expect(
      candidateDetail({ ...released, appointmentId: 'block_1' })
    ).toContain('客人約得到');
    // Deleted on Google before the clinic ever adopted it: nothing was closed.
    const never = { ...released, appointmentId: null, before };
    expect(candidateDetail(never)).toBe(
      '原因：會議。診所本來就沒有這段忙碌，不會變動。'
    );
    expect(compareRows(shownCandidate(never))[0]?.clinic).toBe('診所沒有這筆');
    // CALENDAR-UNKNOWN-STEPS-2026-12-26：只寫一句原因，怎麼做在下面三列選項。
    const unread = {
      ...base,
      kind: 'invalid_format',
      displayLabel: '格式需修正'
    };
    expect(candidateDetail(unread)).toBe(
      '系統看不懂這個標題。先看 Google 上寫什麼，再選下面一項。'
    );
    expect(
      candidateDetail({
        ...unread,
        validationErrors: ['time_missing', 'code_from_a_newer_server']
      })
    ).toBe(
      '沒有開始或結束時間，有一項內容看不懂。先看 Google 上寫什麼，再選下面一項。'
    );
    // 標題整個看不懂，就不再說看不懂忙碌的原因：同一件事不說兩次。
    expect(
      candidateDetail({
        ...unread,
        validationErrors: ['title_format_invalid', 'busy_reason_unknown']
      })
    ).toBe(candidateDetail(unread));
    expect(
      candidateDetail({ ...unread, validationErrors: ['busy_reason_unknown'] })
    ).toContain('忙碌的原因看不懂。');
    const moved = { ...named, kind: 'update_appointment' };
    expect(candidateDetail({ ...moved, before })).toBe('初診 止鼾');
    // 讀不到診所的時間：先叫人重新讀取，不叫人直接選。
    expect(candidateDetail(moved)).toBe(
      '初診 止鼾。請先按「重新讀取」，讀到時間再決定。'
    );
  });

  it('says where to look or go when the card alone cannot settle it', () => {
    const unmatched = {
      ...base,
      kind: 'unmatched',
      status: 'unmatched',
      displayLabel: '未對應事件'
    };
    expect(candidateDetail(unmatched)).toContain('請打開 Google 日曆');
    // A suggested customer is already the way forward.
    expect(
      candidateDetail({ ...unmatched, suggestedPatientId: 'patient_1' })
    ).toBe('');
    const conflict = { ...named, before, kind: 'update_appointment' };
    expect(candidateDetail({ ...conflict, status: 'conflict' })).toBe(
      '初診 止鼾。以診所的為準，要改時間請到工作臺改期；已到診或已完成的不能改。'
    );
    expect(
      candidateDetail({ ...conflict, kind: 'conflict', status: 'conflict' })
    ).toBe('初診 止鼾');
  });
});

describe('calendar review candidate subject (F-W12-02)', () => {
  it('names the patient of a linked clinic appointment', () => {
    expect(
      candidateSubject({
        displayLabel: '診所預約',
        appointmentPatientName: '合成患者甲'
      })
    ).toEqual({
      who: '「合成患者甲」',
      booking: '「合成患者甲」的預約'
    });
  });

  it('never quotes the generic clinic label as if it were a name', () => {
    const subject = candidateSubject({ displayLabel: '診所預約' });
    expect(subject).toEqual({
      who: '這筆預約',
      booking: '這筆預約'
    });
    expect(Object.values(subject).join()).not.toContain('「診所預約」');
  });

  it('keeps a test calendar title, with the patient code written plainly', () => {
    expect(candidateSubject({ displayLabel: 'A17，初診，止鼾' })).toEqual({
      who: '「測試患者 17，初診，止鼾」',
      booking: '「測試患者 17，初診，止鼾」的預約'
    });
  });
});

describe('calendar review plain labels (F-1201-14)', () => {
  it('writes a test patient code as a plain Chinese label', () => {
    expect(patientLabel('A01')).toBe('測試患者 1');
    expect(patientLabel('A17')).toBe('測試患者 17');
    expect(patientLabel('')).toBe('測試患者');
  });

  it('replaces an English calendar source name and keeps a Chinese one', () => {
    const english = { displayName: 'C1 synthetic Calendar' };
    expect(sourceLabel({ ...english, active: true })).toBe('診所測試日曆');
    expect(sourceLabel({ ...english, active: false, previous: true })).toBe(
      '上一個測試日曆'
    );
    expect(sourceLabel({ ...english, active: false, previous: false })).toBe(
      '備用測試日曆'
    );
    expect(sourceLabel({ displayName: 'CAL-PILOT 假來源', active: true })).toBe(
      'CAL-PILOT 假來源'
    );
  });

  it('numbers sources that would otherwise read the same', () => {
    expect(
      sourceLabels([
        { displayName: 'Primary', active: true, previous: false },
        { displayName: 'Backup A', active: false, previous: false },
        { displayName: 'Backup B', active: false, previous: false }
      ])
    ).toEqual(['診所測試日曆', '備用測試日曆 1', '備用測試日曆 2']);
  });

  it('writes a leading test patient code plainly, in titles only', () => {
    expect(readableLabel('A01，合成預約')).toBe('測試患者 1，合成預約');
    expect(readableLabel('A30 回診 醫美')).toBe('測試患者 30 回診 醫美');
    expect(readableLabel('A17')).toBe('測試患者 17');
    // Not a contract code, or not at the start: unchanged.
    for (const label of ['A31，初診', 'A00，初診', 'A170 初診', '忙碌・A17'])
      expect(readableLabel(label)).toBe(label);
  });
});

describe('calendar review sync metrics', () => {
  const sync = {
    health: 'healthy',
    pendingCandidateCount: 6,
    conflictCount: 1,
    expiresAt: '2030-09-30T00:00:00.000Z'
  };

  it('shows the last and next sync in Taipei time', () => {
    const metrics = Object.fromEntries(
      syncMetrics(
        {
          ...sync,
          lastSuccessfulSyncAt: '2030-09-04T01:00:00.000Z',
          nextScheduledSyncAt: '2030-09-04T01:05:00.000Z'
        },
        '正常'
      )
    );
    expect(metrics['上次同步']).toEqual(['9月4日（三）', '09:00']);
    expect(metrics['下次同步']).toEqual(['9月4日（三）', '09:05']);
    expect(metrics['待確認']).toBe('6');
  });

  it('says when nothing has synced or been scheduled yet', () => {
    const metrics = Object.fromEntries(
      syncMetrics(
        { ...sync, lastSuccessfulSyncAt: null, nextScheduledSyncAt: null },
        '待命'
      )
    );
    expect(metrics['上次同步']).toBe('尚未同步');
    expect(metrics['下次同步']).toBe('尚未排定');
  });
});

// P26: an empty list must not read as "nothing new" when the sync has stopped.
describe('stopped sync and long-waiting candidates', () => {
  const now = Date.parse('2030-09-04T01:00:00.000Z');
  const ago = (minutes: number) =>
    new Date(now - minutes * 60_000).toISOString();
  const synced = (minutes: number, health = 'healthy') =>
    staleSyncNotice({ health, lastSuccessfulSyncAt: ago(minutes) }, now);

  it('stays quiet up to ten minutes, then says how long it has been', () => {
    expect(synced(10)).toBe('');
    expect(synced(11)).toContain('已經 11 分鐘沒有同步');
    expect(synced(3 * 60 + 5)).toContain('已經 3 小時沒有同步');
    expect(synced(50 * 60)).toContain('已經 2 天沒有同步');
  });

  it('says a first sync is not finished, and leaves an ended test alone', () => {
    const none = (health: string) =>
      staleSyncNotice({ health, lastSuccessfulSyncAt: null }, now);
    expect(none('syncing')).toContain('還沒有同步完成');
    expect(none('healthy')).toBe('');
    const waiting = (minutes: number) =>
      staleSyncNotice(
        {
          health: 'syncing',
          lastSuccessfulSyncAt: null,
          nextScheduledSyncAt: ago(minutes)
        },
        now
      );
    expect(waiting(5)).not.toContain('請通知維護者');
    expect(waiting(11)).toContain('請通知維護者');
    expect(synced(5000, 'expired')).toBe('');
  });

  it('never calls an empty list done before a first sync or after a stop', () => {
    const empty = (health: string, lastSuccessfulSyncAt: string | null) =>
      emptyListText({ health, lastSuccessfulSyncAt }, now);
    expect(empty('healthy', ago(5))).toBe('目前沒有要確認的。');
    expect(empty('syncing', null)).toContain('還在等第一次同步');
    expect(empty('healthy', ago(180))).toContain('還沒讀進來');
    for (const text of [empty('syncing', null), empty('healthy', ago(180))])
      expect(text).not.toContain('沒有要確認的');
  });

  it('is all clear only when the sync is healthy and nothing is left out', () => {
    const clear = (over: Record<string, unknown> = {}) =>
      allClear(
        {
          health: 'healthy',
          lastSuccessfulSyncAt: ago(5),
          pendingCandidateCount: 0,
          conflictCount: 0,
          ...over
        },
        now
      );
    expect(clear()).toBe(true);
    // A later sync in progress is routine.
    expect(clear({ health: 'syncing' })).toBe(true);
    expect(clear({ health: 'degraded' })).toBe(false);
    expect(clear({ health: 'expired' })).toBe(false);
    expect(clear({ pendingCandidateCount: 3 })).toBe(false);
    expect(clear({ conflictCount: 1 })).toBe(false);
    expect(clear({ lastSuccessfulSyncAt: ago(180) })).toBe(false);
  });

  it('gives the days the oldest candidate has waited, from one day up', () => {
    const rows = (...minutes: number[]) =>
      minutes.map((value) => ({ createdAt: ago(value) }));
    expect(oldestWait(rows(5, 3 * 1440 + 1, 1440), now)).toBe(
      '，最早的一筆已經放了 3 天'
    );
    expect(oldestWait(rows(1439), now)).toBe('');
    expect(oldestWait([], now)).toBe('');
  });
});

describe('incomplete candidate list', () => {
  const sync = { pendingCandidateCount: 1, conflictCount: 1 };
  const rows = (count: number, status: string) =>
    Array.from({ length: count }, () => ({ status }));

  it('stays quiet when every counted candidate is listed', () => {
    expect(
      incompleteListNotice(sync, [
        ...rows(1, 'pending'),
        ...rows(1, 'conflict'),
        ...rows(3, 'unmatched')
      ])
    ).toBe('');
  });

  it('says how many counted candidates are missing from the list', () => {
    expect(incompleteListNotice(sync, rows(1, 'pending'))).toContain(
      '還有 1 筆沒有列出來'
    );
  });

  it('says the page is full when it reaches the limit', () => {
    expect(incompleteListNotice(sync, rows(100, 'unmatched'))).toContain(
      '最多列出 100 筆'
    );
  });
});

describe('calendar review slot picker data', () => {
  it('groups slots by Taipei day, then morning, afternoon and evening', () => {
    const days = slotDays(
      [
        { startsAt: '2030-09-04T01:00:00.000Z' },
        { startsAt: '2030-09-04T06:30:00.000Z' },
        { startsAt: '2030-09-04T10:00:00.000Z' },
        // 00:30 Taipei on the 5th, although the UTC date is the 4th.
        { startsAt: '2030-09-04T16:30:00.000Z' }
      ],
      { taipeiDay, taipeiClock }
    );
    expect(days.map((day) => day.label)).toEqual([
      '9月4日（三）',
      '9月5日（四）'
    ]);
    expect(
      days[0]?.slots.map((slot) => `${slot.period} ${slot.clock}`)
    ).toEqual(['上午 09:00', '下午 14:30', '晚上 18:00']);
    expect(days[1]?.slots[0]?.period).toBe('上午');
  });
});

describe('calendar-pilot-review.js stays outside the HTML sinks', () => {
  it('builds its DOM with textContent only', () => {
    const source = readFileSync(
      fileURLToPath(new URL('./calendar-pilot-review.js', import.meta.url)),
      'utf8'
    );
    expect(source).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/);
  });
});

describe('calendar-pilot.css follows the shared design tokens', () => {
  const read = (path: string) =>
    readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

  it('has no hard-coded colour, weight, radius, shadow, off-scale breakpoint, font size or spacing', () => {
    const styles = read('../public/styles.css');
    const workbench = read('../public/workbench.css');
    const pilot = read('../public/calendar-pilot.css');
    // The pilot sheet always loads after styles.css and workbench.css.
    const scope = new Set([
      ...definedTokens(styles),
      ...definedTokens(workbench),
      ...definedTokens(pilot)
    ]);
    const { violations, debt } = planTokenReview(
      new Map([['calendar-pilot.css', { source: pilot, scope, full: true }]])
    );
    expect(violations).toEqual([]);
    expect(Object.values(debt).flat()).toEqual([]);
  });

  it('never relies on bare vh, and the pinned status line clears the notch', () => {
    const pilot = read('../public/calendar-pilot.css');
    expect(pilot).toMatch(
      /\.cp-status-line\[data-tone\] \{[^}]*env\(safe-area-inset-top/
    );
    const lines = pilot.split('\n');
    lines.forEach((line, index) => {
      if (/\d+vh\b/.test(line))
        expect(lines[index + 1], `line ${index + 1}: ${line}`).toMatch(
          /\d+[ds]vh\b/
        );
    });
  });
});

describe('outcomeMessage (F-W12-35-b)', () => {
  const reasons = [
    'wrong_minute',
    'slot_closed',
    'slot_occupied',
    'appointment_changed'
  ];
  const messageFor = (refusalReason?: string, status = 'conflict') =>
    outcomeMessage({ candidate: { status }, refusalReason });

  it('gives each refusal reason its own plain-Chinese sentence', () => {
    const texts = reasons.map((reason) => messageFor(reason));
    expect(new Set(texts).size).toBe(4);
    for (const text of texts) {
      expect(text).toMatch(/^沒有採用：/);
      expect(text).not.toMatch(
        /wrong_minute|slot_closed|slot_occupied|appointment_changed/
      );
    }
    expect(messageFor('slot_closed')).toContain('沒有開放預約');
    expect(messageFor('slot_closed')).toContain('休診');
    expect(messageFor('wrong_minute')).toContain('已改列為「兩邊都改過」');
  });

  it('keeps the old sentences when the server sends no reason', () => {
    expect(messageFor(undefined)).toContain('已改列為「兩邊都改過」');
    // 已到診或已完成的預約也走這一句，原因要一起講。
    expect(messageFor(undefined)).toContain('已到診或已完成');
    expect(messageFor(undefined, 'superseded')).toContain('已失效');
    expect(messageFor(undefined, 'accepted')).toBeUndefined();
  });
});

describe('delivery failure line', () => {
  const deliveryFailureLines = (item: Record<string, unknown>) =>
    failureLines(item, displayTime);
  const base = {
    action: 'update',
    lastAttemptAt: '2030-09-01T02:05:00.000Z',
    startsAt: '2030-09-04T01:00:00.000Z',
    patientName: '林小安'
  };
  it('says who, when, what and the last try in one sentence', () => {
    expect(deliveryFailureLines(base)).toEqual([
      '林小安・9月4日（三）09:00',
      '要更新，最後一次試是 9月1日（日）10:05'
    ]);
  });
  it('says plainly what is missing', () => {
    const [who, what] = deliveryFailureLines({
      ...base,
      action: 'remove',
      patientName: undefined,
      startsAt: undefined
    });
    expect(who).toBe('已刪除或封存的客人・時間已經查不到');
    expect(what).toContain('要移除');
  });
  it('names the three actions', () => {
    expect(deliveryFailureLines({ ...base, action: 'create' })[1]).toContain(
      '要新增'
    );
  });
});

describe('takeoverBlock', () => {
  const none = { blocks: [] as unknown[] };
  it('lets a half-hour event on a clinic slot through', () => {
    expect(takeoverBlock(base, none)).toBeUndefined();
    // 讀不到已約的時段時不能當成沒有人約。
    expect(takeoverBlock(base, undefined)?.next).toContain('重新整理');
  });
  it('says a time that has passed cannot be added, and names the button on the card', () => {
    const at = Date.parse(base.startsAt);
    expect(takeoverBlock(base, none, at - 1)).toBeUndefined();
    const past = takeoverBlock(base, none, at);
    expect(past?.reason).toBe('這個時間已經過了。');
    expect(past?.next).toContain('「標記已處理」');
    const read = { ...base, titlePrefill: { bookingKind: 'initial' } };
    expect(takeoverBlock(read, none, at)?.next).toContain('「不新增預約」');
  });
  it('says why an event without a time, of another length or off the grid cannot be taken', () => {
    const allDay = takeoverBlock(
      { ...base, startsAt: null, endsAt: null },
      none
    );
    expect(allDay?.reason).toContain('整天的，或會重複');
    expect(allDay?.next).toContain('建立預約');
    expect(
      takeoverBlock({ ...base, endsAt: '2030-09-09T03:00:00.000Z' }, none)
        ?.reason
    ).toContain('不是 30 分鐘');
    expect(
      takeoverBlock(
        {
          ...base,
          startsAt: '2030-09-09T02:10:00.000Z',
          endsAt: '2030-09-09T02:40:00.000Z'
        },
        none
      )?.reason
    ).toContain('沒有對到');
  });
  it('lets a follow-up through beside a first visit: the two lines overlap on the clock', () => {
    const followUp = {
      ...base,
      startsAt: '2030-09-09T02:15:00.000Z',
      endsAt: '2030-09-09T02:45:00.000Z'
    };
    const around = {
      blocks: [
        {
          kind: 'appointment',
          bookingKind: 'initial',
          startsAt: '2030-09-09T02:00:00.000Z',
          endsAt: '2030-09-09T02:30:00.000Z'
        },
        {
          kind: 'appointment',
          bookingKind: 'initial',
          startsAt: '2030-09-09T02:30:00.000Z',
          endsAt: '2030-09-09T03:00:00.000Z'
        }
      ]
    };
    expect(takeoverBlock(followUp, around)).toBeUndefined();
    expect(
      takeoverBlock(followUp, {
        blocks: [{ ...around.blocks[0], kind: 'busy' }]
      })?.reason
    ).toBe('這段時間已經設成不開放。');
  });
  it('says so when the title and the time disagree on the kind of visit', () => {
    const titlePrefill = { bookingKind: 'follow_up', name: '合成患者甲' };
    const block = takeoverBlock({ ...base, titlePrefill }, none);
    expect(block?.reason).toContain('標題寫回診');
    expect(block?.next).toContain('Google 日曆');
    expect(
      takeoverBlock(
        { ...base, titlePrefill: { ...titlePrefill, bookingKind: 'initial' } },
        none
      )
    ).toBeUndefined();
  });
  it('tells a booked time from a closed one, and each has its own next step', () => {
    const block = (kind: string) => ({
      blocks: [
        {
          kind,
          startsAt: '2030-09-09T02:00:00.000Z',
          endsAt: '2030-09-09T02:30:00.000Z'
        }
      ]
    });
    const booked = takeoverBlock(base, block('appointment'));
    const closed = takeoverBlock(base, block('busy'));
    expect(booked?.reason).toBe('這個時段已經有人約了。');
    expect(closed?.reason).toBe('這段時間已經設成不開放。');
    expect(closed?.next).toContain('解除');
    // A block that only touches the edge does not use the time.
    expect(
      takeoverBlock(base, {
        blocks: [
          {
            kind: 'appointment',
            startsAt: '2030-09-09T02:30:00.000Z',
            endsAt: '2030-09-09T03:00:00.000Z'
          }
        ]
      })
    ).toBeUndefined();
  });
});

const takeoverNoticeLines = (item: Record<string, unknown>) =>
  noticeLines(item, displayTime);

describe('takeoverNoticeLines', () => {
  it('says the booking is right and the calendar needs a look, in one sentence', () => {
    const [who, what] = takeoverNoticeLines({
      appointmentId: 'apt_opaque',
      patientName: '合成患者甲',
      startsAt: '2030-09-04T01:00:00.000Z',
      reason: 'changed_since_approval',
      recordedAt: '2030-09-04T02:00:00.000Z'
    });
    expect(who).toBe('合成患者甲・9月4日（三）09:00');
    expect(what).toMatch(/^預約是對的。.*Google 日曆/u);
  });
  it('covers every reason the server can give, none in raw code', () => {
    for (const reason of [
      'recurring_or_all_day',
      'event_gone',
      'changed_since_approval',
      'forbidden',
      'not_ours',
      'delete_blocked',
      'never_taken_over'
    ])
      expect(
        takeoverNoticeLines({ reason, startsAt: undefined })[1]
      ).not.toMatch(/[a-z_]{6,}|需要看一下/u);
  });
  it('asks to delete by hand when the delete did not go through', () => {
    // 封存也會走到這裡，那時預約還在：不能只說預約刪除了。
    expect(takeoverNoticeLines({ reason: 'delete_blocked' })[1]).toBe(
      '預約已經刪除或封存，但日曆上那一格沒有刪成，請到 Google 日曆自己刪掉。'
    );
  });
});

describe('order of the review list', () => {
  const at = (id: string, startsAt: string | null, clinic?: string) => ({
    ...base,
    candidateId: id,
    startsAt,
    before: clinic
      ? { displayLabel: base.displayLabel, startsAt: clinic, endsAt: clinic }
      : null
  });

  it('puts the nearest date first and what has no readable time last, in the order it came', () => {
    const order = byDate([
      at('none-1', null),
      at('late', '2030-09-20T02:00:00.000Z'),
      at('unreadable', 'not a time'),
      at('deleted', null, '2030-09-10T02:00:00.000Z'),
      at('early', '2030-09-04T02:00:00.000Z'),
      // Moved away from the 3rd: the clinic still expects the customer then.
      at('moved', '2030-09-30T02:00:00.000Z', '2030-09-03T02:00:00.000Z')
    ]).map((item: { candidateId: string }) => item.candidateId);
    expect(order).toEqual([
      'moved',
      'early',
      'deleted',
      'late',
      'none-1',
      'unreadable'
    ]);
  });

  it('puts an all-day event before the timed ones of its first Taipei day', () => {
    const allDay = (id: string, startDate: string, endDate?: string) => ({
      ...at(id, null),
      allDay: { startDate, ...(endDate && { endDate }) }
    });
    const order = byDate([
      at('old-card', null),
      // 台北 9月5日 08:00 與 23:30。
      at('morning', '2030-09-05T00:00:00.000Z'),
      at('night', '2030-09-05T15:30:00.000Z'),
      // 台北 9月5日 00:30，UTC 還在 9月4日。
      at('after-midnight', '2030-09-04T16:30:00.000Z'),
      at('evening-before', '2030-09-04T15:30:00.000Z'),
      allDay('one-day', '2030-09-05'),
      allDay('many-days', '2030-09-04', '2030-09-20'),
      at('day-before', '2030-09-03T02:00:00.000Z'),
      // 診所約在 9月3日，Google 改成 9月5日整天：看較早的那一邊。
      {
        ...allDay('moved', '2030-09-05'),
        before: {
          displayLabel: base.displayLabel,
          startsAt: '2030-09-03T01:00:00.000Z',
          endsAt: '2030-09-03T01:30:00.000Z'
        }
      }
    ]).map((item: { candidateId: string }) => item.candidateId);
    expect(order).toEqual([
      'moved',
      'day-before',
      'many-days',
      'evening-before',
      'one-day',
      'after-midnight',
      'morning',
      'night',
      'old-card'
    ]);
  });
});

describe('card text matches what the card shows', () => {
  it('never points at a time when the card may say the time cannot be read', () => {
    const lost = {
      ...base,
      kind: 'unmatched',
      status: 'conflict',
      displayLabel: '未對應事件',
      startsAt: null,
      endsAt: null
    };
    expect(candidateDetail(lost)).toBe(
      '請打開 Google 日曆，看這一筆寫的是誰，再到工作臺幫客人約。'
    );
  });
});
