import { createHash } from 'node:crypto';

import { resolveApprovedBusinessDeliveryPolicy } from '@beauessence/domain';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { describe, expect, it, vi } from 'vitest';

import {
  EXPORT_COLLECTIONS,
  FirestoreBusinessExportRepository,
  type CreateExportCommand
} from './business-delivery-export.repository.js';
import { ConflictError } from '../platform/errors/api-error.js';
import { PASSED_CHECK } from '../../../../tests/helpers/passed-check.js';

const NOW = '2030-10-20T00:00:00.000Z';
const CONTENT = 'synthetic export fixture\n';
const COMMAND: CreateExportCommand = {
  idempotencyKey: 'synthetic_export_version_key',
  from: '2030-10-01',
  to: '2030-10-31',
  startAt: '2030-09-30T16:00:00.000Z',
  endAt: '2030-10-31T16:00:00.000Z',
  actorRef: 'a'.repeat(64),
  now: NOW,
  policy: resolveApprovedBusinessDeliveryPolicy(
    'BD-POLICY-2026-09-29',
    'internal_synthetic'
  ),
  check: PASSED_CHECK
};
const JOB = {
  schemaVersion: 1,
  exportId: `exp_${createHash('sha256')
    .update(`bd-export:${COMMAND.idempotencyKey}`)
    .digest('hex')
    .slice(0, 40)}`,
  format: 'csv',
  from: COMMAND.from,
  to: COMMAND.to,
  rowCount: 0,
  byteLength: Buffer.byteLength(CONTENT, 'utf8'),
  sha256: createHash('sha256').update(CONTENT, 'utf8').digest('hex'),
  chunkCount: 1,
  createdAt: NOW,
  createdByRef: COMMAND.actorRef,
  downloadExpiresAt: '2030-10-21T00:00:00.000Z',
  maxDownloads: 3,
  downloadCount: 0,
  purgeAt: Timestamp.fromDate(new Date('2030-10-27T00:00:00.000Z')),
  revokedAt: null,
  idempotencyKey: COMMAND.idempotencyKey,
  requestHash: createHash('sha256')
    .update(JSON.stringify(['csv', COMMAND.from, COMMAND.to]))
    .digest('hex'),
  policyVersion: COMMAND.policy.version
};
const MISSING_VERSION: Record<string, unknown> = { ...JOB };
delete MISSING_VERSION['schemaVersion'];

const CHUNK = { content: CONTENT, exportId: JOB.exportId, index: 0 };

function boundary(record: unknown, chunk: unknown = CHUNK) {
  const read = vi
    .fn()
    .mockResolvedValue({ exists: true, id: JOB.exportId, data: () => record });
  const chunks = vi.fn().mockResolvedValue([
    {
      exists: true,
      id: JOB.exportId + '_0',
      data: () => chunk
    }
  ]);
  const transaction = {
    get: read,
    getAll: chunks,
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn()
  };
  const reference = { get: read };
  const collection = {
    doc: vi.fn(() => reference),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis()
  };
  const limit = collection.limit;
  const db = {
    collection: vi.fn(() => collection),
    runTransaction: vi.fn(
      async (operation: (value: typeof transaction) => Promise<unknown>) =>
        operation(transaction)
    )
  } as unknown as Firestore;
  return {
    repository: new FirestoreBusinessExportRepository(db),
    chunks,
    limit,
    transaction
  };
}

const OPERATIONS = ['create', 'get', 'download', 'revoke'] as const;
type Operation = (typeof OPERATIONS)[number];

async function perform(
  repository: FirestoreBusinessExportRepository,
  operation: Operation
) {
  switch (operation) {
    case 'create':
      return repository.create(COMMAND);
    case 'get':
      return repository.get(JOB.exportId, NOW);
    case 'download':
      return (
        await repository.download(
          JOB.exportId,
          COMMAND.actorRef,
          NOW,
          PASSED_CHECK
        )
      )?.job;
    case 'revoke':
      return repository.revoke(
        JOB.exportId,
        'synthetic_revoke_version_key',
        COMMAND.actorRef,
        NOW
      );
  }
}

describe.each(OPERATIONS)(
  'export record version admission (%s)',
  (operation) => {
    it('preserves the supported version-one path', async () => {
      const { repository } = boundary(JOB);
      await expect(perform(repository, operation)).resolves.toMatchObject({
        exportId: JOB.exportId,
        format: 'csv',
        status: operation === 'revoke' ? 'revoked' : 'ready'
      });
    });

    it('preserves read failures rather than reporting an invalid export', async () => {
      const { repository, chunks, transaction } = boundary(JOB);
      const readFailure = new Error('synthetic Firestore read failure');
      transaction.get.mockRejectedValueOnce(readFailure);
      await expect(perform(repository, operation)).rejects.toBe(readFailure);
      expect(chunks).not.toHaveBeenCalled();
      expect(transaction.create).not.toHaveBeenCalled();
      expect(transaction.update).not.toHaveBeenCalled();
      expect(transaction.delete).not.toHaveBeenCalled();
    });

    it.each([
      ['missing', MISSING_VERSION],
      ['zero', { ...JOB, schemaVersion: 0 }],
      ['future', { ...JOB, schemaVersion: 2 }],
      ['string', { ...JOB, schemaVersion: '1' }],
      ['null', { ...JOB, schemaVersion: null }]
    ])(
      'rejects a %s version before chunk access or mutation',
      async (_, record) => {
        const { repository, chunks, transaction } = boundary(record);
        await expect(perform(repository, operation)).rejects.toBeInstanceOf(
          ConflictError
        );
        expect(chunks).not.toHaveBeenCalled();
        expect(transaction.create).not.toHaveBeenCalled();
        expect(transaction.update).not.toHaveBeenCalled();
        expect(transaction.delete).not.toHaveBeenCalled();
      }
    );
  }
);

describe('export create read bound (A09)', () => {
  it('reads at most the cap plus one appointment and refuses an oversized range', async () => {
    const { repository, transaction, limit } = boundary(JOB);
    transaction.get
      .mockResolvedValueOnce({ exists: false })
      .mockResolvedValueOnce({
        docs: Array.from({ length: 5001 }, () => ({ data: () => ({}) }))
      });
    await expect(repository.create(COMMAND)).rejects.toMatchObject({
      code: 'INVALID_VALUE'
    });
    expect(limit).toHaveBeenCalledWith(5001);
    expect(transaction.create).not.toHaveBeenCalled();
  });
});

describe('export purge status proof', () => {
  it.each([false, true])(
    'reads only live chunk existence when overdue (absent=%s)',
    async (empty) => {
      const now = '2030-10-27T00:00:00.000Z';
      const document = { exists: true, id: JOB.exportId, data: () => JOB };
      const snapshot = { empty };
      const expectedChunks = vi.fn().mockResolvedValue([{ exists: false }]);
      const chunkRef = { id: JOB.exportId + '_0' };
      const chunkQuery = {
        doc: vi.fn(() => chunkRef),
        where: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        select: vi.fn().mockReturnThis(),
        get: vi.fn().mockResolvedValue(snapshot)
      };
      const jobs = {
        doc: vi.fn(() => ({ get: vi.fn().mockResolvedValue(document) })),
        where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        get: vi.fn().mockResolvedValue({ docs: [document] })
      };
      const transaction = {
        get: vi
          .fn()
          .mockResolvedValueOnce(document)
          .mockResolvedValueOnce(snapshot),
        getAll: expectedChunks
      };
      const db = {
        collection: vi.fn((name: string) =>
          name === EXPORT_COLLECTIONS.chunks ? chunkQuery : jobs
        ),
        getAll: expectedChunks,
        runTransaction: vi.fn(
          async (operation: (value: typeof transaction) => Promise<unknown>) =>
            operation(transaction)
        )
      } as unknown as Firestore;
      const repository = new FirestoreBusinessExportRepository(db);
      const status = empty ? 'purged' : 'purge_pending';
      await expect(repository.get(JOB.exportId, now)).resolves.toMatchObject({
        status
      });
      await expect(repository.list(now, 20)).resolves.toMatchObject({
        jobs: [{ status }]
      });
      await expect(
        repository.create({ ...COMMAND, now })
      ).resolves.toMatchObject({ status, replayed: true });
      expect(expectedChunks).toHaveBeenCalledTimes(3);
      expect(expectedChunks).toHaveBeenCalledWith(chunkRef, {
        fieldMask: ['exportId']
      });
      expect(chunkQuery.where).toHaveBeenCalledWith(
        'exportId',
        '==',
        JOB.exportId
      );
      expect(chunkQuery.limit).toHaveBeenCalledWith(1);
      expect(chunkQuery.select).toHaveBeenCalledTimes(3);
      expect(chunkQuery.select).toHaveBeenCalledWith();
      expect(chunkQuery.get).toHaveBeenCalledTimes(2);
      expect(transaction.get).toHaveBeenNthCalledWith(2, chunkQuery);
      expectedChunks.mockResolvedValueOnce([{ exists: true }]);
      await expect(repository.get(JOB.exportId, now)).resolves.toMatchObject({
        status: 'purge_pending'
      });
      chunkQuery.get.mockRejectedValueOnce(new Error('synthetic read failure'));
      await expect(repository.get(JOB.exportId, now)).rejects.toThrow(
        'synthetic read failure'
      );
    }
  );
});

describe('export stored version-one field admission', () => {
  it.each([
    ['missing count', { ...JOB, downloadCount: undefined }],
    ['NaN count', { ...JOB, downloadCount: NaN }],
    ['fraction count', { ...JOB, downloadCount: 1.5 }],
    ['infinite count', { ...JOB, downloadCount: Infinity }],
    ['negative count', { ...JOB, downloadCount: -1 }],
    ['count beyond maximum', { ...JOB, downloadCount: 4 }],
    ['widened maximum', { ...JOB, maxDownloads: 99 }],
    ['zero chunks', { ...JOB, chunkCount: 0 }],
    ['unbounded chunks', { ...JOB, chunkCount: 21 }],
    ['different document id', { ...JOB, exportId: 'exp_' + 'c'.repeat(40) }],
    ['unknown policy', { ...JOB, policyVersion: 'synthetic_unknown' }],
    ['invalid hash', { ...JOB, sha256: 'invalid' }],
    ['invalid row count', { ...JOB, rowCount: -1 }],
    ['excessive rows', { ...JOB, rowCount: 5001 }],
    ['incorrect expiry', { ...JOB, downloadExpiresAt: '2031-10-21T00:00:00Z' }],
    [
      'incorrect purge',
      {
        ...JOB,
        purgeAt: Timestamp.fromDate(new Date('2031-10-27T00:00:00.000Z'))
      }
    ]
  ])(
    'rejects %s before reading chunks or mutating any document',
    async (_, record) => {
      for (const operation of OPERATIONS) {
        const { repository, chunks, transaction } = boundary(record);
        await expect(perform(repository, operation)).rejects.toThrow();
        expect(chunks).not.toHaveBeenCalled();
        expect(transaction.create).not.toHaveBeenCalled();
        expect(transaction.update).not.toHaveBeenCalled();
        expect(transaction.delete).not.toHaveBeenCalled();
      }
    }
  );
  it.each(['BD-POLICY-2026-09-29', 'BD-POLICY-2026-11-24'])(
    'accepts valid persisted %s evidence and UTC spelling',
    async (policyVersion) => {
      const { repository } = boundary({
        ...JOB,
        policyVersion,
        downloadExpiresAt: '2030-10-21T00:00:00Z'
      });
      await expect(
        repository.download(JOB.exportId, COMMAND.actorRef, NOW, PASSED_CHECK)
      ).resolves.toMatchObject({ job: { downloadsRemaining: 2 } });
    }
  );
  it.each([
    { exportId: 'exp_' + 'c'.repeat(40), index: 0 },
    { exportId: JOB.exportId, index: 1 }
  ])(
    'rejects corrupt persisted chunk ownership or index before spending a download',
    async (metadata) => {
      const { repository, chunks, transaction } = boundary(JOB);
      chunks.mockResolvedValueOnce([
        {
          exists: true,
          id: JOB.exportId + '_0',
          data: () => ({ content: CONTENT, ...metadata })
        }
      ]);
      await expect(
        repository.download(JOB.exportId, COMMAND.actorRef, NOW, PASSED_CHECK)
      ).rejects.toThrow();
      expect(transaction.update).not.toHaveBeenCalled();
      expect(transaction.create).not.toHaveBeenCalled();
    }
  );
  it('rejects a non-string chunk even if coercion matches hash, before spending a download', async () => {
    const { repository, chunks, transaction } = boundary({
      ...JOB,
      byteLength: 1,
      sha256: createHash('sha256').update('1').digest('hex')
    });
    chunks.mockResolvedValueOnce([
      {
        exists: true,
        id: JOB.exportId + '_0',
        data: () => ({ content: 1, exportId: JOB.exportId, index: 0 })
      }
    ]);
    await expect(
      repository.download(JOB.exportId, COMMAND.actorRef, NOW, PASSED_CHECK)
    ).rejects.toThrow();
    expect(transaction.update).not.toHaveBeenCalled();
    expect(transaction.create).not.toHaveBeenCalled();
  });
});

describe('export chunk read boundary', () => {
  it('serves a well-formed chunk', async () => {
    const { repository } = boundary(JOB);
    await expect(
      repository.download(JOB.exportId, COMMAND.actorRef, NOW, PASSED_CHECK)
    ).resolves.toMatchObject({ content: CONTENT });
  });

  it.each([
    ['wrong content type', { ...CHUNK, content: 42 }],
    ['missing exportId', { ...CHUNK, exportId: undefined }],
    ['index as text', { ...CHUNK, index: '0' }],
    ['a schemaVersion no writer used', { ...CHUNK, schemaVersion: 1 }],
    ['another export', { ...CHUNK, exportId: 'synthetic-leak-marker' }]
  ])(
    'rejects a chunk with %s without spending a download',
    async (_, chunk) => {
      const { repository, transaction } = boundary(JOB, chunk);
      const error: unknown = await repository
        .download(JOB.exportId, COMMAND.actorRef, NOW, PASSED_CHECK)
        .catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(ConflictError);
      expect(JSON.stringify(error)).not.toContain('synthetic-leak-marker');
      expect(transaction.create).not.toHaveBeenCalled();
      expect(transaction.update).not.toHaveBeenCalled();
      expect(transaction.delete).not.toHaveBeenCalled();
    }
  );
});
