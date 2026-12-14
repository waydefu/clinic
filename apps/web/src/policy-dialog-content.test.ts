import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { findMainMarkup as find } from '../public/modules/policy-dialog-content.js';

describe('findMainMarkup', () => {
  it('takes the whole main element of the real policy page', () => {
    const html = readFileSync(
      new URL('../public/privacy.html', import.meta.url),
      'utf8'
    );
    const markup = find(html);
    expect(markup).toMatch(/^<main class="policy-main" id="policy-main">/);
    expect(markup).toMatch(/<\/main>$/);
  });

  it('keeps a quoted attribute value that contains >', () => {
    const html =
      '<body><header>頁首</header>' +
      '<main data-note="a > b" title=\'c>d\'><h1>政策</h1><p>內文</p></main>' +
      '<footer>頁尾</footer></body>';
    expect(find(html)).toBe(
      '<main data-note="a > b" title=\'c>d\'><h1>政策</h1><p>內文</p></main>'
    );
  });

  it('does not end the element at a closing tag inside a quoted attribute', () => {
    const markup = '<main data-sample="a > </main>"><p>內文</p></main>';
    expect(find(`<body>${markup}<footer>頁尾</footer></body>`)).toBe(markup);
  });

  it('handles a bare main tag and a closing tag with whitespace', () => {
    expect(find('<MAIN><p>x</p></main >')).toBe('<MAIN><p>x</p></main >');
  });

  it('does not take an element whose name only starts with main', () => {
    expect(find('<main-nav><p>x</p></main-nav>')).toBeUndefined();
    expect(find('<p>沒有主要內容</p>')).toBeUndefined();
  });
});
