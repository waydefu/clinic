import { readdirSync, readFileSync } from 'node:fs';

import { expect, it, vi } from 'vitest';

// 最小的假 DOM：confirm-dialog 只用到建立節點、掛事件與幾個屬性。
class FakeNode {
  children: unknown[] = [];
  listeners: Record<string, Array<(event?: unknown) => void>> = {};
  attributes = new Map<string, string>();
  classList = { toggle: vi.fn() };
  className = '';
  hidden = false;
  open = false;
  returnValue = '';
  value = '';
  textContent = '';
  constructor(readonly tag: string) {}
  get firstChild() {
    return this.children[0];
  }
  append(...nodes: unknown[]) {
    this.children.push(...nodes);
  }
  prepend(node: unknown) {
    this.children.unshift(node);
  }
  replaceChildren(...nodes: unknown[]) {
    this.children = nodes;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
  toggleAttribute(name: string, on: boolean) {
    if (on) this.attributes.set(name, '');
    else this.attributes.delete(name);
  }
  addEventListener(type: string, listener: (event?: unknown) => void) {
    (this.listeners[type] ??= []).push(listener);
  }
  click() {
    for (const listener of this.listeners['click'] ?? [])
      listener({ detail: 1 });
  }
  showModal() {
    this.open = true;
  }
  close(value: string) {
    this.open = false;
    this.returnValue = value;
  }
  focus() {}
}

it('授權碼欄在下一個一般確認框收起（委派刪除後不殘留）', async () => {
  const nodes: FakeNode[] = [];
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      const node = new FakeNode(tag);
      nodes.push(node);
      return node;
    },
    createTextNode: (data: string) => ({ data, textContent: data }),
    body: new FakeNode('body'),
    documentElement: new FakeNode('html')
  });
  vi.stubGlobal(
    'Option',
    class {
      constructor(
        readonly text: string,
        readonly value: string
      ) {}
    }
  );
  const { confirmDialog, confirmWithReason } =
    await import('../public/modules/confirm-dialog.js');
  const secretField = () =>
    nodes.find((node) => node.className === 'confirm-dialog-secret')!;
  const cancel = () =>
    nodes.find(
      (node) =>
        node.tag === 'button' && node.className === 'button button-secondary'
    )!;

  const deletion = confirmWithReason('刪除這筆？', {
    reasons: [{ id: 'duplicate', label: '重複建立' }],
    secret: { label: '管理者提供的授權碼' }
  });
  expect(secretField().hidden).toBe(false);
  const secretInput = secretField().children.find(
    (node) => node instanceof FakeNode && node.tag === 'input'
  ) as FakeNode;
  secretInput.value = 'morning-key';
  cancel().click();
  await expect(deletion).resolves.toBeUndefined();

  const arrival = confirmDialog('確認到診。');
  expect(secretField().hidden).toBe(true);
  // 收起時一併清掉，授權碼不留在頁面上。
  expect(secretInput.value).toBe('');
  cancel().click();
  await expect(arrival).resolves.toBe(false);
  vi.unstubAllGlobals();
});

it('登入過期時整個被拿掉：等人回來的期間不打開；之後照常，舊的理由與授權碼不在', async () => {
  const nodes: FakeNode[] = [];
  const body = new FakeNode('body');
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      const node = new FakeNode(tag);
      Object.defineProperty(node, 'isConnected', {
        get: () => body.children.includes(node)
      });
      nodes.push(node);
      return node;
    },
    createTextNode: (data: string) => ({ data, textContent: data }),
    body,
    documentElement: new FakeNode('html')
  });
  vi.stubGlobal(
    'Option',
    class {
      constructor(
        readonly text: string,
        readonly value: string
      ) {}
    }
  );
  vi.resetModules();
  const { confirmDialog, confirmWithReason, confirmWithText } =
    await import('../public/modules/confirm-dialog.js');
  const { setSessionHeld } =
    await import('../public/modules/calendar-pilot-authority.js');
  const find = (tag: string, type?: string) =>
    nodes.find(
      (node) =>
        node.tag === tag &&
        (type === undefined ||
          (node as unknown as { type: string }).type === type)
    )!;
  const deletion = confirmWithReason('刪除這筆？', {
    title: '刪除合成客人',
    items: ['合成客人的一筆'],
    reasons: [{ id: 'duplicate', label: '重複建立' }],
    secret: { label: '管理者提供的授權碼' }
  });
  const dialog = find('dialog');
  find('input', 'password').value = 'morning-key';
  find('input', 'text').value = '填到一半的理由';
  // 登入過期：admin-bootstrap.js 關掉並拿出文件。
  dialog.close('');
  for (const run of dialog.listeners['close']!) run();
  body.children = [];
  setSessionHeld(true);
  await expect(deletion).resolves.toBeUndefined();
  // 晚到的確認框：不打開，也不把舊的那一個放回文件。
  await expect(confirmDialog('等人回來時')).resolves.toBe(false);
  await expect(
    confirmWithReason('等人回來時', { reasons: [] })
  ).resolves.toBeUndefined();
  await expect(
    confirmWithText('等人回來時', { label: '原因', missing: '', maxLength: 9 })
  ).resolves.toBeUndefined();
  expect(dialog.open).toBe(false);
  expect(body.children).toEqual([]);

  setSessionHeld(false);
  // 放回文件的那一刻，上一次的標題、內文與清單已經清掉。
  const text = (node: FakeNode) =>
    `${node.textContent}${node.children.length === 0 ? '' : '還有內容'}`;
  let back = '還沒放回';
  body.append = (...added) => {
    back = ['h2', 'ul', 'p'].map((tag) => text(find(tag))).join('');
    body.children.push(...added);
  };
  const next = confirmDialog('接回來之後');
  expect(back).toBe('');
  expect(dialog.open).toBe(true);
  expect(body.children).toEqual([dialog]);
  expect(find('input', 'password').value).toBe('');
  expect(find('input', 'text').value).toBe('');
  expect(find('select').children).toEqual([]);
  nodes.find((node) => node.className === 'button button-primary')!.click();
  await expect(next).resolves.toBe(true);
  vi.unstubAllGlobals();
});

it('提醒框只有一顆按鈕，按下即結束；下一個一般確認框恢復取消鍵', async () => {
  const nodes: FakeNode[] = [];
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      const node = new FakeNode(tag);
      nodes.push(node);
      return node;
    },
    createTextNode: (data: string) => ({ data, textContent: data }),
    body: new FakeNode('body'),
    documentElement: new FakeNode('html')
  });
  vi.resetModules();
  const { confirmDialog, noticeDialog } =
    await import('../public/modules/confirm-dialog.js');
  const buttons = () => nodes.filter((node) => node.tag === 'button');
  const cancel = () =>
    buttons().find((n) => n.className === 'button button-secondary')!;
  const confirm = () =>
    buttons().find((n) => n.className === 'button button-primary')!;

  const notice = noticeDialog('今天有 3 筆。', { title: '今日提醒' });
  expect(cancel().hidden).toBe(true);
  expect(confirm().textContent).toBe('我知道了');
  confirm().click();
  await expect(notice).resolves.toBeUndefined();

  const next = confirmDialog('確認到診。');
  expect(cancel().hidden).toBe(false);
  cancel().click();
  await expect(next).resolves.toBe(false);
  vi.unstubAllGlobals();
});

it('確認框的說明連到內文，有清單時才連清單', async () => {
  vi.resetModules();
  const nodes: FakeNode[] = [];
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      const node = new FakeNode(tag);
      nodes.push(node);
      return node;
    },
    createTextNode: (data: string) => ({ data, textContent: data }),
    body: new FakeNode('body'),
    documentElement: new FakeNode('html')
  });
  const { confirmDialog } = await import('../public/modules/confirm-dialog.js');
  void confirmDialog('王美玲 12月23日（三）14:00');
  const dialog = nodes.find((node) => node.tag === 'dialog')!;
  const idOf = (name: string) =>
    (nodes.find((node) => node.className === name) as unknown as { id: string })
      .id;
  const message = idOf('confirm-dialog-message');
  expect(message).toBeTruthy();
  expect(dialog.attributes.get('aria-describedby')).toBe(message);
  void confirmDialog('兩筆', { items: ['王美玲', '陳志豪'] });
  expect(dialog.attributes.get('aria-describedby')).toBe(
    `${idOf('confirm-dialog-items')} ${message}`
  );
});

it('內文逐句可以換行，一字不少；標點留在前一句', async () => {
  vi.resetModules();
  const nodes: FakeNode[] = [];
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      const node = new FakeNode(tag);
      nodes.push(node);
      return node;
    },
    createTextNode: (data: string) => ({ data, textContent: data }),
    body: new FakeNode('body'),
    documentElement: new FakeNode('html')
  });
  const { confirmDialog } = await import('../public/modules/confirm-dialog.js');
  const asked = confirmDialog('取消後，時段會放出來。\n要取消嗎');
  const message = nodes.find(
    (node) => node.className === 'confirm-dialog-message'
  )!;
  // 常用的詞各自包成一小段；換行點之間拼起來就是一句。
  const words = (child: unknown): string =>
    typeof child === 'string'
      ? child
      : (child as FakeNode).tag === 'wbr'
        ? '｜'
        : (child as FakeNode).children.map(words).join('');
  expect(message.children.map(words).join('')).toBe(
    '取消後，｜時段會放出來。｜\n要取消嗎｜'
  );
  nodes.find((node) => node.className === 'button button-secondary')!.click();
  await expect(asked).resolves.toBe(false);
  vi.unstubAllGlobals();
});

it('網頁程式不用 lookbehind：舊版 Safari 會整個檔載入失敗', () => {
  const root = new URL('../public/', import.meta.url);
  const own = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .map((name) => name.replaceAll('\\', '/'))
    .filter((name) => name.endsWith('.js') && !name.startsWith('vendor/'));
  expect(own).toContain('modules/confirm-dialog.js');
  expect(
    own.filter((name) =>
      /\(\?<[=!]/.test(readFileSync(new URL(name, root), 'utf8'))
    )
  ).toEqual([]);
});
