import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

import {
  findMainMarkup as find,
  openPolicyDialog
} from '../public/modules/policy-dialog-content.js';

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

describe('openPolicyDialog', () => {
  it('政策頁卡住 30 秒後改給另開頁面的連結，關掉再開會重抓', async () => {
    type Fake = Record<string, any>;
    const make = (): Fake => {
      const node: Fake = {
        children: [] as Fake[],
        hidden: false,
        setAttribute() {},
        addEventListener() {},
        focus() {},
        showModal() {},
        append(...nodes: Fake[]) {
          node.children.push(...nodes);
        },
        replaceChildren(...nodes: Fake[]) {
          node.children = nodes;
        }
      };
      return node;
    };
    const created: Fake[] = [];
    vi.stubGlobal('document', {
      activeElement: null,
      body: make(),
      createElement: () => {
        const node = make();
        created.push(node);
        return node;
      },
      createTextNode: (textContent: string) => ({ textContent })
    });
    vi.stubGlobal('HTMLElement', class {});
    const deadline = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(deadline.signal);
    const hang = vi.fn(
      (_: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          if (init.signal?.aborted) reject(init.signal.reason as Error);
          init.signal?.addEventListener('abort', () =>
            reject(init.signal?.reason as Error)
          );
        })
    );
    vi.stubGlobal('fetch', hang);

    const open = openPolicyDialog();
    deadline.abort(new DOMException('timed out', 'TimeoutError'));
    await open;
    const fallback = created.find(
      (node) => node.className === 'policy-dialog-fallback'
    )!;
    expect(timeout).toHaveBeenCalledWith(30_000);
    expect(fallback.hidden).toBe(false);
    expect(
      fallback.children.map((node: Fake) => node.textContent).join('')
    ).toBe('目前無法在此顯示全文，請改開 隱私權政策頁。');
    await openPolicyDialog();
    expect(hang).toHaveBeenCalledTimes(2);
    timeout.mockRestore();
    vi.unstubAllGlobals();
  });
});
