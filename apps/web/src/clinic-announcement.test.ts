import { afterEach, describe, expect, it, vi } from 'vitest';

import { showClinicAnnouncement } from '../public/modules/clinic-announcement.js';

// A tiny stand-in for the DOM: enough to see what text went where.
class FakeElement {
  className = '';
  textContent = '';
  children: FakeElement[] = [];
  constructor(readonly tag: string) {}
  append(...nodes: FakeElement[]) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: FakeElement[]) {
    this.children = nodes;
  }
}

afterEach(() => vi.unstubAllGlobals());

function run(fetchImpl: (url: string, init: RequestInit) => Promise<unknown>) {
  vi.stubGlobal('document', {
    createElement: (tag: string) => new FakeElement(tag)
  });
  const container = new FakeElement('div');
  // The page has had a box before; every outcome must replace it.
  container.append(new FakeElement('section'));
  return {
    container,
    done: showClinicAnnouncement(container, {
      fetchImpl: fetchImpl as never
    })
  };
}

const ok = (json: unknown) =>
  Promise.resolve({ ok: true, json: () => Promise.resolve(json) });

describe('showClinicAnnouncement', () => {
  it('shows a published announcement as plain text', async () => {
    const calls: Array<[string, RequestInit]> = [];
    const { container, done } = run((url, init) => {
      calls.push([url, init]);
      return ok({
        announcement: {
          title: '休診通知',
          body: '<b>下週一休診</b>\r\n\n週二照常',
          updatedAt: '2026-12-20T02:00:00.000Z'
        }
      });
    });
    await done;
    expect(container.children).toHaveLength(1);
    const [box] = container.children;
    expect(box?.className).toBe('clinic-announcement');
    expect(
      box?.children.map((child) => [child.tag, child.textContent])
    ).toEqual([
      ['strong', '休診通知'],
      ['p', '<b>下週一休診</b>'],
      ['p', '週二照常']
    ]);
    expect(calls[0]?.[0]).toBe('/v1/announcement');
    expect(calls[0]?.[1].credentials).toBe('omit');
    expect(calls[0]?.[1].signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    ['null', () => ok({ announcement: null })],
    ['an empty body', () => ok({ announcement: { title: '標題', body: '' } })],
    ['a wrong shape', () => ok({ announcement: { title: 3, body: 'x' } })],
    ['not an object', () => ok(null)],
    ['a server error', () => Promise.resolve({ ok: false, status: 500 })],
    [
      'unreadable JSON',
      () =>
        Promise.resolve({
          ok: true,
          json: () => Promise.reject(new SyntaxError('bad'))
        })
    ],
    ['a network failure', () => Promise.reject(new TypeError('offline'))],
    [
      'a timeout',
      () => Promise.reject(new DOMException('slow', 'TimeoutError'))
    ]
  ])('shows nothing, and no empty box, for %s', async (_label, respond) => {
    const { container, done } = run(respond);
    await expect(done).resolves.toBeUndefined();
    expect(container.children).toEqual([]);
  });
});
