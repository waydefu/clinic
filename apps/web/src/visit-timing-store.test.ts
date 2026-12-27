import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { initialState, stagingRequest, storageKey } from '../public/store.js';

// 本機 store 與伺服器守同一條到診、爽約的時間規則（VISIT-TRANSITION-TIMING-2026-12-02）。
// 12:00 Asia/Taipei on 2030-01-02; that Taipei day starts at 2030-01-01T16:00Z.
const STARTS_AT = '2030-01-02T04:00:00.000Z';
const ID = 'appointment_test_visit_timing';

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => void values.delete(key),
    setItem: (key, value) => void values.set(key, value)
  };
}

function seed() {
  const state = initialState();
  state.workspace.authenticated = true;
  state.workspace.currentAccountId = 'admin_test_001';
  state.patients.push({
    id: 'patient_test_visit_timing',
    name: '合成測試患者'
  });
  state.appointments.push({
    id: ID,
    patientId: 'patient_test_visit_timing',
    startsAt: STARTS_AT,
    status: 'confirmed'
  });
  localStorage.setItem(storageKey, JSON.stringify(state));
}

const post = (step: string) =>
  stagingRequest(`/bookings/${ID}/${step}`, { method: 'POST', body: '{}' });
const status = () =>
  JSON.parse(localStorage.getItem(storageKey)!).appointments.find(
    (item: { id: string }) => item.id === ID
  ).status;

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage());
  vi.useFakeTimers({ toFake: ['Date'] });
  seed();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('local store visit timing', () => {
  it('rejects an arrival before the Taipei visit day and keeps the state', async () => {
    vi.setSystemTime(new Date('2030-01-01T15:59:59.000Z'));
    await expect(post('arrive')).rejects.toThrow('看診當天才能記到診。');
    expect(status()).toBe('confirmed');
  });

  it('rejects a no-show before the start and keeps the state', async () => {
    vi.setSystemTime(new Date('2030-01-02T03:59:59.000Z'));
    await expect(post('no-show')).rejects.toThrow('預約開始後才能標記爽約。');
    expect(status()).toBe('confirmed');
  });

  it('records an arrival on the visit day and a no-show after the start', async () => {
    vi.setSystemTime(new Date('2030-01-01T16:00:00.000Z'));
    await post('arrive');
    expect(status()).toBe('arrived');

    seed();
    vi.setSystemTime(new Date(STARTS_AT));
    await post('no-show');
    expect(status()).toBe('no_show');
  });
});
