import { describe, expect, it } from 'vitest';

import {
  BUSINESS_EXPORT_COLUMNS,
  BUSINESS_EXPORT_FIELDS,
  planBusinessDataExport,
  renderBusinessExportCsvFile,
  renderBusinessExportCsvPage,
  toBusinessExportRow
} from './business-delivery-export.js';
import { resolveApprovedBusinessDeliveryPolicy } from './business-delivery-policy.js';

const FULL = {
  name: '合成患者甲',
  phoneDigits: '0912000001',
  birthMonthDay: '--05-20',
  nationality: 'domestic',
  startsAt: '2030-01-02T04:00:00.000Z',
  bookingKind: 'initial',
  itemId: 'service_snoring',
  status: 'confirmed',
  patientNote: '合成備註',
  noteTags: ['same_day', 'overseas'],
  noteText: '合成櫃台註記'
};

describe('BD-POLICY-2026-09-29 export limits', () => {
  it('allows CSV only, 24 h, 3 downloads and 7-day retention', () => {
    const policy = resolveApprovedBusinessDeliveryPolicy(
      'BD-POLICY-2026-09-29',
      'internal_synthetic'
    );
    expect(policy.export).toEqual({
      formats: ['csv'],
      downloadWindowHours: 24,
      maxDownloads: 3,
      fileRetentionDays: 7,
      maxRangeDays: 366
    });
  });
});

describe('BUSINESS_EXPORT_COLUMNS', () => {
  it('lists exactly the approved columns in file order', () => {
    expect(BUSINESS_EXPORT_FIELDS).toEqual([
      'name',
      'phone',
      'birthMonthDay',
      'nationality',
      'startsAt',
      'bookingKind',
      'service',
      'status',
      'patientNote',
      'staffNote'
    ]);
    expect(
      BUSINESS_EXPORT_COLUMNS.map((column) => column.label).slice(-2)
    ).toEqual(['患者備註', '櫃台備註']);
  });

  it('is a valid allowlist for the existing export planner', () => {
    expect(
      planBusinessDataExport({
        format: 'csv',
        requestedFields: BUSINESS_EXPORT_FIELDS,
        allowedFields: BUSINESS_EXPORT_FIELDS,
        proof: {
          scopeId: 'scope_c1',
          requestId: 'req_001',
          authorizationReference: 'auth_001',
          reauthenticationReference: 'reauth_001',
          authorized: true,
          reauthenticated: true
        }
      }).fields
    ).toEqual(BUSINESS_EXPORT_FIELDS);
  });
});

describe('toBusinessExportRow', () => {
  it('formats every approved column in Traditional Chinese and Taipei time', () => {
    expect(toBusinessExportRow(FULL)).toEqual({
      name: '合成患者甲',
      phone: '0912-000-001',
      birthMonthDay: '05-20',
      nationality: '本國',
      startsAt: '2030-01-02 12:00',
      bookingKind: '初診',
      service: '止鼾',
      status: '已約',
      patientNote: '合成備註',
      staffNote: '當天到、國外客；合成櫃台註記'
    });
  });

  it('groups a landline so spreadsheets keep the leading zero', () => {
    expect(
      toBusinessExportRow({ ...FULL, phoneDigits: '0225771314' }).phone
    ).toBe('02-25771314');
  });

  it('leaves values the server does not hold blank instead of guessing', () => {
    expect(toBusinessExportRow({ name: '合成患者乙' })).toEqual({
      name: '合成患者乙',
      phone: null,
      birthMonthDay: null,
      nationality: null,
      startsAt: null,
      bookingKind: null,
      service: null,
      status: null,
      patientNote: null,
      staffNote: null
    });
  });

  it('never prints a year even if a full date slipped into storage', () => {
    expect(
      toBusinessExportRow({ ...FULL, birthMonthDay: '1990-05-20' })
        .birthMonthDay
    ).toBeNull();
  });
});

describe('renderBusinessExportCsvFile', () => {
  it('writes a BOM, Chinese headers and one row per record', () => {
    const csv = renderBusinessExportCsvFile({
      rows: [toBusinessExportRow(FULL)]
    });
    const lines = csv.split('\r\n');
    expect(csv.startsWith('﻿')).toBe(true);
    expect(lines[0]).toBe(
      '﻿姓名,電話,生日（月-日）,國籍,預約時間（台北）,初診／回診,服務,狀態,患者備註,櫃台備註'
    );
    expect(lines[1]).toBe(
      '合成患者甲,0912-000-001,05-20,本國,2030-01-02 12:00,初診,止鼾,已約,合成備註,當天到、國外客；合成櫃台註記'
    );
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe('');
  });

  it('neutralises formula-like notes and quotes commas and newlines', () => {
    const csv = renderBusinessExportCsvFile({
      rows: [
        toBusinessExportRow({ ...FULL, patientNote: '=HYPERLINK("x")' }),
        toBusinessExportRow({ ...FULL, patientNote: '甲,乙\n丙' })
      ]
    });
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(csv).toContain('"甲,乙\n丙"');
  });

  it('normalises CRLF and escapes quotes in the same note', () => {
    const csv = renderBusinessExportCsvFile({
      rows: [toBusinessExportRow({ ...FULL, patientNote: '甲,"乙"\r\n丙' })]
    });
    expect(csv).toContain('"甲,""乙""\n丙"');
    expect(csv).not.toContain('甲,""乙""\r\n丙');
  });

  it('writes only the header for an empty range', () => {
    expect(
      renderBusinessExportCsvFile({ rows: [] }).split('\r\n')
    ).toHaveLength(2);
  });
});

describe('taipeiDateRange', () => {
  it('covers whole Taipei days as a half-open UTC range', async () => {
    const { taipeiDateRange } = await import('./business-delivery-policy.js');
    expect(
      taipeiDateRange({ from: '2030-01-01', to: '2030-01-31', maxDays: 366 })
    ).toEqual({
      startAt: '2029-12-31T16:00:00.000Z',
      endAt: '2030-01-31T16:00:00.000Z',
      days: 31
    });
  });

  it('rejects an inverted, impossible or over-long range', async () => {
    const { taipeiDateRange } = await import('./business-delivery-policy.js');
    for (const [from, to] of [
      ['2030-02-01', '2030-01-31'],
      ['2030-02-30', '2030-03-01'],
      ['2030-01-01', '2031-01-02']
    ])
      expect(() => taipeiDateRange({ from, to, maxDays: 366 })).toThrow();
  });
});

describe('service labels in the export', () => {
  it('shows Chinese labels for counter procedures and never a raw code', () => {
    expect(
      toBusinessExportRow({ ...FULL, itemId: 'procedure_septum' }).service
    ).toBe('鼻中膈彎曲');
    expect(
      toBusinessExportRow({ ...FULL, itemId: 'procedure_turbinate_rf' }).service
    ).toBe('下鼻甲 RF');
    expect(
      toBusinessExportRow({ ...FULL, itemId: 'procedure_made_up_001' }).service
    ).toBe('其他項目');
    expect(
      toBusinessExportRow({ ...FULL, itemId: 'constructor' }).service
    ).toBe('其他項目');
  });

  it('joins every selected item into the one service cell', () => {
    expect(
      toBusinessExportRow({
        ...FULL,
        itemId: 'procedure_septum',
        itemIds: ['procedure_septum', 'procedure_soft_palate', 'unknown_x']
      }).service
    ).toBe('鼻中膈彎曲、軟顎懸壅垂、其他項目');
  });
});

describe('counter note in the export (CSV-STAFF-NOTE-2026-12-01)', () => {
  const row = (noteTags?: readonly string[], noteText?: string) =>
    toBusinessExportRow({
      name: '合成患者丙',
      ...(noteTags === undefined ? {} : { noteTags }),
      ...(noteText === undefined ? {} : { noteText })
    });

  it('prints tags alone, text alone, or nothing', () => {
    expect(row(['long_distance']).staffNote).toBe('遠距離');
    expect(row([], '  合成註記  ').staffNote).toBe('合成註記');
    expect(row([], '   ').staffNote).toBeNull();
    expect(row().staffNote).toBeNull();
  });

  it('never prints a raw tag code', () => {
    expect(row(['made_up_tag', 'constructor']).staffNote).toBe(
      '其他註記、其他註記'
    );
  });

  it('neutralises a formula-like counter note', () => {
    const csv = renderBusinessExportCsvFile({ rows: [row([], '=1+1')] });
    expect(csv).toContain(",'=1+1\r\n");
  });

  /** The one cell of a one-column page, quotes and all. */
  const cell = (value: string) =>
    renderBusinessExportCsvPage({
      fields: ['note'],
      rows: [{ note: value }]
    }).slice('\uFEFFnote\r\n'.length, -'\r\n'.length);

  it.each([
    ['=1+1', "'=1+1"],
    ['+886', "'+886"],
    ['-1', "'-1"],
    ['@SUM', "'@SUM"],
    ['\u0001=1+1', "'=1+1"],
    ['\u0000\u001f\u007f\u0085=1+1', "'=1+1"],
    ['\t=1+1', '"\'\t=1+1"'],
    ['\r=1+1', '"\'\n=1+1"'],
    ['\u200b=1+1', "'\u200b=1+1"],
    ['\u202e\u2060 =1+1', "'\u202e\u2060 =1+1"],
    ['\u3164=1+1', "'\u3164=1+1"],
    ['\u3000＝1+1', "'\u3000＝1+1"],
    ['＋886', "'＋886"],
    ['－1', "'－1"],
    ['＠甲', "'＠甲"],
    ['﹦1+1', "'﹦1+1"],
    ['﹢1', "'﹢1"],
    ['﹣1', "'﹣1"],
    ['﹫甲', "'﹫甲"],
    ['−1', "'−1"]
  ])('makes %j plain text', (value, printed) => {
    expect(cell(value)).toBe(printed);
  });

  it.each([
    ['客人說 3-5 點方便', '客人說 3-5 點方便'],
    ['第一行\r\n第二行', '"第一行\n第二行"'],
    // Quoted, so that a program splitting on tabs or semicolons keeps the cell
    // whole and never sees a second half that begins with a formula character.
    ['欄位\t=1+1', '"欄位\t=1+1"'],
    ['甲;=1+1', '"甲;=1+1"'],
    ['甲；乙', '甲；乙'],
    ['合\u0007成', '合成'],
    ['', '']
  ])('leaves %j as it reads', (value, printed) => {
    expect(cell(value)).toBe(printed);
  });
});
