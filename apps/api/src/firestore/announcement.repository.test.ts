import { AuditEventV2Schema } from '@beauessence/contracts';
import type { StructuredLog } from '@beauessence/domain';
import { beforeEach, describe, expect, it } from 'vitest';

import { saveAnnouncementIdempotency } from '../idempotency/appointment-idempotency.js';
import { FirestoreAnnouncementRepository } from './announcement.repository.js';

// The transaction rules against a small in-process store. Contention and real
// rollback are proven against the Emulator in tests/firestore/announcement.test.ts.
type Data = Record<string, unknown>;
const NOW = '2029-12-20T09:00:00.000Z';
const ACTOR = 'actor_manager_001';
const PATH = 'announcements/current';

class FakeFirestore {
  public readonly docs = new Map<string, Data>();

  public collection(name: string) {
    return {
      doc: (id: string) => ({
        path: `${name}/${id}`,
        id,
        get: () => Promise.resolve(this.snapshot(`${name}/${id}`))
      })
    };
  }

  private snapshot(path: string) {
    const data = this.docs.get(path);
    return {
      exists: data !== undefined,
      data: () => (data === undefined ? undefined : { ...data })
    };
  }

  public async runTransaction<T>(work: (tx: unknown) => Promise<T>) {
    const writes: Array<() => void> = [];
    const result = await work({
      get: (ref: { path: string }) => {
        if (writes.length > 0) throw new Error('read after write');
        return Promise.resolve(this.snapshot(ref.path));
      },
      create: (ref: { path: string }, data: Data) => {
        if (this.docs.has(ref.path)) throw new Error('already exists');
        writes.push(() => this.docs.set(ref.path, data));
      },
      set: (ref: { path: string }, data: Data) =>
        writes.push(() => this.docs.set(ref.path, data))
    });
    for (const write of writes) write();
    return result;
  }

  public in(collection: string): Data[] {
    return [...this.docs]
      .filter(([path]) => path.startsWith(`${collection}/`))
      .map(([, data]) => data);
  }
}

let db: FakeFirestore;
let logs: StructuredLog[];
let repository: FirestoreAnnouncementRepository;

const save = (
  over: {
    key?: string;
    expectedRevision?: number;
    status?: 'draft' | 'published';
    title?: string;
    body?: string;
  } = {}
) => {
  const input = {
    key: 'announcement_request_0001',
    expectedRevision: 0,
    status: 'published' as const,
    title: '休診通知',
    body: '下週一休診。',
    ...over
  };
  return repository.save({
    expectedRevision: input.expectedRevision,
    status: input.status,
    title: input.title,
    body: input.body,
    audit: {
      actorId: ACTOR,
      actorRole: 'manager',
      correlationId: 'corr_001',
      source: 'api',
      reasonCode: null,
      policyVersion: null
    },
    requestedAt: NOW,
    idempotency: saveAnnouncementIdempotency({ ...input, actorId: ACTOR })
  });
};

beforeEach(() => {
  db = new FakeFirestore();
  logs = [];
  repository = new FirestoreAnnouncementRepository(db as never, {
    emit: (log) => void logs.push(log)
  });
});

describe('FirestoreAnnouncementRepository', () => {
  it('reads nothing before the first save', async () => {
    expect(await repository.read()).toBeUndefined();
  });

  it('writes one document, one audit event and one replay record together', async () => {
    const saved = await save();
    expect(saved).toEqual({
      status: 'published',
      title: '休診通知',
      body: '下週一休診。',
      revision: 1,
      updatedAt: NOW
    });
    expect(db.docs.get(PATH)).toMatchObject({
      schemaVersion: 1,
      revision: 1,
      updatedByActorId: ACTOR
    });
    expect(await repository.read()).toEqual(saved);
    expect(db.in('idempotency_keys')).toHaveLength(1);
    expect(db.in('idempotency_keys')[0]).toMatchObject({
      responseReference: { resourceType: 'announcement', resourceId: 'current' }
    });
  });

  it('audits status, revision and length, never the words', async () => {
    await save();
    await save({
      key: 'announcement_request_0002',
      expectedRevision: 1,
      status: 'draft',
      title: '改過的標題',
      body: '改過的內文。'
    });
    const events = db
      .in('audit_events')
      .map((event) => AuditEventV2Schema.parse(event))
      .sort((a, b) => a.eventId.localeCompare(b.eventId));
    expect(events.map((event) => [event.before, event.after])).toEqual([
      [null, { status: 'published', revision: 1, characters: 10 }],
      [
        { status: 'published', revision: 1, characters: 10 },
        { status: 'draft', revision: 2, characters: 11 }
      ]
    ]);
    const text = JSON.stringify(db.in('audit_events'));
    for (const word of ['休診', '改過的']) expect(text).not.toContain(word);
  });

  it('refuses a stale revision and writes nothing', async () => {
    await save();
    await expect(
      save({ key: 'announcement_request_0002', expectedRevision: 0 })
    ).rejects.toMatchObject({ code: 'SCHEDULE_VERSION_CONFLICT' });
    await expect(
      save({ key: 'announcement_request_0003', expectedRevision: 5 })
    ).rejects.toMatchObject({ code: 'SCHEDULE_VERSION_CONFLICT' });
    expect(db.docs.get(PATH)).toMatchObject({ revision: 1 });
    expect(db.in('audit_events')).toHaveLength(1);
    expect(db.in('idempotency_keys')).toHaveLength(1);
  });

  it('answers an exact replay without a second write, even after a later save', async () => {
    await save();
    await save({
      key: 'announcement_request_0002',
      expectedRevision: 1,
      title: '第二次'
    });
    const replay = await save();
    expect(replay).toMatchObject({ revision: 2, title: '第二次' });
    expect(db.in('audit_events')).toHaveLength(2);
    expect(db.docs.get(PATH)).toMatchObject({ revision: 2 });
  });

  it('refuses the same key with other content', async () => {
    await save();
    await expect(save({ title: '另一個標題' })).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED'
    });
    expect(db.docs.get(PATH)).toMatchObject({ title: '休診通知' });
  });

  it('reads an unreadable record as nothing and warns without the words', async () => {
    db.docs.set(PATH, {
      schemaVersion: 1,
      status: 'published',
      title: '休診通知'
    });
    expect(await repository.read()).toBeUndefined();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      errorCode: 'ANNOUNCEMENT_RECORD_UNREADABLE'
    });
    expect(JSON.stringify(logs)).not.toContain('休診');
  });

  it('lets a manager write over an unreadable record at revision 0', async () => {
    db.docs.set(PATH, { garbage: true });
    expect(await save()).toMatchObject({ revision: 1 });
    expect(await repository.read()).toMatchObject({ title: '休診通知' });
  });

  it('asks for a reload when a replay finds the saved record unreadable', async () => {
    await save();
    db.docs.set(PATH, { garbage: true });
    await expect(save()).rejects.toMatchObject({
      code: 'SCHEDULE_VERSION_CONFLICT'
    });
    expect(db.in('audit_events')).toHaveLength(1);
    expect(await save({ key: 'announcement_request_0002' })).toMatchObject({
      revision: 1
    });
  });
});
