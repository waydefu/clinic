import { describe, expect, it } from 'vitest';

import { phraseBreaks } from '../public/modules/ui-format.js';
import { initialState } from '../public/modules/state-schema.js';
import { assertRenderable } from '../public/modules/trusted-html.js';
import {
  hydrateWeek,
  moveNow,
  renderWeek,
  weekModel,
  weekSignature
} from '../public/modules/week-page.js';
import {
  addDays,
  currentWeekStart,
  weekRangeText
} from '../public/modules/week-view.js';

// 一律用固定日期：2029-12-31 是週一，那一週跨年（12/31 到 1/6）。
const WEEK = '2029-12-31';
const at = (hhmm: string, date = '2030-01-02') =>
  Date.parse(`${date}T${hhmm}:00+08:00`);
const stateWith = (...rows: Array<[string, string, string, string?]>) => {
  const state: any = initialState();
  rows.forEach(([id, startsAt, kind, status], index) => {
    state.patients.push({ id: `patient_${index}`, name: `客人${index}` });
    state.appointments.push({
      id,
      patientId: `patient_${index}`,
      startsAt: new Date(at(startsAt)).toISOString(),
      bookingKind: kind,
      status: status ?? 'confirmed',
      itemLabel: ''
    });
  });
  return state;
};
const wordsOf = (html: string) => html.replace(/<[^>]+>/g, '');
const grid = (state: any, now = at('11:00'), today = '2030-01-02') =>
  renderWeek(state, WEEK, { today, now, compact: false });
const list = (state: any, now = at('11:00'), today = '2030-01-02') =>
  renderWeek(state, WEEK, { today, now, compact: true });

describe('本週頁的日期', () => {
  it('標題的日期範圍：今年不寫年，不在今年或跨年的那一端寫年', () => {
    expect(weekRangeText('2026-12-14', '2026-12-17')).toBe(
      '12月14日到12月20日'
    );
    expect(weekRangeText('2029-12-31', '2029-12-31')).toBe(
      '12月31日到2030年1月6日'
    );
    expect(weekRangeText('2030-01-07', '2029-12-31')).toBe(
      '2030年1月7日到1月13日'
    );
  });

  it('星期日預設看下一週；當天有加開才留在這一週；12 月 31 日與 1 月 1 日照常', () => {
    const state: any = initialState();
    expect(currentWeekStart(state, '2030-01-06')).toBe('2030-01-07');
    state.schedule.dateExceptions = [
      { date: '2030-01-06', kind: 'extra_open', intervals: [] }
    ];
    expect(currentWeekStart(state, '2030-01-06')).toBe(WEEK);
    expect(currentWeekStart(state, '2029-12-31')).toBe(WEEK);
    expect(currentWeekStart(state, '2030-01-01')).toBe(WEEK);
    expect(addDays('2029-12-31', 7)).toBe('2030-01-07');
  });

  it('跨午夜：今天那天與重畫的依據都跟著日期換', () => {
    const state: any = initialState();
    const before = weekModel(state, WEEK, '2030-01-02', at('23:59'));
    const after = weekModel(
      state,
      WEEK,
      '2030-01-03',
      at('23:59', '2030-01-03')
    );
    const todayOf = (model: any) =>
      model.days.filter((day: any) => day.today).map((day: any) => day.date);
    expect(todayOf(before)).toEqual(['2030-01-02']);
    expect(todayOf(after)).toEqual(['2030-01-03']);
    expect(weekSignature(state, WEEK, '2030-01-02', at('23:59'))).not.toBe(
      weekSignature(state, WEEK, '2030-01-03', at('00:00', '2030-01-03'))
    );
  });
});

describe('本週頁畫什麼', () => {
  it('休診日寫成一句話；某一天休診的另外寫日期；全週休診有說明', () => {
    const state: any = initialState();
    state.schedule.dateExceptions = [
      { date: '2030-01-03', kind: 'closed', intervals: [] }
    ];
    const model = weekModel(state, WEEK, '2030-01-02', at('11:00'));
    expect(model.closedText).toBe('週一、二、日休診。1月3日休診。');
    expect(model.shownDays.map((day: any) => day.date)).toEqual([
      '2030-01-02',
      '2030-01-04',
      '2030-01-05'
    ]);
    state.schedule.weeklyAvailability = [];
    expect(grid(state)).toContain('這一週都休診，沒有門診。');
    expect(list(state)).toContain('這一週都休診，沒有門診。');
  });

  // #864 web-booking-modules-9
  it('臨時休診或不開診的那天已經有預約：照樣列出來，日期旁寫休診', () => {
    const state = stateWith(
      ['a', '14:00', 'initial'],
      ['b', '16:15', 'follow_up']
    );
    state.schedule.dateExceptions = [
      { date: '2030-01-02', kind: 'closed', intervals: [] }
    ];
    const model = weekModel(state, WEEK, '2030-01-02', at('11:00'));
    expect(model.shownDays[0]).toMatchObject({
      date: '2030-01-02',
      open: false
    });
    expect(model.closedText).toBe('週一、二、日休診。');
    for (const html of [grid(state), list(state)]) {
      expect(html).toContain('客人0');
      expect(html).toContain('客人1');
      expect(html).toContain('>休診<');
    }
    expect(list(state)).toContain('<p class="wk-meta">2 位</p>');
    // 整週都休診、只剩這一天有預約，也不能說成整週沒有門診就不列。
    state.schedule.weeklyAvailability = [];
    expect(grid(state)).toContain('客人0');
    expect(grid(state).replace(/<[^>]+>/g, '')).not.toContain('這一週都休診');
  });

  // #864 web-booking-modules-10
  it('原因是「其他」的不開放：手機清單只寫一次「不開放」', () => {
    const state: any = initialState();
    state.schedule.closures = [
      {
        date: '2030-01-04',
        startLocalTime: '18:30',
        endLocalTime: '20:00',
        reason: 'other'
      }
    ];
    expect(wordsOf(list(state))).toContain('18:30–20:00 不開放');
    expect(list(state).replace(/<[^>]+>/g, '')).not.toContain('不開放不開放');
  });

  it('桌機的說明只列這一週畫面上有的；小塊斜線寫「不開放」', () => {
    const state = stateWith(['a', '14:00', 'initial']);
    const quiet = grid(state);
    const keyOf = (html: string) =>
      html.split('<ul class="wk-key"')[1]!.split('</ul>')[0]!;
    expect(keyOf(quiet)).toContain('已約');
    expect(keyOf(quiet)).toContain('<span class="wk-off"></span>不開放');
    expect(keyOf(quiet)).not.toMatch(/is-late|is-ended/);
    expect(quiet).toMatch(/wk-fixed"[^>]*><span>不開放<\/span>/);
    expect(keyOf(grid(state, at('15:00')))).toMatch(/class="is-late">.*未到/);
    const done = stateWith(['a', '14:00', 'initial', 'completed']);
    expect(keyOf(grid(done))).toMatch(/class="is-ended">.*已完成/);
  });

  it('跳過休診日的兩天之間留一條寫「休診」；連著的兩天沒有', () => {
    const state: any = initialState();
    expect(grid(state)).not.toContain('wk-rest');
    state.schedule.dateExceptions = [
      { date: '2030-01-03', kind: 'closed', intervals: [] }
    ];
    expect(grid(state).match(/class="wk-rest"/g)).toHaveLength(1);
    expect(grid(state)).toContain(
      'is-after-rest" aria-labelledby="wk-head-2030-01-04"'
    );
  });

  it('斜線：營業時段以外寫休診、某天某段寫原因、固定不開放的時間每欄一格', () => {
    const state: any = initialState();
    state.schedule.closures = [
      {
        date: '2030-01-04',
        startLocalTime: '18:30',
        endLocalTime: '20:00',
        reason: 'meeting'
      }
    ];
    const html = grid(state);
    // 軸從 10:00（週六開診）起：週五 10:00–12:00 休診，18:30–20:00 會議。
    expect(html).toContain('data-at="0" data-len="120"><span>休診</span>');
    expect(html).toContain('data-at="510" data-len="90"><span>會議</span>');
    // 預設固定不開放：初診 13:00、回診 13:15。
    expect(html).toContain('wk-off wk-fixed" aria-hidden="true" data-at="180"');
    expect(html).toContain('wk-off wk-fixed" aria-hidden="true" data-at="195"');
    // 手機清單把某一段不開放寫在「還能約」那一行。
    expect(wordsOf(list(state))).toContain('18:30–20:00 會議不開放');
  });

  it('初診在左欄、回診在右欄；同時間重疊才分欄；長姓名完整放在說明文字', () => {
    const state = stateWith(
      ['appointment_a', '13:30', 'initial'],
      ['appointment_b', '13:30', 'initial'],
      ['appointment_c', '13:45', 'follow_up']
    );
    state.patients[2].name = '歐陽慕容雪梅玉蘭花';
    const html = grid(state);
    expect(html.match(/data-lanes="2"/g)).toHaveLength(2);
    expect(html).toMatch(/data-week-event="appointment_c"[^>]*data-lanes="1"/);
    const [initialLane, followLane] = html
      .split('aria-label="初診"')[1]
      .split('aria-label="回診"');
    expect(initialLane).toContain('appointment_a');
    expect(followLane).toContain('appointment_c');
    expect(html).toContain('title="歐陽慕容雪梅玉蘭花，13:45，回診');
  });

  it('過了預約時間 30 分鐘還沒到才算紅；已結束的灰；已取消的不畫', () => {
    const state = stateWith(
      ['appointment_a', '12:00', 'initial'],
      ['appointment_b', '12:30', 'initial', 'completed'],
      ['appointment_c', '13:00', 'initial', 'cancelled']
    );
    const toneAt = (now: number) =>
      weekModel(state, WEEK, '2030-01-02', now).days[2].events.map(
        (event: any) => event.tone
      );
    expect(toneAt(at('12:30'))).toEqual(['live', 'ended']);
    expect(toneAt(at('12:31'))).toEqual(['late', 'ended']);
    expect(grid(state, at('12:31'))).toContain('未到');
    expect(grid(state)).not.toContain('appointment_c');
  });

  it('今天那一欄有現在線；超出時間軸就沒有，不依賴跑測試的時間', () => {
    const state: any = initialState();
    expect(grid(state, at('14:05'))).toContain('data-now');
    expect(grid(state, at('14:05'))).toContain('data-at="245"');
    expect(grid(state, at('21:00'))).not.toContain('data-now');
    // 不是今天那一週：沒有線。
    expect(
      renderWeek(state, WEEK, {
        today: '2030-02-01',
        now: at('14:05'),
        compact: false
      })
    ).not.toContain('data-now');
  });

  it('按下的那一筆：桌機卡片放在時間軸下方，手機換掉那一列；都有收起按鈕', () => {
    const state = stateWith(['appointment_a', '13:30', 'initial']);
    state.patients[0].phone = '0900000000';
    const options = { today: '2030-01-02', now: at('11:00') };
    const wide = renderWeek(state, WEEK, {
      ...options,
      compact: false,
      openId: 'appointment_a'
    });
    const narrow = renderWeek(state, WEEK, {
      ...options,
      compact: true,
      openId: 'appointment_a'
    });
    for (const html of [wide, narrow]) {
      expect(html.match(/data-appointment-card="appointment_a"/g)).toHaveLength(
        1
      );
      expect(html).toContain('data-appointment-open="appointment_a"');
      expect(html).toContain('收起 客人0 的預約');
      // 打開多半是要打電話：標題列就看得到號碼。
      expect(html).toContain('<span class="nowrap">0900000000</span>');
    }
    expect(wide).toContain('class="wk-sheet"');
    expect(wide).toContain('aria-expanded="true"');
    expect(narrow).toContain('wk-open-item');
    expect(narrow).not.toContain('class="wk-row ');
  });

  it('展開的那一筆有諮詢師那一格（線上才有）；沒有就不留空格', () => {
    const state = stateWith(['appointment_a', '13:30', 'initial']);
    const options = {
      today: '2030-01-02',
      now: at('11:00'),
      openId: 'appointment_a'
    };
    for (const compact of [true, false]) {
      expect(
        renderWeek(state, WEEK, {
          ...options,
          compact,
          cell: (id: string) => `<b>${id} 的諮詢師</b>`
        })
      ).toContain(
        '<span class="appt-consultant"><b>appointment_a 的諮詢師</b></span>'
      );
      expect(renderWeek(state, WEEK, { ...options, compact })).not.toContain(
        'appt-consultant'
      );
    }
  });

  it('整週沒有預約也沒有空格：兩種版面都說目前不能約，不寫成像約滿的「0 格」', () => {
    const none = '這一週還沒開放，沒有可約的時段。';
    const state: any = initialState();
    state.slots = [];
    for (const compact of [true, false])
      expect(
        renderWeek(state, WEEK, {
          today: '2029-12-30',
          now: at('11:00', '2029-12-30'),
          compact
        })
      ).toContain(none);
    const listed = list(state, at('11:00', '2029-12-30'), '2029-12-30');
    expect(listed.replace(/<[^>]+>/g, '')).not.toContain('還能約');
    expect(listed.replace(/<[^>]+>/g, '')).not.toContain('0 位');
    // 時間軸的營業時間也畫斜線，不留白得像整天都能約。
    expect(
      renderWeek(state, WEEK, {
        today: '2029-12-30',
        now: at('11:00', '2029-12-30'),
        compact: false
      })
    ).toContain('<span>沒有時段</span>');
    // 時段還在讀：還不知道有沒有空，不先下結論。
    expect(
      renderWeek(state, WEEK, {
        today: '2029-12-30',
        now: at('11:00', '2029-12-30'),
        compact: true,
        notes: { slots: 'loading' }
      })
    ).not.toContain(none);
    // 有人約就不是「還沒開放」。
    const booked = stateWith(['appointment_a', '13:30', 'initial']);
    booked.slots = [];
    expect(
      renderWeek(booked, WEEK, {
        today: '2029-12-30',
        now: at('11:00', '2029-12-30'),
        compact: true
      })
    ).not.toContain(none);
  });

  it('可約格數：只算今天起還沒訂走的；時段還沒讀好時不寫、讀不到時給重試', () => {
    const state: any = initialState();
    const slot = (id: string, time: string, kind: string, taken?: string) => ({
      id,
      kind,
      startsAt: new Date(at(time)).toISOString(),
      reservationId: taken
    });
    state.slots = [
      slot('slot_past', '10:00', 'initial'),
      slot('slot_free', '14:00', 'initial'),
      slot('slot_taken', '14:30', 'initial', 'appointment_x'),
      slot('slot_return', '14:15', 'follow_up')
    ];
    const options = { today: '2030-01-02', now: at('11:00'), compact: true };
    // 沒有預約的那天縮成一行。
    expect(renderWeek(state, WEEK, options)).toContain(
      phraseBreaks('沒有預約，可約初診&nbsp;1、回診&nbsp;1')
    );
    const busy = stateWith(['appointment_a', '13:30', 'initial']);
    busy.slots = state.slots;
    expect(renderWeek(busy, WEEK, options)).toContain(
      phraseBreaks('可約初診&nbsp;1、回診&nbsp;1')
    );
    // 手機沒有時間表：展開寫哪些時間可約、哪些不開放；過了的、約走的不列。
    const list = renderWeek(busy, WEEK, options).replace(/<[^>]+>/g, '');
    expect(list).toContain('可約初診：14:00可約回診：14:15');
    expect(list).toContain('初診不開放：13:00');
    expect(list).toContain('回診不開放：13:15');
    const failed = renderWeek(state, WEEK, {
      ...options,
      notes: { slots: 'failed' }
    });
    expect(failed).toContain('data-week-retry');
    expect(failed.replace(/<[^>]+>/g, '')).not.toContain('可約初診');
    const loading = renderWeek(state, WEEK, {
      ...options,
      notes: { slots: 'loading', early: true, truncated: true }
    });
    expect(loading).toContain('正在讀取');
    expect(loading).toContain('一週前的預約只列還沒處理完的');
    const gap = '過了時間還沒處理的太多，沒有列完';
    const cut = renderWeek(state, WEEK, {
      ...options,
      notes: { early: true, gap }
    });
    expect(cut.replace(/<[^>]+>/g, '')).toContain(`不是全部。${gap}。`);
    expect(loading).toContain('預約太多');
  });

  it('輸出能過 assertRenderable，且標記裡沒有 style 屬性；姓名被當成文字', () => {
    const state = stateWith(['appointment_a', '13:30', 'initial']);
    state.patients[0].name = '陳 <img src=x onerror=alert(1)>';
    for (const html of [grid(state), list(state)]) {
      expect(() => assertRenderable(html)).not.toThrow();
      expect(html).not.toContain(' style=');
      expect(html).not.toContain('<img');
    }
  });

  it('電腦版標出今天；已經過了的時間淡一層：過去的日子整天，今天到現在為止', () => {
    const state = stateWith(['a1', '10:00', 'initial']);
    const past = (now: number) =>
      weekModel(state, WEEK, '2030-01-02', now).shownDays.map(
        (day: any) => [day.date, day.past] as const
      );
    const { from, to } = weekModel(state, WEEK, '2030-01-02', at('14:30'));
    const byDate = Object.fromEntries(past(at('14:30')));
    expect(byDate['2030-01-02']).toBe(14.5 * 60 - from);
    expect(byDate['2030-01-03']).toBe(0);
    // 開門前還沒有過去的；關門後整天都過了。
    expect(Object.fromEntries(past(at('06:00')))['2030-01-02']).toBe(0);
    expect(Object.fromEntries(past(at('23:00')))['2030-01-02']).toBe(to - from);

    const html = grid(state, at('14:30'));
    expect(html).toContain('<small class="wk-extra">今天</small>');
    expect(html).toContain('1月2日（三），今天');
    expect(html.match(/class="wk-past" aria-hidden/g)).toHaveLength(1);
    expect(html).toContain('已經過了</li>');
    expect(grid(state, at('06:00'))).not.toContain('wk-past');
  });

  it('開門前就開著這一頁：過了開門時間要重畫，淡化與圖例才會出現', () => {
    const state: any = initialState();
    const { from } = weekModel(state, WEEK, '2030-01-02', at('14:30'));
    const minute = (after: number) => at('00:00') + (from + after) * 60_000;
    const signature = (after: number) =>
      weekSignature(state, WEEK, '2030-01-02', minute(after));
    // 開門那一分鐘已經有現在線，但還沒有過去的時間，所以沒有淡化區塊可以移。
    expect(grid(state, minute(0))).not.toContain('wk-past');
    expect(grid(state, minute(1))).toContain('已經過了</li>');
    expect(signature(1)).not.toBe(signature(0));
    // 之後只移線，不必每分鐘重畫。
    expect(signature(90)).toBe(signature(1));
  });

  it('前面幾天已經過了，今天（週四）開門前開著的頁面一樣要重畫', () => {
    const state: any = initialState();
    const today = '2030-01-03';
    const noon = Date.parse(`${today}T12:00:00+08:00`);
    const { from, shownDays } = weekModel(state, WEEK, today, noon);
    // 先確認這一頁真的有已經過完的一天：舊寫法就是被它騙過去。
    expect(shownDays.some((day: any) => !day.today && day.past > 0)).toBe(true);
    const minute = (after: number) =>
      Date.parse(`${today}T00:00:00+08:00`) + (from + after) * 60_000;
    const signature = (after: number) =>
      weekSignature(state, WEEK, today, minute(after));
    expect(signature(1)).not.toBe(signature(0));
    expect(signature(90)).toBe(signature(1));
  });

  it('位置寫成自訂屬性（CSP 不允許 style 屬性），現在線每分鐘移動', () => {
    const set: Record<string, string> = {};
    const element = (dataset: Record<string, string>) => ({
      dataset,
      style: { setProperty: (key: string, value: string) => (set[key] = value) }
    });
    const root: any = {
      querySelectorAll: (selector: string) =>
        selector.includes('data-at')
          ? [element({ at: '60', len: '30', lanes: '2' })]
          : []
    };
    hydrateWeek(root);
    expect(set).toEqual({
      '--wk-at': '60',
      '--wk-len': '30',
      '--wk-lanes': '2'
    });

    const line = element({ at: '0' });
    const past = element({ at: '0' });
    const body = { dataset: { origin: '720', span: '480' } };
    // 沒畫出來的就是 null，和真的頁面一樣；不替沒有的東西補一個。
    const drawn: Record<string, unknown> = {
      '[data-now]': line,
      '[data-origin]': body,
      '.is-today > .wk-past': past
    };
    const view: any = {
      querySelector: (selector: string) => drawn[selector] ?? null
    };
    expect(moveNow(view, at('14:30'))).toBe(true);
    expect(set['--wk-at']).toBe('150');
    // 淡掉的那一塊跟著現在線走。
    expect(set['--wk-len']).toBe('150');
    expect(moveNow(view, at('21:00'))).toBe(false);
  });
});
