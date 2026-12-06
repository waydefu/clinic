import { describe, expect, it } from 'vitest';

import { ICON_VIEW_BOXES, ICONS } from '../public/clinic-content.js';
import { contactOptionsHtml } from '../public/modules/patient-contact.js';

// F-W12-17：預約頁的社群圖示與官網同一份字形，圓底版本的字形占圓的一半。
describe('patient contact social icons', () => {
  const html = contactOptionsHtml();
  const platforms = ['line', 'instagram', 'messenger', 'facebook'] as const;

  it.each(platforms)('%s uses the clinic-site glyph', (key) => {
    const link = html.match(
      new RegExp(`patient-contact-link--${key}"[^>]*>(<svg[^]*?</svg>)`)
    );
    expect(link).not.toBeNull();
    const svg = link![1];
    for (const part of ICONS[key]) expect(svg).toContain(`d="${part.d}"`);
    expect(svg).toContain('fill="currentColor"');
    const size = Number((ICON_VIEW_BOXES[key] ?? '0 0 24 24').split(' ')[2]);
    expect(svg).toContain(
      `viewBox="${-size / 2} ${-size / 2} ${size * 2} ${size * 2}" width="48" height="48"`
    );
  });
});
