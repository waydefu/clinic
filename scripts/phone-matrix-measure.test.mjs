import { describe, expect, it } from 'vitest';

import {
  CI_FONTS,
  collectProbeRecords,
  formatRecords,
  measurementEnv
} from './phone-matrix-measure.mjs';

const record = (overrides = {}) => ({
  surface: 'calendar',
  state: 'list-many',
  viewport: 'M320',
  project: 'webkit',
  checks: ['overflow', 'clipped', 'labels'],
  probe: {
    overflow: 0,
    clipped: [],
    labels: [],
    text: [{ key: 'span.cp-badge', detail: '13.12px「測試資料」' }],
    target44: [],
    shape: []
  },
  ...overrides
});

const attachment = (records) => ({
  name: 'phone-matrix-probe',
  contentType: 'application/json',
  body: Buffer.from(JSON.stringify(records)).toString('base64')
});

describe('phone matrix measurement', () => {
  it('defaults to the CI font configuration unless told otherwise', () => {
    expect(measurementEnv({ PATH: '/bin' }).FONTCONFIG_FILE).toBe(CI_FONTS);
    expect(CI_FONTS).toMatch(/tests[\\/]support[\\/]ci-fonts\.conf$/);
    expect(
      measurementEnv({}, { systemFonts: true }).FONTCONFIG_FILE
    ).toBeUndefined();
    expect(
      measurementEnv({ FONTCONFIG_FILE: '/custom.conf' }).FONTCONFIG_FILE
    ).toBe('/custom.conf');
  });

  it('collects probe attachments from nested suites and ignores the rest', () => {
    const first = record();
    const second = record({ viewport: 'M390s', project: 'chromium' });
    const report = {
      suites: [
        {
          specs: [],
          suites: [
            {
              specs: [
                {
                  tests: [
                    {
                      results: [
                        {
                          attachments: [
                            { name: 'trace', path: '/tmp/trace.zip' },
                            attachment([first])
                          ]
                        },
                        { attachments: [attachment([second])] }
                      ]
                    }
                  ]
                }
              ]
            }
          ]
        }
      ]
    };
    expect(collectProbeRecords(report)).toEqual([first, second]);
    expect(collectProbeRecords({})).toEqual([]);
  });

  it('prints one line per cell, marks asserted checks and lists findings', () => {
    const text = formatRecords([record()]);
    expect(text).toContain(
      'webkit calendar/list-many M320 overflow*=0 clipped*=0 labels*=0 text=1 target44=0 shape=0'
    );
    expect(text).toContain('    text: span.cp-badge 13.12px「測試資料」');
  });

  it('marks NOT_YET checks, which are asserted to still fail', () => {
    const text = formatRecords([
      record({
        pending: [{ check: 'text', owner: '#675', since: '2026-12-03' }]
      })
    ]);
    expect(text).toContain('text!=1 target44=0');
  });
});
