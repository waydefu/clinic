import { describe, expect, it, vi } from 'vitest';

import { createCandidateReview } from './calendar-pilot-actions.js';

// A button stand-in: attributes, text and the card it sits in. No DOM needed.
function fakeButton(label: string) {
  const attributes = new Map<string, string>();
  const card = {
    attributes: new Map<string, string>(),
    setAttribute(name: string, value: string) {
      this.attributes.set(name, value);
    },
    removeAttribute(name: string) {
      this.attributes.delete(name);
    }
  };
  return {
    card,
    textContent: label,
    disabled: false,
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    removeAttribute: (name: string) => attributes.delete(name),
    closest: () => card
  };
}

const candidate = { candidateId: 'cand_synthetic_001', expectedVersion: 3 };
const wording = { pending: '正在核准…', done: '已核准。' };

function setup(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const deps = {
    request: vi.fn(() => Promise.resolve({})),
    idempotency: (prefix: string) => `${prefix}_synthetic`,
    confirmAction: vi.fn(() => Promise.resolve(true)),
    onDecided: vi.fn((_candidate: unknown, message: string) => {
      calls.push(message);
      return Promise.resolve();
    }),
    onFailed: vi.fn(() => Promise.resolve()),
    ...overrides
  };
  return { deps, calls, review: createCandidateReview(deps) };
}

describe('createCandidateReview', () => {
  it('says what is happening while the request runs, without disabling the focused button', async () => {
    let finish: () => void = () => undefined;
    const { deps, review } = setup({
      request: vi.fn(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({});
          })
      )
    });
    const button = fakeButton('新增忙碌時段');
    const pending = review(candidate, 'accept', {}, button, wording);
    await vi.waitFor(() => expect(deps.request).toHaveBeenCalledOnce());
    expect(button.textContent).toBe('正在核准…');
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.disabled).toBe(false);
    expect(button.card.attributes.get('aria-busy')).toBe('true');
    // A second press while busy sends nothing.
    await review(candidate, 'accept', {}, button, wording);
    expect(deps.request).toHaveBeenCalledOnce();
    finish();
    await pending;
    expect(deps.onDecided).toHaveBeenCalledWith(candidate, '已核准。', {});
    expect(button.textContent).toBe('新增忙碌時段');
    expect(button.getAttribute('aria-disabled')).toBeNull();
  });

  it('sends nothing when the confirmation is declined', async () => {
    const { deps, review } = setup({
      confirmAction: vi.fn(() => Promise.resolve(false))
    });
    const button = fakeButton('保留診所的時間');
    await review(candidate, 'reject', {}, button, {
      ...wording,
      confirm: { title: 't', detail: 'd', confirmLabel: 'c' }
    });
    expect(deps.confirmAction).toHaveBeenCalledOnce();
    expect(deps.request).not.toHaveBeenCalled();
    expect(button.textContent).toBe('保留診所的時間');
  });

  it('releases the same button and hands the error to the card on failure', async () => {
    const failure = Object.assign(new Error('服務暫時無法使用'), {
      status: 503
    });
    const { deps, review } = setup({
      request: vi.fn(() => Promise.reject(failure))
    });
    const button = fakeButton('新增忙碌時段');
    await review(candidate, 'accept', {}, button, wording);
    expect(deps.onFailed).toHaveBeenCalledWith(candidate, failure, button);
    expect(deps.onDecided).not.toHaveBeenCalled();
    expect(button.textContent).toBe('新增忙碌時段');
    expect(button.getAttribute('aria-disabled')).toBeNull();
    expect(button.card.attributes.has('aria-busy')).toBe(false);
  });

  it('posts the stored version and a fresh idempotency key', async () => {
    const { deps, review } = setup();
    await review(
      candidate,
      'resolve',
      { resolution: 'system' },
      fakeButton('保留診所的時間'),
      wording
    );
    expect(deps.request).toHaveBeenCalledWith(
      '/calendar/candidates/cand_synthetic_001/resolve',
      {
        method: 'POST',
        body: JSON.stringify({
          idempotencyKey: 'candidate_resolve_synthetic',
          expectedVersion: 3,
          resolution: 'system'
        })
      }
    );
  });
});
