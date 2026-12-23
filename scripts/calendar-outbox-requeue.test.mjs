import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { OutboxProcessor } from '../apps/worker/src/outbox-processor.ts';
import { MemoryFirestore } from '../tests/helpers/memory-firestore.ts';
import {
  listDeadLetters,
  parse,
  REASONS,
  requeueJob,
  requireIsolatedProject
} from './calendar-outbox-requeue.mjs';
import { ISOLATED_C1_PROJECT_ID } from './internal-test-c1-identity.mjs';

const NOW = '2031-03-01T00:00:00.000Z';
const ARGS = [
  'requeue',
  '--job',
  'outbox_001',
  '--operator',
  'operator_alpha',
  '--reason',
  'access_restored'
];
const REQUEST = {
  jobId: 'outbox_001',
  operator: 'operator_alpha',
  reason: 'access_restored',
  now: NOW
};
const DEAD_JOB = {
  appointmentId: 'appointment_001',
  correlationId: 'correlation_001',
  causationId: 'causation_001',
  idempotencyKey: 'key_001',
  status: 'dead_letter',
  attempts: 12,
  needsOperator: true,
  lastError: 'synthetic failure text',
  createdAt: '2031-02-01T00:00:00.000Z',
  settledAt: '2031-02-01T05:00:00.000Z'
};

function storeWith(jobs) {
  const memory = new MemoryFirestore({ outbox_jobs: jobs });
  const db = memory.asFirestore();
  return { memory, db, processor: new OutboxProcessor(db, undefined) };
}

describe('arguments', () => {
  it('are a dry run unless --apply is given', () => {
    const parsed = {
      command: 'requeue',
      jobId: 'outbox_001',
      operator: 'operator_alpha',
      reason: 'access_restored'
    };
    expect(parse(ARGS)).toEqual({ ...parsed, apply: false });
    expect(parse([...ARGS, '--apply'])).toEqual({ ...parsed, apply: true });
    expect(parse(['list'])).toEqual({ command: 'list' });
  });

  it.each(['--job', '--operator', '--reason'])('need %s', (flag) => {
    const at = ARGS.indexOf(flag);
    const missing = ARGS.toSpliced(at, 2);
    expect(() => parse(missing)).toThrow(flag);
    // A left-out value must not swallow the flag that follows it.
    expect(() => parse([...missing, flag, '--apply'])).toThrow(flag);
    expect(() => parse([...missing, flag])).toThrow(flag);
  });

  it('take exactly one job', () => {
    expect(() => parse([...ARGS, '--job', 'outbox_002'])).toThrow(/only once/);
    for (const job of ['outbox_001,outbox_002', 'a/b', '*', ''])
      expect(() => parse(ARGS.with(2, job))).toThrow(/one job id/);
  });

  it('take a known reason code only, and no free text', () => {
    for (const reason of REASONS)
      expect(parse(ARGS.with(6, reason)).reason).toBe(reason);
    expect(() => parse(ARGS.with(6, 'the calendar works again'))).toThrow(
      /^--reason must be one of: /
    );
  });

  it('never echo what they do not understand', () => {
    for (const argv of [
      [],
      ['surprise'],
      ['list', '--apply'],
      [...ARGS, 'surprise'],
      [...ARGS, '--surprise', 'surprise'],
      ARGS.with(4, 'surprise value'),
      ARGS.with(6, 'surprise')
    ]) {
      expect(() => parse(argv)).toThrow();
      expect(() => parse(argv)).toThrow(/^(?!.*surprise)/);
    }
  });
});

describe('project guard', () => {
  it('accepts only the isolated C1 project', () => {
    expect(
      requireIsolatedProject({ GOOGLE_CLOUD_PROJECT: ISOLATED_C1_PROJECT_ID })
    ).toBe(ISOLATED_C1_PROJECT_ID);
    for (const project of [
      undefined,
      '',
      'beauessence-clinic-staging',
      'beauessence-clinic-prod',
      'beauessence-clinic-stg-unapplied',
      'beauessence-appointment-local',
      `${ISOLATED_C1_PROJECT_ID}x`
    ])
      expect(() =>
        requireIsolatedProject({ GOOGLE_CLOUD_PROJECT: project })
      ).toThrow(/^Refusing to run/);
  });

  it('refuses to report on the project while pointed at an emulator', () => {
    expect(() =>
      requireIsolatedProject({
        GOOGLE_CLOUD_PROJECT: ISOLATED_C1_PROJECT_ID,
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080'
      })
    ).toThrow(/FIRESTORE_EMULATOR_HOST/);
  });

  it('stops the command before anything is loaded', () => {
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(
          new URL('./calendar-outbox-requeue.mjs', import.meta.url)
        ),
        ...ARGS,
        '--apply'
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-staging'
        }
      }
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/^Refusing to run/);
  });
});

describe('requeue', () => {
  it('writes nothing on a dry run, against a store that fails every write', async () => {
    const { memory, db, processor } = storeWith({ outbox_001: DEAD_JOB });
    memory.failWrite = () => true;
    const before = structuredClone(memory.collections);

    expect(
      await requeueJob(db, processor, { ...REQUEST, apply: false })
    ).toEqual({
      mode: 'dry_run',
      jobId: 'outbox_001',
      operator: 'operator_alpha',
      reason: 'access_restored',
      at: NOW,
      jobStatus: 'dead_letter',
      requeued: false,
      result: 'nothing written: add --apply to requeue this job'
    });
    expect(memory.collections).toEqual(before);

    // The same store does refuse the real write, so it would have caught one.
    await expect(
      requeueJob(db, processor, { ...REQUEST, apply: true })
    ).rejects.toThrow();
    expect(memory.collections).toEqual(before);
  });

  it('puts the dead letter back with the operator and the time it reports', async () => {
    const { memory, db, processor } = storeWith({ outbox_001: DEAD_JOB });
    expect(
      await requeueJob(db, processor, { ...REQUEST, apply: true })
    ).toMatchObject({
      mode: 'apply',
      reason: 'access_restored',
      at: NOW,
      requeued: true,
      result: 'requeued'
    });
    const job = memory.read('outbox_jobs/outbox_001');
    expect(job).toMatchObject({
      status: 'pending',
      attempts: 0,
      requeuedAt: NOW,
      requeuedBy: 'operator_alpha'
    });
    expect(Object.values(job)).not.toContain('access_restored');
  });

  it.each([
    ['pending', { ...DEAD_JOB, status: 'pending' }],
    ['in_progress', { ...DEAD_JOB, status: 'in_progress' }],
    ['completed', { ...DEAD_JOB, status: 'completed' }],
    ['unknown', { ...DEAD_JOB, status: 'surprise' }],
    ['missing', undefined]
  ])('says so when a %s job was not requeued', async (jobStatus, job) => {
    const { memory, db, processor } = storeWith(
      job === undefined ? {} : { outbox_001: job }
    );
    const before = structuredClone(memory.collections);
    expect(
      await requeueJob(db, processor, { ...REQUEST, apply: true })
    ).toMatchObject({
      jobStatus,
      requeued: false,
      result: 'NOT requeued: the job is not a dead letter'
    });
    expect(
      await requeueJob(db, processor, { ...REQUEST, apply: false })
    ).toMatchObject({
      jobStatus,
      requeued: false,
      result: expect.stringContaining('would not requeue')
    });
    expect(memory.collections).toEqual(before);
  });

  it('believes requeue() over the status it read a moment earlier', async () => {
    const { db } = storeWith({ outbox_001: DEAD_JOB });
    expect(
      await requeueJob(
        db,
        { requeue: () => Promise.resolve(false) },
        { ...REQUEST, apply: true }
      )
    ).toMatchObject({ jobStatus: 'dead_letter', requeued: false });
  });

  it('reports the write when only the answer to it was lost', async () => {
    const { memory, db, processor } = storeWith({ outbox_001: DEAD_JOB });
    // Firestore runs the callback again when a commit lands unanswered.
    const run = memory.runTransaction.bind(memory);
    memory.runTransaction = async (body) => {
      await run(body);
      return run(body);
    };
    expect(
      await requeueJob(db, processor, { ...REQUEST, apply: true })
    ).toMatchObject({
      jobStatus: 'dead_letter',
      requeued: true,
      result: 'requeued'
    });
    expect(memory.read('outbox_jobs/outbox_001')).toMatchObject({
      status: 'pending',
      requeuedAt: NOW,
      requeuedBy: 'operator_alpha'
    });
  });

  it('does not claim an earlier requeue as its own', async () => {
    const { db, processor } = storeWith({ outbox_001: DEAD_JOB });
    await requeueJob(db, processor, { ...REQUEST, apply: true });
    expect(
      await requeueJob(db, processor, { ...REQUEST, apply: true })
    ).toMatchObject({ jobStatus: 'pending', requeued: false });
  });

  it.each([
    ['operator', { requeuedAt: NOW, requeuedBy: 'operator_beta' }],
    [
      'time',
      {
        requeuedAt: '2031-02-28T23:59:59.000Z',
        requeuedBy: 'operator_alpha'
      }
    ]
  ])(
    'does not claim a requeue by another %s, and shows the status it left',
    async (_name, mark) => {
      const { memory, db } = storeWith({ outbox_001: DEAD_JOB });
      const processor = {
        requeue: () => {
          memory.seed('outbox_jobs/outbox_001', {
            ...DEAD_JOB,
            ...mark,
            status: 'pending'
          });
          return Promise.resolve(false);
        }
      };
      expect(
        await requeueJob(db, processor, { ...REQUEST, apply: true })
      ).toMatchObject({
        jobStatus: 'pending',
        requeued: false,
        result: 'NOT requeued: the job is not a dead letter'
      });
    }
  );
});

describe('list', () => {
  it('shows every dead letter, oldest first, by ids, codes and times only', async () => {
    const { memory, db, processor } = storeWith({
      outbox_reminder: {
        ...DEAD_JOB,
        followUpSourceId: 'appointment_001',
        createdAt: '2031-02-03T00:00:00.000Z'
      },
      outbox_broken: {
        status: 'dead_letter',
        appointmentId: 'synthetic failure text',
        createdAt: 'synthetic failure text',
        lastError: 'synthetic failure text'
      },
      outbox_001: DEAD_JOB,
      outbox_done: { ...DEAD_JOB, status: 'completed' }
    });
    memory.failWrite = () => true;
    const listed = await listDeadLetters(db, processor);
    expect(listed).toEqual([
      {
        jobId: 'outbox_broken',
        readable: false,
        appointmentId: null,
        event: null,
        createdAt: null,
        lastAttemptAt: null
      },
      {
        jobId: 'outbox_001',
        readable: true,
        appointmentId: 'appointment_001',
        event: 'appointment',
        createdAt: '2031-02-01T00:00:00.000Z',
        lastAttemptAt: '2031-02-01T05:00:00.000Z'
      },
      {
        jobId: 'outbox_reminder',
        readable: true,
        appointmentId: 'appointment_001',
        event: 'follow_up_reminder',
        createdAt: '2031-02-03T00:00:00.000Z',
        lastAttemptAt: '2031-02-01T05:00:00.000Z'
      }
    ]);
    expect(JSON.stringify(listed)).not.toContain('synthetic failure text');
  });
});

describe('source', () => {
  it('leaves the write to the worker', () => {
    const source = readFileSync(
      new URL('./calendar-outbox-requeue.mjs', import.meta.url),
      'utf8'
    );
    expect(source).toContain(
      "import('../apps/worker/dist/outbox-processor.js')"
    );
    expect(source).not.toMatch(
      /runTransaction|\.(set|update|create|delete|add|batch|bulkWriter)\(/
    );
  });
});
