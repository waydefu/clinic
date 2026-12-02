import type { Firestore } from 'firebase-admin/firestore';
import { describe, expect, it, vi } from 'vitest';

import { OutboxProcessor } from './outbox-processor.js';

describe('unreadableDeadLetterIds', () => {
  it('lists only dead letters that parseOutboxSnapshot rejects', async () => {
    const good = {
      appointmentId: 'synthetic-appointment',
      correlationId: 'corr_synthetic',
      causationId: 'audit_synthetic',
      idempotencyKey: 'calendar_synthetic-appointment',
      type: 'calendar_projection_requested',
      status: 'dead_letter',
      attempts: 6
    };
    const docs = [
      { id: 'outbox_ok', data: () => good },
      { id: `outbox_${'x'.repeat(130)}`, data: () => good }
    ];
    const query = {
      where: vi.fn().mockReturnThis(),
      get: vi.fn(() => Promise.resolve({ docs }))
    };
    const processor = new OutboxProcessor(
      { collection: () => query } as unknown as Firestore,
      { project: vi.fn(), ready: vi.fn() }
    );
    expect(await processor.unreadableDeadLetterIds()).toEqual([docs[1]!.id]);
  });
});
