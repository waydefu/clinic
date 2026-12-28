import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CreateAppointmentRequestSchema } from '@beauessence/contracts';
import { SERVICE_LABELS, STAFF_NOTE_TAG_LABELS } from '@beauessence/domain';

import {
  ApiClientError,
  createApiClient,
  httpTransportError,
  isInternalTestBookingEnabled,
  isUnknownBookingAddress
} from '../public/modules/api-client.js';
import {
  appointmentPage,
  appointmentPageLabels,
  renderAppointments
} from '../public/modules/admin-view.js';
import {
  BOOKING_NOTE_TAGS,
  BOOKABLE_ITEMS,
  MAX_BOOKING_ITEMS
} from '../public/modules/constants.js';
import {
  cardActions,
  renderCardBody
} from '../public/modules/appointment-card.js';
import {
  invalidateCalendarPilotAuthority,
  subscribeCalendarPilotClientAuthority
} from '../public/modules/calendar-pilot-authority.js';
import { editDraft } from '../public/modules/schedule-draft.js';
import { initialState } from '../public/modules/state-schema.js';
import {
  applyDeleteContractWrite,
  applyFollowUpContractWrite,
  clearInternalTestReturnSession,
  commitInternalTestBookingWrite,
  consumeNoteSaveFailure,
  createInternalTestBookingTransport,
  mergeServerFollowUps,
  mapInternalTestBookingRequest,
  refreshPublishedOccupancy,
  renewHeldKeys
} from '../public/modules/internal-test-booking-transport.js';

const UPCOMING = '/v1/bookings?range=upcoming';
const PAST = '/v1/bookings?range=past';
/** Staff only: unfinished visits older than the past week. */
const BACKLOG = ['overdue', 'undecided'].map(
  (range) => `/v1/bookings?range=${range}`
);
const emptyBookings = () =>
  Promise.resolve({
    ok: true,
    json: () => Promise.resolve({ appointments: [] })
  });

describe('return-patient context isolation', () => {
  afterEach(() => vi.unstubAllGlobals());

  function setup(pathname = '/booking') {
    const memory = new Map<string, string>();
    vi.stubGlobal('location', { pathname });
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => memory.set(key, value),
      removeItem: (key: string) => memory.delete(key)
    });
    const fetchImpl = vi.fn(
      (_url: string, _options: { headers: Record<string, string> }) =>
        Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ sessionId: 'synthetic_return_001' })
        })
    );
    const transport = createInternalTestBookingTransport({
      local: vi.fn(() => Promise.resolve({})),
      toError: httpTransportError,
      fetchImpl
    });
    return { memory, fetchImpl, transport };
  }

  const lookup = {
    method: 'POST',
    body: JSON.stringify({ phone: 'synthetic_phone', birthDate: '--01-01' })
  };

  it('keeps a verified session for legitimate return booking and self-service', async () => {
    const { transport, fetchImpl } = setup();
    await transport('/patient/bookings/lookup', lookup);
    await transport('/bookings', {
      method: 'POST',
      body: JSON.stringify({ bookingKind: 'follow_up' })
    });
    await transport('/bookings/synthetic_booking_001');
    await transport('/patient/bookings/synthetic_booking_001/self-cancel', {
      method: 'POST'
    });
    await transport('/patient/bookings/synthetic_booking_001/self-reschedule', {
      method: 'POST',
      body: JSON.stringify({ targetSlotId: 'synthetic_slot_002' })
    });
    expect(fetchImpl.mock.calls[0]?.[1]?.headers).not.toHaveProperty(
      'x-return-session'
    );
    for (const [, options] of fetchImpl.mock.calls.slice(1)) {
      expect(options?.headers).toHaveProperty(
        'x-return-session',
        'synthetic_return_001'
      );
    }
  });

  it('clears a previous return session before a new initial intake', async () => {
    const { transport, fetchImpl, memory } = setup();
    await transport('/patient/bookings/lookup', lookup);
    await transport('/bookings', {
      method: 'POST',
      body: JSON.stringify({
        bookingKind: 'initial',
        intake: { name: 'synthetic_person_002' }
      })
    });
    expect(fetchImpl.mock.calls[1]?.[1]?.headers).not.toHaveProperty(
      'x-return-session'
    );
    expect(memory.has('itrs')).toBe(false);
  });

  it('does not attach a return session to public or staff-only operations', async () => {
    const { transport, fetchImpl, memory } = setup();
    memory.set('itrs', 'synthetic_return_001');
    await transport('/slots');
    await transport('/schedule');
    await transport('/bookings/synthetic_booking_001/complete', {
      method: 'POST'
    });
    for (const [, options] of fetchImpl.mock.calls) {
      expect(options?.headers).not.toHaveProperty('x-return-session');
    }
    expect(memory.get('itrs')).toBe('synthetic_return_001');
  });

  it('clears return context when a staff transport is created', async () => {
    const { memory } = setup('/staff');
    memory.set('itrs', 'synthetic_return_001');
    const fetchImpl = vi.fn(
      (_url: string, _options: { headers: Record<string, string> }) =>
        Promise.resolve({ ok: true, json: () => Promise.resolve({}) })
    );
    const transport = createInternalTestBookingTransport({
      local: vi.fn(() => Promise.resolve({})),
      toError: httpTransportError,
      fetchImpl
    });
    await transport('/bookings/synthetic_booking_001');
    expect(memory.has('itrs')).toBe(false);
    expect(fetchImpl.mock.calls[0]?.[1]?.headers).not.toHaveProperty(
      'x-return-session'
    );
  });

  it('does not use patient credentials after the current page switches to staff', async () => {
    const { transport, fetchImpl, memory } = setup();
    memory.set('itrs', 'synthetic_return_001');
    vi.stubGlobal('location', { pathname: '/staff' });
    await transport('/bookings/synthetic_booking_001');
    expect(fetchImpl.mock.calls[0]?.[1]?.headers).not.toHaveProperty(
      'x-return-session'
    );
  });

  it('does not retain a previous identity when the next lookup fails', async () => {
    const { transport, fetchImpl, memory } = setup();
    memory.set('itrs', 'synthetic_return_001');
    fetchImpl.mockRejectedValueOnce(new Error('Synthetic lookup failure'));
    await expect(transport('/patient/bookings/lookup', lookup)).rejects.toThrow(
      'Synthetic lookup failure'
    );
    expect(memory.has('itrs')).toBe(false);
  });

  const rejectedResponse = (status: number, code = 'UNAUTHENTICATED') => ({
    ok: false,
    status,
    json: () => Promise.resolve({ error: { code } })
  });

  it.each([
    ['/bookings/synthetic_booking_001', {}],
    [
      '/bookings',
      { method: 'POST', body: JSON.stringify({ bookingKind: 'follow_up' }) }
    ],
    ['/patient/bookings/synthetic_booking_001/self-cancel', { method: 'POST' }],
    [
      '/patient/bookings/synthetic_booking_001/self-reschedule',
      {
        method: 'POST',
        body: JSON.stringify({ targetSlotId: 'synthetic_slot_002' })
      }
    ]
  ])(
    'expires current return context on an actual authenticated 401: %s',
    async (path, options) => {
      const { transport, fetchImpl, memory } = setup();
      memory.set('itrs', 'synthetic_return_001');
      fetchImpl.mockResolvedValueOnce(rejectedResponse(401) as never);
      await expect(transport(path, options)).rejects.toMatchObject({
        returnSessionExpired: true
      });
      expect(memory.has('itrs')).toBe(false);
    }
  );

  it.each([403, 429, 503])(
    'preserves a session for HTTP %s even when the body claims unauthenticated',
    async (status) => {
      const { transport, fetchImpl, memory } = setup();
      memory.set('itrs', 'synthetic_return_001');
      fetchImpl.mockResolvedValueOnce(rejectedResponse(status) as never);
      await expect(
        transport('/bookings/synthetic_booking_001')
      ).rejects.not.toHaveProperty('returnSessionExpired');
      expect(memory.get('itrs')).toBe('synthetic_return_001');
    }
  );

  it.each([
    [401, 'UNAUTHENTICATED', ['signed in']],
    [403, 'ACCOUNT_DISABLED', ['signed in']],
    [403, 'AUTHORIZATION_DENIED', []],
    [503, 'SERVICE_UNAVAILABLE', []]
  ])(
    'announces workbench:session-ended before it clears the sign-in, for HTTP %s %s',
    async (status, code, expected) => {
      const { transport, fetchImpl } = setup('/index.html');
      // The workbench signs itself out synchronously when the authority is
      // cleared, so a later event could not tell "expired" from "not signed in".
      let stateAtEvent = 'signed in';
      const unsubscribe = subscribeCalendarPilotClientAuthority(() => {
        stateAtEvent = 'already cleared';
      });
      const announced: string[] = [];
      vi.stubGlobal('dispatchEvent', (event: Event) => {
        expect(event.type).toBe('workbench:session-ended');
        announced.push(stateAtEvent);
      });
      fetchImpl.mockResolvedValueOnce(rejectedResponse(status, code) as never);
      await expect(
        transport('/bookings/synthetic_booking_001')
      ).rejects.toBeDefined();
      unsubscribe();
      expect(announced).toEqual(expected);
    }
  );

  it('leaves a newer sign-in alone when a request from before it is rejected late', async () => {
    const { transport, fetchImpl } = setup('/index.html');
    let rejectOld!: (response: never) => void;
    fetchImpl.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          rejectOld = resolve;
        })
    );
    const announced = vi.fn();
    vi.stubGlobal('dispatchEvent', announced);
    const late = expect(
      transport('/bookings/synthetic_booking_001')
    ).rejects.toBeDefined();
    invalidateCalendarPilotAuthority(); // 這中間重新登入了。
    const cleared = vi.fn();
    const unsubscribe = subscribeCalendarPilotClientAuthority(cleared);
    rejectOld(rejectedResponse(401) as never);
    await late;
    unsubscribe();
    expect(announced).not.toHaveBeenCalled();
    expect(cleared).not.toHaveBeenCalled();
  });

  it('leaves a sign-in alone when it happens while the clearing module is loading', async () => {
    const { transport, fetchImpl } = setup('/index.html');
    fetchImpl.mockResolvedValueOnce(rejectedResponse(401) as never);
    vi.stubGlobal('dispatchEvent', () => {
      // 通知之後才去載入清除登入的模組；載入的這段時間登入好了。
      queueMicrotask(invalidateCalendarPilotAuthority);
    });
    const removeItem = vi.spyOn(sessionStorage, 'removeItem');
    await expect(
      transport('/bookings/synthetic_booking_001')
    ).rejects.toBeDefined();
    expect(removeItem).not.toHaveBeenCalledWith('calPilotCsrf');
  });

  it('does not clear a new context on a late rejected old request', async () => {
    const { transport, fetchImpl, memory } = setup();
    memory.set('itrs', 'synthetic_return_old');
    let rejectOld!: (response: never) => void;
    fetchImpl.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          rejectOld = resolve;
        })
    );
    const oldRequest = transport('/bookings/synthetic_booking_001');
    const oldResult = expect(oldRequest).rejects.not.toHaveProperty(
      'returnSessionExpired'
    );
    await transport('/patient/bookings/lookup', lookup);
    rejectOld(rejectedResponse(401) as never);
    await oldResult;
    expect(memory.get('itrs')).toBe('synthetic_return_001');
  });

  it('never invalidates the return context for an unauthenticated public slots request', async () => {
    const { transport, fetchImpl, memory } = setup();
    memory.set('itrs', 'synthetic_return_001');
    fetchImpl.mockResolvedValueOnce(rejectedResponse(401) as never);
    await expect(transport('/slots')).rejects.not.toHaveProperty(
      'returnSessionExpired'
    );
    expect(memory.get('itrs')).toBe('synthetic_return_001');
  });

  it('does not reinstate an in-flight lookup after the flow is reset', async () => {
    const { transport, fetchImpl, memory } = setup();
    let finish!: (response: {
      ok: boolean;
      json: () => Promise<{ sessionId: string }>;
    }) => void;
    fetchImpl.mockImplementationOnce(
      () => new Promise((resolve) => (finish = resolve))
    );
    const pending = transport('/patient/bookings/lookup', lookup);
    const rejected = expect(pending).rejects.toMatchObject({
      name: 'AbortError'
    });
    clearInternalTestReturnSession();
    finish({
      ok: true,
      json: () => Promise.resolve({ sessionId: 'synthetic_return_001' })
    });
    await rejected;
    expect(memory.has('itrs')).toBe(false);
  });
});

const C1_LOCATION = {
  protocol: 'https:',
  hostname: 'beauessence-clinic-stg-c1a01.web.app',
  pathname: '/staff',
  search: '?internalTestBooking=1'
};

describe('isUnknownBookingAddress', () => {
  const at = (hostname: string, rest: object = {}) =>
    isUnknownBookingAddress({
      ...C1_LOCATION,
      pathname: '/booking',
      search: '',
      hostname,
      ...rest
    });

  it.each([
    ['the clinic address', C1_LOCATION.hostname],
    ['a local page', '127.0.0.1'],
    ['a local page by name', 'localhost'],
    [
      'the registered preview channel',
      'beauessence-clinic-staging--synthetic-review-a1b2c3d4.web.app'
    ]
  ])('knows %s', (_name, hostname) => {
    expect(at(hostname)).toBe(false);
  });

  it.each([
    [
      'the other default address',
      'beauessence-clinic-stg-c1a01.firebaseapp.com'
    ],
    [
      'an old preview channel',
      'beauessence-clinic-stg-c1a01--internal-preproduction-3u85hkcz.web.app'
    ],
    ['the preview project itself', 'beauessence-clinic-staging.web.app'],
    [
      'a look-alike',
      'beauessence-clinic-staging--synthetic-review-a1.web.app.example'
    ],
    ['somewhere else', 'unapproved.example'],
    ['no address', '']
  ])('does not know %s', (_name, hostname) => {
    expect(at(hostname)).toBe(true);
    expect(at(hostname, { search: '?internalTestBooking=1' })).toBe(true);
  });

  it('does not run the demo on the clinic address either', () => {
    expect(at(C1_LOCATION.hostname, { protocol: 'http:' })).toBe(true);
    expect(at(C1_LOCATION.hostname, { pathname: '/patient' })).toBe(true);
  });
});

describe('isInternalTestBookingEnabled', () => {
  it('rejects expired preview and sibling hosts even with a copied opt-in query', () => {
    for (const hostname of [
      'beauessence-clinic-stg-c1a01--internal-preproduction-3u85hkcz.web.app',
      'beauessence-clinic-stg-c1a01.firebaseapp.com',
      'beauessence-clinic-stg-c1a01--unapproved-channel.web.app',
      `${C1_LOCATION.hostname}.unapproved.example`,
      'beauessence.com.tw',
      'unapproved.web.app'
    ]) {
      expect(
        isInternalTestBookingEnabled({
          ...C1_LOCATION,
          hostname,
          search: '?internalTestBooking=1'
        })
      ).toBe(false);
    }
  });

  it('stays off without the query and on the forbidden preview host', () => {
    expect(
      isInternalTestBookingEnabled({
        protocol: 'https:',
        pathname: '/staff',
        port: '',
        hostname: '127.0.0.1',
        search: ''
      })
    ).toBe(false);
    expect(
      isInternalTestBookingEnabled({
        protocol: 'https:',
        pathname: '/staff',
        port: '',
        hostname: 'beauessence-clinic-staging.web.app',
        search: '?internalTestBooking=1'
      })
    ).toBe(false);
  });

  it('opts in with the explicit query, or automatically on the fixed C1 host', () => {
    expect(
      isInternalTestBookingEnabled({
        protocol: 'https:',
        pathname: '/staff',
        port: '',
        hostname: C1_LOCATION.hostname,
        search: '?internalTestBooking=1'
      })
    ).toBe(true);
    expect(
      isInternalTestBookingEnabled({
        protocol: 'https:',
        pathname: '/staff',
        port: '',
        hostname: 'beauessence-clinic-stg-c1a01.web.app',
        search: ''
      })
    ).toBe(true);
  });
});

describe('mapInternalTestBookingRequest', () => {
  it('sends the whole multi-select beside the primary serviceId', () => {
    const body = {
      slotId: 'slot_001',
      bookingKind: 'initial',
      itemIds: ['procedure_septum', 'procedure_soft_palate']
    };
    const sent = mapInternalTestBookingRequest('/bookings', 'POST', body)?.body;
    expect(sent.serviceId).toBe('procedure_septum');
    expect(sent.serviceIds).toEqual(body.itemIds);
    const single = mapInternalTestBookingRequest('/bookings', 'POST', {
      ...body,
      itemIds: ['procedure_septum']
    })?.body;
    expect(single).not.toHaveProperty('serviceIds');
  });

  it('sends the calendar candidate of a takeover, and only when there is one', () => {
    const takeover = mapInternalTestBookingRequest('/bookings', 'POST', {
      slotId: 'slot_001',
      itemIds: ['service_snoring'],
      bookingKind: 'initial',
      origin: 'staff',
      noticeChannel: 'front_desk',
      calendarCandidateId: 'candidate_alpha',
      patient: {
        name: '合成患者甲',
        phone: '0912345678',
        birthDate: '--03-08',
        nationality: 'domestic'
      }
    })?.body;
    expect(takeover).toMatchObject({ calendarCandidateId: 'candidate_alpha' });
    // The contract accepts exactly what the page sends.
    expect(CreateAppointmentRequestSchema.safeParse(takeover).success).toBe(
      true
    );
    expect(
      mapInternalTestBookingRequest('/bookings', 'POST', {
        slotId: 'slot_001',
        itemIds: ['service_snoring'],
        bookingKind: 'initial',
        calendarCandidateId: ''
      })?.body
    ).not.toHaveProperty('calendarCandidateId');
  });

  it('keeps the export labels identical to the workbench item list', () => {
    for (const { id, label } of BOOKABLE_ITEMS)
      expect(SERVICE_LABELS[id]).toBe(label);
  });

  // P16: staff can book what a patient can pick, up to the server's own limit.
  it('offers snoring to staff and stops at the contract item limit', () => {
    expect(BOOKABLE_ITEMS.map(({ label }) => label)).toContain('止鼾');
    const serviceIds = BOOKABLE_ITEMS.map(({ id }) => id);
    const accepts = (count: number) =>
      CreateAppointmentRequestSchema.shape.serviceIds.safeParse(
        serviceIds.slice(0, count)
      ).success;
    expect(serviceIds.length).toBeGreaterThan(MAX_BOOKING_ITEMS);
    expect(accepts(MAX_BOOKING_ITEMS)).toBe(true);
    expect(accepts(MAX_BOOKING_ITEMS + 1)).toBe(false);
  });

  it('keeps the export counter-note labels identical to the workbench tags', () => {
    expect(STAFF_NOTE_TAG_LABELS).toEqual(
      Object.fromEntries(BOOKING_NOTE_TAGS.map(({ id, label }) => [id, label]))
    );
  });

  it('maps create, cancel, reschedule and return lookup', () => {
    const create = mapInternalTestBookingRequest('/bookings', 'POST', {
      slotId: 'slot_001',
      itemIds: ['service_consult'],
      bookingKind: 'initial',
      patient: { fullName: 'must-not-leave-the-browser' }
    });
    expect(create).toMatchObject({
      url: '/v1/bookings',
      method: 'POST',
      body: {
        slotId: 'slot_001',
        serviceId: 'service_consult',
        bookingKind: 'initial'
      }
    });
    expect(create?.body).not.toHaveProperty('patient');
    expect(String(create?.body.idempotencyKey).length).toBeGreaterThanOrEqual(
      16
    );

    const accountless = mapInternalTestBookingRequest('/bookings', 'POST', {
      slotId: 'slot_001',
      itemIds: ['service_consult'],
      bookingKind: 'initial',
      intake: {
        name: '合成患者甲',
        phone: '0912000001',
        birthDate: '--01-15',
        nationality: 'domestic',
        privacyConsent: true
      }
    });
    expect(accountless?.body).toMatchObject({
      intake: {
        name: '合成患者甲',
        phone: '0912000001',
        birthDate: '--01-15',
        nationality: 'domestic',
        privacyConsent: true
      }
    });
    expect(accountless?.body).not.toHaveProperty('patient');
    expect(accountless?.body).not.toHaveProperty('onBehalfPatientId');
    expect(accountless?.body).not.toHaveProperty('patientNote');

    // F-1126-02：工作台代建不得把本機產生的 patient_001 當病患 id 送出，
    // 要改送 intake 讓伺服器寫入 patients 並回傳不透明 id。
    const staff = mapInternalTestBookingRequest('/bookings', 'POST', {
      slotId: 'slot_001',
      itemIds: ['service_consult'],
      bookingKind: 'initial',
      origin: 'staff',
      onBehalfPatientId: 'patient_001',
      noticeChannel: 'direct_message',
      patient: {
        name: '王小明',
        phone: '0912345678',
        birthDate: '--03-08',
        nationality: 'domestic'
      }
    });
    expect(staff?.body).toMatchObject({
      noticeChannel: 'direct_message',
      intake: {
        name: '王小明',
        phone: '0912345678',
        birthDate: '--03-08',
        nationality: 'domestic'
      }
    });
    expect(staff?.body.intake).not.toHaveProperty('privacyConsent');
    expect(
      mapInternalTestBookingRequest('/bookings', 'POST', {
        slotId: 'slot_001',
        itemIds: ['service_consult'],
        bookingKind: 'initial',
        noticeChannel: ''
      })?.body
    ).not.toHaveProperty('noticeChannel');
    expect(staff?.body).not.toHaveProperty('onBehalfPatientId');
    expect(staff?.body).not.toHaveProperty('patient');

    const withNote = mapInternalTestBookingRequest('/bookings', 'POST', {
      slotId: 'slot_001',
      itemIds: ['service_consult'],
      bookingKind: 'initial',
      patientNote: '  合成備註  '
    });
    expect(withNote?.body).toMatchObject({ patientNote: '合成備註' });
    expect(
      mapInternalTestBookingRequest('/bookings', 'POST', {
        slotId: 'slot_001',
        itemIds: ['service_consult'],
        bookingKind: 'initial',
        patientNote: '   '
      })?.body
    ).not.toHaveProperty('patientNote');

    expect(
      mapInternalTestBookingRequest(
        '/patient/bookings/appointment_001/self-cancel',
        'POST',
        {}
      )?.url
    ).toBe('/v1/bookings/appointment_001/cancel');
    expect(
      mapInternalTestBookingRequest(
        '/patient/bookings/appointment_001/self-reschedule',
        'POST',
        { targetSlotId: 'slot_002' }
      )
    ).toMatchObject({
      url: '/v1/bookings/appointment_001/reschedule',
      body: { targetSlotId: 'slot_002' }
    });
    expect(
      mapInternalTestBookingRequest(
        '/bookings/appointment_001/reschedule',
        'POST',
        { slotId: 'slot_staff_002' }
      )
    ).toMatchObject({
      url: '/v1/bookings/appointment_001/reschedule',
      body: { targetSlotId: 'slot_staff_002' }
    });
    expect(
      mapInternalTestBookingRequest('/patient/bookings/lookup', 'POST', {
        phone: '0912000001',
        birthDate: '--01-15'
      })
    ).toMatchObject({
      url: '/v1/return-lookup',
      method: 'POST',
      body: { phone: '0912000001', birthDate: '--01-15' }
    });
    expect(
      mapInternalTestBookingRequest('/patient/bookings/lookup', 'POST', {
        documentNumber: 'A123456789',
        birthDate: '--01-15'
      })
    ).toBeUndefined();
    expect(mapInternalTestBookingRequest('/state', 'GET', {})).toBeUndefined();
    expect(
      mapInternalTestBookingRequest('/bookings/appointment_001', 'GET')
    ).toEqual({
      url: '/v1/bookings/appointment_001',
      method: 'GET'
    });
    expect(
      mapInternalTestBookingRequest(
        '/bookings/appointment_001/arrive',
        'POST',
        {}
      )?.url
    ).toBe('/v1/bookings/appointment_001/arrive');
    expect(
      mapInternalTestBookingRequest(
        '/bookings/appointment_001/complete',
        'POST',
        {}
      )?.url
    ).toBe('/v1/bookings/appointment_001/complete');
    expect(
      mapInternalTestBookingRequest(
        '/bookings/appointment_001/no-show',
        'POST',
        {}
      )?.url
    ).toBe('/v1/bookings/appointment_001/no-show');
    expect(
      mapInternalTestBookingRequest(
        '/bookings/appointment_001/correct-no-show',
        'POST',
        { restoreTo: 'arrived', reasonCode: 'no_show_staff_error' }
      )
    ).toMatchObject({
      url: '/v1/bookings/appointment_001/correct-no-show',
      method: 'POST',
      body: {
        idempotencyKey: expect.stringMatching(/^idem_/),
        restoreTo: 'arrived',
        reasonCode: 'no_show_staff_error'
      }
    });
    expect(
      mapInternalTestBookingRequest(
        '/bookings/appointment_001/delete',
        'POST',
        {
          reasonCode: 'created_in_error',
          authorizationSecret: 'must-not-leave-the-browser'
        }
      )
    ).toMatchObject({
      url: '/v1/bookings/appointment_001/delete',
      method: 'POST',
      body: { reasonCode: 'created_in_error' }
    });
    expect(
      mapInternalTestBookingRequest(
        '/bookings/appointment_001/delete',
        'POST',
        {
          reasonCode: 'created_in_error',
          authorizationSecret: 'must-not-leave-the-browser'
        }
      )?.body
    ).not.toHaveProperty('authorizationSecret');
    // 刪除前先查要怎麼確認身分。
    expect(mapInternalTestBookingRequest('/staff-step-up', 'GET', {})).toEqual({
      url: '/v1/staff-step-up',
      method: 'GET'
    });
    expect(
      mapInternalTestBookingRequest('/bookings/appointment_001/notes', 'POST', {
        noteTags: ['same_day', 'same_day', 'overseas'],
        noteText: ' 請提早到 ',
        patientId: 'must-not-leave-the-browser'
      })
    ).toMatchObject({
      url: '/v1/bookings/appointment_001/notes',
      method: 'POST',
      body: { noteTags: ['same_day', 'overseas'], noteText: '請提早到' }
    });
    expect(
      mapInternalTestBookingRequest('/bookings/appointment_001/notes', 'POST', {
        noteTags: ['same_day']
      })?.body
    ).not.toHaveProperty('patientId');
    // The seen note is compared with the stored one, so it is not tidied.
    const seenNotes = {
      noteTags: ['overseas', 'same_day'],
      noteText: ' 舊備註 '
    };
    expect(
      mapInternalTestBookingRequest('/bookings/appointment_001/notes', 'POST', {
        noteTags: ['same_day'],
        noteText: '請提早到',
        seenNotes
      })?.body
    ).toMatchObject({ seenNotes });
    expect(
      mapInternalTestBookingRequest('/bookings/appointment_001/notes', 'POST', {
        noteTags: ['same_day']
      })?.body
    ).not.toHaveProperty('seenNotes');
    expect(
      mapInternalTestBookingRequest(
        '/bookings/appointment_001/complete-without-card',
        'POST',
        {}
      )
    ).toMatchObject({
      url: '/v1/bookings/appointment_001/complete-without-card',
      method: 'POST',
      body: { idempotencyKey: expect.any(String) }
    });
    expect(mapInternalTestBookingRequest('/slots', 'GET')).toEqual({
      url: '/v1/slots',
      method: 'GET'
    });
    expect(
      mapInternalTestBookingRequest('/schedule/publish', 'POST', {
        expectedVersion: 2,
        schedule: { timeZone: 'Asia/Taipei' }
      })
    ).toMatchObject({
      url: '/v1/schedule/publish',
      method: 'POST',
      body: {
        expectedVersion: 2,
        schedule: { timeZone: 'Asia/Taipei' }
      }
    });

    // A leftover test switch in the address once replaced the caller's schedule.
    vi.stubGlobal('location', {
      ...C1_LOCATION,
      search: '?internalTestBooking=1&stageFM11=1'
    });
    const typed = {
      expectedVersion: 7,
      schedule: { timeZone: 'Asia/Taipei', weeklyAvailability: [] }
    };
    expect(
      mapInternalTestBookingRequest('/schedule/publish', 'POST', typed)?.body
    ).toMatchObject(typed);

    const followUp = mapInternalTestBookingRequest(
      '/follow-ups/appointment_001',
      'POST',
      {
        status: 'required',
        dueDate: '2030-01-02',
        dueTime: '12:15',
        tags: ['reminder'],
        noteText: 'must-not-leave-the-browser',
        certificateCopies: 2,
        medicalRecordNumber: 'chart-only-local',
        managerId: 'manager_001'
      }
    );
    expect(followUp).toMatchObject({
      url: '/v1/bookings/appointment_001/follow-up',
      method: 'POST',
      body: {
        decision: 'required',
        dueDate: '2030-01-02',
        dueTime: '12:15'
      }
    });
    expect(followUp?.body).not.toHaveProperty('tags');
    expect(followUp?.body).not.toHaveProperty('noteText');
    expect(followUp?.body).not.toHaveProperty('certificateCopies');
    expect(followUp?.body).not.toHaveProperty('medicalRecordNumber');
    expect(followUp?.body).not.toHaveProperty('managerId');
    expect(followUp?.body).not.toHaveProperty('status');
    expect(
      mapInternalTestBookingRequest('/follow-ups/appointment_001', 'POST', {
        status: 'not_required'
      })
    ).toMatchObject({
      url: '/v1/bookings/appointment_001/follow-up',
      body: { decision: 'not_required' }
    });
    expect(
      mapInternalTestBookingRequest('/follow-ups/appointment_001', 'POST', {
        status: 'not_required'
      })?.body
    ).not.toHaveProperty('dueDate');
    expect(
      mapInternalTestBookingRequest('/follow-ups/appointment_001', 'POST', {
        status: 'required'
      })?.body
    ).toEqual(
      expect.objectContaining({
        decision: 'required'
      })
    );
    expect(
      mapInternalTestBookingRequest('/follow-ups/appointment_001', 'POST', {
        status: 'required'
      })?.body
    ).not.toHaveProperty('dueDate');
  });
});

describe('createInternalTestBookingTransport', () => {
  beforeEach(() => {
    const memory = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => memory.set(key, value),
      removeItem: (key: string) => memory.delete(key)
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('posts only the contract fields and returns the v1 body', async () => {
    const local = vi.fn();
    const fetchImpl = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            appointmentId: 'appointment_api_001',
            status: 'confirmed',
            startsAt: '2030-01-02T04:00:00.000Z',
            endsAt: '2030-01-02T04:30:00.000Z'
          })
      })
    );
    const transport = createInternalTestBookingTransport({
      local,
      toError: httpTransportError,
      fetchImpl,
      csrfToken: () => 'csrf_test_token',
      accessToken: () => 'id_token_test'
    });

    await expect(
      transport('/bookings', {
        method: 'POST',
        body: JSON.stringify({
          slotId: 'slot_001',
          itemIds: ['service_consult'],
          bookingKind: 'initial',
          patient: { fullName: 'must-not-leave-the-browser' }
        })
      })
    ).resolves.toEqual({
      appointmentId: 'appointment_api_001',
      status: 'confirmed',
      startsAt: '2030-01-02T04:00:00.000Z',
      endsAt: '2030-01-02T04:30:00.000Z'
    });
    expect(local).not.toHaveBeenCalled();
    const [, init] = fetchImpl.mock.calls[0] ?? [];
    const sent = JSON.parse(String(init?.body));
    expect(sent).toMatchObject({
      slotId: 'slot_001',
      serviceId: 'service_consult',
      bookingKind: 'initial'
    });
    expect(sent).not.toHaveProperty('patient');
    expect(init?.headers).toMatchObject({
      'X-CSRF-Token': 'csrf_test_token',
      Authorization: 'Bearer id_token_test'
    });
  });

  // 舊模式刪除預約（STAFF-STEP-UP-2026-12-17）。
  it('sends the fresh sign-in only as a header, never in the body or the stored retry key', async () => {
    const stored: string[] = [];
    vi.stubGlobal('sessionStorage', {
      getItem: () => null,
      setItem: (_key: string, value: string) => stored.push(value),
      removeItem: () => {}
    });
    const fetchImpl = vi.fn((_url: string, _init: RequestInit) =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ deleted: true })
      })
    );
    const transport = createInternalTestBookingTransport({
      local: vi.fn(),
      toError: httpTransportError,
      fetchImpl,
      csrfToken: () => 'csrf_test_token'
    });
    const remove = (options = {}) =>
      transport('/bookings/appointment_001/delete', {
        method: 'POST',
        body: JSON.stringify({ reasonCode: 'created_in_error' }),
        ...options
      });
    await remove({ reauthToken: 'reauth_token_alpha' });
    await remove();
    const [first, second] = fetchImpl.mock.calls.map(([, init]) => init);
    expect(first?.headers).toMatchObject({
      'x-reauth-id-token': 'reauth_token_alpha'
    });
    expect(first?.body as string).not.toContain('reauth_token_alpha');
    expect(stored.join()).not.toContain('reauth_token_alpha');
    expect(second?.headers).not.toHaveProperty('x-reauth-id-token');
  });

  it('asks the server which identity check a deletion needs', async () => {
    const local = vi.fn();
    const fetchImpl = vi.fn((_url: string) =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ mode: 'firebase' })
      })
    );
    const transport = createInternalTestBookingTransport({
      local,
      toError: httpTransportError,
      fetchImpl,
      csrfToken: () => 'csrf_test_token'
    });
    await expect(transport('/staff-step-up')).resolves.toEqual({
      mode: 'firebase'
    });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('/v1/staff-step-up');
    expect(local).not.toHaveBeenCalled();
  });

  it('saves the counter note right after a staff booking is created', async () => {
    const local = vi.fn();
    const fetchImpl = vi.fn();
    fetchImpl.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          appointmentId: 'appointment_api_001',
          status: 'confirmed',
          startsAt: '2030-01-02T04:00:00.000Z',
          endsAt: '2030-01-02T04:30:00.000Z'
        })
    });
    fetchImpl.mockResolvedValueOnce({
      ok: false,
      status: 503,
      json: () => ({})
    });
    const transport = createInternalTestBookingTransport({
      local,
      toError: httpTransportError,
      fetchImpl,
      csrfToken: () => 'csrf_test_token',
      accessToken: () => 'id_token_test'
    });

    await expect(
      transport('/bookings', {
        method: 'POST',
        body: JSON.stringify({
          slotId: 'slot_001',
          itemIds: ['service_consult'],
          bookingKind: 'initial',
          noteTags: ['same_day', 'same_day'],
          noteText: ' 請提早到 '
        })
      })
    ).resolves.toMatchObject({ appointmentId: 'appointment_api_001' });
    const [createUrl, createInit] = fetchImpl.mock.calls[0] ?? [];
    expect(createUrl).toBe('/v1/bookings');
    expect(JSON.parse(String(createInit?.body))).not.toHaveProperty('noteText');
    const [noteUrl, noteInit] = fetchImpl.mock.calls[1] ?? [];
    expect(noteUrl).toBe('/v1/bookings/appointment_api_001/notes');
    expect(JSON.parse(String(noteInit?.body))).toMatchObject({
      noteTags: ['same_day'],
      noteText: '請提早到',
      seenNotes: { noteTags: [], noteText: '' }
    });
    // 補存失敗不丟錯、不重複建立預約，但要留下旗標讓畫面提示櫃台補備註。
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(consumeNoteSaveFailure()).toBe(true);
    expect(consumeNoteSaveFailure()).toBe(false);
  });

  it('reports the booking as made when saving its note never answers, before the 30 s limit', async () => {
    vi.useFakeTimers();
    try {
      const signals: AbortSignal[] = [];
      // 建立本身就用掉 25 秒，備註那次一直沒有回應。
      const fetchImpl = vi.fn((url: string, init: { signal: AbortSignal }) =>
        url === '/v1/bookings'
          ? new Promise((resolve) =>
              setTimeout(
                () =>
                  resolve({
                    ok: true,
                    json: () =>
                      Promise.resolve({ appointmentId: 'appointment_api_001' })
                  }),
                25_000
              )
            )
          : new Promise(() => signals.push(init.signal))
      );
      const transport = createInternalTestBookingTransport({
        local: vi.fn(),
        toError: httpTransportError,
        fetchImpl
      });
      const answered = vi.fn();
      const created = transport('/bookings', {
        method: 'POST',
        body: JSON.stringify({
          slotId: 'slot_001',
          bookingKind: 'initial',
          noteText: '請提早到'
        })
      }).then(answered);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(answered).toHaveBeenCalledWith(
        expect.objectContaining({ appointmentId: 'appointment_api_001' })
      );
      await created;
      expect(signals[0]!.aborted).toBe(true);
      expect(consumeNoteSaveFailure()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports the schedule as published when re-reading the slots never answers, before the 30 s limit', async () => {
    vi.useFakeTimers();
    try {
      const schedule = initialState().schedule;
      // 發布本身就用掉 25 秒，之後重讀時段一直沒有回應。
      const fetchImpl = vi.fn((url: string) =>
        url === '/v1/schedule/publish'
          ? new Promise((resolve) =>
              setTimeout(
                () =>
                  resolve({
                    ok: true,
                    json: () => Promise.resolve({ publishedVersion: 4 })
                  }),
                25_000
              )
            )
          : new Promise(() => {})
      );
      const transport = createInternalTestBookingTransport({
        local: vi.fn(() => Promise.resolve({ scheduleDraft: schedule })),
        toError: httpTransportError,
        fetchImpl
      });
      const answered = vi.fn();
      void transport('/schedule/publish', {
        method: 'POST',
        body: JSON.stringify({ expectedVersion: 3, schedule })
      }).then(answered);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
        '/v1/schedule/publish',
        '/v1/slots'
      ]);
      expect(answered).toHaveBeenCalledWith({ publishedVersion: 4, slots: [] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses only server follow-up decisions and authoritative lineage', () => {
    const merged = mergeServerFollowUps(
      [
        { appointmentId: 'appointment_a', status: 'required', tags: ['x'] },
        { appointmentId: 'appointment_local_only', status: 'not_required' }
      ],
      [
        {
          appointmentId: 'appointment_a',
          patientId: 'patient_a',
          followUp: {
            decision: 'required',
            dueAt: '2030-01-02T04:15:00.000Z',
            recordedByRole: 'manager',
            current: true,
            scheduledAppointmentId: 'appointment_fu'
          }
        },
        {
          appointmentId: 'appointment_b',
          followUp: { decision: 'not_required', dueAt: null }
        },
        { appointmentId: 'appointment_c' }
      ]
    );
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({
      appointmentId: 'appointment_a',
      status: 'required',
      current: true,
      scheduledAppointmentId: 'appointment_fu',
      dueDate: '2030-01-02',
      dueTime: '12:15',
      followUpRecordedByRole: 'manager'
    });
    expect(merged[0]).not.toHaveProperty('tags');
    expect(merged[1]).toMatchObject({
      appointmentId: 'appointment_b',
      status: 'not_required',
      current: false
    });
    expect(merged[1]).not.toHaveProperty('dueDate');
  });

  it('queries by appointment id without a body', async () => {
    const local = vi.fn();
    const fetchImpl = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            appointmentId: 'appointment_api_001',
            status: 'confirmed',
            startsAt: '2030-01-02T04:00:00.000Z',
            endsAt: '2030-01-02T04:30:00.000Z'
          })
      })
    );
    const transport = createInternalTestBookingTransport({
      local,
      toError: httpTransportError,
      fetchImpl
    });

    await expect(transport('/bookings/appointment_api_001')).resolves.toEqual({
      appointmentId: 'appointment_api_001',
      status: 'confirmed',
      startsAt: '2030-01-02T04:00:00.000Z',
      endsAt: '2030-01-02T04:30:00.000Z'
    });
    expect(local).not.toHaveBeenCalled();
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe('/v1/bookings/appointment_api_001');
    expect(init?.method).toBe('GET');
    expect(init?.body).toBeUndefined();
  });

  it('fail-closes case assignment and local outbox demo writes', async () => {
    const local = vi.fn();
    const fetchImpl = vi.fn();
    const transport = createInternalTestBookingTransport({
      local,
      toError: httpTransportError,
      fetchImpl
    });

    await expect(
      transport('/case-assignments', {
        method: 'POST',
        body: JSON.stringify({
          appointmentId: 'appointment_001',
          managerId: 'manager_001'
        })
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    await expect(
      transport('/outbox/simulate', {
        method: 'POST',
        body: JSON.stringify({ fail: false })
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    await expect(
      transport('/outbox/requeue', {
        method: 'POST',
        body: JSON.stringify({ jobId: 'outbox_001' })
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(local).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    [
      409,
      'CONFLICT',
      '有 3 筆預約落在要關閉的時段（12/03 10:00、12/03 10:30、12/04 12:00），請先改期或取消。'
    ],
    [404, 'NOT_FOUND', '這位患者目前沒有回診資格（醫師尚未登錄需要回診）。']
  ])(
    'shows the server-provided reason message on a %d instead of the generic one',
    async (status, code, message) => {
      const fetchImpl = vi.fn(() =>
        Promise.resolve({
          ok: false,
          status,
          json: () =>
            Promise.resolve({
              error: { code, message, reason: 'X', correlationId: 'corr_r1' }
            })
        })
      );
      const transport = createInternalTestBookingTransport({
        local: vi.fn(() => Promise.resolve({ version: 8 })),
        toError: httpTransportError,
        fetchImpl
      });
      await expect(transport('/state')).rejects.toMatchObject({
        code,
        message,
        reason: 'X',
        retryable: false
      });
    }
  );

  it('rejects /state on a 503 read and maps the v1 error envelope', async () => {
    const local = vi.fn(() => Promise.resolve({ version: 8 }));
    const fetchImpl = vi.fn(() =>
      Promise.resolve({
        ok: false,
        status: 503,
        json: () =>
          Promise.resolve({
            error: {
              code: 'SERVICE_UNAVAILABLE',
              message: '服務暫時無法使用，請稍後再試。',
              correlationId: 'corr_gate'
            }
          })
      })
    );
    const transport = createInternalTestBookingTransport({
      local,
      toError: httpTransportError,
      fetchImpl
    });

    await expect(transport('/state')).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      retryable: true,
      correlationId: 'corr_gate'
    });
    expect(fetchImpl).toHaveBeenCalled();
    await expect(
      transport('/bookings', {
        method: 'POST',
        body: JSON.stringify({
          slotId: 'slot_001',
          itemIds: ['service_consult'],
          bookingKind: 'initial'
        })
      })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      retryable: true,
      correlationId: 'corr_gate'
    });
  });

  it('does not keep local slots when the published grid cannot be loaded', async () => {
    sessionStorage.setItem('calPilotCsrf', 'synthetic_csrf');
    const local = vi.fn(() =>
      Promise.resolve({ version: 8, slots: [{ id: 'local_slot' }] })
    );
    const fetchImpl = vi.fn(() =>
      Promise.resolve({
        ok: false,
        status: 401,
        json: () =>
          Promise.resolve({
            error: { code: 'UNAUTHENTICATED' }
          })
      })
    );
    const transport = createInternalTestBookingTransport({
      local,
      toError: httpTransportError,
      fetchImpl
    });
    await expect(transport('/state')).rejects.toMatchObject({
      code: 'UNAUTHENTICATED'
    });
    expect(sessionStorage.getItem('calPilotCsrf')).toBeNull();
    expect(local).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  const stateReadFailures: Array<{
    endpoint: string;
    label: string;
    status?: number;
    network?: boolean;
  }> = [
    { endpoint: '/v1/slots', label: 'slots HTTP 401', status: 401 },
    { endpoint: '/v1/slots', label: 'slots HTTP 403', status: 403 },
    { endpoint: '/v1/slots', label: 'slots HTTP 503', status: 503 },
    { endpoint: '/v1/slots', label: 'slots network failure', network: true },
    { endpoint: '/v1/schedule', label: 'schedule HTTP 401', status: 401 },
    { endpoint: '/v1/schedule', label: 'schedule HTTP 403', status: 403 },
    { endpoint: '/v1/schedule', label: 'schedule HTTP 503', status: 503 },
    {
      endpoint: '/v1/schedule',
      label: 'schedule network failure',
      network: true
    },
    { endpoint: UPCOMING, label: 'bookings HTTP 401', status: 401 },
    { endpoint: UPCOMING, label: 'bookings HTTP 403', status: 403 },
    { endpoint: UPCOMING, label: 'bookings HTTP 503', status: 503 },
    {
      endpoint: UPCOMING,
      label: 'bookings network failure',
      network: true
    }
  ];

  it.each(stateReadFailures)(
    'propagates $label from /state instead of returning local empties',
    async ({ endpoint, status, network }) => {
      const reads: string[] = [];
      const local = vi.fn(() =>
        Promise.resolve({
          version: 8,
          slots: [{ id: 'local_slot' }],
          appointments: [{ id: 'local_appointment' }]
        })
      );
      const fetchImpl = vi.fn((url: string) => {
        reads.push(url);
        if (url === endpoint) {
          if (network)
            return Promise.reject(new TypeError('synthetic network failure'));
          const code =
            status === 401
              ? 'UNAUTHENTICATED'
              : status === 403
                ? 'FORBIDDEN'
                : 'SERVICE_UNAVAILABLE';
          return Promise.resolve({
            ok: false,
            status,
            json: () =>
              Promise.resolve({
                error: { code, message: 'synthetic read failure' }
              })
          });
        }
        if (url === '/v1/slots') {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ slots: [] })
          });
        }
        if (url === '/v1/schedule') {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                publishedVersion: 1,
                publishedAt: '2030-01-01T00:00:00.000Z',
                schedule: initialState().schedule
              })
          });
        }
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ appointments: [] })
        });
      });
      const transport = createInternalTestBookingTransport({
        local,
        toError: httpTransportError,
        fetchImpl
      });

      await expect(transport('/state')).rejects.toMatchObject({
        name: network ? 'TypeError' : 'ApiClientError'
      });
      expect(local).toHaveBeenCalledOnce();
      const orderedReads = ['/v1/slots', '/v1/schedule', UPCOMING];
      // The past range and the backlog are read in parallel with the upcoming one.
      expect(reads).toEqual([
        ...orderedReads.slice(0, orderedReads.indexOf(endpoint) + 1),
        ...(endpoint === UPCOMING ? [PAST, ...BACKLOG] : [])
      ]);
    }
  );

  describe('public /booking page /state', () => {
    afterEach(() => vi.unstubAllGlobals());

    function publicSetup(returnSession?: string, status = 401) {
      const memory = new Map<string, string>();
      if (returnSession !== undefined) memory.set('itrs', returnSession);
      vi.stubGlobal('location', { pathname: '/booking' });
      vi.stubGlobal('sessionStorage', {
        getItem: (key: string) => memory.get(key) ?? null,
        setItem: (key: string, value: string) => memory.set(key, value),
        removeItem: (key: string) => memory.delete(key)
      });
      const reads: string[] = [];
      const fetchImpl = vi.fn(
        (url: string, _init?: { headers?: Record<string, string> }) => {
          reads.push(url);
          if (url.startsWith('/v1/bookings'))
            return Promise.resolve({
              ok: false,
              status,
              json: () =>
                Promise.resolve({
                  error: {
                    code:
                      status === 401 ? 'UNAUTHENTICATED' : 'SERVICE_UNAVAILABLE'
                  }
                })
            });
          if (url === '/v1/schedule')
            return Promise.resolve({
              ok: true,
              json: () =>
                Promise.resolve({
                  publishedVersion: 1,
                  publishedAt: '2030-01-01T00:00:00.000Z',
                  schedule: initialState().schedule
                })
            });
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ slots: [] })
          });
        }
      );
      const transport = createInternalTestBookingTransport({
        local: vi.fn(() => Promise.resolve({ version: 8, slots: [] })),
        toError: httpTransportError,
        fetchImpl
      });
      return { reads, transport, memory, fetchImpl };
    }

    it('loads /state without GET /v1/bookings when there is no return session', async () => {
      const { reads, transport } = publicSetup();
      await expect(transport('/state')).resolves.toMatchObject({
        appointments: []
      });
      expect(reads).toEqual(['/v1/slots', '/v1/schedule']);
    });

    it('authenticates both ranges and recovers anonymous availability on expiry', async () => {
      const { reads, transport, memory, fetchImpl } = publicSetup(
        'synthetic_return_001'
      );
      await expect(transport('/state')).resolves.toMatchObject({
        appointments: [],
        returnSessionExpired: true
      });
      expect(reads).toContain(UPCOMING);
      expect(memory.has('itrs')).toBe(false);
      for (const [url, init] of fetchImpl.mock.calls) {
        if (url.startsWith('/v1/bookings?'))
          expect(init?.headers).toHaveProperty(
            'x-return-session',
            'synthetic_return_001'
          );
        else expect(init?.headers).not.toHaveProperty('x-return-session');
      }
    });

    it('does not attach a newer identity to an older pagination cursor', async () => {
      const { transport, memory, fetchImpl } = publicSetup(
        'synthetic_return_old'
      );
      const originalFetch = fetchImpl.getMockImplementation()!;
      let finishPage!: (value: never) => void;
      let pageStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        pageStarted = resolve;
      });
      fetchImpl.mockImplementation((url, init) => {
        if (url === UPCOMING) {
          pageStarted();
          return new Promise((resolve) => {
            finishPage = resolve;
          });
        }
        if (url === PAST)
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ appointments: [] })
          } as never);
        return originalFetch(url, init);
      });
      const pending = transport('/state');
      await started;
      clearInternalTestReturnSession();
      memory.set('itrs', 'synthetic_return_new');
      finishPage({
        ok: true,
        headers: { get: () => 'synthetic_cursor_001' },
        json: () =>
          Promise.resolve({ appointments: [{ appointmentId: 'old_row' }] })
      } as never);
      await expect(pending).resolves.toMatchObject({ appointments: [] });
      expect(
        fetchImpl.mock.calls.filter(([url]) => url.includes('cursor='))
      ).toHaveLength(0);
      expect(memory.get('itrs')).toBe('synthetic_return_new');
    });

    it('does not mistake a service outage for an expired session', async () => {
      const { transport, memory } = publicSetup('synthetic_return_001', 503);
      await expect(transport('/state')).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE'
      });
      expect(memory.has('itrs')).toBe(true);
    });
  });

  it('keeps valid empty arrays from the four reads as a successful empty state', async () => {
    const local = vi.fn(() => Promise.resolve({ version: 8, slots: [] }));
    const fetchImpl = vi.fn((url: string) => {
      if (url === '/v1/slots') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ slots: [] })
        });
      }
      if (url === '/v1/schedule') {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              publishedVersion: 1,
              publishedAt: '2030-01-01T00:00:00.000Z',
              schedule: initialState().schedule
            })
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ appointments: [] })
      });
    });
    const transport = createInternalTestBookingTransport({
      local,
      toError: httpTransportError,
      fetchImpl
    });

    await expect(transport('/state')).resolves.toMatchObject({
      version: 8,
      slots: [],
      appointments: [],
      schedule: initialState().schedule,
      scheduleMeta: { publishedVersion: 1 }
    });
    // slots, schedule, the upcoming, past and two backlog lists, then the staff roster.
    expect(fetchImpl).toHaveBeenCalledTimes(7);
  });

  it('lets the server list replace inconsistent local appointments, and a timeout never looks like an empty list', async () => {
    const local = vi.fn(() =>
      Promise.resolve({
        version: 8,
        slots: [],
        appointments: [{ id: 'local_stale_appointment' }]
      })
    );
    const readsFor = (bookings: () => Promise<unknown>) =>
      vi.fn((url: string) => {
        if (url === UPCOMING) return bookings();
        if (url === PAST) return emptyBookings();
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              url === '/v1/slots'
                ? { slots: [] }
                : {
                    publishedVersion: 1,
                    publishedAt: '2030-01-01T00:00:00.000Z',
                    schedule: initialState().schedule
                  }
            )
        });
      });

    const served = createInternalTestBookingTransport({
      local,
      toError: httpTransportError,
      fetchImpl: readsFor(() =>
        Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              appointments: [
                {
                  appointmentId: 'server_appointment',
                  startsAt: '2030-01-01T02:00:00.000Z',
                  status: 'confirmed'
                }
              ]
            })
        })
      )
    });
    const listed = (await served('/state')) as {
      appointments: Array<{ id: string }>;
    };
    expect(listed.appointments.map((item) => item.id)).toEqual([
      'server_appointment'
    ]);

    const timedOut = createInternalTestBookingTransport({
      local,
      toError: httpTransportError,
      fetchImpl: readsFor(() =>
        Promise.reject(new DOMException('synthetic timeout', 'TimeoutError'))
      )
    });
    await expect(timedOut('/state')).rejects.toHaveProperty(
      'name',
      'TimeoutError'
    );
  });

  it('rejects a malformed published schedule before returning state', async () => {
    const snapshot = initialState();
    const local = vi.fn(() => Promise.resolve(snapshot));
    const fetchImpl = vi.fn((url: RequestInfo | URL) =>
      Promise.resolve(
        Response.json(
          url === '/v1/slots'
            ? { slots: [] }
            : url === '/v1/schedule'
              ? {
                  publishedVersion: 1,
                  publishedAt: '2030-01-01T00:00:00.000Z',
                  schedule: { timeZone: 'Asia/Taipei' }
                }
              : { appointments: [] }
        )
      )
    );
    const dependencies = { local, toError: httpTransportError, fetchImpl };
    const transport = createInternalTestBookingTransport(dependencies);

    await expect(transport('/state')).rejects.toThrow('營業時間設定無效');
    expect(snapshot.schedule).toEqual(initialState().schedule);
  });

  it('omits cookies on the public booking path so staff sessions stay separated', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ slots: [] })
      })
    );
    const transport = createInternalTestBookingTransport({
      local: () => Promise.resolve({}),
      toError: httpTransportError,
      fetchImpl,
      credentials: 'omit',
      csrfToken: () => undefined,
      accessToken: () => undefined
    });
    await transport('/slots');
    expect(fetchImpl).toHaveBeenCalledWith(
      '/v1/slots',
      expect.objectContaining({
        method: 'GET',
        credentials: 'omit'
      })
    );
    const headers = fetchImpl.mock.calls[0]?.[1]?.headers ?? {};
    expect(headers['X-CSRF-Token']).toBeUndefined();
    expect(headers.Authorization).toBeUndefined();
  });

  it('does not restore synthetic slots after a local workspace snapshot', async () => {
    const local = vi.fn(() =>
      Promise.resolve({
        version: 8,
        appointments: [{ id: 'appointment_local_001' }],
        slots: [{ id: 'local_slot' }]
      })
    );
    const fetchImpl = vi.fn(() =>
      Promise.resolve({
        ok: false,
        status: 401,
        json: () =>
          Promise.resolve({
            error: { code: 'UNAUTHENTICATED' }
          })
      })
    );
    const transport = createInternalTestBookingTransport({
      local,
      toError: httpTransportError,
      fetchImpl
    });
    await expect(
      transport('/workspace/login', {
        method: 'POST',
        body: JSON.stringify({ username: 'admin', password: 'secret' })
      })
    ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(local).toHaveBeenCalledOnce();
  });

  it('overlays listed slots onto local /state when the gate answers', async () => {
    const local = vi.fn(() =>
      Promise.resolve({ version: 8, slots: [{ id: 'local_slot' }] })
    );
    const fetchImpl = vi.fn((url) => {
      if (url === '/v1/slots') {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              slots: [
                {
                  slotId: 'slot_20300102_1200',
                  kind: 'initial',
                  startsAt: '2030-01-02T04:00:00.000Z',
                  endsAt: '2030-01-02T04:30:00.000Z',
                  available: true
                }
              ]
            })
        });
      }
      if (String(url) === PAST) return emptyBookings();
      if (String(url).startsWith('/v1/bookings')) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              appointments: [
                {
                  appointmentId: 'appointment_api_001',
                  status: 'confirmed',
                  startsAt: '2030-01-02T04:00:00.000Z',
                  endsAt: '2030-01-02T04:30:00.000Z',
                  bookingKind: 'initial',
                  slotId: 'slot_20300102_1200',
                  patientId: 'patient_opaque_001',
                  intakeNationality: 'foreign'
                }
              ]
            })
        });
      }
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            publishedVersion: 1,
            publishedAt: '2029-12-15T09:00:00.000Z',
            schedule: initialState().schedule
          })
      });
    });
    const transport = createInternalTestBookingTransport({
      local,
      toError: httpTransportError,
      fetchImpl
    });
    await expect(transport('/state')).resolves.toMatchObject({
      version: 8,
      slots: [
        {
          id: 'slot_20300102_1200',
          kind: 'initial',
          startsAt: '2030-01-02T04:00:00.000Z'
        }
      ],
      appointments: [
        {
          id: 'appointment_api_001',
          status: 'confirmed',
          slotId: 'slot_20300102_1200',
          patientId: 'patient_opaque_001',
          intakeNationality: 'foreign'
        }
      ],
      schedule: initialState().schedule,
      scheduleMeta: { publishedVersion: 1 }
    });
  });

  it('does not leave publish without an occupancy list when the grid cannot be loaded', async () => {
    const local = vi.fn();
    const fetchImpl = vi.fn((url) => {
      if (url === '/v1/schedule/publish') {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              publishedVersion: 1,
              publishedAt: '2029-12-15T09:00:00.000Z',
              schedule: initialState().schedule
            })
        });
      }
      return Promise.resolve({
        ok: false,
        status: 401,
        json: () => Promise.resolve({ error: { code: 'UNAUTHENTICATED' } })
      });
    });
    const transport = createInternalTestBookingTransport({
      local,
      toError: httpTransportError,
      fetchImpl
    });
    await expect(
      transport('/schedule/publish', {
        method: 'POST',
        body: JSON.stringify({
          expectedVersion: 0,
          schedule: { timeZone: 'Asia/Taipei' }
        })
      })
    ).resolves.toMatchObject({
      publishedVersion: 1,
      slots: []
    });
    // 發布只走 /v1；本機只被讀草稿（取根據版本、決定要不要清旗標），不會退回本機發布。
    expect(local.mock.calls).toEqual([['/state'], ['/state']]);
  });

  // AUD-13：伺服器依 BOOKING-NOTE-STORAGE-2026-09-29 只在櫃台清單回傳患者備註；
  // 工作臺 transport 把清單列映射成本機形狀時沒帶這一欄，備註在這裡被丟掉，
  // 工作臺的渲染器（早已會顯示 appointment.patientNote）永遠看不到它。
  describe('staff clinic list (AUD-13)', () => {
    const SYNTHETIC_NOTE = '合成備註：想問術後照護';
    const HOSTILE_NOTE = '<img src=x onerror=alert(1)>合成備註';

    function stateWithListedNotes(
      notes: Array<string | undefined>,
      identityReviewValues: unknown[] = [],
      patientBlocks: unknown[] = [],
      overrides: Array<Record<string, unknown> | undefined> = []
    ) {
      const local = vi.fn(() => Promise.resolve({ version: 8, slots: [] }));
      const fetchImpl = vi.fn((url) => {
        if (url === '/v1/slots') {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ slots: [] })
          });
        }
        if (url === '/v1/schedule') {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                publishedVersion: 1,
                publishedAt: '2030-01-01T00:00:00.000Z',
                schedule: initialState().schedule
              })
          });
        }
        if (url === PAST) return emptyBookings();
        if (url === UPCOMING) {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                appointments: notes.map((patientNote, index) => ({
                  appointmentId: `appointment_api_00${index + 1}`,
                  status: 'confirmed',
                  startsAt: '2030-01-02T04:00:00.000Z',
                  endsAt: '2030-01-02T04:30:00.000Z',
                  bookingKind: 'initial',
                  ...overrides[index],
                  slotId: `slot_20300102_120${index}`,
                  patientId: `patient_opaque_00${index + 1}`,
                  ...(patientNote === undefined ? {} : { patientNote }),
                  ...(patientBlocks[index] === undefined
                    ? {}
                    : { patient: patientBlocks[index] }),
                  ...(identityReviewValues[index] === undefined
                    ? {}
                    : { identityReviewRequired: identityReviewValues[index] }),
                  ...(identityReviewValues[index] === true
                    ? {
                        pendingArchivedPatientIds: [
                          'patient_private_archived_001'
                        ]
                      }
                    : {})
                }))
              })
          });
        }
        return Promise.resolve({
          ok: false,
          status: 404,
          json: () => Promise.resolve({ error: { code: 'NOT_FOUND' } })
        });
      });
      return createInternalTestBookingTransport({
        local,
        toError: httpTransportError,
        fetchImpl
      })('/state');
    }

    it('keeps the patient note on the mapped appointment and omits it when absent', async () => {
      const state: any = await stateWithListedNotes([
        SYNTHETIC_NOTE,
        undefined,
        ''
      ]);
      expect(state.appointments[0].patientNote).toBe(SYNTHETIC_NOTE);
      expect(state.appointments[1]).not.toHaveProperty('patientNote');
      expect(state.appointments[2]).not.toHaveProperty('patientNote');
    });

    it('computes overdue tasks from the server list (C-07)', async () => {
      const state: any = await stateWithListedNotes(
        [undefined, undefined, undefined, undefined],
        [],
        [],
        [
          { startsAt: '2020-01-02T04:00:00.000Z' },
          {},
          {},
          { startsAt: '2020-01-02T04:00:00.000Z', status: 'completed' }
        ]
      );
      expect(state.tasks.overdueArrivals).toEqual(['appointment_api_001']);
    });

    it('keeps patientCancelledAt only on patient self-cancellations (C-07)', async () => {
      const stamp = new Date().toISOString();
      const state: any = await stateWithListedNotes(
        [undefined, undefined, undefined],
        [],
        [],
        [
          { status: 'cancelled', patientCancelledAt: stamp },
          { status: 'cancelled' },
          { status: 'cancelled', patientCancelledAt: 'not-a-time' }
        ]
      );
      expect(state.appointments[0].patientCancelledAt).toBe(stamp);
      expect(state.appointments[1]).not.toHaveProperty('patientCancelledAt');
    });

    it('turns the listed patient block into state.patients entries', async () => {
      const state: any = await stateWithListedNotes(
        [undefined, undefined],
        [],
        [{ name: '測試甲', phone: '0900000001' }, undefined]
      );
      expect(state.patients).toEqual([
        { id: 'patient_opaque_001', name: '測試甲', phone: '0900000001' }
      ]);
    });

    it('renders the listed note as inert text in the staff list', async () => {
      const state: any = await stateWithListedNotes([HOSTILE_NOTE]);
      const render: any = initialState();
      render.appointments = state.appointments;
      const html = renderAppointments(render, {
        status: 'all',
        kind: 'all',
        query: ''
      });
      // the row says only that the patient left a message; the card shows the text, inert
      expect(html).toContain('客人留言');
      expect(html).not.toContain('<img');
      const card = renderCardBody(render, render.appointments[0]);
      expect(card).toContain('&lt;img src=x onerror=alert(1)&gt;合成備註');
      expect(card).not.toContain('<img');
    });

    it('maps and renders only a true identity review flag, not private archived refs', async () => {
      const state: any = await stateWithListedNotes(
        [undefined, undefined, undefined, undefined],
        [true, undefined, false, ' true']
      );
      expect(state.appointments[0]).toMatchObject({
        id: 'appointment_api_001',
        patientId: 'patient_opaque_001',
        identityReviewRequired: true
      });
      for (const appointment of state.appointments.slice(1)) {
        expect(appointment).not.toHaveProperty('identityReviewRequired');
      }
      expect(state.appointments[0]).not.toHaveProperty(
        'pendingArchivedPatientIds'
      );

      const render: any = initialState();
      render.appointments = state.appointments;
      const html = renderAppointments(render, {
        status: 'all',
        kind: 'all',
        query: ''
      });
      expect(html.match(/待櫃台確認/g)).toHaveLength(1);
      expect(html).not.toContain('patient_private_archived_001');
    });
  });
});

// F-1201-17／web-workbench-3-2：線上模式的本機 state.schedule 是瀏覽器預設，
// 不是伺服器的已發布版本。草稿「有沒有改」必須以使用者編輯過、且與已發布版本
// 不同來判斷；發布成功後旗標要清掉，之後別人發布的版本才會成為新草稿。
describe('online schedule draft against the published schedule', () => {
  afterEach(() => vi.unstubAllGlobals());

  const withException = (date: string) => ({
    ...initialState().schedule,
    dateExceptions: [{ date, kind: 'closed' }]
  });

  function onlineStaff(
    published: () => Record<string, unknown>,
    publishGate: Promise<unknown> = Promise.resolve(),
    {
      scheduleGate = () => undefined as Promise<unknown> | undefined,
      publishStatus = () => 200
    } = {}
  ) {
    const memory = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => memory.set(key, value),
      removeItem: (key: string) => memory.delete(key)
    });
    const state: any = initialState();
    state.workspace.authenticated = true;
    const local = vi.fn((path: string, options: any = {}) =>
      Promise.resolve(
        path === '/state'
          ? structuredClone(state)
          : editDraft(
              state,
              path,
              options.body === undefined ? {} : JSON.parse(options.body),
              (value: any) => structuredClone(value)
            )
      )
    );
    const publishBodies: any[] = [];
    let scheduleReads = 0;
    const fetchImpl = vi.fn(async (url: string, init: any = {}) => {
      if (url === '/v1/schedule/publish') {
        publishBodies.push(JSON.parse(init.body));
        await publishGate;
        const status = publishStatus();
        if (status !== 200)
          return {
            ok: false,
            status,
            json: () => Promise.resolve({ error: { code: 'INTERNAL_ERROR' } })
          };
      }
      if (url === '/v1/schedule') {
        scheduleReads += 1;
        await scheduleGate();
      }
      const json =
        url === '/v1/slots'
          ? { slots: [] }
          : url === '/v1/schedule' || url === '/v1/schedule/publish'
            ? published()
            : { appointments: [] };
      return { ok: true, json: () => Promise.resolve(json) };
    });
    const transport = createInternalTestBookingTransport({
      local,
      toError: httpTransportError,
      fetchImpl
    });
    return {
      state,
      local,
      transport,
      publishBodies,
      scheduleReads: () => scheduleReads
    };
  }

  const version = (publishedVersion: number, schedule: unknown) => ({
    publishedVersion,
    publishedAt: '2030-01-01T00:00:00.000Z',
    schedule
  });
  const post = (body: unknown) => ({
    method: 'POST',
    body: JSON.stringify(body)
  });
  function gate() {
    let open: (value?: unknown) => void = () => undefined;
    const promise = new Promise((resolve) => {
      open = resolve;
    });
    return { promise, open };
  }

  it('keeps a deleted date exception deleted when the draft equals the local default', async () => {
    const server = withException('2030-01-02');
    const { transport } = onlineStaff(() => ({
      publishedVersion: 3,
      publishedAt: '2030-01-01T00:00:00.000Z',
      schedule: server
    }));
    const loaded: any = await transport('/state');
    expect(loaded.scheduleDraft.dateExceptions).toHaveLength(1);
    expect(loaded.scheduleMeta.draftDirty).toBe(false);

    // 主管刪掉唯一的例外：草稿恰好等於本機預設。
    await transport('/schedule/draft', {
      method: 'POST',
      body: JSON.stringify({ ...loaded.scheduleDraft, dateExceptions: [] })
    });

    const reloaded: any = await transport('/state');
    expect(reloaded.scheduleDraft.dateExceptions).toEqual([]);
    expect(reloaded.scheduleMeta.draftDirty).toBe(true);
    expect(reloaded.schedule.dateExceptions).toHaveLength(1);
  });

  it('treats an edited draft that matches the published version as clean', async () => {
    const server = withException('2030-01-02');
    const { transport } = onlineStaff(() => ({
      publishedVersion: 3,
      publishedAt: '2030-01-01T00:00:00.000Z',
      schedule: server
    }));
    // 工作臺開機一定先讀 /state；草稿的根據版本從那裡來。
    await transport('/state');
    await transport('/schedule/draft', {
      method: 'POST',
      body: JSON.stringify(server)
    });
    const reloaded: any = await transport('/state');
    expect(reloaded.scheduleMeta.draftDirty).toBe(false);
    expect(reloaded.scheduleDraft).toEqual(server);
  });

  it('clears the draft after an online publish so a later publish becomes the draft', async () => {
    let published: Record<string, unknown> = {
      publishedVersion: 3,
      publishedAt: '2030-01-01T00:00:00.000Z',
      schedule: initialState().schedule
    };
    const { local, transport } = onlineStaff(() => published);
    await transport('/state');
    const mine = withException('2030-01-02');
    await transport('/schedule/draft', {
      method: 'POST',
      body: JSON.stringify(mine)
    });
    published = {
      publishedVersion: 4,
      publishedAt: '2030-01-01T01:00:00.000Z',
      schedule: mine
    };
    await transport('/schedule/publish', {
      method: 'POST',
      body: JSON.stringify({ expectedVersion: 3, schedule: mine })
    });
    expect(local).toHaveBeenCalledWith('/schedule/discard', {
      method: 'POST'
    });
    const afterPublish: any = await transport('/state');
    expect(afterPublish.scheduleMeta.draftDirty).toBe(false);

    // 另一位主管再發布一次：草稿要跟上，不可停在自己上次的版本。
    const theirs = withException('2030-01-09');
    published = {
      publishedVersion: 5,
      publishedAt: '2030-01-01T02:00:00.000Z',
      schedule: theirs
    };
    const later: any = await transport('/state');
    expect(later.scheduleMeta.draftDirty).toBe(false);
    expect(later.scheduleDraft).toEqual(theirs);
  });

  // SCHEDULE-CLOSURE-2026-12-17
  it('counts a closure as a change, posts it, and is clean again after publishing', async () => {
    const base = { ...initialState().schedule, closures: [] };
    const withClosure = {
      ...base,
      closures: [
        {
          date: '2030-01-02',
          startLocalTime: '14:00',
          endLocalTime: '15:00',
          reason: 'meeting'
        }
      ]
    };
    let published: Record<string, unknown> = version(3, base);
    const { transport, publishBodies } = onlineStaff(() => published);
    const loaded: any = await transport('/state');
    expect(loaded.scheduleMeta.draftDirty).toBe(false);

    await transport('/schedule/draft', post(withClosure));
    const dirty: any = await transport('/state');
    expect(dirty.scheduleMeta.draftDirty).toBe(true);
    expect(dirty.scheduleDraft.closures).toEqual(withClosure.closures);

    published = version(4, withClosure);
    await transport(
      '/schedule/publish',
      post({ expectedVersion: 3, schedule: dirty.scheduleDraft })
    );
    expect(publishBodies[0].schedule.closures).toEqual(withClosure.closures);
    const clean: any = await transport('/state');
    expect(clean.scheduleMeta.draftDirty).toBe(false);
    expect(clean.schedule.closures).toEqual(withClosure.closures);
  });

  it('carries a calendar closure through editing and publishing unchanged', async () => {
    const calendar = {
      date: '2030-01-02',
      startLocalTime: '14:00',
      endLocalTime: '15:00',
      reason: 'meeting',
      calendarBlockId: 'blk_1'
    };
    const withCalendar = {
      ...initialState().schedule,
      closures: [calendar]
    };
    let published: Record<string, unknown> = version(3, withCalendar);
    const { transport, publishBodies } = onlineStaff(() => published);
    const loaded: any = await transport('/state');
    expect(loaded.scheduleDraft.closures).toEqual([calendar]);

    const manual = { ...calendar, date: '2030-01-03', reason: 'other' };
    delete (manual as Record<string, unknown>)['calendarBlockId'];
    const edited = { ...withCalendar, closures: [calendar, manual] };
    await transport('/schedule/draft', post(edited));
    const dirty: any = await transport('/state');
    expect(dirty.scheduleDraft.closures).toEqual([calendar, manual]);

    published = version(4, edited);
    await transport(
      '/schedule/publish',
      post({ expectedVersion: 3, schedule: dirty.scheduleDraft })
    );
    expect(publishBodies[0].schedule.closures).toEqual([calendar, manual]);
  });

  // SF-1：發布還在路上時主管又存了一版草稿（D2）。發布成功後不可把 D2 當成
  // 「已發布」清掉；D2 要保留並標為有未發布變更。
  it('keeps a draft saved while the publish was still in flight', async () => {
    let published: Record<string, unknown> = {
      publishedVersion: 3,
      publishedAt: '2030-01-01T00:00:00.000Z',
      schedule: initialState().schedule
    };
    let release: (value?: unknown) => void = () => undefined;
    const { transport } = onlineStaff(
      () => published,
      new Promise((resolve) => {
        release = resolve;
      })
    );
    await transport('/state');
    const d1 = withException('2030-01-02');
    await transport('/schedule/draft', {
      method: 'POST',
      body: JSON.stringify(d1)
    });
    const publishing = transport('/schedule/publish', {
      method: 'POST',
      body: JSON.stringify({ expectedVersion: 3, schedule: d1 })
    });
    const d2 = withException('2030-01-09');
    await transport('/schedule/draft', {
      method: 'POST',
      body: JSON.stringify(d2)
    });
    published = {
      publishedVersion: 4,
      publishedAt: '2030-01-01T01:00:00.000Z',
      schedule: d1
    };
    release();
    await publishing;

    const after: any = await transport('/state');
    expect(after.scheduleDraft).toEqual(d2);
    expect(after.scheduleMeta.draftDirty).toBe(true);
    expect(after.scheduleMeta.publishedVersion).toBe(4);
  });

  // SF-2：改了又改回，草稿與已發布版本一樣但仍標著「編輯過」。另一位主管發布
  // 新版後，這一頁不可把舊草稿當成未發布變更，再用新版本號送出蓋回去。
  it('takes a newer publish from another manager instead of the stale draft', async () => {
    const p1 = initialState().schedule;
    let published: Record<string, unknown> = {
      publishedVersion: 3,
      publishedAt: '2030-01-01T00:00:00.000Z',
      schedule: p1
    };
    const { transport } = onlineStaff(() => published);
    await transport('/state');
    for (const draft of [withException('2030-01-02'), p1])
      await transport('/schedule/draft', {
        method: 'POST',
        body: JSON.stringify(draft)
      });
    expect(((await transport('/state')) as any).scheduleMeta.draftDirty).toBe(
      false
    );

    const p2 = withException('2030-01-16');
    published = {
      publishedVersion: 4,
      publishedAt: '2030-01-01T01:00:00.000Z',
      schedule: p2
    };
    const later: any = await transport('/state');
    expect(later.scheduleDraft).toEqual(p2);
    expect(later.scheduleMeta.draftDirty).toBe(false);
    expect(later.scheduleMeta.draftConflict).toBe('已改為其他主管發布的新版');
    // 衝突只提示一次：提示跟著共用草稿的那次丟棄走，不留在單一分頁的記憶體裡
    // （留著會在別的分頁、自己剛發布後誤報）。之後的草稿以 P2 為準。
    const again: any = await transport('/state');
    expect(again.scheduleDraft).toEqual(p2);
    expect(again.scheduleMeta).not.toHaveProperty('draftConflict');
  });

  it('rejects saving a draft based on a version another manager has replaced', async () => {
    let published: Record<string, unknown> = {
      publishedVersion: 3,
      publishedAt: '2030-01-01T00:00:00.000Z',
      schedule: initialState().schedule
    };
    const { transport } = onlineStaff(() => published);
    await transport('/state');
    await transport('/schedule/draft', {
      method: 'POST',
      body: JSON.stringify(withException('2030-01-02'))
    });
    const p2 = withException('2030-01-16');
    published = {
      publishedVersion: 4,
      publishedAt: '2030-01-01T01:00:00.000Z',
      schedule: p2
    };
    await expect(
      transport('/schedule/draft', {
        method: 'POST',
        body: JSON.stringify(withException('2030-01-23'))
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const after: any = await transport('/state');
    expect(after.scheduleDraft).toEqual(p2);
    expect(after.scheduleMeta.draftDirty).toBe(false);
  });

  // SF-A (a)：存草稿的請求在讀伺服器版本時，自己的發布剛好完成。請求開頭的
  // 本機快照還記著舊的根據版本，不可據此判成衝突而丟掉 D2、回 409。
  it('keeps a draft whose save spans the completion of an own publish', async () => {
    const p1 = initialState().schedule;
    let published = version(3, p1);
    const publishing = gate();
    let hold: Promise<unknown> | undefined;
    const { transport, scheduleReads } = onlineStaff(
      () => published,
      publishing.promise,
      { scheduleGate: () => hold }
    );
    await transport('/state');
    const d1 = withException('2030-01-02');
    await transport('/schedule/draft', post(d1));
    const publish = transport(
      '/schedule/publish',
      post({ expectedVersion: 3, schedule: d1 })
    );

    const read = gate();
    hold = read.promise;
    const reads = scheduleReads();
    const d2 = withException('2030-01-09');
    const saving = transport('/schedule/draft', post(d2));
    await vi.waitFor(() => expect(scheduleReads()).toBe(reads + 1));
    hold = undefined;
    published = version(4, d1);
    publishing.open();
    await publish;
    read.open();

    const saved: any = await saving;
    expect(saved.scheduleDraft).toEqual(d2);
    expect(saved.scheduleMeta.draftDirty).toBe(true);
    expect(saved.scheduleMeta).not.toHaveProperty('draftConflict');
    const after: any = await transport('/state');
    expect(after.scheduleDraft).toEqual(d2);
    expect(after.scheduleMeta.draftDirty).toBe(true);
  });

  // SF-A (b)：發布前就送出的背景 /state，在發布完成後才回來。
  it('ignores a background read that started before an own publish completed', async () => {
    const p1 = initialState().schedule;
    let published = version(3, p1);
    const publishing = gate();
    let hold: Promise<unknown> | undefined;
    const { transport, scheduleReads } = onlineStaff(
      () => published,
      publishing.promise,
      { scheduleGate: () => hold }
    );
    await transport('/state');
    const d1 = withException('2030-01-02');
    await transport('/schedule/draft', post(d1));

    const read = gate();
    hold = read.promise;
    const reads = scheduleReads();
    const background = transport('/state');
    await vi.waitFor(() => expect(scheduleReads()).toBe(reads + 1));
    hold = undefined;

    const publish = transport(
      '/schedule/publish',
      post({ expectedVersion: 3, schedule: d1 })
    );
    const d2 = withException('2030-01-09');
    await transport('/schedule/draft', post(d2));
    published = version(4, d1);
    publishing.open();
    await publish;
    read.open();

    const stale: any = await background;
    expect(stale.scheduleMeta).not.toHaveProperty('draftConflict');
    const after: any = await transport('/state');
    expect(after.scheduleDraft).toEqual(d2);
    expect(after.scheduleMeta.draftDirty).toBe(true);
  });

  // SF-B：修補前存下、沒有根據版本的舊草稿。只要伺服器版本比本機記錄的新，
  // 就以新版為準並標示衝突。
  it('treats a legacy draft without a base version as a conflict with a newer publish', async () => {
    const server = withException('2030-01-16');
    const { state, local, transport } = onlineStaff(() => version(3, server));
    state.scheduleDraft = withException('2030-01-02');
    state.scheduleMeta.draftDirty = true;
    delete state.scheduleMeta.draftEdited;

    const loaded: any = await transport('/state');
    expect(loaded.scheduleDraft).toEqual(server);
    expect(loaded.scheduleMeta.draftDirty).toBe(false);
    expect(loaded.scheduleMeta.draftConflict).toBe('已改為其他主管發布的新版');
    expect(local).toHaveBeenCalledWith('/schedule/discard', {
      method: 'POST'
    });
  });

  // SF-B：自己的發布非 409 失敗，期間別人發布了 v4、背景重讀也把 v4 帶進畫面。
  // 重試時不可拿 v4 當 expectedVersion 送出根據 v3 的舊草稿。
  it('sends the draft base version, not the latest seen version, when retrying a failed publish', async () => {
    const p1 = initialState().schedule;
    let published = version(3, p1);
    const publishing = gate();
    let status = 500;
    const { transport, publishBodies } = onlineStaff(
      () => published,
      publishing.promise,
      { publishStatus: () => status }
    );
    await transport('/state');
    const d1 = withException('2030-01-02');
    await transport('/schedule/draft', post(d1));

    const first = transport(
      '/schedule/publish',
      post({ expectedVersion: 3, schedule: d1 })
    );
    published = version(4, withException('2030-01-16'));
    const seen: any = await transport('/state');
    expect(seen.scheduleMeta.publishedVersion).toBe(4);
    publishing.open();
    await expect(first).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });

    status = 409;
    await expect(
      transport(
        '/schedule/publish',
        post({
          expectedVersion: seen.scheduleMeta.publishedVersion,
          schedule: seen.scheduleDraft
        })
      )
    ).rejects.toBeDefined();
    expect(publishBodies.map((body) => body.expectedVersion)).toEqual([3, 3]);
  });

  // 多個分頁共用同一份 localStorage 草稿，但各自記得自己畫面上的草稿。假伺服器
  // 依 expectedVersion 做樂觀鎖：版本不符就 409。
  function twoTabs(initial: unknown) {
    const memory = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => memory.set(key, value),
      removeItem: (key: string) => memory.delete(key)
    });
    const state: any = initialState();
    state.workspace.authenticated = true;
    const local = vi.fn((path: string, options: any = {}) =>
      Promise.resolve(
        path === '/state'
          ? structuredClone(state)
          : editDraft(
              state,
              path,
              options.body === undefined ? {} : JSON.parse(options.body),
              (value: any) => structuredClone(value)
            )
      )
    );
    const server = { version: 1, schedule: initial, sent: [] as unknown[] };
    const current = () => ({
      publishedVersion: server.version,
      publishedAt: '2030-01-01T00:00:00.000Z',
      schedule: server.schedule
    });
    const fetchImpl = vi.fn((url: string, init: any = {}) => {
      if (url === '/v1/schedule/publish') {
        const sent = JSON.parse(init.body);
        server.sent.push(sent.expectedVersion);
        if (sent.expectedVersion !== server.version)
          return Promise.resolve({
            ok: false,
            status: 409,
            json: () => Promise.resolve({ error: { code: 'CONFLICT' } })
          });
        server.version += 1;
        server.schedule = sent.schedule;
      }
      const json =
        url === '/v1/slots'
          ? { slots: [] }
          : url.startsWith('/v1/schedule')
            ? current()
            : { appointments: [] };
      return Promise.resolve({ ok: true, json: () => Promise.resolve(json) });
    });
    const tab = () =>
      createInternalTestBookingTransport({
        local,
        toError: httpTransportError,
        fetchImpl
      });
    return { server, tabA: tab(), tabB: tab() };
  }

  // B-1：A 畫面上的 D_A 根據 v1；別處發布 v2 後，B 在 v2 上存了 D_B（共用草稿
  // 的根據版本變成 2）。A 按發布時不可借用 D_B 的根據版本，把 D_A 蓋過 v2。
  it("does not publish this tab's stale draft under another tab's base version", async () => {
    const p1 = initialState().schedule;
    const { server, tabA, tabB } = twoTabs(p1);
    await tabA('/state');
    const screenA: any = await tabA(
      '/schedule/draft',
      post(withException('2030-01-02'))
    );
    const p2 = withException('2030-01-16');
    server.version = 2;
    server.schedule = p2;
    await tabB('/state');
    await tabB('/schedule/draft', post(withException('2030-01-23')));

    await expect(
      tabA(
        '/schedule/publish',
        post({
          expectedVersion: screenA.scheduleMeta.publishedVersion,
          schedule: screenA.scheduleDraft
        })
      )
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(server.sent).toEqual([1]);
    expect(server.version).toBe(2);
    expect(server.schedule).toEqual(p2);
  });

  // B-1 後段：A 的發布成功後，共用草稿若是 B 存的（根據 v1），不可被記成根據
  // A 剛發布的版本；B 要看到衝突，而不是把 D_B 當成可直接發布的草稿。
  it("does not rebase another tab's draft onto this tab's publish", async () => {
    const p1 = initialState().schedule;
    const { server, tabA, tabB } = twoTabs(p1);
    await tabA('/state');
    await tabB('/state');
    const screenA: any = await tabA(
      '/schedule/draft',
      post(withException('2030-01-02'))
    );
    await tabB('/schedule/draft', post(withException('2030-01-23')));
    await tabA(
      '/schedule/publish',
      post({ expectedVersion: 1, schedule: screenA.scheduleDraft })
    );
    expect(server.version).toBe(2);

    const seenB: any = await tabB('/state');
    expect(seenB.scheduleMeta.draftConflict).toBeTruthy();
    expect(seenB.scheduleDraft).toEqual(screenA.scheduleDraft);
    expect(seenB.scheduleMeta.draftDirty).toBe(false);
  });

  // N-d：背景重讀已看到 v2，但畫面因編輯中延後套用，仍停在 v1。存草稿時要記
  // 畫面草稿所根據的 v1（工作臺會一併送來），不可記成背景看到的 v2。
  it('records the base version the screen sent, not a newer background read', async () => {
    const p1 = initialState().schedule;
    const { server, tabA } = twoTabs(p1);
    await tabA('/state');
    const p2 = withException('2030-01-16');
    server.version = 2;
    server.schedule = p2;
    await tabA('/state');

    await expect(
      tabA(
        '/schedule/draft',
        post({ draft: withException('2030-01-02'), baseVersion: 1 })
      )
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const after: any = await tabA('/state');
    expect(after.scheduleDraft).toEqual(p2);
    expect(after.scheduleMeta.draftDirty).toBe(false);
  });
});

describe('slots beyond the first two months (BOOKING-HORIZON-2026-12-17)', () => {
  const slotIn = (month: string, available = true) => ({
    slotId: `slot_${month}`,
    kind: 'initial',
    startsAt: `${month}-05T04:00:00.000Z`,
    available
  });

  const setup = (lastMonth: string | null = null) => {
    const reads: string[] = [];
    const taken = new Set<string>();
    const broken = new Set<string>();
    const json = (body: unknown, ok = true) =>
      Promise.resolve({
        ok,
        status: ok ? 200 : 503,
        json: () => Promise.resolve(body)
      });
    const transport = createInternalTestBookingTransport({
      local: vi.fn(() => Promise.resolve({ version: 8, slots: [] })),
      toError: httpTransportError,
      fetchImpl: vi.fn((url: string) => {
        reads.push(url);
        const path = url.split('?')[0];
        if (path === '/v1/slots') {
          const month = new URLSearchParams(url.split('?')[1]).get('month');
          const months = month === null ? ['2030-01', '2030-02'] : [month];
          if (month !== null && broken.has(month))
            return json({ error: { code: 'SERVICE_UNAVAILABLE' } }, false);
          return json({
            slots: months.map((m) => slotIn(m, !taken.has(m))),
            months,
            lastMonth
          });
        }
        if (path === '/v1/schedule')
          return json({
            publishedVersion: 1,
            publishedAt: '2030-01-01T00:00:00.000Z',
            schedule: initialState().schedule
          });
        return json({ appointments: [], consultants: [] });
      })
    });
    const month = (value: string, keep?: string) =>
      transport('/slots', { body: JSON.stringify({ month: value, keep }) });
    const slotReads = () => reads.filter((url) => url.startsWith('/v1/slots'));
    return { transport, month, slotReads, reads, taken, broken };
  };

  it('tells the workbench which months it has read when there is no limit', async () => {
    const { transport, slotReads } = setup();
    await expect(transport('/state')).resolves.toMatchObject({
      slotMonths: ['2030-01', '2030-02']
    });
    expect(slotReads()).toEqual(['/v1/slots']);
  });

  it('leaves the months out for a customer, who already has them all', async () => {
    const { transport } = setup('2030-03');
    await expect(transport('/state')).resolves.not.toHaveProperty('slotMonths');
  });

  it('reads one far month, then keeps it current with every refresh', async () => {
    const { transport, month, slotReads, reads, taken } = setup();
    await transport('/state');
    reads.length = 0;
    await expect(month('2030-08')).resolves.toEqual({
      slotMonths: ['2030-08'],
      slots: [
        {
          id: 'slot_2030-08',
          kind: 'initial',
          startsAt: '2030-08-05T04:00:00.000Z'
        }
      ]
    });
    expect(slotReads()).toEqual(['/v1/slots?month=2030-08']);

    taken.add('2030-08');
    const refreshed = await transport('/state');
    expect(refreshed.slotMonths).toEqual(['2030-01', '2030-02', '2030-08']);
    expect(refreshed.slots.at(-1)).toMatchObject({
      id: 'slot_2030-08',
      reservationId: 'reserved'
    });
    // After a write the same months come back, not only the near two.
    await expect(
      refreshPublishedOccupancy(transport, refreshed)
    ).resolves.toMatchObject({ slotMonths: refreshed.slotMonths });
  });

  it('refreshes the rest when one far month cannot be read', async () => {
    const { transport, month, broken } = setup();
    await month('2030-05');
    await month('2030-06');
    broken.add('2030-05');
    await expect(transport('/state')).resolves.toMatchObject({
      slotMonths: ['2030-01', '2030-02', '2030-06']
    });
  });

  it('never drops the month of the picked slot', async () => {
    const { transport, month } = setup();
    await month('2030-05');
    for (const value of ['2030-06', '2030-07', '2030-08', '2030-09'])
      await month(value, '2030-05');
    await expect(transport('/state')).resolves.toMatchObject({
      slotMonths: ['2030-01', '2030-02', '2030-08', '2030-05', '2030-09']
    });
  });

  it('keeps the last three far months and never lists a near month twice', async () => {
    const { transport, month, reads, slotReads } = setup();
    for (const value of ['2030-05', '2030-06', '2030-07', '2030-05', '2030-02'])
      await month(value);
    reads.length = 0;
    const state = await transport('/state');
    expect(slotReads()).toEqual([
      '/v1/slots',
      '/v1/slots?month=2030-07',
      '/v1/slots?month=2030-05',
      '/v1/slots?month=2030-02'
    ]);
    expect(state.slotMonths).toEqual([
      '2030-01',
      '2030-02',
      '2030-07',
      '2030-05'
    ]);
    expect(state.slots).toHaveLength(4);
  });
});

describe('refreshPublishedOccupancy', () => {
  const currentState = {
    version: 8,
    appointments: [{ id: 'appointment_local_001' }],
    slots: [
      {
        id: 'slot_stale_open',
        kind: 'initial',
        startsAt: '2030-01-02T04:00:00.000Z'
      }
    ]
  };

  it('overlays the published grid onto the current snapshot after a write', async () => {
    const request = vi.fn(() =>
      Promise.resolve({
        slots: [
          {
            slotId: 'slot_20300102_1200',
            kind: 'initial',
            startsAt: '2030-01-02T04:00:00.000Z',
            available: false
          },
          {
            slotId: 'slot_20300102_1230',
            kind: 'initial',
            startsAt: '2030-01-02T04:30:00.000Z',
            available: true
          }
        ]
      })
    );

    await expect(
      refreshPublishedOccupancy(request, currentState)
    ).resolves.toEqual({
      version: 8,
      appointments: [{ id: 'appointment_local_001' }],
      slots: [
        {
          id: 'slot_20300102_1200',
          kind: 'initial',
          startsAt: '2030-01-02T04:00:00.000Z',
          reservationId: 'reserved'
        },
        {
          id: 'slot_20300102_1230',
          kind: 'initial',
          startsAt: '2030-01-02T04:30:00.000Z'
        }
      ]
    });
    expect(request).toHaveBeenCalledWith('/slots');
  });

  it('does not keep the pre-write grid when occupancy cannot be loaded', async () => {
    const request = vi.fn(() => Promise.reject(new Error('gate closed')));
    await expect(
      refreshPublishedOccupancy(request, currentState)
    ).resolves.toEqual({
      version: 8,
      appointments: [{ id: 'appointment_local_001' }],
      slots: [],
      slotsUnread: true
    });
  });

  it('tells a failed read apart from a published empty list, and clears the mark on the next good read', async () => {
    const unread = await refreshPublishedOccupancy(
      () => Promise.reject(new Error('down')),
      currentState
    );
    expect(unread).toMatchObject({ slots: [], slotsUnread: true });
    const empty = await refreshPublishedOccupancy(
      () => Promise.resolve({ slots: [] }),
      unread
    );
    expect(empty.slots).toEqual([]);
    expect(empty).not.toHaveProperty('slotsUnread');
  });
});

describe('applyFollowUpContractWrite', () => {
  it('records a required decision onto the local follow-up list', () => {
    const state = {
      appointments: [{ id: 'appointment_001', patientId: 'patient_001' }],
      followUps: [] as Array<Record<string, unknown>>
    };

    const next = applyFollowUpContractWrite(
      state,
      '/follow-ups/appointment_001',
      { dueDate: '2030-01-02', dueTime: '12:15' },
      { appointmentId: 'appointment_001', decision: 'required' }
    );

    expect(next.followUps).toEqual([
      expect.objectContaining({
        appointmentId: 'appointment_001',
        patientId: 'patient_001',
        status: 'required',
        followUpDecisionBy: 'doctor_instruction',
        dueDate: '2030-01-02',
        dueTime: '12:15'
      })
    ]);
  });

  it('clears due fields when a later decision is not_required', () => {
    const state = {
      appointments: [{ id: 'appointment_001', patientId: 'patient_001' }],
      followUps: [
        {
          appointmentId: 'appointment_001',
          patientId: 'patient_001',
          status: 'required',
          dueDate: '2030-01-02',
          dueTime: '12:15'
        }
      ]
    };

    applyFollowUpContractWrite(
      state,
      '/follow-ups/appointment_001',
      { dueDate: '2030-01-09', dueTime: '12:15' },
      { appointmentId: 'appointment_001', decision: 'not_required' }
    );

    expect(state.followUps).toEqual([
      expect.objectContaining({
        appointmentId: 'appointment_001',
        status: 'not_required'
      })
    ]);
    expect(state.followUps[0]).not.toHaveProperty('dueDate');
    expect(state.followUps[0]).not.toHaveProperty('dueTime');
  });

  it('records required without a target as unscheduled entitlement', () => {
    const state = {
      appointments: [{ id: 'appointment_001', patientId: 'patient_001' }],
      followUps: [] as Array<Record<string, unknown>>
    };

    applyFollowUpContractWrite(
      state,
      '/follow-ups/appointment_001',
      {},
      { appointmentId: 'appointment_001', decision: 'required' }
    );

    expect(state.followUps[0]).toMatchObject({
      appointmentId: 'appointment_001',
      status: 'required'
    });
    expect(state.followUps[0]).not.toHaveProperty('dueDate');
    expect(state.followUps[0]).not.toHaveProperty('dueTime');
  });

  it('leaves the snapshot unchanged for other writes', () => {
    const state = { followUps: [] };
    expect(
      applyFollowUpContractWrite(state, '/bookings', {}, { appointmentId: 'x' })
    ).toBe(state);
    expect(state.followUps).toEqual([]);
  });
});

describe('applyDeleteContractWrite', () => {
  it('removes the deleted appointment from the local list', () => {
    const state = {
      appointments: [{ id: 'appointment_001' }, { id: 'appointment_002' }]
    };

    applyDeleteContractWrite(state, '/bookings/appointment_001/delete', {
      appointmentId: 'appointment_001',
      deleted: true,
      auditEventId: 'audit_appointment_001_deleted_key'
    });

    expect(state.appointments).toEqual([{ id: 'appointment_002' }]);
  });

  it('leaves the snapshot unchanged when the write is not a deletion', () => {
    const state = { appointments: [{ id: 'appointment_001' }] };
    expect(
      applyDeleteContractWrite(state, '/bookings', {
        appointmentId: 'appointment_001'
      })
    ).toBe(state);
    expect(state.appointments).toEqual([{ id: 'appointment_001' }]);
  });
});

// K7 / C07 (SOL-LIST): the server list is capped at 50 rows per page and says
// "more" with an x-next-cursor header. The workbench follows it (bounded) and,
// when rows are still missing, labels its count as a minimum instead of a total.
describe('staff list follows the continuation cursor', () => {
  afterEach(() => vi.unstubAllGlobals());

  const bookingRows = (from: number, count: number) =>
    Array.from({ length: count }, (_, index) => ({
      appointmentId: `appointment_page_${String(from + index).padStart(3, '0')}`,
      status: 'confirmed',
      startsAt: '2030-01-02T04:00:00.000Z',
      endsAt: '2030-01-02T04:30:00.000Z',
      bookingKind: 'initial',
      slotId: `slot_page_${from + index}`,
      patientId: 'patient_opaque_001',
      ...(index === 0 ? { serviceId: 'procedure_septum' } : {}),
      ...(index === 1
        ? {
            serviceId: 'procedure_septum',
            serviceIds: ['procedure_septum', 'procedure_soft_palate']
          }
        : {}),
      ...(index === 2 ? { serviceId: 'service_raw_code_001' } : {}),
      ...(index === 3 ? { serviceId: 'service_snoring' } : {})
    }));

  type Range = 'upcoming' | 'past' | 'overdue' | 'undecided';
  const FIRST_ID: Record<Range, number> = {
    upcoming: 0,
    past: 1000,
    overdue: 2000,
    undecided: 3000
  };

  /**
   * Rows per page for each range; every page except a range's last carries a
   * cursor, and a range in `endless` never runs out. Ids start at FIRST_ID; a
   * range in `broken` answers 503, and one in `silent` never answers.
   */
  function stateWithBookingPages(
    sizes: Partial<Record<Range, number[]>>,
    endless: Range[] = [],
    broken: Range[] = [],
    silent: Range[] = []
  ) {
    vi.stubGlobal('location', { pathname: '/clinic' });
    vi.stubGlobal('sessionStorage', {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined
    });
    const bookingUrls: string[] = [];
    const given: AbortSignal[] = [];
    const fetchImpl = vi.fn((url: string, init?: RequestInit) => {
      if (url === '/v1/slots')
        return Promise.resolve(Response.json({ slots: [] }));
      if (url === '/v1/schedule')
        return Promise.resolve(
          Response.json({
            publishedVersion: 1,
            publishedAt: '2030-01-01T00:00:00.000Z',
            schedule: initialState().schedule
          })
        );
      if (url.startsWith('/v1/bookings')) {
        bookingUrls.push(url);
        const query = new URL(url, 'https://clinic.invalid').searchParams;
        const range = query.get('range') as Range;
        if (url.includes('/v1/bookings/'))
          return Promise.resolve(
            Response.json({ appointmentId: 'written', status: 'no_show' })
          );
        if (init?.method === 'POST')
          return Promise.resolve(Response.json({ appointmentId: 'created' }));
        if (silent.includes(range)) {
          if (init?.signal) given.push(init.signal);
          return new Promise<Response>(() => undefined);
        }
        if (broken.includes(range))
          return Promise.resolve(
            Response.json(
              { error: { code: 'SERVICE_UNAVAILABLE' } },
              { status: 503 }
            )
          );
        const pages = sizes[range] ?? [];
        const index =
          Number(query.get('cursor')?.replace('cursor_', '') ?? -1) + 1;
        const size = pages[Math.min(index, pages.length - 1)] ?? 0;
        const more = endless.includes(range) || index < pages.length - 1;
        return Promise.resolve(
          Response.json(
            {
              appointments: bookingRows(FIRST_ID[range] + index * 50, size)
            },
            more ? { headers: { 'x-next-cursor': `cursor_${index}` } } : {}
          )
        );
      }
      return Promise.resolve(
        Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 })
      );
    });
    const transport = createInternalTestBookingTransport({
      local: vi.fn(() => Promise.resolve({ version: 8, slots: [] })),
      toError: httpTransportError,
      fetchImpl
    });
    const state = transport('/state') as Promise<any>;
    return { state, transport, bookingUrls, given };
  }

  it('merges every page of both ranges without omissions or repeats and does not flag a complete list', async () => {
    const { state, bookingUrls } = stateWithBookingPages({
      upcoming: [50, 50, 20],
      past: [10]
    });

    const loaded = await state;

    expect([...bookingUrls].sort()).toEqual([
      '/v1/bookings?range=overdue',
      '/v1/bookings?range=past',
      '/v1/bookings?range=undecided',
      '/v1/bookings?range=upcoming',
      '/v1/bookings?range=upcoming&cursor=cursor_0',
      '/v1/bookings?range=upcoming&cursor=cursor_1'
    ]);
    expect(loaded.appointments.map((item: any) => item.id)).toEqual(
      [...bookingRows(1000, 10), ...bookingRows(0, 120)].map(
        (row) => row.appointmentId
      )
    );
    expect(loaded).not.toHaveProperty('appointmentsTruncated');
  });

  it('stops after five upcoming pages and says only the upcoming range is cut', async () => {
    const { state, bookingUrls } = stateWithBookingPages({ upcoming: [50] }, [
      'upcoming'
    ]);

    const loaded = await state;

    expect(bookingUrls.filter((url) => url.includes('upcoming'))).toHaveLength(
      5
    );
    expect(loaded.appointments).toHaveLength(250);
    expect(loaded.appointmentsTruncated).toBe(true);
    expect(loaded.appointmentsTruncatedRanges).toEqual(['upcoming']);
  });

  const kept = (loaded: any) => loaded.appointments.map((item: any) => item.id);
  const reads = (urls: string[], range: Range) =>
    urls.filter((url) => url.includes(`range=${range}`)).length;

  it('adds the unfinished older visits once each, and says nothing when they are complete', async () => {
    const { state } = stateWithBookingPages({
      upcoming: [2],
      past: [1],
      overdue: [2],
      undecided: [1]
    });
    const loaded = await state;
    expect(kept(loaded)).toEqual(
      [
        ...bookingRows(2000, 2),
        ...bookingRows(3000, 1),
        ...bookingRows(1000, 1),
        ...bookingRows(0, 2)
      ].map((row) => row.appointmentId)
    );
    expect(new Set(kept(loaded)).size).toBe(6);
    expect(loaded.appointmentsBacklog).toEqual({});
    expect(loaded).not.toHaveProperty('appointmentsTruncated');
  });

  it('caps the older visits at two pages each and says so', async () => {
    const { state, bookingUrls } = stateWithBookingPages(
      { upcoming: [1], overdue: [50], undecided: [50] },
      ['overdue', 'undecided']
    );
    const loaded = await state;
    expect(reads(bookingUrls, 'overdue')).toBe(2);
    expect(reads(bookingUrls, 'undecided')).toBe(2);
    expect(loaded.appointments).toHaveLength(1 + 100 + 100);
    expect(loaded.appointmentsBacklog).toEqual({
      overdue: 'more',
      undecided: 'more'
    });
    // The current list itself is complete.
    expect(loaded).not.toHaveProperty('appointmentsTruncated');
  });

  it('keeps the current list when the older visits cannot be read, and says so', async () => {
    const { state } = stateWithBookingPages(
      { upcoming: [3], undecided: [1] },
      [],
      ['overdue']
    );
    const loaded = await state;
    expect(kept(loaded)).toHaveLength(4);
    expect(loaded.appointmentsBacklog).toEqual({ overdue: 'unread' });
  });

  it('reuses the undecided visits for five minutes in the background only', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { state, transport, bookingUrls } = stateWithBookingPages({
        upcoming: [1],
        overdue: [1],
        undecided: [1]
      });
      const first = await state;
      await transport('/state');
      expect(kept(await transport('/state'))).toEqual(kept(first));
      expect(reads(bookingUrls, 'undecided')).toBe(1);
      expect(reads(bookingUrls, 'overdue')).toBe(3);

      // The refresh button reads everything again.
      await transport('/state', { fresh: () => true });
      expect(reads(bookingUrls, 'undecided')).toBe(2);
      // Pressed while a background read is on its way: that read catches up.
      const presses = [false, true];
      await transport('/state', { fresh: () => presses.shift() });
      expect(reads(bookingUrls, 'undecided')).toBe(3);

      // So does completing a visit: it may join the list or settle a round.
      await transport(`/bookings/${kept(first)[2]}/complete`, {
        method: 'POST',
        body: '{}'
      });
      await transport('/state');
      expect(reads(bookingUrls, 'undecided')).toBe(4);

      vi.setSystemTime(Date.now() + 5 * 60_000);
      await transport('/state');
      expect(reads(bookingUrls, 'undecided')).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows today within ten seconds when the older visits never answer', async () => {
    vi.useFakeTimers();
    try {
      const { state, given } = stateWithBookingPages(
        { upcoming: [3], past: [1] },
        [],
        [],
        ['overdue', 'undecided']
      );
      let loaded: any;
      void state.then((value) => (loaded = value));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(loaded).toBeDefined();
      expect(kept(loaded)).toHaveLength(4);
      expect(loaded.appointmentsBacklog).toEqual({
        overdue: 'unread',
        undecided: 'unread'
      });
      expect(given.map((signal) => signal.aborted)).toEqual([true, true]);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('while the overdue visits cannot be read', () => {
    const start = async () => {
      const broken: Range[] = [];
      const counts: Partial<Record<Range, number[]>> = {
        upcoming: [1],
        past: [1],
        overdue: [1],
        undecided: [1]
      };
      const { state, transport, bookingUrls } = stateWithBookingPages(
        counts,
        [],
        broken
      );
      await state;
      broken.push('overdue');
      return { broken, counts, transport, bookingUrls };
    };
    const newlyUndecided = bookingRows(3000, 2)[1]!.appointmentId;

    it('does not search the undecided ones again for that', async () => {
      const { transport, bookingUrls } = await start();
      await transport('/state');
      expect((await transport('/state')).appointmentsBacklog).toEqual({
        overdue: 'unread'
      });
      expect(reads(bookingUrls, 'undecided')).toBe(1);
    });

    it('still finds a completed visit that turns a week old, asking for the overdue ones once', async () => {
      const { counts, transport, bookingUrls } = await start();
      counts.past = [0];
      counts.undecided = [2];
      const next = await transport('/state');
      expect(kept(next)).toContain(newlyUndecided);
      expect(next.appointmentsBacklog).toEqual({ overdue: 'unread' });
      expect(reads(bookingUrls, 'undecided')).toBe(2);
      expect(reads(bookingUrls, 'overdue')).toBe(2);

      await transport('/state');
      expect(reads(bookingUrls, 'undecided')).toBe(2);
    });

    it('looks again afterwards for one that was completed elsewhere meanwhile', async () => {
      const { broken, counts, transport, bookingUrls } = await start();
      // Without an outcome it turns a week old: neither list has it yet.
      counts.past = [0];
      await transport('/state');
      await transport('/state');
      expect(reads(bookingUrls, 'undecided')).toBe(2);

      broken.length = 0;
      counts.undecided = [2];
      expect(kept(await transport('/state'))).toContain(newlyUndecided);
      expect(reads(bookingUrls, 'undecided')).toBe(3);
    });
  });

  describe('the kept undecided visits after a write', () => {
    const listedId = bookingRows(3000, 1)[0]!.appointmentId;
    const otherId = bookingRows(0, 1)[0]!.appointmentId;
    const searchesAfter = async (path: string, body: object) => {
      const { state, transport, bookingUrls } = stateWithBookingPages({
        upcoming: [1],
        undecided: [1]
      });
      await state;
      await transport(path, {
        method: 'POST',
        body: JSON.stringify(body)
      }).catch(() => undefined);
      await transport('/state');
      return reads(bookingUrls, 'undecided') - 1;
    };

    it.each([
      ['an arrival', `/bookings/${otherId}/arrive`, {}],
      ['an arrival taken back', `/bookings/${otherId}/arrival-correction`, {}],
      ['a move', `/bookings/${otherId}/reschedule`, { targetSlotId: 'slot_b' }],
      ['a first visit', '/bookings', { bookingKind: 'initial' }],
      ['a note on another visit', `/bookings/${otherId}/notes`, {}],
      [
        'a consultant on another visit',
        `/bookings/${otherId}/consultant`,
        { consultantId: null }
      ],
      ['a contact result', '/contacts/outcome', {}],
      ['published hours', '/schedule/publish', { expectedVersion: 1 }]
    ])('are kept after %s', async (_name, path, body) => {
      expect(await searchesAfter(path, body)).toBe(0);
    });

    it.each([
      ['a completed visit', `/bookings/${otherId}/complete`, {}],
      ['a cancelled visit', `/bookings/${otherId}/cancel`, {}],
      ['a no-show', `/bookings/${otherId}/no-show`, {}],
      ['a no-show taken back', `/bookings/${otherId}/correct-no-show`, {}],
      ['a deleted visit', `/bookings/${otherId}/delete`, {}],
      [
        "the doctor's instruction",
        `/follow-ups/${listedId}`,
        { decision: 'not_required' }
      ],
      ['a return visit', '/bookings', { bookingKind: 'follow_up' }],
      [
        'a flag, which shows on every visit of the person',
        `/bookings/${otherId}/patient-flag`,
        { flagged: false }
      ],
      ['a note on a listed visit', `/bookings/${listedId}/notes`, {}],
      [
        'a consultant on a listed visit',
        `/bookings/${listedId}/consultant`,
        { consultantId: null }
      ]
    ])('are read again after %s', async (_name, path, body) => {
      expect(await searchesAfter(path, body)).toBe(1);
    });
  });

  it('does not lose a visit that turns a week old between two refreshes', async () => {
    const counts: Partial<Record<Range, number[]>> = {
      upcoming: [1],
      past: [1],
      undecided: [1]
    };
    const { state, transport, bookingUrls } = stateWithBookingPages(counts);
    const first = await state;
    const crossed = kept(first)[1];
    expect(crossed).toBe(bookingRows(1000, 1)[0]!.appointmentId);

    // It left the past week; the server now has it among the older ones.
    counts.past = [0];
    counts.undecided = [2];
    const next = await transport('/state');
    expect(reads(bookingUrls, 'undecided')).toBe(2);
    expect(kept(next)).toHaveLength(3);

    // Nothing is missing any more, so the next refresh reuses the answer.
    await transport('/state');
    expect(reads(bookingUrls, 'undecided')).toBe(2);
  });

  it('restores Chinese item labels from the listed ids and never shows a raw code', async () => {
    const { state } = stateWithBookingPages({ upcoming: [4] });

    const loaded = await state;

    expect(loaded.appointments.map((item: any) => item.itemLabel)).toEqual([
      '鼻中膈彎曲',
      '鼻中膈彎曲、軟顎懸壅垂',
      '其他項目',
      '止鼾'
    ]);
    expect(loaded.appointments[1].itemIds).toEqual([
      'procedure_septum',
      'procedure_soft_palate'
    ]);
  });

  it('keeps every upcoming row when the past week fills its pages', async () => {
    const { state } = stateWithBookingPages(
      { upcoming: [50, 20], past: [50] },
      ['past']
    );

    const loaded = await state;
    const ids = new Set(loaded.appointments.map((item: any) => item.id));

    for (const row of bookingRows(0, 50))
      expect(ids).toContain(row.appointmentId);
    expect(loaded.appointments).toHaveLength(70 + 150);
    expect(loaded.appointmentsTruncatedRanges).toEqual(['past']);
  });

  it('keeps the loaded count a count of loaded rows when the list is truncated', async () => {
    const { state } = stateWithBookingPages({ upcoming: [50] }, ['upcoming']);
    const loaded = await state;
    const render: any = initialState();
    render.appointments = loaded.appointments;

    const page = appointmentPage(render, {
      status: 'all',
      kind: 'all',
      query: ''
    });

    expect(loaded.appointmentsTruncated).toBe(true);
    expect(page.totalCount).toBe(250);
  });

  it('distinguishes incomplete filtered rows and pages from a complete total', () => {
    const page = {
      totalCount: 50,
      ids: Array.from({ length: 20 }, () => 'synthetic'),
      page: 2,
      totalPages: 3
    };
    expect(appointmentPageLabels(page, true)).toEqual({
      status: '第 2 頁，已載入 3 頁',
      summary: '至少找到 50 筆；資料還沒全部讀到，只找了讀到的這些。'
    });
    expect(appointmentPageLabels(page, false)).toEqual({
      status: '第 2 頁，共 3 頁',
      summary: '找到 50 筆'
    });
  });

  it('does not claim there are no matching appointments when pages are missing', () => {
    const state: any = initialState();
    state.appointments = [];
    state.appointmentsTruncated = true;
    const html = renderAppointments(state, {
      status: 'all',
      kind: 'all',
      query: 'synthetic_no_match'
    });
    expect(html).toContain('讀到的資料裡沒有符合條件的預約');
    expect(html).toContain('資料還沒全部讀到');
    expect(html).not.toContain('<strong>沒有符合條件的預約</strong>');
  });
});

describe('commitInternalTestBookingWrite', () => {
  function sampleState() {
    return {
      version: 8,
      appointments: [
        {
          id: 'appointment_c1_001',
          slotId: 'slot_20300102_1200',
          startsAt: '2030-01-02T04:00:00.000Z',
          status: 'confirmed',
          updatedAt: '2030-01-01T00:00:00.000Z'
        }
      ],
      slots: [
        {
          id: 'slot_20300102_1200',
          kind: 'initial',
          startsAt: '2030-01-02T04:00:00.000Z',
          reservationId: 'appointment_c1_001'
        },
        {
          id: 'slot_20300102_1230',
          kind: 'initial',
          startsAt: '2030-01-02T04:30:00.000Z'
        }
      ]
    };
  }

  function serviceUnavailableError(): Error {
    return new ApiClientError('服務暫時無法使用，請稍後再試。', {
      code: 'SERVICE_UNAVAILABLE',
      retryable: true
    });
  }

  function httpError(status: number): Error {
    return httpTransportError({ status });
  }

  // N3-1：發布已被伺服器接受，之後的 /state 重讀失敗。不可回報成「未發布」，
  // 也不可讓畫面停在舊版本（下一次存草稿會拿舊版本當根據而誤判衝突）。
  it('treats a confirmed publish as committed even if the follow-up reread fails', async () => {
    const published = {
      ...initialState().schedule,
      dateExceptions: [{ date: '2030-01-02', kind: 'closed' }]
    };
    const screen: any = {
      ...sampleState(),
      schedule: initialState().schedule,
      scheduleDraft: published,
      scheduleMeta: {
        publishedVersion: 3,
        draftDirty: true,
        draftBaseVersion: 3
      }
    };
    const request = vi.fn((path: string) =>
      path === '/schedule/publish'
        ? // PublishScheduleResponseSchema（strict）只有這三欄，沒有 schedule。
          Promise.resolve({
            publishedVersion: 4,
            publishedAt: '2030-01-01T01:00:00.000Z',
            slotCount: 0
          })
        : Promise.reject(serviceUnavailableError())
    );
    const onCommitted = vi.fn();
    const next: any = await commitInternalTestBookingWrite({
      path: '/schedule/publish',
      body: { expectedVersion: 3, schedule: published },
      state: screen,
      request,
      onCommitted
    });
    expect(next.scheduleMeta).toMatchObject({
      publishedVersion: 4,
      draftDirty: false
    });
    expect(next.schedule).toEqual(published);
    expect(next.scheduleDraft).toEqual(published);
    expect(next.appointments).toEqual(screen.appointments);
    expect(onCommitted).toHaveBeenCalledWith(next);
  });

  function applyLocalWrite(
    state: ReturnType<typeof sampleState>,
    path: string,
    body: { targetSlotId?: string; slotId?: string },
    result: { status?: string; startsAt?: string }
  ) {
    const cancel = /^\/bookings\/([^/]+)\/cancel$/.exec(path);
    if (cancel !== null) {
      const appointment = state.appointments.find(
        (item) => item.id === cancel[1]
      );
      if (appointment === undefined) return;
      appointment.status = result.status ?? 'cancelled';
      const slot = state.slots.find((item) => item.id === appointment.slotId);
      if (slot !== undefined) delete slot.reservationId;
      return;
    }
    const statusOnly = /^\/bookings\/([^/]+)\/(arrive|complete|no-show)$/.exec(
      path
    );
    if (statusOnly !== null) {
      const appointment = state.appointments.find(
        (item) => item.id === statusOnly[1]
      );
      if (appointment === undefined) return;
      appointment.status = result.status ?? appointment.status;
      if (statusOnly[2] === 'no-show') {
        const slot = state.slots.find((item) => item.id === appointment.slotId);
        if (slot !== undefined) delete slot.reservationId;
      }
      return;
    }
    const reschedule = /^\/bookings\/([^/]+)\/reschedule$/.exec(path);
    if (reschedule !== null) {
      const appointment = state.appointments.find(
        (item) => item.id === reschedule[1]
      );
      if (appointment === undefined) return;
      const targetSlotId =
        body.targetSlotId ?? body.slotId ?? appointment.slotId;
      const previous = state.slots.find(
        (item) => item.id === appointment.slotId
      );
      if (previous !== undefined) delete previous.reservationId;
      appointment.slotId = targetSlotId;
      appointment.startsAt = result.startsAt ?? appointment.startsAt;
      appointment.status = result.status ?? 'confirmed';
      const next = state.slots.find((item) => item.id === targetSlotId);
      if (next !== undefined) next.reservationId = appointment.id;
    }
  }

  it('keeps the new status when a background refresh lands while the write is on its way', async () => {
    let screen = sampleState();
    const refreshed = sampleState();
    const next = await commitInternalTestBookingWrite({
      path: '/bookings/appointment_c1_001/arrive',
      state: screen,
      request: () => {
        // 送出途中，背景更新把畫面換成另一份剛讀到的資料。
        screen = refreshed;
        return Promise.resolve({
          appointmentId: 'appointment_c1_001',
          status: 'arrived'
        });
      },
      applyContractWrite: (path, body, result) => {
        applyLocalWrite(screen, path, body, result);
        return screen;
      },
      refreshOccupancy: (_request: unknown, current: unknown) =>
        Promise.resolve(current),
      onCommitted: (state: typeof screen) => {
        screen = state;
      }
    });
    expect(next).toBe(refreshed);
    expect(screen.appointments[0].status).toBe('arrived');
  });

  // 手正按著時，要讀的先讀完，再等放開；換資料到畫好是同一口氣，中間插不進別的重畫。
  it.each(['cancel', 'arrive'])(
    'touches the screen only after the release, then changes and draws in one go (%s)',
    async (step) => {
      const screen: any = sampleState();
      const before = structuredClone(screen);
      const order: string[] = [];
      let release = () => {};
      const pressed = new Promise<void>((resolve) => (release = resolve));
      const done = commitInternalTestBookingWrite({
        path: `/bookings/appointment_c1_001/${step}`,
        state: screen,
        currentState: () => screen,
        request: () => {
          order.push('回應');
          return Promise.resolve({
            appointmentId: 'appointment_c1_001',
            status: step === 'cancel' ? 'cancelled' : 'arrived'
          });
        },
        onAccepted: () => order.push('收下'),
        refreshOccupancy: (_request: unknown, current: unknown) => {
          order.push('重讀');
          return Promise.resolve(current);
        },
        released: () => {
          order.push('等放開');
          return pressed;
        },
        applyContractWrite: () => {
          order.push('換資料');
          // 換好的下一刻就要畫：排在後面的工作只能更晚。
          void Promise.resolve().then(() => order.push('別的工作'));
          screen.appointments[0].status = 'arrived';
          return screen;
        },
        onCommitted: () => order.push('畫')
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
      const waited = [
        '回應',
        '收下',
        ...(step === 'cancel' ? ['重讀'] : []),
        '等放開'
      ];
      expect(order).toEqual(waited);
      expect(screen).toEqual(before);
      release();
      await done;
      expect(order).toEqual([...waited, '換資料', '畫', '別的工作']);
    }
  );

  // 寫入後重讀時段的途中，背景更新換上較新的資料：只能把時段併進去。
  it.each([
    ['answers', false],
    ['fails', true]
  ])(
    'keeps newer data that lands while the slots are re-read, when that read %s',
    async (_name, unread) => {
      let screen: any = sampleState();
      const newer: any = {
        ...sampleState(),
        slotsUnread: true,
        appointments: [
          { id: 'appointment_c1_001', status: 'cancelled' },
          { id: 'appointment_c1_002', status: 'confirmed' }
        ]
      };
      const slots = [{ id: 'slot_20300102_1200', kind: 'initial' }];
      const next: any = await commitInternalTestBookingWrite({
        path: '/bookings/appointment_c1_001/cancel',
        state: screen,
        currentState: () => screen,
        request: () =>
          Promise.resolve({
            appointmentId: 'appointment_c1_001',
            status: 'cancelled'
          }),
        applyContractWrite: (path, body, result) => {
          applyLocalWrite(screen, path, body, result);
          return screen;
        },
        refreshOccupancy: (_request: unknown, current: any) => {
          screen = newer;
          return unread
            ? Promise.reject(httpError(503))
            : Promise.resolve({ ...current, slots, slotMonths: ['2030-01'] });
        },
        onCommitted: (state: any) => {
          screen = state;
        }
      });
      expect(next.appointments).toEqual(newer.appointments);
      expect(next.slots).toEqual(unread ? [] : slots);
      expect(next.slotsUnread).toBe(unread ? true : undefined);
      expect(next.slotMonths).toEqual(unread ? undefined : ['2030-01']);
      expect(screen).toBe(next);
    }
  );

  it('keeps newer data that lands while a published schedule is re-read and that read fails', async () => {
    const schedule = initialState().schedule;
    const at = (publishedVersion: number, id: string): any => ({
      ...sampleState(),
      appointments: [{ id, status: 'confirmed' }],
      schedule,
      scheduleDraft: schedule,
      scheduleMeta: { publishedVersion, draftDirty: publishedVersion === 3 }
    });
    const mine = { ...schedule, dateExceptions: [] };
    for (const [version, expected] of [
      [3, 4],
      [5, 5]
    ] as const) {
      let screen = at(3, 'appointment_old');
      const newer = at(version, 'appointment_new');
      const next: any = await commitInternalTestBookingWrite({
        path: '/schedule/publish',
        body: { expectedVersion: 3, schedule: mine },
        state: screen,
        currentState: () => screen,
        request: (path: string) => {
          if (path === '/schedule/publish')
            return Promise.resolve({ publishedVersion: 4 });
          screen = newer;
          return Promise.reject(httpError(503));
        }
      });
      expect(next.appointments).toEqual(newer.appointments);
      expect(next.scheduleMeta.publishedVersion).toBe(expected);
      expect(next.scheduleMeta.draftDirty).toBe(false);
    }
  });

  it('converges a timed-out cancel when GET /bookings/:id shows cancelled', async () => {
    const state = sampleState();
    const onCommitted = vi.fn();
    const request = vi.fn((path: string, options?: { method?: string }) => {
      if (
        path === '/bookings/appointment_c1_001/cancel' &&
        options?.method === 'POST'
      ) {
        return Promise.reject(serviceUnavailableError());
      }
      if (path === '/bookings/appointment_c1_001') {
        return Promise.resolve({
          appointmentId: 'appointment_c1_001',
          status: 'cancelled',
          startsAt: '2030-01-02T04:00:00.000Z',
          endsAt: '2030-01-02T04:30:00.000Z',
          slotId: 'slot_20300102_1200'
        });
      }
      if (path === '/slots') {
        return Promise.resolve({
          slots: [
            {
              slotId: 'slot_20300102_1200',
              kind: 'initial',
              startsAt: '2030-01-02T04:00:00.000Z',
              available: true
            },
            {
              slotId: 'slot_20300102_1230',
              kind: 'initial',
              startsAt: '2030-01-02T04:30:00.000Z',
              available: true
            }
          ]
        });
      }
      return Promise.reject(new Error(`Unexpected request: ${path}`));
    });

    const next = await commitInternalTestBookingWrite({
      path: '/bookings/appointment_c1_001/cancel',
      body: {},
      state,
      request,
      applyContractWrite: (path, body, result) =>
        applyLocalWrite(state, path, body, result),
      onCommitted
    });

    expect(next.appointments[0].status).toBe('cancelled');
    expect(next.slots[0]).not.toHaveProperty('reservationId');
    expect(onCommitted).toHaveBeenCalledTimes(1);
    expect(onCommitted).toHaveBeenCalledWith(next);
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      '/bookings/appointment_c1_001/cancel',
      '/bookings/appointment_c1_001',
      '/slots'
    ]);
  });

  it('rethrows SERVICE_UNAVAILABLE when read-back still shows confirmed', async () => {
    const state = sampleState();
    const onCommitted = vi.fn();
    const applyContractWrite = vi.fn();
    const timeoutError = serviceUnavailableError();
    const request = vi.fn((path: string, options?: { method?: string }) => {
      if (
        path === '/bookings/appointment_c1_001/cancel' &&
        options?.method === 'POST'
      ) {
        return Promise.reject(timeoutError);
      }
      if (path === '/bookings/appointment_c1_001') {
        return Promise.resolve({
          appointmentId: 'appointment_c1_001',
          status: 'confirmed',
          startsAt: '2030-01-02T04:00:00.000Z',
          endsAt: '2030-01-02T04:30:00.000Z',
          slotId: 'slot_20300102_1200'
        });
      }
      return Promise.reject(new Error(`Unexpected request: ${path}`));
    });

    await expect(
      commitInternalTestBookingWrite({
        path: '/bookings/appointment_c1_001/cancel',
        body: {},
        state,
        request,
        applyContractWrite,
        onCommitted
      })
    ).rejects.toBe(timeoutError);
    expect(state.appointments[0].status).toBe('confirmed');
    expect(applyContractWrite).not.toHaveBeenCalled();
    expect(onCommitted).not.toHaveBeenCalled();
  });

  it('rethrows the original SERVICE_UNAVAILABLE error when read-back fails', async () => {
    const state = sampleState();
    const onCommitted = vi.fn();
    const applyContractWrite = vi.fn();
    const originalError = serviceUnavailableError();
    const request = vi.fn((path: string, options?: { method?: string }) => {
      if (
        path === '/bookings/appointment_c1_001/cancel' &&
        options?.method === 'POST'
      ) {
        return Promise.reject(originalError);
      }
      if (path === '/bookings/appointment_c1_001') {
        return Promise.reject(new Error('read-back failed'));
      }
      return Promise.reject(new Error(`Unexpected request: ${path}`));
    });

    await expect(
      commitInternalTestBookingWrite({
        path: '/bookings/appointment_c1_001/cancel',
        body: {},
        state,
        request,
        applyContractWrite,
        onCommitted
      })
    ).rejects.toBe(originalError);
    expect(applyContractWrite).not.toHaveBeenCalled();
    expect(onCommitted).not.toHaveBeenCalled();
  });

  it('does not read back on non-retryable errors such as CONFLICT', async () => {
    const state = sampleState();
    const conflictError = httpError(409);
    const request = vi.fn(() => Promise.reject(conflictError));

    await expect(
      commitInternalTestBookingWrite({
        path: '/bookings/appointment_c1_001/cancel',
        body: {},
        state,
        request,
        applyContractWrite: vi.fn()
      })
    ).rejects.toBe(conflictError);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('still applies local state and runs render hook when occupancy refresh throws', async () => {
    const state = sampleState();
    const onCommitted = vi.fn();
    const request = vi.fn((path: string, options?: { method?: string }) => {
      if (
        path === '/bookings/appointment_c1_001/cancel' &&
        options?.method === 'POST'
      ) {
        return Promise.resolve({
          appointmentId: 'appointment_c1_001',
          status: 'cancelled'
        });
      }
      return Promise.reject(new Error(`Unexpected request: ${path}`));
    });
    const refreshOccupancy = vi.fn(() => Promise.reject(httpError(503)));

    const next = await commitInternalTestBookingWrite({
      path: '/bookings/appointment_c1_001/cancel',
      body: {},
      state,
      request,
      applyContractWrite: (path, body, result) =>
        applyLocalWrite(state, path, body, result),
      refreshOccupancy,
      onCommitted
    });

    expect(next.appointments[0].status).toBe('cancelled');
    expect(next.slots).toEqual([]);
    expect(refreshOccupancy).toHaveBeenCalledTimes(1);
    expect(onCommitted).toHaveBeenCalledTimes(1);
    expect(onCommitted).toHaveBeenCalledWith(next);
  });

  it('converges arrive, complete, no-show and reschedule transitions on read-back', async () => {
    for (const [action, expectedStatus] of [
      ['arrive', 'arrived'],
      ['complete', 'completed'],
      ['no-show', 'no_show']
    ] as const) {
      const state = sampleState();
      const onCommitted = vi.fn();
      const request = vi.fn((path: string, options?: { method?: string }) => {
        if (options?.method === 'POST') {
          return Promise.reject(httpError(503));
        }
        if (path === '/bookings/appointment_c1_001') {
          return Promise.resolve({
            appointmentId: 'appointment_c1_001',
            status: expectedStatus,
            startsAt: '2030-01-02T04:00:00.000Z',
            endsAt: '2030-01-02T04:30:00.000Z'
          });
        }
        if (path === '/slots') return Promise.resolve({ slots: [] });
        return Promise.reject(new Error(`Unexpected request: ${path}`));
      });

      const next = await commitInternalTestBookingWrite({
        path: `/bookings/appointment_c1_001/${action}`,
        body: {},
        state,
        request,
        applyContractWrite: (path, body, result) =>
          applyLocalWrite(state, path, body, result),
        onCommitted
      });
      expect(next.appointments[0].status).toBe(expectedStatus);
      expect(onCommitted).toHaveBeenCalledTimes(1);
    }

    const rescheduleState = sampleState();
    const onRescheduled = vi.fn();
    const rescheduleRequest = vi.fn(
      (path: string, options?: { method?: string }) => {
        if (options?.method === 'POST') {
          return Promise.reject(httpError(503));
        }
        if (path === '/bookings/appointment_c1_001') {
          return Promise.resolve({
            appointmentId: 'appointment_c1_001',
            status: 'confirmed',
            slotId: 'slot_20300102_1230',
            startsAt: '2030-01-02T04:30:00.000Z',
            endsAt: '2030-01-02T05:00:00.000Z'
          });
        }
        if (path === '/slots') {
          return Promise.resolve({
            slots: [
              {
                slotId: 'slot_20300102_1200',
                kind: 'initial',
                startsAt: '2030-01-02T04:00:00.000Z',
                available: true
              },
              {
                slotId: 'slot_20300102_1230',
                kind: 'initial',
                startsAt: '2030-01-02T04:30:00.000Z',
                available: false
              }
            ]
          });
        }
        return Promise.reject(new Error(`Unexpected request: ${path}`));
      }
    );

    const rescheduled = await commitInternalTestBookingWrite({
      path: '/bookings/appointment_c1_001/reschedule',
      body: { slotId: 'slot_20300102_1230' },
      state: rescheduleState,
      request: rescheduleRequest,
      applyContractWrite: (path, body, result) =>
        applyLocalWrite(rescheduleState, path, body, result),
      onCommitted: onRescheduled
    });
    expect(rescheduled.appointments[0]).toMatchObject({
      status: 'confirmed',
      slotId: 'slot_20300102_1230',
      startsAt: '2030-01-02T04:30:00.000Z'
    });
    expect(onRescheduled).toHaveBeenCalledTimes(1);

    const unchangedState = sampleState();
    const timeoutError = httpError(503);
    await expect(
      commitInternalTestBookingWrite({
        path: '/bookings/appointment_c1_001/reschedule',
        body: { slotId: 'slot_20300102_1230' },
        state: unchangedState,
        request: (path, options) => {
          if (options?.method === 'POST') return Promise.reject(timeoutError);
          return Promise.resolve({
            appointmentId: 'appointment_c1_001',
            status: 'confirmed',
            slotId: 'slot_20300102_1200',
            startsAt: '2030-01-02T04:00:00.000Z',
            endsAt: '2030-01-02T04:30:00.000Z'
          });
        },
        applyContractWrite: vi.fn()
      })
    ).rejects.toBe(timeoutError);
  });
});

describe('staff follow-up booking and arrived reschedule', () => {
  it('registers a customer from before launch with an intake and no patient id', () => {
    const patient = {
      name: 'synthetic_person',
      phone: '0912000333',
      birthDate: '--05-20',
      nationality: 'domestic'
    };
    const mapped = mapInternalTestBookingRequest('/bookings', 'POST', {
      slotId: 'slot_001',
      bookingKind: 'follow_up',
      origin: 'staff',
      preLaunchPatient: true,
      patient,
      onBehalfPatientId: 'patient_local_001',
      itemIds: ['service_snoring'],
      noteTags: [],
      noticeChannel: 'phone'
    });
    expect(mapped?.body).toMatchObject({
      bookingKind: 'follow_up',
      preLaunchPatient: true,
      intake: patient
    });
    expect(mapped?.body).not.toHaveProperty('onBehalfPatientId');
  });

  it('sends a follow-up on the server patient id, never as an intake', () => {
    const mapped = mapInternalTestBookingRequest('/bookings', 'POST', {
      slotId: 'slot_001',
      itemIds: ['service_consult'],
      bookingKind: 'follow_up',
      origin: 'staff',
      onBehalfPatientId: 'patient_server_001',
      patient: {
        name: '王小明',
        phone: '0912345678',
        birthDate: '--03-08',
        nationality: 'domestic'
      }
    });
    expect(mapped?.body).toMatchObject({
      bookingKind: 'follow_up',
      onBehalfPatientId: 'patient_server_001'
    });
    expect(mapped?.body).not.toHaveProperty('intake');
  });

  it('repoints a staff booking at the server patient id read back after create', async () => {
    const state: any = {
      appointments: [],
      slots: [],
      patients: [{ id: 'patient_local_001', name: '王小明' }]
    };
    const request = vi.fn((path: string) => {
      if (path === '/bookings')
        return Promise.resolve({
          appointmentId: 'appointment_server_001',
          startsAt: '2030-01-02T04:00:00.000Z'
        });
      if (path === '/state')
        return Promise.resolve({
          appointments: [
            { id: 'appointment_server_001', patientId: 'patient_server_001' }
          ],
          patients: [{ id: 'patient_server_001', name: '王小明' }]
        });
      return Promise.reject(new Error(`Unexpected request: ${path}`));
    });
    const next = await commitInternalTestBookingWrite({
      path: '/bookings',
      body: { slotId: 'slot_001', origin: 'staff', bookingKind: 'initial' },
      state,
      request,
      applyContractWrite: (_path: string, _body: unknown, result: any) => {
        state.appointments.push({
          id: result.appointmentId,
          patientId: 'patient_local_001'
        });
      },
      refreshOccupancy: vi.fn((_request: unknown, current: unknown) =>
        Promise.resolve(current)
      ),
      onCommitted: vi.fn()
    });
    expect(next.appointments[0].patientId).toBe('patient_server_001');
    expect(next.patients.map((item: any) => item.id)).toContain(
      'patient_server_001'
    );
  });

  it('offers reschedule in the card for a confirmed appointment but not an arrived one', () => {
    const render: any = initialState();
    const row = (id: string, status: string) => ({
      id,
      slotId: `slot_${id}`,
      startsAt: '2030-01-02T04:00:00.000Z',
      patientId: 'patient_001',
      bookingKind: 'initial',
      status
    });
    render.appointments = [
      row('appointment_a', 'confirmed'),
      row('appointment_b', 'arrived')
    ];
    const offers = (appointment: any) =>
      cardActions(render, appointment).some(
        (action: any) => action.id === 'card_reschedule'
      );
    expect(offers(render.appointments[0])).toBe(true);
    expect(offers(render.appointments[1])).toBe(false);
  });
});

describe('idempotency key reuse after an unknown outcome', () => {
  afterEach(() => {
    clearInternalTestReturnSession();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function setup(
    replies: Array<() => Promise<unknown>>,
    pathname = '/booking'
  ) {
    const memory = new Map<string, string>();
    vi.stubGlobal('location', { pathname });
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => memory.set(key, value),
      removeItem: (key: string) => memory.delete(key)
    });
    const fetchImpl = vi.fn((..._args: unknown[]) => replies.shift()!());
    const transport = createInternalTestBookingTransport({
      local: vi.fn(() => Promise.resolve({})),
      toError: httpTransportError,
      fetchImpl
    });
    const requests = () =>
      fetchImpl.mock.calls
        .filter(([url]) => url === '/v1/bookings')
        .map((call) => {
          const options = call[1] as {
            body: string;
            headers: Record<string, string>;
          };
          return {
            key: (JSON.parse(options.body) as { idempotencyKey: string })
              .idempotencyKey,
            session: options.headers['x-return-session']
          };
        });
    const keys = () => requests().map(({ key }) => key);
    return { transport, keys, requests, memory };
  }
  const ok = () =>
    Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  const timeout = () =>
    Promise.reject(new DOMException('timed out', 'AbortError'));
  const conflict = () =>
    Promise.resolve({
      ok: false,
      status: 409,
      json: () => Promise.resolve({ error: { code: 'SLOT_UNAVAILABLE' } })
    });
  const create = (slotId = 'slot_a') => ({
    method: 'POST',
    body: JSON.stringify({ slotId, serviceId: 'svc_a', bookingKind: 'initial' })
  });

  const response = (status: number) => ({
    ok: status === 200,
    status,
    json: () =>
      Promise.resolve(
        status === 200
          ? { appointmentId: 'synthetic_delayed_booking', status: 'confirmed' }
          : {
              error: {
                code:
                  status === 401
                    ? 'UNAUTHENTICATED'
                    : status === 409
                      ? 'SLOT_UNAVAILABLE'
                      : 'SERVICE_UNAVAILABLE'
              }
            }
      )
  });
  const followUp = (slotId: string) => ({
    method: 'POST',
    body: JSON.stringify({
      slotId,
      serviceId: 'svc_a',
      bookingKind: 'follow_up'
    })
  });
  const deferredResponse = () => {
    let finish!: (value: ReturnType<typeof response>) => void;
    const pending = new Promise<ReturnType<typeof response>>((resolve) => {
      finish = resolve;
    });
    return { pending, finish };
  };

  it.each([200, 409, 401])(
    'isolates same-body return-session retries from a late %s in another context',
    async (status) => {
      const late = deferredResponse();
      const { transport, requests, memory } = setup([
        () => late.pending,
        () =>
          Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ sessionId: 'synthetic_return_b' })
          }),
        () => Promise.resolve(response(503)),
        ok
      ]);
      memory.set('itrs', 'synthetic_return_a');
      const command = followUp(`synthetic_cross_context_${status}`);
      const old = transport('/bookings', command);
      const outcome =
        status === 200
          ? expect(old).resolves.toMatchObject({
              appointmentId: 'synthetic_delayed_booking'
            })
          : expect(old).rejects.not.toHaveProperty('returnSessionExpired');
      await transport('/patient/bookings/lookup', {
        method: 'POST',
        body: JSON.stringify({
          phone: 'synthetic_phone_b',
          birthDate: '--02-02'
        })
      });
      await expect(transport('/bookings', command)).rejects.toMatchObject({
        retryable: true
      });
      late.finish(response(status));
      await outcome;
      expect(memory.get('itrs')).toBe('synthetic_return_b');
      await transport('/bookings', command);
      const [a, b, retry] = requests();
      expect(a.session).toBe('synthetic_return_a');
      expect(b.session).toBe('synthetic_return_b');
      expect(retry.session).toBe('synthetic_return_b');
      expect(b.key).not.toBe(a.key);
      expect(retry.key).toBe(b.key);
    }
  );

  it('does not retain an old key when the same opaque value is issued in a new logical context', async () => {
    const late = deferredResponse();
    const { transport, requests, memory } = setup([
      () => late.pending,
      () =>
        Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({ sessionId: 'synthetic_reissued_session' })
        }),
      () => Promise.resolve(response(503)),
      ok
    ]);
    memory.set('itrs', 'synthetic_reissued_session');
    const command = followUp('synthetic_generation_reset');
    const old = transport('/bookings', command);
    const oldResult = expect(old).rejects.not.toHaveProperty(
      'returnSessionExpired'
    );
    await transport('/patient/bookings/lookup', {
      method: 'POST',
      body: JSON.stringify({ phone: 'synthetic_phone', birthDate: '--02-02' })
    });
    await expect(transport('/bookings', command)).rejects.toMatchObject({
      retryable: true
    });
    late.finish(response(401));
    await oldResult;
    expect(memory.get('itrs')).toBe('synthetic_reissued_session');
    await transport('/bookings', command);
    const [a, b, retry] = requests();
    expect(a.session).toBe(b.session);
    expect(a.key).not.toBe(b.key);
    expect(retry.key).toBe(b.key);
  });

  it('also partitions an outstanding key if the attached opaque session changes', async () => {
    const { transport, requests, memory } = setup([
      () => Promise.resolve(response(503)),
      ok
    ]);
    const command = followUp('synthetic_token_reset');
    memory.set('itrs', 'synthetic_token_a');
    await expect(transport('/bookings', command)).rejects.toMatchObject({
      retryable: true
    });
    memory.set('itrs', 'synthetic_token_b');
    await transport('/bookings', command);
    const [a, b] = requests();
    expect(a.session).not.toBe(b.session);
    expect(a.key).not.toBe(b.key);
  });

  it.each([200, 409])(
    'does not discard a newer same-context key when an expired request settles with %s',
    async (status) => {
      const late = deferredResponse();
      const { transport, keys, memory } = setup([
        () => late.pending,
        () => Promise.resolve(response(503)),
        ok
      ]);
      memory.set('itrs', 'synthetic_return_same');
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
      const command = followUp(`synthetic_key_replacement_${status}`);
      const old = transport('/bookings', command);
      const outcome =
        status === 200
          ? expect(old).resolves.toBeDefined()
          : expect(old).rejects.toBeDefined();
      clock.mockReturnValue(1000 + 300_001);
      await expect(transport('/bookings', command)).rejects.toMatchObject({
        retryable: true
      });
      late.finish(response(status));
      await outcome;
      await transport('/bookings', command);
      const [a, b, retry] = keys();
      expect(b).not.toBe(a);
      expect(retry).toBe(b);
    }
  );

  it('retains one key for same-return-context unknown outcomes but releases on a definitive response', async () => {
    const { transport, keys, memory } = setup([
      timeout,
      () => Promise.resolve(response(503)),
      () => Promise.resolve(response(429)),
      ok,
      conflict,
      ok
    ]);
    memory.set('itrs', 'synthetic_return_retry');
    const command = followUp('synthetic_same_context_retry');
    for (let i = 0; i < 3; i++)
      await expect(transport('/bookings', command)).rejects.toBeDefined();
    await transport('/bookings', command);
    await expect(transport('/bookings', command)).rejects.toMatchObject({
      retryable: false
    });
    await transport('/bookings', command);
    const [a, b, c, d, e, f] = keys();
    expect([b, c, d]).toEqual([a, a, a]);
    expect(e).not.toBe(a);
    expect(f).not.toBe(e);
  });

  it.each([
    '/bookings',
    '/patient/bookings/synthetic_booking_001/self-reschedule',
    '/patient/bookings/synthetic_booking_001/self-cancel'
  ])(
    'treats a success whose body is cut off as unknown and keeps the key: %s',
    async (path) => {
      const bodies: string[] = [];
      const memory = new Map([['itrs', 'synthetic_return_cut']]);
      vi.stubGlobal('location', { pathname: '/booking' });
      vi.stubGlobal('sessionStorage', {
        getItem: (key: string) => memory.get(key) ?? null,
        setItem: (key: string, value: string) => memory.set(key, value),
        removeItem: (key: string) => memory.delete(key)
      });
      const transport = createInternalTestBookingTransport({
        local: vi.fn(() => Promise.resolve({})),
        toError: httpTransportError,
        fetchImpl: vi.fn((_url: string, options: { body: string }) => {
          bodies.push(options.body);
          return Promise.resolve({
            ok: true,
            json: () =>
              bodies.length === 1
                ? Promise.reject(new SyntaxError('cut off'))
                : Promise.resolve({ appointmentId: 'synthetic_booking_001' })
          });
        })
      });
      const command = {
        method: 'POST',
        body: JSON.stringify({
          slotId: 'slot_a',
          targetSlotId: 'slot_b',
          serviceId: 'svc_a',
          bookingKind: 'follow_up'
        })
      };
      await expect(transport(path, command)).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        retryable: true
      });
      await transport(path, command);
      const [first, retry] = bodies.map(
        (body) =>
          (JSON.parse(body) as { idempotencyKey: string }).idempotencyKey
      );
      expect(first).toEqual(expect.any(String));
      expect(retry).toBe(first);
    }
  );

  // 舊網頁配新伺服器：清單多一欄（contactMissed），照樣列得出那一筆。
  it('lists a visit whose row carries a field this page does not know', async () => {
    vi.stubGlobal('location', { pathname: '/admin' });
    const row = {
      appointmentId: 'appointment_missed',
      status: 'cancelled',
      startsAt: '2030-01-02T04:00:00.000Z',
      endsAt: '2030-01-02T04:30:00.000Z',
      bookingKind: 'initial',
      slotId: 'slot_missed',
      patientId: 'patient_missed'
    };
    const listed = async (more: object) => {
      const transport = createInternalTestBookingTransport({
        local: vi.fn(() => Promise.resolve(initialState())),
        toError: httpTransportError,
        fetchImpl: vi.fn((url: string) =>
          Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve(
                url.startsWith('/v1/bookings')
                  ? {
                      appointments: url.includes('range=past')
                        ? [{ ...row, ...more }]
                        : []
                    }
                  : url.startsWith('/v1/slots')
                    ? { slots: [], months: ['2030-01'] }
                    : url.startsWith('/v1/schedule')
                      ? { schedule: initialState().schedule }
                      : { consultants: [] }
              )
          })
        )
      });
      const state = (await transport('/state')) as {
        appointments: { id: string; status: string }[];
      };
      return state.appointments.map(({ id, status }) => [id, status]);
    };
    const plain = await listed({});
    expect(plain).toEqual([['appointment_missed', 'cancelled']]);
    expect(
      await listed({ contactMissed: { lastOutcome: 'no_answer' } })
    ).toEqual(plain);
  });

  // 暫停的 503 多帶一個標頭；自動重試照舊，工作臺只有那一句話換成給員工看的。
  describe('a 503 while the booking page is paused', () => {
    const refused = async (
      paused: boolean,
      pathname: string,
      method: string
    ) => {
      vi.stubGlobal('location', { pathname });
      const fetchImpl = vi.fn(() =>
        Promise.resolve({
          ok: false,
          status: 503,
          headers: new Headers(paused ? { 'X-Clinic-Maintenance': 'on' } : {}),
          json: () =>
            Promise.resolve({
              error: {
                code: 'SERVICE_UNAVAILABLE',
                message: '目前暫停線上預約，請來電 02-2577-1314。'
              }
            })
        })
      );
      const client = createApiClient(
        createInternalTestBookingTransport({
          local: vi.fn(() => Promise.resolve({})),
          toError: httpTransportError,
          fetchImpl
        }) as never
      );
      const error: ApiClientError = await client
        .request(
          method === 'GET' ? '/slots' : '/bookings',
          method === 'GET'
            ? {}
            : {
                method,
                body: JSON.stringify({ slotId: 'slot_a', serviceId: 'svc_a' })
              }
        )
        .then(
          () => Promise.reject(new Error('should refuse')),
          (reason: ApiClientError) => reason
        );
      const { name, message, code, retryable, reason, correlationId } = error;
      return {
        paused: (error as { paused?: boolean }).paused,
        same: { name, message, code, retryable, reason, correlationId },
        calls: fetchImpl.mock.calls.length
      };
    };

    it.each([
      ['/booking', 'POST', 1],
      ['/booking', 'GET', 2],
      ['/admin', 'POST', 1],
      ['/admin', 'GET', 2]
    ])('%s %s only gains the mark', async (pathname, method, calls) => {
      const marked = await refused(true, pathname, method);
      const plain = await refused(false, pathname, method);
      expect([marked.paused, plain.paused]).toEqual([true, undefined]);
      // 員工看到的是工作臺自己的那一句，不叫他打給自己的診所；其他欄位都一樣。
      expect(marked.same).toEqual({
        ...plain.same,
        message:
          pathname === '/booking'
            ? '目前暫停線上預約，請來電 02-2577-1314。'
            : '預約頁暫停中，現在只能看、不能改。'
      });
      expect(marked.same).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        retryable: true
      });
      expect([marked.calls, plain.calls]).toEqual([calls, calls]);
    });
  });

  // 讀取回了 200、內容卻斷掉：是沒讀到，不是「沒有資料」。
  describe('when a read answers 200 but its body is cut off', () => {
    const EMPTY: [RegExp, unknown][] = [
      [/^\/v1\/slots/, { slots: [], months: ['2030-01'] }],
      [/^\/v1\/bookings\?/, { appointments: [] }],
      [/^\/v1\/consultants/, { consultants: [] }],
      [/^\/v1\/schedule/, { schedule: initialState().schedule }]
    ];
    const reading = (cut: string, pathname = '/admin') => {
      vi.stubGlobal('location', { pathname });
      return createInternalTestBookingTransport({
        local: vi.fn(() => Promise.resolve(initialState())),
        toError: httpTransportError,
        fetchImpl: vi.fn((url: string) =>
          Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              url.startsWith(cut)
                ? Promise.reject(new SyntaxError('cut off'))
                : Promise.resolve(EMPTY.find(([at]) => at.test(url))?.[1] ?? {})
          })
        )
      });
    };
    const unread = { code: 'SERVICE_UNAVAILABLE', retryable: true };

    it.each([
      ['the times', '/slots', '/v1/slots'],
      ['one month of times', '/slots', '/v1/slots', { month: '2030-03' }],
      ['the hours', '/schedule', '/v1/schedule'],
      ['one booking', '/bookings/synthetic_booking_001', '/v1/bookings/'],
      ['the contact list', '/contacts', '/v1/contacts'],
      ['which check a deletion needs', '/staff-step-up', '/v1/staff-step-up'],
      ['the whole page: times', '/state', '/v1/slots'],
      ['the whole page: hours', '/state', '/v1/schedule'],
      ['the whole page: visits', '/state', '/v1/bookings?range=upcoming'],
      ['the whole page: last week', '/state', '/v1/bookings?range=past']
    ])('asks to try again: %s', async (_name, path, cut, body?: object) => {
      await expect(
        reading(cut)(
          path,
          body === undefined ? {} : { body: JSON.stringify(body) }
        )
      ).rejects.toMatchObject(unread);
    });

    it('marks the patient page times as not read, never as none', async () => {
      const transport = reading('/v1/slots', '/booking');
      await expect(
        refreshPublishedOccupancy(transport as never, initialState() as never)
      ).resolves.toMatchObject({ slots: [], slotsUnread: true });
    });

    it.each(['/v1/consultants', '/v1/bookings?range=overdue'])(
      'keeps the rest of the staff page: %s',
      async (cut) => {
        await expect(reading(cut)('/state')).resolves.toHaveProperty(
          'appointments'
        );
      }
    );
  });

  it('clears exactly the expired current return session and starts a fresh context after verification', async () => {
    const { transport, requests, memory } = setup([
      () => Promise.resolve(response(503)),
      () => Promise.resolve(response(401)),
      () =>
        Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ sessionId: 'synthetic_return_renewed' })
        }),
      ok
    ]);
    const command = followUp('synthetic_expiration_retry');
    memory.set('itrs', 'synthetic_return_expiring');
    await expect(transport('/bookings', command)).rejects.toMatchObject({
      retryable: true
    });
    await expect(transport('/bookings', command)).rejects.toMatchObject({
      returnSessionExpired: true
    });
    expect(memory.has('itrs')).toBe(false);
    await transport('/patient/bookings/lookup', {
      method: 'POST',
      body: JSON.stringify({ phone: 'synthetic_phone', birthDate: '--02-02' })
    });
    await transport('/bookings', command);
    const [a, retry, fresh] = requests();
    expect(retry.key).toBe(a.key);
    expect(fresh.key).not.toBe(a.key);
    expect(fresh.session).toBe('synthetic_return_renewed');
  });

  it('preserves anonymous intake replay even though its context is cleared on every attempt', async () => {
    const { transport, requests, memory } = setup([
      timeout,
      () => Promise.resolve(response(503)),
      ok
    ]);
    memory.set('itrs', 'synthetic_old_return');
    const command = {
      method: 'POST',
      body: JSON.stringify({
        slotId: 'synthetic_anon_retry_slot',
        serviceId: 'svc_a',
        bookingKind: 'initial',
        intake: {
          name: 'synthetic_intake',
          phone: 'synthetic_phone',
          birthDate: '--02-02',
          nationality: 'domestic',
          privacyConsent: true
        }
      })
    };
    await expect(transport('/bookings', command)).rejects.toBeDefined();
    await expect(transport('/bookings', command)).rejects.toMatchObject({
      retryable: true
    });
    await transport('/bookings', command);
    const [a, b, c] = requests();
    expect([b.key, c.key]).toEqual([a.key, a.key]);
    expect([a.session, b.session, c.session]).toEqual([
      undefined,
      undefined,
      undefined
    ]);
    expect(memory.has('itrs')).toBe(false);
  });

  it('keeps the existing staff unknown-outcome retry semantics without a return session', async () => {
    const { transport, requests, memory } = setup(
      [() => Promise.resolve(response(503)), ok],
      '/staff'
    );
    memory.set('itrs', 'synthetic_wrong_context');
    const command = create('synthetic_staff_retry_slot');
    await expect(transport('/bookings', command)).rejects.toMatchObject({
      retryable: true
    });
    await transport('/bookings', command);
    const [a, b] = requests();
    expect(b.key).toBe(a.key);
    expect(a.session).toBeUndefined();
    expect(b.session).toBeUndefined();
  });

  it('resends a timed-out create with the same key, then uses a new one after success', async () => {
    const { transport, keys } = setup([timeout, ok, ok]);
    await expect(transport('/bookings', create())).rejects.toBeDefined();
    await transport('/bookings', create());
    await transport('/bookings', create());
    const [first, second, third] = keys();
    expect(second).toBe(first);
    expect(third).not.toBe(first);
  });

  it('keeps the key while unknown-outcome retries keep coming, even past five minutes from the first', async () => {
    const now = vi.spyOn(Date, 'now');
    const { transport, keys } = setup([timeout, timeout, ok]);
    now.mockReturnValue(0);
    await expect(transport('/bookings', create())).rejects.toBeDefined();
    now.mockReturnValue(4 * 60_000);
    await expect(transport('/bookings', create())).rejects.toBeDefined();
    // 8 分鐘：離第一次已超過 5 分鐘，但離上一次重送只有 4 分鐘，仍是同一筆。
    now.mockReturnValue(8 * 60_000);
    await transport('/bookings', create());
    const [first, second, third] = keys();
    expect(second).toBe(first);
    expect(third).toBe(first);
  });

  describe('登入過期後同一個人接著填', () => {
    const MINUTE = 60_000;
    const expired = () => Promise.resolve(response(401));
    const at = (minutes: number) =>
      vi.spyOn(Date, 'now').mockReturnValue(minutes * MINUTE);

    it('遇到 401 不換 key，說清楚沒有送出、請再按一次', async () => {
      at(0);
      const { transport, keys } = setup([expired, ok, ok], '/staff');
      await expect(transport('/bookings', create())).rejects.toMatchObject({
        message: '登入過期，剛才那一筆沒有送出，請再按一次。',
        retryable: false
      });
      await transport('/bookings', create());
      await transport('/bookings', create());
      const [first, second, third] = keys();
      expect(second).toBe(first);
      expect(third).not.toBe(first);
    });

    it.each([1, 9])(
      '結果不明之後重試遇到 401：%s 分鐘後接回還是同一把 key，也還說不確定',
      async (minutes) => {
        at(0);
        const { transport, keys } = setup([timeout, expired, ok], '/staff');
        await expect(transport('/bookings', create())).rejects.toBeDefined();
        await expect(transport('/bookings', create())).rejects.toMatchObject({
          message: '登入過期了。',
          retryable: true
        });
        at(minutes);
        renewHeldKeys(0);
        await transport('/bookings', create());
        const [first, second, third] = keys();
        expect(second).toBe(first);
        expect(third).toBe(first);
      }
    );

    it('過期之前就已經失效的 key 不會被救回來', async () => {
      at(0);
      const { transport, keys } = setup([timeout, ok], '/staff');
      await expect(transport('/bookings', create())).rejects.toBeDefined();
      at(6);
      renewHeldKeys(6 * MINUTE);
      await transport('/bookings', create());
      const [first, second] = keys();
      expect(second).not.toBe(first);
    });

    it('客人頁的 401 照舊：換新 key，不說登入過期', async () => {
      const { transport, keys } = setup([expired, ok]);
      const refused = await transport('/bookings', create()).catch(
        (error: unknown) => error
      );
      expect(String(refused)).not.toContain('登入過期');
      await transport('/bookings', create());
      const [first, second] = keys();
      expect(second).not.toBe(first);
    });
  });

  describe('repeating an action on the same booking', () => {
    const staff = (replies: Array<() => Promise<unknown>>) => {
      setup([], '/staff');
      const sent: { url: string; key: string }[] = [];
      const fetchImpl = vi.fn((url: string, init: { body: string }) => {
        sent.push({
          url,
          key: (JSON.parse(init.body) as { idempotencyKey: string })
            .idempotencyKey
        });
        return replies.shift()!();
      });
      return {
        sent,
        send: createInternalTestBookingTransport({
          local: vi.fn(() => Promise.resolve({})),
          toError: httpTransportError,
          fetchImpl
        })
      };
    };
    const post = (body: Record<string, unknown> = {}) => ({
      method: 'POST',
      body: JSON.stringify(body)
    });
    const arrive = '/bookings/appointment_key_001/arrive';
    const revert = '/bookings/appointment_key_001/arrival-correction';

    it('uses a new key for 到診 after 到診改回, even when the first answer was lost', async () => {
      const { send, sent } = staff([timeout, ok, ok]);
      await expect(send(arrive, post())).rejects.toBeDefined();
      await send(revert, post({ reason: '按錯了' }));
      await send(arrive, post());
      expect(sent[2]!.url).toBe(sent[0]!.url);
      expect(sent[2]!.key).not.toBe(sent[0]!.key);
    });

    it('keeps the key while the same action is retried, whatever happens to another booking', async () => {
      const { send, sent } = staff([timeout, ok, ok]);
      await expect(send(arrive, post())).rejects.toBeDefined();
      await send('/bookings/appointment_key_002/arrive', post());
      await send(arrive, post());
      expect(sent[2]!.key).toBe(sent[0]!.key);
    });

    it('keeps the key of an unanswered create when another booking is changed', async () => {
      const { send, sent } = staff([timeout, ok, ok]);
      const body = post({ slotId: 'slot_a', bookingKind: 'initial' });
      await expect(send('/bookings', body)).rejects.toBeDefined();
      await send(arrive, post());
      await send('/bookings', body);
      expect(sent[2]!.key).toBe(sent[0]!.key);
    });

    it('keeps the key of an unanswered create when a different booking is created', async () => {
      const { send, sent } = staff([timeout, ok, ok]);
      const body = post({ slotId: 'slot_a', bookingKind: 'initial' });
      await expect(send('/bookings', body)).rejects.toBeDefined();
      await send(
        '/bookings',
        post({ slotId: 'slot_b', bookingKind: 'initial' })
      );
      await send('/bookings', body);
      expect(sent[2]!.key).toBe(sent[0]!.key);
    });

    it.each([
      ['notes', { noteText: '請提早到' }],
      ['consultant', { consultantId: 'consultant_001' }],
      ['patient-flag', { flagged: true, reason: '走路不穩' }],
      [
        'identity-review',
        {
          outcome: 'not_same_person',
          reasonCode: 'identity_never_visited'
        }
      ],
      ['nhi-card', { nhiCardMissing: true }]
    ])(
      'keeps the key of an unanswered 到診 when %s is saved on the same booking',
      async (action, body) => {
        const { send, sent } = staff([timeout, ok, ok]);
        await expect(send(arrive, post())).rejects.toBeDefined();
        await send(`/bookings/appointment_key_001/${action}`, post(body));
        await send(arrive, post());
        expect(sent[2]!.key).toBe(sent[0]!.key);
      }
    );

    it('uses a new key for a note saved again after a different note', async () => {
      const { send, sent } = staff([timeout, ok, ok]);
      const notes = '/bookings/appointment_key_001/notes';
      const first = post({ noteText: '請提早到' });
      await expect(send(notes, first)).rejects.toBeDefined();
      await send(notes, post({ noteText: '改約下午' }));
      await send(notes, first);
      expect(sent[2]!.key).not.toBe(sent[0]!.key);
    });

    it('uses a new key to add the no-card mark again after it was removed', async () => {
      const { send, sent } = staff([timeout, ok, ok]);
      const card = '/bookings/appointment_key_001/nhi-card';
      const on = post({ nhiCardMissing: true });
      await expect(send(card, on)).rejects.toBeDefined();
      await send(card, post({ nhiCardMissing: false }));
      await send(card, on);
      expect(sent[2]!.key).not.toBe(sent[0]!.key);
    });

    // 「注意」屬於客人：從另一筆預約解除，也算改過同一個標記。
    it('uses a new key to flag again after the flag was removed from another booking', async () => {
      const { send, sent } = staff([timeout, ok, ok]);
      const flag = '/bookings/appointment_key_001/patient-flag';
      const on = post({ flagged: true, reason: '走路不穩' });
      await expect(send(flag, on)).rejects.toBeDefined();
      await send(
        '/bookings/appointment_key_002/patient-flag',
        post({ flagged: false })
      );
      await send(flag, on);
      expect(sent[2]!.key).not.toBe(sent[0]!.key);
    });

    it('uses a new key once a read-back has confirmed the lost write', async () => {
      const { send, sent } = staff([timeout, ok]);
      await commitInternalTestBookingWrite({
        path: arrive,
        state: {
          appointments: [{ id: 'appointment_key_001', status: 'confirmed' }],
          slots: []
        },
        request: (path: string, options?: { method?: string }) =>
          options?.method === 'POST'
            ? send(path, options).catch(() => {
                throw httpTransportError({
                  status: 503,
                  code: 'SERVICE_UNAVAILABLE'
                });
              })
            : Promise.resolve({
                appointmentId: 'appointment_key_001',
                status: 'arrived'
              }),
        refreshOccupancy: (_request: unknown, current: unknown) =>
          Promise.resolve(current)
      });
      await send(arrive, post());
      expect(sent[1]!.key).not.toBe(sent[0]!.key);
    });
  });

  it('drops the key after a definite 4xx answer and keys by request content', async () => {
    const { transport, keys } = setup([conflict, ok, timeout, ok]);
    await expect(transport('/bookings', create())).rejects.toBeDefined();
    await transport('/bookings', create());
    await expect(
      transport('/bookings', create('slot_b'))
    ).rejects.toBeDefined();
    await transport('/bookings', create('slot_c'));
    const [a, b, c, d] = keys();
    expect(b).not.toBe(a);
    expect(d).not.toBe(c);
  });
});

describe('consultants and the attention flag online (DEMO-FOLLOWUP-2026-12-15)', () => {
  afterEach(() => vi.unstubAllGlobals());

  const row = {
    appointmentId: 'appointment_api_001',
    status: 'confirmed',
    startsAt: '2030-01-02T04:00:00.000Z',
    endsAt: '2030-01-02T04:30:00.000Z',
    bookingKind: 'initial',
    slotId: 'slot_20300102_1200',
    patientId: 'patient_opaque_001',
    consultant: { consultantId: 'consultant_001' },
    patientFlagged: true,
    patientFlagReason: '合成原因'
  };
  const roster = [
    {
      consultantId: 'consultant_001',
      displayName: '合成諮詢師甲',
      active: true
    }
  ];

  function load(location: string, upcomingRows: unknown[], rosterStatus = 200) {
    vi.stubGlobal('location', { pathname: location });
    const memory = new Map<string, string>([['itrs', 'synthetic_return_001']]);
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => memory.set(key, value),
      removeItem: (key: string) => memory.delete(key)
    });
    const reads: string[] = [];
    const json = (body: unknown, ok = true, status = 200) =>
      Promise.resolve({ ok, status, json: () => Promise.resolve(body) });
    const fetchImpl = vi.fn((url: string) => {
      reads.push(url);
      if (url === '/v1/slots') return json({ slots: [] });
      if (url === '/v1/schedule')
        return json({
          publishedVersion: 1,
          publishedAt: '2030-01-01T00:00:00.000Z',
          schedule: initialState().schedule
        });
      if (url === '/v1/consultants')
        return rosterStatus === 200
          ? json({ consultants: roster })
          : json(
              { error: { code: 'AUTHORIZATION_DENIED' } },
              false,
              rosterStatus
            );
      if (url === UPCOMING) return json({ appointments: upcomingRows });
      return json({ appointments: [] });
    });
    const transport = createInternalTestBookingTransport({
      local: vi.fn(() => Promise.resolve({ version: 8, slots: [] })),
      toError: httpTransportError,
      fetchImpl
    });
    return { reads, transport };
  }

  it('maps the roster, the assignment and the flag from the staff list into the state', async () => {
    const { transport } = load('/staff', [
      row,
      {
        ...row,
        appointmentId: 'appointment_api_002',
        consultant: undefined,
        patientFlagged: undefined,
        patientFlagReason: undefined
      }
    ]);
    const state: any = await transport('/state');
    expect(state.consultants).toEqual(roster);
    expect(state.appointments[0]).toMatchObject({
      consultant: { consultantId: 'consultant_001' },
      patientFlagged: true,
      patientFlagReason: '合成原因'
    });
    expect(state.appointments[1]).not.toHaveProperty('consultant');
    expect(state.appointments[1]).not.toHaveProperty('patientFlagged');
    expect(state.appointments[1]).not.toHaveProperty('patientFlagReason');
  });

  it('leaves the roster out, rather than guessing one, when it cannot be read', async () => {
    const { transport } = load('/staff', [row], 403);
    const state: any = await transport('/state');
    expect(state).not.toHaveProperty('consultants');
    expect(state.appointments).toHaveLength(1);
  });

  it('never reads the roster nor keeps either field on the patient page', async () => {
    const { reads, transport } = load('/booking', [row]);
    const state: any = await transport('/state');
    expect(reads).not.toContain('/v1/consultants');
    expect(state).not.toHaveProperty('consultants');
    for (const appointment of state.appointments) {
      expect(appointment).not.toHaveProperty('consultant');
      expect(appointment).not.toHaveProperty('patientFlagged');
      expect(appointment).not.toHaveProperty('patientFlagReason');
    }
  });

  it('maps the writes onto the v1 routes with an idempotency key', () => {
    const assign = mapInternalTestBookingRequest(
      '/bookings/appointment_api_001/consultant',
      'POST',
      { consultantId: 'consultant_001' }
    );
    expect(assign).toMatchObject({
      url: '/v1/bookings/appointment_api_001/consultant',
      method: 'POST',
      body: { consultantId: 'consultant_001' }
    });
    expect(assign?.body.idempotencyKey).toMatch(/^idem_/);
    expect(
      mapInternalTestBookingRequest(
        '/bookings/appointment_api_001/consultant',
        'POST',
        { consultantId: null }
      )?.body.consultantId
    ).toBeNull();
    expect(
      mapInternalTestBookingRequest(
        '/bookings/appointment_api_001/patient-flag',
        'POST',
        { flagged: true, reason: '合成原因' }
      )
    ).toMatchObject({
      url: '/v1/bookings/appointment_api_001/patient-flag',
      body: { flagged: true, reason: '合成原因' }
    });
    // 解除時不帶原因，伺服器會拒絕多出來的欄位。
    expect(
      mapInternalTestBookingRequest(
        '/bookings/appointment_api_001/patient-flag',
        'POST',
        { flagged: false, reason: '合成原因' }
      )?.body
    ).not.toHaveProperty('reason');
    expect(
      mapInternalTestBookingRequest('/consultants', 'POST', {
        displayName: '合成諮詢師甲'
      })
    ).toMatchObject({
      url: '/v1/consultants',
      method: 'POST',
      body: { displayName: '合成諮詢師甲' }
    });
    const edit = mapInternalTestBookingRequest(
      '/consultants/consultant_001',
      'POST',
      { active: false }
    );
    expect(edit).toMatchObject({
      url: '/v1/consultants/consultant_001',
      method: 'PATCH'
    });
    expect(edit?.body).toMatchObject({ active: false });
    expect(edit?.body).not.toHaveProperty('displayName');
  });

  it('sends the consultant chosen on the create form, and only then', () => {
    const body = {
      slotId: 'slot_001',
      itemIds: ['service_consult'],
      bookingKind: 'initial'
    };
    expect(
      mapInternalTestBookingRequest('/bookings', 'POST', {
        ...body,
        consultantId: 'consultant_001'
      })?.body.consultantId
    ).toBe('consultant_001');
    for (const consultantId of [undefined, '', 7])
      expect(
        mapInternalTestBookingRequest('/bookings', 'POST', {
          ...body,
          consultantId
        })?.body
      ).not.toHaveProperty('consultantId');
  });

  it('applies a saved assignment and flag to the screen without a re-read', async () => {
    const { applyEditWrite } =
      await import('../public/modules/internal-test-booking-transport.js');
    const state: any = {
      appointments: [
        { id: 'a1', patientId: 'p1' },
        { id: 'a2', patientId: 'p1' },
        { id: 'a3', patientId: 'p2' }
      ]
    };
    expect(
      applyEditWrite(
        state,
        '/bookings/a1/consultant',
        {},
        { appointmentId: 'a1', consultantId: 'consultant_001' },
        'now'
      )
    ).toBe(true);
    expect(state.appointments[0].consultant).toEqual({
      consultantId: 'consultant_001'
    });
    applyEditWrite(
      state,
      '/bookings/a1/consultant',
      {},
      { appointmentId: 'a1', consultantId: null },
      'now'
    );
    expect(state.appointments[0]).not.toHaveProperty('consultant');
    applyEditWrite(
      state,
      '/bookings/a1/patient-flag',
      { flagged: true, reason: '合成原因' },
      { appointmentId: 'a1', flagged: true },
      'now'
    );
    expect(state.appointments.map((item: any) => item.patientFlagged)).toEqual([
      true,
      true,
      undefined
    ]);
    expect(state.appointments[1].patientFlagReason).toBe('合成原因');
    applyEditWrite(
      state,
      '/bookings/a2/patient-flag',
      {},
      { appointmentId: 'a2', flagged: false },
      'now'
    );
    expect(
      state.appointments.some(
        (item: any) => item.patientFlagged || 'patientFlagReason' in item
      )
    ).toBe(false);
    // 「待櫃台確認」也屬於客人：同一位的預約一起拿掉，別人的不動。
    for (const item of state.appointments) item.identityReviewRequired = true;
    applyEditWrite(
      state,
      '/bookings/a2/identity-review',
      {},
      { appointmentId: 'a2', outcome: 'not_same_person' },
      'now'
    );
    expect(
      state.appointments.map((item: any) => item.identityReviewRequired)
    ).toEqual([undefined, undefined, true]);
    expect(
      applyEditWrite(
        state,
        '/consultants',
        {},
        { consultantId: 'c', displayName: 'x', active: true },
        'now'
      )
    ).toBe(true);
  });
});
