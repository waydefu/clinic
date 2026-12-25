import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 重新載入模組＝重新整理頁面：記憶體沒了，只剩 sessionStorage。
async function loadPage() {
  vi.resetModules();
  return import('../public/modules/booking-retry-store.js');
}

const request = (change: Record<string, unknown> = {}) => ({
  url: '/v1/bookings',
  body: {
    idempotencyKey: `idem_${Math.random()}`,
    slotId: 'slot_retry_a',
    bookingKind: 'initial',
    patientNote: '合成備註',
    intake: {
      name: '合成王小明',
      phone: '0900000123',
      birthDate: '--05-20',
      nationality: 'domestic'
    },
    ...change
  }
});

describe('booking retry store', () => {
  const memory = new Map<string, string>();
  const storage = {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => memory.set(key, value),
    removeItem: (key: string) => memory.delete(key)
  };
  beforeEach(() => {
    memory.clear();
    vi.stubGlobal('sessionStorage', storage);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('hands the same key back after a reload, whatever the note says', async () => {
    const first = await loadPage();
    expect(await first.rememberSend(request(), 'key_a')).toEqual({
      key: 'key_a',
      settles: false
    });
    const second = await loadPage();
    expect(
      await second.rememberSend(request({ patientNote: '改過' }), 'key_b')
    ).toEqual({ key: 'key_a', settles: true });
  });

  it('leaves sends of the same page load to the caller: a changed note stays another request', async () => {
    const { rememberSend } = await loadPage();
    await rememberSend(request(), 'key_a');
    expect(
      (await rememberSend(request({ patientNote: '改過' }), 'key_b')).key
    ).toBe('key_b');
  });

  it('stores nothing the customer typed', async () => {
    const { rememberSend } = await loadPage();
    await rememberSend(request(), 'key_a');
    const saved = [...memory.values()].join();
    expect(JSON.parse(saved)).toEqual([
      {
        h: expect.stringMatching(/^[0-9a-f]{64}$/),
        k: 'key_a',
        at: expect.any(Number)
      }
    ]);
    for (const typed of ['合成', '0900000123', '05-20', 'domestic', 'slot_'])
      expect(saved).not.toContain(typed);
  });

  it.each([
    ['slotId', { slotId: 'slot_retry_b' }],
    ['phone', { intake: { ...request().body.intake, phone: '0900000124' } }]
  ])('uses the new key when the %s differs', async (_name, change) => {
    const first = await loadPage();
    await first.rememberSend(request(), 'key_a');
    const second = await loadPage();
    expect(await second.rememberSend(request(change), 'key_b')).toEqual({
      key: 'key_b',
      settles: false
    });
  });

  it('counts five minutes from the last send, then drops the record', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const page = await loadPage();
    await page.rememberSend(request(), 'key_a');
    now.mockReturnValue(1_000_000 + 240_000);
    await page.rememberSend(request(), 'key_a');
    now.mockReturnValue(1_000_000 + 480_000);
    const reloaded = await loadPage();
    expect((await reloaded.rememberSend(request(), 'key_b')).key).toBe('key_a');
    now.mockReturnValue(1_000_000 + 480_000 + 300_000);
    const late = await loadPage();
    expect((await late.rememberSend(request(), 'key_c')).key).toBe('key_c');
    expect([...memory.values()].join()).not.toContain('key_a');
  });

  it('drops an expired record as soon as the page loads, with no new send', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const first = await loadPage();
    await first.rememberSend(request(), 'key_a');
    now.mockReturnValue(1_000_000 + 299_999);
    await loadPage();
    expect(memory.has('bookingRetry')).toBe(true);
    now.mockReturnValue(1_000_000 + 300_000);
    await loadPage();
    expect(memory.has('bookingRetry')).toBe(false);
  });

  it('marks what is left when only part of the records expired', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const first = await loadPage();
    await first.rememberSend(request(), 'key_a');
    now.mockReturnValue(1_000_000 + 240_000);
    await first.rememberSend(request({ slotId: 'slot_retry_b' }), 'key_b');
    now.mockReturnValue(1_000_000 + 330_000);
    await loadPage();
    expect(JSON.parse(memory.get('bookingRetry')!)).toEqual([
      expect.objectContaining({ k: 'key_b', older: true })
    ]);
  });

  // 記錄已經清掉，但畫面的進度（bookingProgress 第三欄）還記得前一次沒有結果。
  it('still does not settle the earlier send after its record was dropped', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const first = await loadPage();
    await first.rememberSend(request(), 'key_a');
    memory.set('bookingProgress', 'service_snoring slot_retry_a 1000000');
    now.mockReturnValue(1_000_000 + 300_000);
    await loadPage();
    const second = await loadPage();
    const other = request({ slotId: 'slot_retry_b' });
    await second.rememberSend(other, 'key_b');
    const third = await loadPage();
    expect(await third.rememberSend(other, 'key_c')).toEqual({
      key: 'key_b',
      settles: false
    });
  });

  it('does not carry the mark past an earlier send that was settled', async () => {
    const first = await loadPage();
    await first.rememberSend(request(), 'key_a');
    memory.set('bookingProgress', 'service_snoring slot_retry_a 1');
    const second = await loadPage();
    expect(await second.rememberSend(request(), 'key_b')).toEqual({
      key: 'key_a',
      settles: true
    });
    second.forgetSend('key_a');
    const other = request({ slotId: 'slot_retry_b' });
    await second.rememberSend(other, 'key_c');
    const third = await loadPage();
    expect(await third.rememberSend(other, 'key_d')).toEqual({
      key: 'key_c',
      settles: true
    });
  });

  it('starting over clears every record and what was still open', async () => {
    const first = await loadPage();
    await first.rememberSend(request(), 'key_a');
    memory.set('bookingProgress', 'service_snoring slot_retry_a 1');
    const second = await loadPage();
    second.forgetAllSends();
    expect(memory.has('bookingRetry')).toBe(false);
    const other = request({ slotId: 'slot_retry_b' });
    await second.rememberSend(other, 'key_b');
    const third = await loadPage();
    expect((await third.rememberSend(other, 'key_c')).settles).toBe(true);
  });

  it('forgets a key once it has a definite answer', async () => {
    const { rememberSend, forgetSend } = await loadPage();
    await rememberSend(request(), 'key_a');
    forgetSend('key_a');
    expect(memory.size).toBe(0);
    expect((await rememberSend(request(), 'key_b')).key).toBe('key_b');
  });

  it('does not settle an earlier send with the answer to another one', async () => {
    const first = await loadPage();
    await first.rememberSend(request(), 'key_a');
    await first.rememberSend(request({ slotId: 'slot_retry_b' }), 'key_b');
    const second = await loadPage();
    expect(await second.rememberSend(request(), 'key_c')).toEqual({
      key: 'key_a',
      settles: false
    });
    // 這次載入後才送的那一筆，再送幾次也不代表更早的那一筆。
    const third = await loadPage();
    memory.clear();
    const other = request({ slotId: 'slot_retry_c' });
    await third.rememberSend(other, 'key_d');
    expect(await third.rememberSend(other, 'key_d')).toEqual({
      key: 'key_d',
      settles: false
    });
  });

  it.each([
    ['when that send has expired by the reload', 240_000],
    ['when that send had expired before this one', 310_000]
  ])(
    'does not settle an older unanswered send %s',
    async (_name, secondSendAt) => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      const other = request({ slotId: 'slot_retry_b' });
      const first = await loadPage();
      await first.rememberSend(request(), 'key_a');
      now.mockReturnValue(1_000_000 + secondSendAt);
      await first.rememberSend(other, 'key_b');
      now.mockReturnValue(1_000_000 + 330_000);
      const second = await loadPage();
      expect(await second.rememberSend(other, 'key_c')).toEqual({
        key: 'key_b',
        settles: false
      });
    }
  );

  it.each([
    ['storage is blocked', { sessionStorage: undefined }],
    ['hashing is unavailable', { crypto: {} }]
  ])('sends with its own key when %s', async (_name, globals) => {
    for (const [name, value] of Object.entries(globals))
      vi.stubGlobal(name, value);
    const { rememberSend, forgetSend, forgetAllSends } = await loadPage();
    expect(await rememberSend(request(), 'key_a')).toEqual({
      key: 'key_a',
      settles: false
    });
    expect(() => forgetSend('key_a')).not.toThrow();
    expect(() => forgetAllSends()).not.toThrow();
  });
});
