import { afterEach, describe, expect, it, vi } from 'vitest';

import { initialState } from '../public/modules/state-schema.js';

afterEach(() => vi.unstubAllGlobals());

const READING = '正在讀取公告…';

// 只做「打開公告頁」畫得到的 DOM 動作。
function fakeNode(): any {
  const node: any = {
    value: '',
    textContent: '',
    hidden: false,
    disabled: false,
    dataset: {},
    style: { setProperty() {} },
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {},
    removeAttribute() {},
    addEventListener() {},
    append() {},
    replaceChildren() {},
    querySelector: () => child,
    querySelectorAll: () => []
  };
  let child: any;
  Object.defineProperty(node, 'innerHTML', { set() {} });
  child = { ...node, querySelector: () => null };
  return node;
}

async function open(reply: () => Promise<unknown>) {
  vi.resetModules();
  vi.stubGlobal('window', {
    location: { hash: '#communications-section' }
  });
  vi.stubGlobal('document', { createElement: () => fakeNode() });
  vi.stubGlobal('fetch', reply);
  const nodes: Record<string, any> = {};
  const elements = new Proxy(nodes, {
    get: (target, key: string) => (target[key] ??= fakeNode())
  });
  const status = elements['announcement-form-status'];
  const message = vi.fn((text = '', _tone?: string, anchor?: string) => {
    status.textContent = anchor === 'announcement-form-status' ? text : '';
  });
  const { renderSettingsPages } =
    await import('../public/modules/settings-page.js');
  renderSettingsPages({
    elements,
    state: { ...initialState(), online: true },
    message,
    countSummary() {},
    isAdminSession: () => true
  } as never);
  return { elements, status, message };
}

const draft = {
  status: 'draft',
  title: '存著的標題',
  body: '存著的內容',
  revision: 3
};
const answer = () => ({
  ok: true,
  status: 200,
  json: () => Promise.resolve(draft)
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('公告讀取中', () => {
  it('說正在讀取，讀到後收掉', async () => {
    const view = await open(() => Promise.resolve(answer()));
    expect(view.status.textContent).toBe(READING);
    await settle();
    expect(view.status.textContent).toBe('');
    expect(view.elements['announcement-title'].value).toBe('存著的標題');
  });

  it('讀取中先打的字留著', async () => {
    let release!: (value: unknown) => void;
    const view = await open(
      () => new Promise((resolve) => (release = resolve))
    );
    view.elements['announcement-title'].value = '先打的字';
    release(answer());
    await settle();
    expect(view.elements['announcement-title'].value).toBe('先打的字');
  });

  it('讀的期間換成別的訊息就不動它', async () => {
    let release!: (value: unknown) => void;
    const view = await open(
      () => new Promise((resolve) => (release = resolve))
    );
    view.message('別的訊息', 'error', 'announcement-form-status');
    release(answer());
    await settle();
    expect(view.status.textContent).toBe('別的訊息');
  });

  it('讀失敗說明原因', async () => {
    const view = await open(() => Promise.reject(new TypeError('斷線')));
    await settle();
    expect(view.status.textContent).toContain('公告暫時讀不到');
  });
});
