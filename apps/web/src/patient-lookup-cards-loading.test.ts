import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// patient-app.js 是頁面進入點，不能直接匯入；取出實際出貨的兩段原始碼來執行，
// 只把動態匯入換成可控制的 promise。真實瀏覽器的版本在 internal-test-booking.spec.ts。
const source = readFileSync(
  new URL('../public/patient-app.js', import.meta.url),
  'utf8'
);
function slice(from: string, to: string): string {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  if (start === -1 || end === -1) throw new Error(`找不到原始碼片段：${from}`);
  return source.slice(start, end);
}
const contexts = slice(
  'function capturePatientContext(',
  'function resetManagedContext('
);
const rendering = slice('let bookingCards;', '// 暫時性錯誤與名額被搶');
const lookupSubmit = source.indexOf("elements['booking-lookup-form'].addEv");
const actionStart = source.indexOf('action: async () => {', lookupSubmit);
const lookupAction = source
  .slice(actionStart, source.indexOf('onSuccess: async (result)', actionStart))
  .replace('action:', 'const lookupAction =')
  .replace(/,\s*$/, ';');

const CARD = '<article class="booking-lookup-card">卡片</article>';

function page() {
  let resolveCards!: (module: unknown) => void;
  let rejectCards!: (error: Error) => void;
  const cardsModule = new Promise((resolve, reject) => {
    resolveCards = resolve;
    rejectCards = reject;
  });
  const box = {
    innerHTML: '',
    replaceChildren() {
      this.innerHTML = '';
    },
    querySelector: () => null
  };
  const dialog = { open: true };
  const message = vi.fn();
  const request = vi.fn(() =>
    Promise.resolve({ appointments: [{ id: 'a1' }] })
  );
  const context: Record<string, any> = {
    elements: {
      'booking-lookup-results': box,
      'booking-management-dialog': dialog
    },
    message,
    client: { request },
    verification: {},
    apiMode: false,
    dataReady: false,
    CLINIC: { phoneDisplay: '02' },
    patientContextGeneration: 1,
    returnInvite: undefined,
    managedAppointments: [],
    assertRenderable: (html: string) => html,
    codeLabel: () => '',
    managedOperationPending: () => false,
    setTimeout: (run: () => void, ms: number) => setTimeout(run, ms),
    loadCardsModule: () => cardsModule
  };
  runInNewContext(
    `${contexts}\n${rendering}\n${lookupAction}\nObject.assign(globalThis, { renderManagedAppointments, lookupAction });`.replace(
      "import('./modules/patient-booking-cards.js')",
      'loadCardsModule()'
    ),
    context
  );
  return {
    box,
    context,
    dialog,
    message,
    request,
    cardsArrive: async () => {
      resolveCards({ managedCardHtml: () => CARD });
      await vi.advanceTimersByTimeAsync(0);
    },
    cardsFail: async () => {
      rejectCards(new Error('network'));
      await vi.advanceTimersByTimeAsync(0);
    }
  };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('looking up a booking while the cards module is still downloading', () => {
  it('sends the lookup at once and stops waiting for the cards after 3 seconds', async () => {
    const { context, request } = page();
    const done = vi.fn();
    context.lookupAction().then(done);
    expect(request).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2_900);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(done).toHaveBeenCalledWith({ appointments: [{ id: 'a1' }] });
  });

  it('finishes as soon as both the result and the cards are there', async () => {
    const { context, cardsArrive } = page();
    const done = vi.fn();
    context.lookupAction().then(done);
    await cardsArrive();
    expect(done).toHaveBeenCalledOnce();
  });

  it('applies the same limit when an existing booking is read afterwards', async () => {
    const { context, request } = page();
    context.apiMode = true;
    context.currentReturnSession = () => 's1';
    context.isContractBooking = () => true;
    const detail = { appointmentId: 'a1', status: 'confirmed', startsAt: 't' };
    const replies: unknown[] = [
      { outcome: 'existing', sessionId: 's1', appointmentId: 'a1' },
      detail
    ];
    request.mockImplementation(() => Promise.resolve(replies.shift() as never));
    const done = vi.fn();
    context.lookupAction().then(done);
    await vi.advanceTimersByTimeAsync(2_900);
    expect(request).toHaveBeenCalledTimes(2);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(done.mock.calls[0][0]).toMatchObject(detail);
  });

  it('reports a failed lookup without waiting for the cards', async () => {
    const { context, request } = page();
    request.mockRejectedValueOnce(new Error('offline'));
    const failed = vi.fn();
    context.lookupAction().catch(failed);
    await vi.advanceTimersByTimeAsync(0);
    expect(failed).toHaveBeenCalledOnce();
  });
});

describe('cards that arrive after the result message', () => {
  const found = () => {
    const view = page();
    view.context.managedAppointments = [{ id: 'a1' }];
    view.context.renderManagedAppointments();
    return view;
  };

  it('are drawn when the same lookup is still on screen', async () => {
    const { box, cardsArrive } = found();
    expect(box.innerHTML).toBe('');
    await cardsArrive();
    expect(box.innerHTML).toBe(CARD);
  });

  it('say so when they cannot be loaded', async () => {
    const { message, cardsFail } = found();
    await cardsFail();
    expect(message).toHaveBeenCalledOnce();
    expect(message.mock.calls[0][0]).toContain('無法顯示預約內容');
  });

  it.each(['cardsArrive', 'cardsFail'] as const)(
    'leave a later lookup alone (%s)',
    async (outcome) => {
      const view = found();
      view.context.patientContextGeneration += 1;
      view.box.innerHTML = '後一次查詢';
      await view[outcome]();
      expect(view.box.innerHTML).toBe('後一次查詢');
      expect(view.message).not.toHaveBeenCalled();
    }
  );

  it.each(['cardsArrive', 'cardsFail'] as const)(
    'leave a closed dialog alone (%s)',
    async (outcome) => {
      const view = found();
      view.dialog.open = false;
      await view[outcome]();
      expect(view.box.innerHTML).toBe('');
      expect(view.message).not.toHaveBeenCalled();
    }
  );
});
