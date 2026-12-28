import { describe, expect, it } from 'vitest';

import {
  CancelAppointmentRequestSchema,
  CancelAppointmentRouteRequestSchema,
  DeleteAppointmentRequestSchema,
  RescheduleAppointmentRequestSchema
} from './appointments.js';
import { AcknowledgeCalendarTakeoverRequestSchema } from './calendar-takeover.js';
import { AssignConsultantRequestSchema } from './consultants.js';
import { RecordFollowUpRequestSchema } from './follow-ups.js';

// 畫面上看到的內容都是選填：舊頁面不帶，照舊收得下（OWNER-ANSWERS-2026-12-28）。
const idempotencyKey = 'request_key_0001';
const seen = { slotId: 'slot_20300102_1200', status: 'confirmed' };

describe('what the caller’s screen showed', () => {
  it.each([
    ['cancel', CancelAppointmentRouteRequestSchema, {}],
    ['arrive, complete and no-show', CancelAppointmentRequestSchema, {}],
    [
      'reschedule',
      RescheduleAppointmentRequestSchema,
      { targetSlotId: 'slot_20300102_1230' }
    ],
    [
      'delete',
      DeleteAppointmentRequestSchema,
      { reasonCode: 'created_in_error' }
    ]
  ])('%s: takes the time and status, or nothing', (_name, schema, more) => {
    const request = { idempotencyKey, ...more };
    expect(schema.parse(request)).toEqual(request);
    expect(schema.parse({ ...request, seen })).toEqual({ ...request, seen });
    for (const other of [
      null,
      {},
      { slotId: seen.slotId },
      { ...seen, status: 'moved' },
      { ...seen, noteText: '備註不比' }
    ])
      expect(schema.safeParse({ ...request, seen: other }).success).toBe(false);
  });

  it('takes the instruction, none yet, or nothing', () => {
    const request = { idempotencyKey, decision: 'not_required' };
    const at = '2030-10-30T04:15:00.000Z';
    for (const seenFollowUp of [
      null,
      { decision: 'required', dueAt: at },
      { decision: 'required', dueAt: null }
    ])
      expect(
        RecordFollowUpRequestSchema.parse({ ...request, seenFollowUp })
      ).toEqual({ ...request, seenFollowUp });
    expect(RecordFollowUpRequestSchema.parse(request)).toEqual(request);
    expect(
      RecordFollowUpRequestSchema.safeParse({
        ...request,
        seenFollowUp: { decision: 'required' }
      }).success
    ).toBe(false);
  });

  it('takes the consultant, nobody, or nothing', () => {
    const request = { idempotencyKey, consultantId: 'consultant_a' };
    for (const seenConsultantId of [null, 'consultant_b'])
      expect(
        AssignConsultantRequestSchema.parse({ ...request, seenConsultantId })
      ).toEqual({ ...request, seenConsultantId });
    expect(AssignConsultantRequestSchema.parse(request)).toEqual(request);
  });

  it('takes the time of the notice, or nothing', () => {
    const seenRecordedAt = '2030-01-02T04:00:00.000Z';
    expect(
      AcknowledgeCalendarTakeoverRequestSchema.parse({ seenRecordedAt })
    ).toEqual({ seenRecordedAt });
    expect(AcknowledgeCalendarTakeoverRequestSchema.parse({})).toEqual({});
  });
});
