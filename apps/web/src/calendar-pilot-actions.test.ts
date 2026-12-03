import { describe, expect, it, vi } from 'vitest';

import {
  createBookingHandoff,
  createCandidateReview,
  isLocked
} from './calendar-pilot-actions.js';

// Button and card stand-ins: attributes, text and the card the buttons sit
// in. No DOM needed.
function fakeCard() {
  const buttons: ReturnType<typeof fakeButton>[] = [];
  const card = {
    attributes: new Map<string, string>(),
    buttons,
    getAttribute(name: string) {
      return this.attributes.get(name) ?? null;
    },
    setAttribute(name: string, value: string) {
      this.attributes.set(name, value);
    },
    removeAttribute(name: string) {
      this.attributes.delete(name);
    },
    querySelectorAll: () => buttons
  };
  return card;
}

function fakeButton(label: string, card = fakeCard()) {
  const attributes = new Map<string, string>();
  const button = {
    card,
    textContent: label,
    disabled: false,
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    removeAttribute: (name: string) => attributes.delete(name),
    closest: () => card
  };
  card.buttons.push(button);
  return button;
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

  it('locks the other decision on the same card until the first one finishes', async () => {
    let finish: () => void = () => undefined;
    const { deps, review } = setup({
      request: vi.fn(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({});
          })
      )
    });
    const accept = fakeButton('採用 Google 的時間');
    const keep = fakeButton('保留診所的時間', accept.card);
    const pending = review(candidate, 'accept', {}, accept, wording);
    await vi.waitFor(() => expect(deps.request).toHaveBeenCalledOnce());
    expect(keep.getAttribute('aria-disabled')).toBe('true');
    // The other button neither asks for confirmation nor sends anything.
    await review(candidate, 'reject', {}, keep, {
      ...wording,
      confirm: { title: 't', detail: 'd', confirmLabel: 'c' }
    });
    expect(deps.confirmAction).not.toHaveBeenCalled();
    expect(deps.request).toHaveBeenCalledOnce();
    finish();
    await pending;
    expect(keep.getAttribute('aria-disabled')).toBeNull();
    expect(accept.getAttribute('data-pending')).toBeNull();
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

describe('a card with a decision in progress', () => {
  it('counts as locked through aria-disabled or the busy card, not only disabled', () => {
    const button = fakeButton('修正格式');
    expect(isLocked(button)).toBe(false);
    button.card.setAttribute('aria-busy', 'true');
    expect(isLocked(button)).toBe(true);
    const other = fakeButton('為合成患者甲建立預約');
    other.setAttribute('aria-disabled', 'true');
    expect(isLocked(other)).toBe(true);
    expect(isLocked({ ...fakeButton('x'), disabled: true })).toBe(true);
  });

  it('does not hand the candidate to the workbench while 標記已處理 is still sending', async () => {
    let finish: () => void = () => undefined;
    const { review } = setup({
      request: vi.fn(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({});
          })
      )
    });
    const handled = fakeButton('標記已處理');
    const createBooking = fakeButton('為合成患者甲建立預約', handled.card);
    const deps = {
      handoffToStaffWorkbench: vi.fn(() => Promise.resolve()),
      announce: vi.fn(),
      setAwaitingCandidate: vi.fn(),
      target: { dispatchEvent: vi.fn() }
    };
    const handOff = createBookingHandoff(deps);
    const pending = review(candidate, 'reject', {}, handled, wording);
    await vi.waitFor(() =>
      expect(handled.card.getAttribute('aria-busy')).toBe('true')
    );
    await handOff(candidate, createBooking);
    expect(createBooking.disabled).toBe(false);
    expect(deps.setAwaitingCandidate).not.toHaveBeenCalled();
    expect(deps.handoffToStaffWorkbench).not.toHaveBeenCalled();
    expect(deps.target.dispatchEvent).not.toHaveBeenCalled();
    finish();
    await pending;
  });
});
