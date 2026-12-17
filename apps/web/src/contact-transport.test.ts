import { describe, expect, it, vi } from 'vitest';

import {
  readContacts,
  reassignContact,
  recordContact
} from '../public/modules/contact-transport.js';
import { mapInternalTestBookingRequest } from '../public/modules/internal-test-booking-transport.js';
import {
  ListContactsResponseSchema,
  RecordContactOutcomeRequestSchema,
  AssignContactOwnerRequestSchema
} from '../../../packages/contracts/src/contacts.js';

const appointment = {
  target: { kind: 'appointment', id: 'appointment_alpha' },
  reason: 'cancelled',
  revision: 3,
  openedAt: '2026-12-17T02:00:00.000Z'
};
const followUp = {
  target: { kind: 'follow_up', id: 'patient_alpha' },
  reason: 'follow_up_unbooked',
  revision: 0,
  openedAt: '2026-12-17T02:00:00.000Z'
};
const sent = (request: ReturnType<typeof vi.fn>) =>
  JSON.parse(request.mock.calls[0][1].body);
// 帶上冪等鍵後就是伺服器收到的內容：用合約本身驗。
const asServer = (body: object) => ({
  idempotencyKey: 'idem_alpha_alpha_alpha',
  ...body
});

describe('readContacts', () => {
  it('returns the rows and whether the answer was cut', async () => {
    const request = vi
      .fn()
      .mockResolvedValue({ contacts: [appointment], truncated: true });
    expect(await readContacts(request)).toEqual({
      rows: [appointment],
      truncated: true
    });
    expect(request).toHaveBeenCalledWith('/contacts');
  });
  it('refuses an answer without a list', async () => {
    await expect(readContacts(vi.fn().mockResolvedValue({}))).rejects.toThrow();
  });
});

describe('recordContact', () => {
  it('sends the revision and, for an appointment, never openedAt', async () => {
    const request = vi.fn().mockResolvedValue({});
    await recordContact(request, appointment, { outcome: 'reached' });
    const body = sent(request);
    expect(request.mock.calls[0][0]).toBe('/contacts/outcome');
    expect(body).toEqual({
      target: appointment.target,
      expectedRevision: 3,
      outcome: 'reached'
    });
    expect(
      RecordContactOutcomeRequestSchema.safeParse(asServer(body)).success
    ).toBe(true);
  });
  it('hands a follow-up its openedAt back as listed', async () => {
    const request = vi.fn().mockResolvedValue({});
    await recordContact(request, followUp, {
      outcome: 'call_later',
      nextCallOn: '2026-12-25'
    });
    const body = sent(request);
    expect(body).toMatchObject({
      expectedRevision: 0,
      openedAt: followUp.openedAt,
      nextCallOn: '2026-12-25'
    });
    expect(
      RecordContactOutcomeRequestSchema.safeParse(asServer(body)).success
    ).toBe(true);
  });
  it('leaves the date out when none was chosen', async () => {
    const request = vi.fn().mockResolvedValue({});
    await recordContact(request, appointment, {
      outcome: 'no_answer',
      nextCallOn: ''
    });
    expect(sent(request)).not.toHaveProperty('nextCallOn');
  });
});

describe('reassignContact', () => {
  it('sends null to clear the owner, and keeps the rules for openedAt', async () => {
    const request = vi.fn().mockResolvedValue({});
    await reassignContact(request, followUp, '');
    const body = sent(request);
    expect(request.mock.calls[0][0]).toBe('/contacts/owner');
    expect(body.consultantId).toBeNull();
    expect(body.openedAt).toBe(followUp.openedAt);
    expect(
      AssignContactOwnerRequestSchema.safeParse(asServer(body)).success
    ).toBe(true);
    const other = vi.fn().mockResolvedValue({});
    await reassignContact(other, appointment, 'consultant_alpha');
    expect(sent(other)).toEqual({
      target: appointment.target,
      expectedRevision: 3,
      consultantId: 'consultant_alpha'
    });
  });
});

describe('the online transport', () => {
  it('maps the three paths to /v1 and adds an idempotency key to the writes', () => {
    expect(mapInternalTestBookingRequest('/contacts', 'GET')).toEqual({
      url: '/v1/contacts',
      method: 'GET'
    });
    const mapped: any = mapInternalTestBookingRequest(
      '/contacts/outcome',
      'POST',
      {
        target: appointment.target,
        expectedRevision: 3,
        outcome: 'reached'
      }
    );
    expect(mapped.url).toBe('/v1/contacts/outcome');
    expect(mapped.body.idempotencyKey).toMatch(/^idem_/);
    expect(
      RecordContactOutcomeRequestSchema.safeParse(mapped.body).success
    ).toBe(true);
    expect(
      mapInternalTestBookingRequest('/contacts/owner', 'POST', {})?.url
    ).toBe('/v1/contacts/owner');
  });
  it('the list answer the page expects is the contract’s', () => {
    expect(
      ListContactsResponseSchema.safeParse({ contacts: [], truncated: false })
        .success
    ).toBe(true);
  });
});
