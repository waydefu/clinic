import { describe, expect, it } from 'vitest';

import {
  AnnouncementDraftResponseSchema,
  AnnouncementPublicResponseSchema,
  SaveAnnouncementRequestSchema
} from './announcement.js';
import { AuditEventV2Schema } from './audit.js';

const KEY = 'announcement_request_0001';
const save = (over: object = {}) =>
  SaveAnnouncementRequestSchema.safeParse({
    idempotencyKey: KEY,
    expectedRevision: 0,
    status: 'published',
    title: '休診通知',
    body: '下週一休診。',
    ...over
  });

describe('announcement save request', () => {
  it('accepts a plain announcement and trims the outer spaces', () => {
    expect(save({ title: ' 休診通知 ' }).data?.title).toBe('休診通知');
  });

  it('counts characters, not UTF-16 units', () => {
    expect(save({ title: '診'.repeat(40) }).success).toBe(true);
    expect(save({ title: '𠮷'.repeat(40) }).success).toBe(true);
    expect(save({ title: '診'.repeat(41) }).success).toBe(false);
    expect(save({ body: '𠮷'.repeat(200) }).success).toBe(true);
    expect(save({ body: '診'.repeat(201) }).success).toBe(false);
  });

  it('lets only the body break lines, with LF', () => {
    expect(save({ body: '第一行\n第二行' }).success).toBe(true);
    expect(save({ title: '第一行\n第二行' }).success).toBe(false);
    expect(save({ body: '第一行\r\n第二行' }).success).toBe(false);
  });

  it.each([
    ['empty title', { title: '' }],
    ['blank body', { body: ' \n ' }],
    ['a NUL', { body: '休診\u0000' }],
    ['a tab', { body: '休\t診' }],
    ['a zero-width character', { title: '休​診' }],
    ['a direction override', { body: '休診‮' }],
    ['a line separator', { body: '休診 通知' }],
    ['an unknown status', { status: 'archived' }],
    ['a negative revision', { expectedRevision: -1 }],
    ['a fraction revision', { expectedRevision: 1.5 }],
    ['a short key', { idempotencyKey: 'short' }],
    ['an extra field', { updatedByActorId: 'actor_001' }]
  ])('rejects %s', (_label, over) => {
    expect(save(over).success).toBe(false);
  });

  it('keeps markup as ordinary characters', () => {
    expect(save({ body: '<b>休診</b>' }).data?.body).toBe('<b>休診</b>');
  });
});

describe('announcement responses', () => {
  it('the public answer is the words and a time, or null', () => {
    expect(
      AnnouncementPublicResponseSchema.parse({ announcement: null })
    ).toEqual({ announcement: null });
    const shown = {
      announcement: {
        title: '休診通知',
        body: '下週一休診。',
        updatedAt: '2026-12-20T02:00:00.000Z'
      }
    };
    expect(AnnouncementPublicResponseSchema.parse(shown)).toEqual(shown);
    for (const leak of [
      { status: 'published' },
      { revision: 3 },
      { updatedByActorId: 'actor_001' }
    ])
      expect(
        AnnouncementPublicResponseSchema.safeParse({
          announcement: { ...shown.announcement, ...leak }
        }).success
      ).toBe(false);
  });

  it('the staff answer may be an empty draft that was never saved', () => {
    const empty = {
      status: 'draft',
      title: '',
      body: '',
      revision: 0,
      updatedAt: null
    };
    expect(AnnouncementDraftResponseSchema.parse(empty)).toEqual(empty);
  });
});

describe('announcement audit event', () => {
  const event = {
    eventId: 'audit_announcement_0001',
    occurredAt: '2026-12-20T02:00:00.000Z',
    actorId: 'actor_001',
    actorRole: 'manager',
    action: 'announcement_saved',
    resourceType: 'announcement',
    resourceId: 'current',
    before: null,
    after: { status: 'published', revision: 1, characters: 12 },
    reasonCode: null,
    result: 'succeeded',
    correlationId: 'corr_001',
    source: 'api',
    policyVersion: null,
    schemaVersion: 2
  } as const;

  it('records status, revision and length only', () => {
    expect(AuditEventV2Schema.parse(event)).toEqual(event);
    expect(
      AuditEventV2Schema.safeParse({
        ...event,
        before: event.after,
        after: { ...event.after, revision: 2 }
      }).success
    ).toBe(true);
  });

  it.each([
    ['the words', { after: { ...event.after, title: '休診通知' } }],
    ['another resource type', { resourceType: 'consultant' }],
    ['no after state', { after: null }]
  ])('refuses %s', (_label, over) => {
    expect(AuditEventV2Schema.safeParse({ ...event, ...over }).success).toBe(
      false
    );
  });
});
