import { describe, expect, it } from 'vitest';

import {
  AssignConsultantRequestSchema,
  AssignConsultantResponseSchema,
  ConsultantSchema,
  CreateConsultantRequestSchema,
  ListConsultantsResponseSchema,
  MAX_CONSULTANTS,
  UpdateConsultantRequestSchema
} from './consultants.js';

const KEY = 'consultant_request_0001';

describe('consultant display name', () => {
  const nameOf = (displayName: unknown) =>
    CreateConsultantRequestSchema.safeParse({
      displayName,
      idempotencyKey: KEY
    });

  it('trims outer whitespace and keeps the rest', () => {
    expect(nameOf('  林虛構 諮詢師　').data?.displayName).toBe('林虛構 諮詢師');
  });

  it('counts characters, not UTF-16 units', () => {
    expect(nameOf('諮'.repeat(20)).success).toBe(true);
    expect(nameOf('𠮷'.repeat(20)).success).toBe(true);
    expect(nameOf('諮'.repeat(21)).success).toBe(false);
  });

  it.each([
    ['empty', ''],
    ['only whitespace', ' 　 '],
    ['a line break', '林虛\n構'],
    ['a NUL', '林虛\u0000構'],
    ['a zero-width character', '林虛​構'],
    ['a direction override', '林虛‮構'],
    ['not a string', 12]
  ])('rejects %s', (_label, value) => {
    expect(nameOf(value).success).toBe(false);
  });
});

describe('consultant roster contracts', () => {
  it('requires at least one change besides the idempotency key', () => {
    const parse = (body: object) =>
      UpdateConsultantRequestSchema.safeParse({ idempotencyKey: KEY, ...body })
        .success;
    expect(parse({})).toBe(false);
    expect(parse({ active: false })).toBe(true);
    expect(parse({ displayName: '陳範例' })).toBe(true);
    expect(parse({ active: false, consultantId: 'consultant_001' })).toBe(
      false
    );
  });

  it('lists inactive consultants and is bounded', () => {
    const row = {
      consultantId: 'consultant_001',
      displayName: '林虛構',
      active: false
    };
    expect(
      ListConsultantsResponseSchema.parse({ consultants: [row] }).consultants
    ).toEqual([row]);
    expect(
      ListConsultantsResponseSchema.safeParse({
        consultants: Array.from({ length: MAX_CONSULTANTS + 1 }, () => row)
      }).success
    ).toBe(false);
    expect(ConsultantSchema.safeParse({ ...row, updatedAt: 'x' }).success).toBe(
      false
    );
  });
});

describe('assign consultant command', () => {
  it('takes one consultant id or an explicit null', () => {
    const parse = (body: object) =>
      AssignConsultantRequestSchema.safeParse({ idempotencyKey: KEY, ...body })
        .success;
    expect(parse({ consultantId: 'consultant_001' })).toBe(true);
    expect(parse({ consultantId: null })).toBe(true);
    expect(parse({})).toBe(false);
    expect(parse({ consultantId: '林虛構' })).toBe(false);
    expect(parse({ consultantId: null, displayName: '林虛構' })).toBe(false);
  });

  it('answers with the appointment and the stored id only', () => {
    expect(
      AssignConsultantResponseSchema.parse({
        appointmentId: 'appointment_001',
        consultantId: null
      })
    ).toEqual({ appointmentId: 'appointment_001', consultantId: null });
  });
});
