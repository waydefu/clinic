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
    toggleAttribute() {},
    contains: () => false,
    getBoundingClientRect: () => ({ top: 0, bottom: 0 }),
    scrollIntoView() {},
    addEventListener() {},
    append() {},
    replaceChildren() {},
    querySelector: () => child,
    querySelectorAll: () => []
  };
  Object.defineProperty(node, 'innerHTML', { set() {} });
  const child: any = { ...node, querySelector: () => null };
  return node;
}

async function open(reply: () => Promise<unknown>, topMessage = '') {
  vi.resetModules();
  vi.stubGlobal('window', {
    addEventListener() {},
    location: { hash: '#communications-section' }
  });
  vi.stubGlobal('document', {
    addEventListener() {},
    documentElement: fakeNode(),
    body: fakeNode(),
    createElement: () => fakeNode()
  });
  vi.stubGlobal('getComputedStyle', () => ({}));
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('fetch', reply);
  const nodes: Record<string, any> = {};
  const elements = new Proxy(nodes, {
    get: (target, key: string) => (target[key] ??= fakeNode())
  });
  const status = elements['announcement-form-status'];
  // 和 admin-bootstrap.js 的 message() 一樣：頂端那一條與表單旁那一行一起換。
  const top = elements.status;
  top.textContent = topMessage;
  top.replaceChildren = () => (top.textContent = '');
  const message = vi.fn((text = '', _tone?: string, anchor?: string) => {
    top.textContent = text;
    status.textContent = anchor === 'announcement-form-status' ? text : '';
  });
  const { renderSettingsPages } =
    await import('../public/modules/settings-page.js');
  const context = {
    elements,
    state: { ...initialState(), online: true },
    message,
    countSummary() {},
    isAdminSession: () => true
  };
  const render = () => renderSettingsPages(context);
  render();
  return { elements, status, top, message, render };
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

  it('別頁留下的錯誤還在，頂端也不留空白框', async () => {
    const view = await open(
      () => Promise.resolve(answer()),
      '未刪除：連線失敗'
    );
    expect(view.top.textContent).toBe('未刪除：連線失敗');
    await settle();
    expect(view.top.textContent).toBe('未刪除：連線失敗');
    expect(view.message).not.toHaveBeenCalled();
    expect(view.status.hidden).toBe(true);
  });

  it('還在讀就離開再回來：仍寫著正在讀取', async () => {
    let release!: (value: unknown) => void;
    const view = await open(
      () => new Promise((resolve) => (release = resolve))
    );
    view.message('');
    view.render();
    expect(view.status.textContent).toBe(READING);
    expect(view.status.hidden).toBe(false);
    release(answer());
    await settle();
    view.render();
    expect(view.status.textContent).toBe('');
  });

  it('讀失敗時人在別頁：不蓋掉那一頁的錯誤，回來再讀一次', async () => {
    const replies = [() => Promise.reject(new TypeError('斷線')), answer];
    const view = await open(async () => replies.shift()!());
    view.message('未刪除：連線失敗');
    window.location.hash = '#settings-section';
    await settle();
    expect(view.top.textContent).toBe('未刪除：連線失敗');
    window.location.hash = '#communications-section';
    view.render();
    await settle();
    expect(view.elements['announcement-title'].value).toBe('存著的標題');
    expect(view.top.textContent).toBe('未刪除：連線失敗');
  });

  it('再讀一次就讀到：頂端那句讀不到一起收掉', async () => {
    const replies = [() => Promise.reject(new TypeError('斷線')), answer];
    const view = await open(async () => replies.shift()!());
    await settle();
    expect(view.top.textContent).toContain('公告暫時讀不到');
    view.render();
    await settle();
    expect(view.top.textContent).toBe('');
    expect(view.status.textContent).toBe('');
    expect(view.elements['announcement-title'].value).toBe('存著的標題');
  });

  it('讀失敗說明原因', async () => {
    const view = await open(() => Promise.reject(new TypeError('斷線')));
    await settle();
    expect(view.status.textContent).toContain('公告暫時讀不到');
  });
});
