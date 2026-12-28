import { describe, expect, it, vi } from 'vitest';

import {
  AcknowledgeCalendarTakeoverRequestSchema,
  CalendarTitlePrefillSchema
} from '@beauessence/contracts';

import {
  createBookingHandoff,
  createCandidateReview,
  createTakeoverHandoff,
  isLocked,
  lockButton
} from './calendar-pilot-actions.js';
import { acknowledgeTakeoverNotice } from '../public/modules/calendar-notices.js';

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
    // One text node, like a real button: the lock keeps it and puts it back.
    get childNodes() {
      return [this.textContent];
    },
    replaceChildren(...nodes: string[]) {
      this.textContent = nodes.join('');
    },
    disabled: false,
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    removeAttribute: (name: string) => attributes.delete(name),
    closest: () => card
  };
  card.buttons.push(button);
  return button;
}

it('puts the text back with the places where it may break', () => {
  // A break is a node of its own, which the text of the label does not tell.
  const hint = ['從清單', { localName: 'wbr' }, '拿掉'];
  let nodes: unknown[] = hint;
  const label = {
    get childNodes() {
      return nodes;
    },
    replaceChildren: (...next: unknown[]) => void (nodes = next),
    get textContent() {
      return nodes.filter((node) => typeof node === 'string').join('');
    },
    set textContent(text: string) {
      nodes = [text];
    }
  };
  const unlock = lockButton(fakeButton('都不是'), '正在打開…', label);
  expect(nodes).toEqual(['正在打開…']);
  unlock!();
  expect(nodes).toEqual(hint);
});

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
    expect(accept.getAttribute('aria-disabled')).toBeNull();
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

  it('sends the same key again only while the outcome is unknown', async () => {
    const answers: unknown[] = [
      new TypeError('Failed to fetch'),
      Object.assign(new Error('稍後再試'), { status: 503 }),
      Object.assign(new Error('稍後再試'), { status: 429 }),
      Object.assign(new Error('已更新'), { status: 409 }),
      {},
      {}
    ];
    const request = vi.fn((_path: string, _options: { body: string }) => {
      const answer = answers.shift();
      return answer instanceof Error
        ? Promise.reject(answer)
        : Promise.resolve(answer);
    });
    let count = 0;
    const { review } = setup({
      request,
      idempotency: (prefix: string) => `${prefix}_${++count}`
    });
    for (let press = 0; press < 5; press += 1)
      await review(candidate, 'accept', {}, fakeButton('採用'), wording);
    // Another decision on the same card is a request of its own.
    await review(candidate, 'reject', {}, fakeButton('保留'), wording);
    expect(
      request.mock.calls.map(
        ([, { body }]) =>
          (JSON.parse(body) as { idempotencyKey: string }).idempotencyKey
      )
    ).toEqual([
      // No answer, 503 and 429: it may have been written, so the same key.
      'candidate_accept_1',
      'candidate_accept_1',
      'candidate_accept_1',
      'candidate_accept_1',
      // 409 was a definite answer.
      'candidate_accept_2',
      'candidate_reject_3'
    ]);
  });
});

describe('a card with a decision in progress', () => {
  it('counts as locked through aria-disabled or the busy card, not only disabled', () => {
    const button = fakeButton('補上資料');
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

describe('taking over a hand-made event', () => {
  const prefill = {
    bookingKind: 'initial',
    serviceId: 'service_snoring',
    name: '合成患者甲',
    phoneDigits: '0912345678',
    birthMonthDay: '--03-08'
  };
  const fresh = {
    candidateId: 'cand_synthetic_001',
    startsAt: '2030-09-04T06:00:00.000Z',
    endsAt: '2030-09-04T06:30:00.000Z',
    titlePrefill: prefill
  };
  function takeoverSetup(overrides: Record<string, unknown> = {}) {
    const deps = {
      readCandidate: vi.fn(() => Promise.resolve(fresh)),
      blockOf: vi.fn(() => undefined),
      handoffToStaffWorkbench: vi.fn(() => Promise.resolve()),
      setAwaitingCandidate: vi.fn(),
      announce: vi.fn(),
      showError: vi.fn(),
      target: { dispatchEvent: vi.fn() },
      ...overrides
    };
    return { deps, takeOver: createTakeoverHandoff(deps) };
  }

  it('reads the candidate again and hands over only what the server said', async () => {
    // What the page reads is what the contract says a pre-fill is.
    expect(CalendarTitlePrefillSchema.safeParse(prefill).success).toBe(true);
    const { deps, takeOver } = takeoverSetup();
    const button = fakeButton('新增這筆預約');
    await takeOver(candidate, button);
    expect(deps.readCandidate).toHaveBeenCalledWith('cand_synthetic_001');
    expect(deps.setAwaitingCandidate).toHaveBeenCalledWith(
      'cand_synthetic_001'
    );
    const event = deps.target.dispatchEvent.mock.calls[0]![0] as CustomEvent;
    expect(event.type).toBe('beauessence:calendar-booking-takeover');
    expect(event.detail).toEqual({
      candidateId: 'cand_synthetic_001',
      startsAt: fresh.startsAt,
      prefill
    });
    // The page leaves; until it does, a second press sends nothing.
    await takeOver(candidate, button);
    expect(deps.target.dispatchEvent).toHaveBeenCalledOnce();
  });

  it('stays on the card and says why when the event can no longer be taken', async () => {
    const gone = takeoverSetup({
      readCandidate: vi.fn(() => Promise.resolve(undefined))
    });
    await gone.takeOver(candidate, fakeButton('新增這筆預約'));
    expect(gone.deps.showError.mock.calls[0]![1]).toContain('不在清單上');
    expect(gone.deps.target.dispatchEvent).not.toHaveBeenCalled();

    const used = takeoverSetup({
      blockOf: vi.fn(() => ({
        reason: '這個時段已經有人約了。',
        next: '請改約別的時段。'
      }))
    });
    await used.takeOver(candidate, fakeButton('新增這筆預約'));
    expect(used.deps.showError.mock.calls[0]![1]).toBe(
      '這個時段已經有人約了。請改約別的時段。'
    );
    expect(used.deps.handoffToStaffWorkbench).not.toHaveBeenCalled();
    expect(used.deps.setAwaitingCandidate).not.toHaveBeenCalled();

    const offline = takeoverSetup({
      readCandidate: vi.fn(() => Promise.reject(new Error('網路連線中斷。')))
    });
    const button = fakeButton('新增這筆預約');
    await offline.takeOver(candidate, button);
    expect(offline.deps.showError.mock.calls[0]![1]).toBeInstanceOf(Error);
    expect(button.getAttribute('aria-disabled')).toBeNull();
  });

  it('forgets the waiting candidate when the workbench handoff fails', async () => {
    const { deps, takeOver } = takeoverSetup({
      handoffToStaffWorkbench: vi.fn(() =>
        Promise.reject(new Error('請再登入一次。'))
      )
    });
    await takeOver(candidate, fakeButton('新增這筆預約'));
    expect(deps.setAwaitingCandidate).toHaveBeenLastCalledWith(undefined);
    expect(deps.announce).toHaveBeenCalledWith('請再登入一次。', 'error');
    expect(deps.target.dispatchEvent).not.toHaveBeenCalled();
  });

  // #865 r1-calendar-1：建議的客人也走接手，Google 日曆上才不會同一位客人兩格。
  it('hands a suggested customer over with the takeover flag only when the server will take the event', async () => {
    const suggested = {
      ...fresh,
      kind: 'unmatched',
      status: 'unmatched',
      titlePrefill: undefined,
      suggestedPatientId: 'patient_opaque_001',
      suggestedPatientName: '合成患者甲'
    };
    const flagOf = async (overrides: Record<string, unknown>) => {
      const { deps } = takeoverSetup(overrides);
      const button = fakeButton('為合成患者甲建立預約');
      await createBookingHandoff(deps)(candidate, button);
      const event = deps.target.dispatchEvent.mock.calls[0]?.[0] as
        CustomEvent | undefined;
      expect(event?.type).toBe('beauessence:calendar-booking-suggestion');
      return event?.detail;
    };
    expect(
      await flagOf({ readCandidate: () => Promise.resolve(suggested) })
    ).toEqual({
      candidateId: 'cand_synthetic_001',
      startsAt: fresh.startsAt,
      patientId: 'patient_opaque_001',
      patientName: '合成患者甲',
      takeover: true
    });
    for (const overrides of [
      {
        readCandidate: () => Promise.resolve(suggested),
        blockOf: () => ({ reason: '這一格不是 30 分鐘。', next: '' })
      },
      {
        readCandidate: () =>
          Promise.resolve({ ...suggested, status: 'conflict' })
      }
    ])
      expect(await flagOf(overrides)).toMatchObject({ takeover: false });
  });

  it('locks the whole card while the suggested customer is handed over', async () => {
    let answer: (value: unknown) => void = () => undefined;
    const { deps } = takeoverSetup({
      readCandidate: () =>
        new Promise((resolve) => {
          answer = resolve;
        })
    });
    const button = fakeButton('為合成患者甲建立預約');
    const handled = fakeButton('標記已處理', button.card);
    const pending = createBookingHandoff(deps)(candidate, button);
    expect(isLocked(handled)).toBe(true);
    answer(undefined);
    await pending;
    expect(deps.showError.mock.calls[0]![1]).toContain('不在清單上');
    expect(isLocked(handled)).toBe(false);
  });

  it('does nothing while another decision on the same card is sending', async () => {
    const { deps, takeOver } = takeoverSetup();
    const handled = fakeButton('標記已處理');
    const button = fakeButton('新增這筆預約', handled.card);
    handled.card.setAttribute('aria-busy', 'true');
    await takeOver(candidate, button);
    expect(deps.readCandidate).not.toHaveBeenCalled();
  });
});

describe('acknowledging a takeover notice', () => {
  it('posts to the notice of that appointment with a body the contract accepts', async () => {
    const request = vi.fn(() => Promise.resolve({}));
    await acknowledgeTakeoverNotice({ request }, 'apt_opaque_a');
    const [path, options] = request.mock.calls[0] as unknown as [
      string,
      { method: string; body: string }
    ];
    expect(path).toBe(
      '/appointments/calendar-takeover-notices/apt_opaque_a/acknowledge'
    );
    expect(options.method).toBe('POST');
    expect(
      AcknowledgeCalendarTakeoverRequestSchema.safeParse(
        JSON.parse(options.body)
      ).success
    ).toBe(true);
  });
});
