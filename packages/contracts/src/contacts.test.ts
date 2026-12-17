import { describe, expect, it } from 'vitest';

import {
  AssignContactOwnerRequestSchema,
  ContactChangeResponseSchema,
  ListContactsResponseSchema,
  RecordContactOutcomeRequestSchema
} from './index.js';

const KEY = { idempotencyKey: 'contact_request_0001' };
const TARGET = { kind: 'appointment', id: 'appointment_001' } as const;

describe('contact list contracts (CONTACT-TASKS-2026-12-17)', () => {
  it('accepts a full row and an empty truncated list', () => {
    const row = {
      target: TARGET,
      reason: 'rescheduled',
      revision: 2,
      appointmentId: 'appointment_001',
      status: 'confirmed',
      bookingKind: 'initial',
      startsAt: '2026-12-22T02:00:00.000Z',
      previousStartsAt: '2026-12-21T02:00:00.000Z',
      serviceIds: ['service_001'],
      patient: { name: '合成患者甲', phone: '0900000000' },
      patientFlagged: true,
      consultant: { consultantId: 'consultant_001' },
      openedAt: '2026-12-20T02:00:00.000Z',
      lastOutcome: 'call_later',
      lastOutcomeAt: '2026-12-20T03:00:00.000Z',
      nextCallOn: '2026-12-23'
    };
    expect(
      ListContactsResponseSchema.safeParse({
        contacts: [row],
        truncated: false
      }).success
    ).toBe(true);
    expect(
      ListContactsResponseSchema.safeParse({ contacts: [], truncated: true })
        .success
    ).toBe(true);
    expect(ListContactsResponseSchema.safeParse({ contacts: [] }).success).toBe(
      false
    );
  });

  it('refuses extra fields on rows and a follow-up target with another reason', () => {
    const row = { target: TARGET, reason: 'overdue', revision: 0 };
    const list = (contact: unknown) =>
      ListContactsResponseSchema.safeParse({
        contacts: [contact],
        truncated: false
      }).success;
    expect(list(row)).toBe(true);
    expect(list({ ...row, note: 'free text' })).toBe(false);
    expect(
      list({ ...row, patient: { name: 'a', birthDate: '1990-01-01' } })
    ).toBe(false);
    expect(list({ ...row, reason: 'follow_up_unbooked' })).toBe(false);
    expect(
      list({ ...row, target: { kind: 'follow_up', id: 'patient_001' } })
    ).toBe(false);
    expect(
      list({
        ...row,
        target: { kind: 'follow_up', id: 'patient_001' },
        reason: 'follow_up_unbooked'
      })
    ).toBe(true);
  });

  it('is strict on the outcome request and bounds its values', () => {
    const request = {
      ...KEY,
      target: TARGET,
      expectedRevision: 1,
      outcome: 'call_later',
      nextCallOn: '2026-12-23'
    };
    expect(RecordContactOutcomeRequestSchema.safeParse(request).success).toBe(
      true
    );
    for (const broken of [
      { ...request, outcome: 'maybe' },
      { ...request, expectedRevision: -1 },
      { ...request, expectedRevision: 1.5 },
      { ...request, nextCallOn: '2026-02-31' },
      { ...request, nextCallOn: '12/23' },
      { ...request, note: 'called twice' },
      { ...request, patientId: 'patient_001' },
      { ...request, target: { ...TARGET, kind: 'patient' } },
      { ...request, idempotencyKey: undefined }
    ])
      expect(RecordContactOutcomeRequestSchema.safeParse(broken).success).toBe(
        false
      );
  });

  it('takes openedAt for a follow-up target only', () => {
    const openedAt = '2026-12-20T02:00:00.000Z';
    const followUp = { kind: 'follow_up', id: 'patient_001' };
    const base = { ...KEY, expectedRevision: 0, openedAt };
    for (const [schema, value] of [
      [RecordContactOutcomeRequestSchema, { outcome: 'reached' }],
      [AssignContactOwnerRequestSchema, { consultantId: null }]
    ] as const) {
      const parses = (patch: object) =>
        schema.safeParse({ ...base, ...value, ...patch }).success;
      expect(parses({ target: followUp })).toBe(true);
      expect(parses({ target: TARGET })).toBe(false);
      expect(parses({ target: followUp, openedAt: 'yesterday' })).toBe(false);
    }
  });

  it('takes a consultant id or null for the owner and nothing else', () => {
    const request = {
      ...KEY,
      target: TARGET,
      expectedRevision: 0,
      consultantId: null
    };
    expect(AssignContactOwnerRequestSchema.safeParse(request).success).toBe(
      true
    );
    expect(
      AssignContactOwnerRequestSchema.safeParse({
        ...request,
        consultantId: 'consultant_001'
      }).success
    ).toBe(true);
    expect(
      AssignContactOwnerRequestSchema.safeParse({
        ...request,
        consultantId: 'bad id'
      }).success
    ).toBe(false);
    expect(
      AssignContactOwnerRequestSchema.safeParse({
        ...request,
        displayName: 'x'
      }).success
    ).toBe(false);
    expect(
      ContactChangeResponseSchema.safeParse({
        target: TARGET,
        revision: 3,
        open: true
      }).success
    ).toBe(true);
    expect(
      ContactChangeResponseSchema.safeParse({
        target: TARGET,
        revision: 3,
        open: true,
        patientId: 'p'
      }).success
    ).toBe(false);
  });
});
