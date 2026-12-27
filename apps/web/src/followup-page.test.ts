import { readFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PERMISSIONS } from '../public/modules/constants.js';
import { initialState } from '../public/modules/state-schema.js';

const TODAY = '2026-12-18';
const ROSTER = [
  {
    consultantId: 'consultant_alpha',
    displayName: '合成諮詢師甲',
    active: true
  },
  {
    consultantId: 'consultant_beta',
    displayName: '合成諮詢師乙',
    active: false
  }
];
const stateFor = (permissions: string[], online = true): any => ({
  ...initialState(),
  online,
  consultants: ROSTER,
  session: { permissions, account: { id: 'account_alpha' } }
});
const FRONT = [PERMISSIONS.MANAGE_FOLLOW_UP];
const row = (extra: Record<string, unknown> = {}) => ({
  target: { kind: 'appointment', id: 'appointment_alpha' },
  reason: 'cancelled',
  revision: 1,
  previousStartsAt: '2026-12-18T06:00:00.000Z',
  patient: { name: '合成客人甲', phone: '0912-000-111' },
  ...extra
});
const summaryBox = () => ({
  'follow-up-summary': { dataset: {} },
  'follow-up-workflow': {},
  'follow-up-pending': {},
  'follow-up-pending-list': { querySelector: () => null }
});
const load = async () => {
  vi.resetModules();
  return import('../public/modules/followup-page.js');
};

beforeEach(() => {
  vi.useFakeTimers({
    now: Date.parse('2026-12-18T04:00:00.000Z'),
    toFake: ['Date']
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('who sees the list', () => {
  it('needs the server mode and the follow-up permission; the consultant role has neither', async () => {
    const { mayContact } = await load();
    expect(mayContact(stateFor(FRONT))).toBe(true);
    expect(mayContact(stateFor(FRONT, false))).toBe(false);
    expect(mayContact(stateFor([]))).toBe(false);
    expect(mayContact(stateFor([PERMISSIONS.CREATE_BOOKING]))).toBe(false);
  });

  it('does not even ask the server without permission, and hides the block when the server refuses', async () => {
    const { refreshContacts } = await load();
    const request = vi.fn();
    const ctx: any = {
      state: stateFor([]),
      request,
      renderNav: vi.fn(),
      editingFollowUps: new Set(),
      elements: {
        'contact-section': { hidden: false },
        'contact-list': { dataset: {}, contains: () => false },
        'contact-later': { hidden: true, contains: () => false },
        ...summaryBox()
      }
    };
    await refreshContacts(ctx, { force: true });
    expect(request).not.toHaveBeenCalled();

    vi.stubGlobal('document', { activeElement: null });
    ctx.state = stateFor(FRONT);
    request.mockRejectedValue(
      Object.assign(new Error('no'), { code: 'AUTHORIZATION_DENIED' })
    );
    await refreshContacts(ctx, { force: true });
    expect(request).toHaveBeenCalledTimes(1);
    expect(ctx.elements['contact-section'].hidden).toBe(true);
  });
});

// #864 r1-web-9
describe('存好之後重讀清單', () => {
  it('還在路上的那一次可能是存之前的：等它回來再讀一次，兩個人要求也只多讀一次', async () => {
    const { refreshContacts, badge } = await load();
    vi.stubGlobal('document', { activeElement: null });
    const answers: ((rows: unknown[]) => void)[] = [];
    const ctx: any = {
      state: { ...stateFor(FRONT), appointments: [], followUps: [] },
      request: vi.fn(
        () =>
          new Promise((resolve) => {
            answers.push((contacts) => resolve({ contacts, truncated: false }));
          })
      ),
      renderNav: vi.fn(),
      editingFollowUps: new Set(),
      elements: {
        'contact-section': { hidden: false },
        'contact-list': { dataset: {}, contains: () => false },
        'contact-later': { hidden: true, contains: () => false },
        ...summaryBox()
      }
    };
    void refreshContacts(ctx);
    const saved = Promise.all([
      refreshContacts(ctx, { force: true }),
      refreshContacts(ctx, { force: true })
    ]);
    expect(ctx.request).toHaveBeenCalledTimes(1);
    answers[0]!([row()]);
    await vi.waitFor(() => expect(ctx.request).toHaveBeenCalledTimes(2));
    answers[1]!([]);
    await saved;
    expect(ctx.request).toHaveBeenCalledTimes(2);
    expect(badge(ctx.state)).toBe(0);
  });
});

describe('最上面那一塊', () => {
  const state: any = { ...stateFor(FRONT), appointments: [], followUps: [] };
  const show = async (list: unknown, options = {}) =>
    (await load()).summaryHtml(state, list, {
      today: TODAY,
      ready: true,
      ...options
    });
  it('都做完了才說「要追的回診都處理完了」，並寫下一位哪天要追', async () => {
    const none = { rows: [], truncated: false };
    expect(await show(none)).toContain('要追的回診<wbr>都處理完了');
    expect(await show(none)).not.toContain('下一位要追的');
    expect(
      await show({
        rows: [row({ nextCallOn: '2026-12-23' })],
        truncated: false
      })
    ).toContain(
      '<span class="phrase">下一位要追的：</span><span class="phrase">12月23日</span><span class="phrase">（三）</span>'
    );
  });
  it('還有要打的、名單沒讀完或讀不到、正在填的時候都不說', async () => {
    const left = await show({ rows: [row()], truncated: false });
    expect(left).toMatch(/data-jump="contact-heading"[^>]*>要打 <b>1<\/b>/);
    expect(left).not.toContain('都追完了');
    const none = { rows: [], truncated: false };
    for (const html of [
      await show({ rows: [], truncated: true }),
      await show({ rows: undefined, truncated: false }),
      await show(none, { ready: false }),
      await show(none, { editing: true }),
      // 預約資料是舊的，或只讀到一部分。
      await show(none, { stale: true }),
      (await load()).summaryHtml(
        { ...state, appointmentsTruncated: true },
        none,
        { today: TODAY, ready: true }
      ),
      // 過了時間還沒處理的還列在下面。
      await show({ rows: [row({ reason: 'overdue' })], truncated: false })
    ])
      expect(html).toBe('');
  });
  it('「之後再打」不和今天要打的放一起，另外一段放在整頁最後', async () => {
    const { contactsHtml, laterHtml } = await load();
    const listed = {
      rows: [
        row({ nextCallOn: '2099-12-23' }),
        row({ reason: 'overdue' }),
        row()
      ],
      truncated: false
    };
    const html = contactsHtml(listed, state, TODAY);
    expect(html).toContain('過了時間<wbr>還沒處理的');
    expect(html).not.toContain('data-contact-later');
    expect(laterHtml(listed, state, TODAY)).toContain('之後再打</h3>');
    expect(laterHtml({ rows: [row()] }, state, TODAY)).toBe('');
    const page = readFileSync(
      new URL('../public/index.html', import.meta.url),
      'utf8'
    );
    expect(page.indexOf('id="follow-up-pending-list"')).toBeLessThan(
      page.indexOf('id="contact-later"')
    );
  });
  it('名單沒列完或更新不到時，不說「今天的電話都打完了」', async () => {
    const { contactsHtml } = await load();
    const rows = [row({ nextCallOn: '2026-12-23' })];
    const said = '今天的電話都打完了。';
    expect(contactsHtml({ rows, truncated: false }, state, TODAY)).toContain(
      said
    );
    expect(contactsHtml({ rows, truncated: true }, state, TODAY)).not.toContain(
      said
    );
    expect(
      contactsHtml({ rows, truncated: false }, state, TODAY, 'error')
    ).not.toContain(said);
  });
  it('「正在載入回診頁…」蓋上去以後，內容一樣也會換回來', async () => {
    const { refreshContacts } = await load();
    vi.stubGlobal('document', { activeElement: null });
    const box: any = { dataset: {} };
    const ctx: any = {
      state,
      request: vi.fn(() => Promise.resolve({ contacts: [], truncated: false })),
      renderNav: vi.fn(),
      editingFollowUps: new Set(),
      elements: {
        'contact-section': { hidden: false },
        'contact-list': { dataset: {}, contains: () => false },
        'contact-later': { hidden: true, contains: () => false },
        ...summaryBox(),
        'follow-up-summary': box
      }
    };
    await refreshContacts(ctx, { force: true });
    expect(box.innerHTML).toContain('要追的回診<wbr>都處理完了');
    // admin-bootstrap 在頁面模組載入前會先寫上這一句。
    box.innerHTML = '';
    delete box.dataset.ready;
    await refreshContacts(ctx, { force: true });
    expect(box.innerHTML).toContain('要追的回診<wbr>都處理完了');
  });
});

describe('the rows', () => {
  it('shows the name, a tel link, the reason sentence, the last result and who follows it', async () => {
    const { contactRowHtml } = await load();
    const html = contactRowHtml(
      row({
        consultant: { consultantId: 'consultant_alpha' },
        lastOutcome: 'no_answer',
        lastOutcomeAt: '2026-12-17T02:00:00.000Z',
        nextCallOn: '2026-12-20'
      }),
      stateFor(FRONT),
      TODAY
    );
    expect(html).toContain('合成客人甲');
    expect(html).toContain('href="tel:0912000111"');
    expect(html).toContain(
      '診所取消：<b><span class="phrase">12月18日</span><span class="phrase">（五）</span><span class="phrase">14:00</span></b>'
    );
    // 電話前有圖示；動作順序＝畫面順序，主要的在最右邊；沒有裸的 .button
    expect(html).toContain('class="followup-tel"');
    expect(
      [...html.matchAll(/data-contact-outcome="(\w+)"/g)].map((m) => m[1])
    ).toEqual(['do_not_contact', 'call_later', 'no_answer', 'reached']);
    expect(html).not.toMatch(/class="button"/);
    expect(html).toContain(
      '<span class="phrase">上次：</span><span class="phrase">沒接</span><span class="phrase">（12月17日）</span>'
    );
    expect(html).toContain(
      '<span class="phrase">下次打電話：</span><span class="phrase">12月20日</span><span class="phrase">（日）</span>'
    );
    expect(html).toContain(
      '<option value="consultant_alpha" selected>合成諮詢師甲</option>'
    );
    // 已停用的不能再被選
    expect(html).not.toContain('合成諮詢師乙');
    for (const label of ['聯絡到了', '沒接', '之後再打', '不要再聯絡'])
      expect(html).toContain(`>${label}</button>`);
  });

  it('marks the ones due today, and an overdue one only offers to go handle it', async () => {
    const { contactRowHtml } = await load();
    const state = stateFor(FRONT);
    expect(contactRowHtml(row({ nextCallOn: TODAY }), state, TODAY)).toContain(
      '約好今天打'
    );
    expect(contactRowHtml(row(), state, TODAY)).not.toContain('約好');
    // 約好的那天沒打到：寫「過了」，不和「下次打電話：12月14日」互相矛盾；排法和底色一樣。
    const missed = contactRowHtml(
      row({ nextCallOn: '2026-12-14' }),
      state,
      TODAY
    );
    expect(missed).toContain(
      '<span class="contact-today">約好的日子過了</span>'
    );
    expect(missed).toContain(
      '<span class="phrase">下次打電話：</span><span class="phrase">12月14日</span>'
    );
    expect(missed).not.toContain('約好今天打');
    expect(missed).toContain('class="contact-row is-today"');
    const overdue = contactRowHtml(
      row({ reason: 'overdue', appointmentId: 'appointment_beta' }),
      state,
      TODAY
    );
    expect(overdue).toContain('data-contact-go="appointment_beta"');
    expect(overdue).not.toContain('data-contact-outcome');
  });

  it('books the unbooked follow-up from its own row, only for who may book', async () => {
    const { contactRowHtml } = await load();
    const unbooked = row({
      target: { kind: 'follow_up', id: 'patient_alpha' },
      reason: 'follow_up_unbooked'
    });
    const may = stateFor([...FRONT, PERMISSIONS.CREATE_BOOKING]);
    const html = contactRowHtml(unbooked, may, TODAY);
    expect(html).toContain('aria-label="幫合成客人甲約回診">約回診</button>');
    // 漸層只給今天要打的那一列，一列只有一顆；其他列都是白底。
    expect(html).not.toContain('button-primary');
    const due = contactRowHtml(row({ nextCallOn: TODAY }), may, TODAY);
    expect(due.match(/button-primary/g)).toHaveLength(1);
    expect(contactRowHtml(unbooked, stateFor(FRONT), TODAY)).not.toContain(
      '約回診</button>'
    );
    expect(contactRowHtml(row(), may, TODAY)).not.toContain('約回診</button>');
  });

  it('手機版收進「更多」：誰在追寫在外面；讀不到名單的人，裡面沒有改的選單', async () => {
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener: vi.fn()
    }));
    const { contactRowHtml } = await load();
    const split = (state: any) => {
      const html = contactRowHtml(row(), state, TODAY);
      const more = /<div class="contact-rare".*?<\/div>/s.exec(html)![0];
      return [html.replace(more, ''), more] as const;
    };
    const [outside, inside] = split(stateFor(FRONT));
    expect(outside).toContain('誰在追：<span class="phrase">還沒指派</span>');
    expect(outside).toContain('data-contact-outcome="no_answer"');
    expect(outside).toContain('data-contact-outcome="reached"');
    expect(outside).not.toContain('data-contact-outcome="call_later"');
    expect(outside).not.toContain('data-contact-outcome="do_not_contact"');
    // 「更多」說得出是誰的、開著沒、展開的是哪一塊；一開始收著。
    expect(outside).toContain('aria-label="更多，合成客人甲"');
    expect(outside).toContain('aria-expanded="false"');
    const [, id] = /aria-controls="([^"]+)"/.exec(outside)!;
    expect(inside).toContain(`id="${id}"`);
    expect(inside).toMatch(/^<div [^>]* hidden>/);
    expect(inside).toContain('data-contact-owner');
    expect(inside).toContain('data-contact-outcome="call_later"');
    expect(inside).toContain('data-contact-outcome="do_not_contact"');
    const [text, menu] = split({ ...stateFor(FRONT), consultants: undefined });
    expect(text).toContain('誰在追：<span class="phrase">還沒指派</span>');
    expect(menu).toContain('data-contact-outcome="call_later"');
    expect(menu).not.toContain('data-contact-owner');
  });

  it('names a customer without a name or phone plainly, and escapes what the server sent', async () => {
    const { contactRowHtml } = await load();
    const html = contactRowHtml(
      row({ patient: { name: '<b>x</b>' } }),
      stateFor(FRONT),
      TODAY
    );
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(html).not.toContain('href="tel:');
    expect(
      contactRowHtml(row({ patient: undefined }), stateFor(FRONT), TODAY)
    ).toContain('這位客人');
  });
});

describe('the block around the rows', () => {
  it('says what is going on in one line: empty, cut, read failed, reading', async () => {
    const { contactsHtml } = await load();
    const state = stateFor(FRONT);
    expect(
      contactsHtml({ rows: [], truncated: false }, state, TODAY, 'ready')
    ).toContain('現在沒有要聯絡的客人。');
    expect(
      contactsHtml({ rows: undefined } as any, state, TODAY, 'error')
    ).toContain('要聯絡的客人暫時讀不到。');
    expect(
      contactsHtml({ rows: undefined } as any, state, TODAY, 'loading')
    ).toContain('讀取中…');
    vi.stubGlobal('navigator', { onLine: false });
    expect(
      contactsHtml({ rows: undefined } as any, state, TODAY, 'error')
    ).toContain('目前沒有網路');
    vi.unstubAllGlobals();
    expect(
      contactsHtml({ rows: [row()], truncated: true }, state, TODAY, 'ready')
    ).toContain('只列出前面的 1 位');
    // 讀不到但手上有先前的清單：留著，並說明
    const html = contactsHtml(
      { rows: [row()], truncated: false },
      state,
      TODAY,
      'error'
    );
    expect(html).toContain('暫時更新不到');
    expect(html).toContain('合成客人甲');
  });

  it('folds the postponed ones under 之後再打, saying how many', async () => {
    const { laterHtml } = await load();
    const html = laterHtml(
      {
        rows: [
          row(),
          row({
            target: { kind: 'appointment', id: 'appointment_beta' },
            nextCallOn: '2026-12-30'
          })
        ],
        truncated: false
      },
      stateFor(FRONT),
      TODAY
    );
    expect(html).toMatch(/<summary class="button button-secondary">看這 1 位</);
  });
});
