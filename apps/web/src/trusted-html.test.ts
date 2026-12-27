import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  assertFirebaseAuthScriptUrl,
  assertRenderable
} from '../public/modules/trusted-html.js';
import { renderAppointments } from '../public/modules/admin-view.js';
import { initialState } from '../public/modules/state-schema.js';
import { escapeHtml } from '../public/modules/ui-format.js';
import { renderWeek } from '../public/modules/week-page.js';

const calendarPilotEntry = readFileSync(
  fileURLToPath(new URL('./calendar-pilot-entry.js', import.meta.url)),
  'utf8'
);

describe('CAL-PILOT Trusted Types entrypoint', () => {
  it('loads the single audited default policy before Firebase or application code', () => {
    expect(calendarPilotEntry.trimStart()).toMatch(
      /^import \{ assertRenderable \} from '\.\.\/public\/modules\/trusted-html\.js';/
    );
    expect(
      calendarPilotEntry.match(/public\/modules\/trusted-html\.js/g)
    ).toHaveLength(1);
  });

  it('shows a user-facing message when redirect startup fails', () => {
    expect(calendarPilotEntry).toContain(
      'try {\n        await whenFree(signInWithRedirect('
    );
    expect(calendarPilotEntry).toContain('現在連不到 Google 登入');
  });
});

describe('assertFirebaseAuthScriptUrl', () => {
  it('allows only the Firebase Auth iframe loader callback shape', () => {
    expect(
      assertFirebaseAuthScriptUrl(
        'https://apis.google.com/js/api.js?onload=__iframefcb0'
      )
    ).toBe('https://apis.google.com/js/api.js?onload=__iframefcb0');
    expect(
      assertFirebaseAuthScriptUrl(
        'https://apis.google.com/js/api.js?onload=__iframefcb999999'
      )
    ).toContain('__iframefcb999999');
  });

  it.each([
    'https://evil.example/js/api.js?onload=__iframefcb1',
    'https://apis.google.com/js/other.js?onload=__iframefcb1',
    'https://apis.google.com/js/api.js?onload=alert',
    'https://apis.google.com/js/api.js?onload=__iframefcb1&extra=1',
    'https://apis.google.com/js/api.js?onload=__iframefcb1#fragment',
    'https://apis.google.com/js/api.js?onload=__iframefcb1#',
    'https://apis.google.com/js/api.js?onload=__iframefcb1&',
    'https://user@apis.google.com/js/api.js?onload=__iframefcb1',
    'https://apis.google.com/js/api.js?onload=__iframefcb%31',
    ['javascript', ':alert(1)'].join(''),
    'not a URL'
  ])('rejects %s', (url) => {
    expect(() => assertFirebaseAuthScriptUrl(url)).toThrow(TypeError);
  });
});

// Trusted Types 的價值在這裡不是「消毒」——專案的 CSP 禁止外部資源，引入
// DOMPurify 是另一個決定。它做的是結構檢查：把「記得呼叫 escapeHtml」這條紀律
// 變成寫進 DOM 之前一定會跑的一道關卡。
//
// 這組測試釘住的是那道關卡的判準：什麼一定要擋、什麼一定不能誤擋。誤擋比漏擋
// 更危險，因為假警報會讓人把整個檢查關掉。
describe('assertRenderable', () => {
  const executable: ReadonlyArray<[string, string]> = [
    ['script 標籤', '<div><script>alert(1)</script></div>'],
    ['大小寫混寫的 script', '<div><ScRiPt>alert(1)</ScRiPt></div>'],
    ['標籤與名稱間有空白', '<div>< script >alert(1)</div>'],
    ['iframe', '<iframe src="//evil.test"></iframe>'],
    ['object', '<object data="x"></object>'],
    ['embed', '<embed src="x">'],
    [
      'meta refresh',
      '<meta http-equiv="refresh" content="0;url=https://example.invalid/">'
    ],
    [
      'mixed-case meta refresh',
      '<MeTa HTTP-EQUIV="Refresh" content="0;url=/">'
    ],
    ['base', '<base href="https://example.invalid/">'],
    ['base with slash', '<BASE/href="https://example.invalid/">'],
    ['行內 onerror', '<img src=x onerror="alert(1)">'],
    ['行內 onclick', '<button onclick="steal()">x</button>'],
    ['href 的 javascript: URL', '<a href="javascript:alert(1)">x</a>'],
    ['src 的 javascript: URL', '<iframe src="javascript:alert(1)">'],
    ['href 的 data: URL', '<a href="data:text/html,synthetic">x</a>'],
    ['mixed-case data: URL', '<a HREF="DaTa:text/html,synthetic">x</a>'],
    ['src 的 data: URL', '<img src="data:text/html,synthetic">'],
    ['href 的 ftp: URL', '<a href="ftp://example.invalid/file">x</a>'],
    ['mixed-case blob: URL', '<a HREF="BlOb:synthetic">x</a>'],
    ['unquoted custom scheme', '<a href=custom+test:synthetic>x</a>'],
    ['svg xlink:href 的 urn: URL', '<a xlink:href="urn:synthetic">x</a>'],
    ['form', '<form><button type="submit">x</button></form>'],
    ['mixed-case form', '<FoRm action="/synthetic"></FoRm>'],
    ['button formaction', '<button formaction="/other">x</button>'],
    [
      'formaction after quoted angle bracket',
      '<button title=">" formaction="/other">x</button>'
    ],
    ['empty formaction', '<button formaction>x</button>'],
    ['input formaction', '<input type="submit" FORMACTION="/other">']
  ];

  it.each(executable)('rejects %s', (_label, html) => {
    expect(() => assertRenderable(html)).toThrow(TypeError);
  });

  // 這些是實際會渲染的東西的形狀。任何一個被擋下來，畫面就會壞掉。
  const legitimate: ReadonlyArray<[string, string]> = [
    ['一般的資料列', '<tr><td>王小明</td><td>12:00</td></tr>'],
    [
      '帶 data 屬性的按鈕',
      '<button type="button" data-week-event="a_1">x</button>'
    ],
    ['已逸出的角括號', '<td>&lt;script&gt;alert(1)&lt;/script&gt;</td>'],
    ['已逸出的引號與 &', '<td>Tom &amp; Jerry &quot;quoted&quot;</td>'],
    ['option 清單', '<option value="12:00">12:00</option>'],
    ['HTTP link', '<a href="http://example.invalid/">x</a>'],
    ['HTTPS link', '<a href="https://example.invalid/" target="_blank">x</a>'],
    ['mailto link', '<a href="mailto:synthetic@example.invalid">x</a>'],
    ['tel 撥號連結', '<a href="tel:0900000000">x</a>'],
    ['relative link', '<a href="/clinic">x</a>'],
    [
      'HTTPS encoded path and query',
      '<a href="https://example.invalid/a%20b?q=one&amp;v=2">x</a>'
    ],
    ['空字串', '']
  ];

  it.each(legitimate)('allows %s', (_label, html) => {
    expect(() => assertRenderable(html)).not.toThrow();
  });

  // 誤擋的真實風險：備註欄裡的普通文字剛好含有 `on … =` 或 `javascript:` 字樣。
  // 判準要求 `<` 在前，而逸出過的文字不可能產生 `<`，所以這些都必須通過。
  it.each([
    ['JaVaScRiPt', 'alert(1)'].join(':'),
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    'java\u0000script:alert(1)',
    'jav&#x61;script:alert(1)',
    'javascript&#58;alert(1)',
    'javascript&colon;alert(1)',
    'java&#9;script:alert(1)',
    'j%61vascript:alert(1)',
    'javascript%3Aalert(1)',
    'd&#97;ta:text/html,synthetic',
    'd%61ta:text/html,synthetic',
    'vbs&#99;ript:synthetic',
    'vb%73cript:synthetic'
  ])('rejects an encoded or obfuscated URL: %s', (url) => {
    expect(() => assertRenderable(`<a title=">" href="${url}">x</a>`)).toThrow(
      TypeError
    );
  });

  it('does not mistake prose for markup', () => {
    for (const html of [
      '<td>簽到 on = yes</td>',
      '<td>課程主題：javascript: 入門</td>',
      '<td>onsite 服務</td>',
      '<p>患者提到 iframe 這個字</p>'
    ]) {
      expect(() => assertRenderable(html), html).not.toThrow();
    }
  });

  // web-workbench-1-1：患者姓名是 1–30 個任意字元。escapeHtml 不逸出空白與 `=`，
  // 所以「陳 onx=1」會原樣出現在 aria-label 的引號內。引號內是值、不是屬性，
  // 不可因此丟錯讓整個工作臺 render 失敗。
  it.each([
    '陳 onx=1',
    'x href=javascript:1',
    'a onx = b',
    'b/onerror=1',
    '王 formaction=/x'
  ])(
    'allows escaped patient data inside quoted attribute values: %s',
    (name) => {
      const safe = escapeHtml(name);
      for (const html of [
        `<button type="button" aria-label="${safe}" title="${safe}"><strong>${safe}</strong></button>`,
        `<input type='checkbox' aria-label='${safe}'>`
      ])
        expect(() => assertRenderable(html), html).not.toThrow();
    }
  );

  it('renders the week view and appointment list for such a patient', () => {
    const state: any = initialState();
    state.patients.push({ id: 'patient_crafted', name: '陳 onx=1 href=x:1' });
    state.appointments.push({
      id: 'appointment_crafted',
      patientId: 'patient_crafted',
      startsAt: '2030-01-02T04:00:00.000Z',
      bookingKind: 'initial',
      itemIds: ['service_snoring'],
      itemLabel: '睡眠呼吸中止症',
      status: 'confirmed'
    });
    const week = renderWeek(state, '2029-12-31', {
      today: '2029-12-31',
      now: Date.parse('2029-12-31T04:00:00.000Z'),
      compact: false
    });
    expect(week).toContain('data-week-event="appointment_crafted"');
    expect(() => assertRenderable(week)).not.toThrow();
    const list = renderAppointments(state, {
      status: 'all',
      kind: 'all',
      query: ''
    });
    expect(list).toContain('appointment_crafted');
    expect(() => assertRenderable(list)).not.toThrow();
  });

  // 反面：同樣的名字若漏了 escapeHtml 或沒加引號，就會變成真屬性，仍然要擋。
  it.each([
    ['未加引號的值', '<button aria-label=陳 onx=1>x</button>'],
    ['跳出引號', '<button aria-label="陳" onclick="alert(1)">x</button>'],
    ['單引號跳出', "<button aria-label='a' onfocus='x'>x</button>"],
    ['斜線分隔', '<img/onerror=alert(1) src=x>'],
    ['未逸出的引號穿插', '<button aria-label="a" x"y onclick=1 "z">x</button>'],
    ['等號開頭的屬性名', '<a =" onclick=1 ">x</a>'],
    ['未加引號值後的引號', '<a b=x="y onclick=1 "z>x</a>'],
    ['屬性值內含角括號', '<a title="<b> y=" onclick=1 "">x</a>'],
    ['註解錯位', '<!-- a=" --> <img onerror=x> " -->'],
    [
      'RCDATA 錯位',
      '<textarea><a title="</textarea><img onerror=x>"></textarea>'
    ],
    ['未結束的標籤', '<img src=x onerror=alert(1)'],
    [
      '跳出引號的 javascript href',
      '<a title="x" href="javascript:alert(1)">x</a>'
    ],
    [
      '跳出引號的 formaction',
      '<button title="x" formaction="/other">x</button>'
    ]
  ])('still rejects a real attribute: %s', (_label, html) => {
    expect(() => assertRenderable(html), html).toThrow(TypeError);
  });

  // 真正要抓的迴歸：有人新增 render 函式時忘了 escapeHtml，而值裡帶著標記。
  it('catches an interpolation that skipped escapeHtml', () => {
    const patientName = '<script>fetch("//evil.test")</script>';
    expect(() =>
      assertRenderable(`<td class="patient-name">${patientName}</td>`)
    ).toThrow(/escapeHtml/);
  });

  it('keeps the rejection diagnostic actionable without echoing input', () => {
    const payload = '<img onerror="SYNTHETIC_PAYLOAD_MARKER">';
    let failure: unknown;
    try {
      assertRenderable(payload);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(TypeError);
    expect((failure as Error).message).toContain('escapeHtml()');
    expect((failure as Error).message).not.toContain(
      'SYNTHETIC_PAYLOAD_MARKER'
    );
  });

  it('coerces once and returns the unchanged safe string', () => {
    let coercions = 0;
    const input = {
      toString() {
        coercions += 1;
        return '<b>synthetic fixture</b>';
      }
    };
    expect(assertRenderable(input)).toBe('<b>synthetic fixture</b>');
    expect(coercions).toBe(1);
  });
});
