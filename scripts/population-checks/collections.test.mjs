import { describe, expect, it } from 'vitest';

import { checkCollections } from './collections.mjs';

const CODEC = {
  path: 'packages/contracts/src/storage.ts',
  content: `
export const SlotSchema = { parse: (value: unknown) => value };
export interface SlotRecord { readonly id: string }
const HiddenSchema = SlotSchema;
export { HiddenSchema as RenamedSchema };`
};
const WORKER = {
  path: 'apps/worker/src/main.ts',
  content: "export const jobs = (db: any) => db.collection('outbox_jobs');"
};
const SLOT = 'packages/contracts/src/storage.ts#SlotSchema';
const JOBS = { outbox_jobs: { exception: '只寫不讀。' } };
const SLOTS = { slots: { codecs: [SLOT] }, ...JOBS };

const api = (content) => ({ path: 'apps/api/src/slot.repository.ts', content });
const run = (content, registry = SLOTS, extra = []) =>
  checkCollections({
    files: [CODEC, WORKER, api(content), ...extra],
    registry
  });
const rules = (result) => result.violations.map((v) => v.rule);
const READS_SLOTS = "export const read = (db: any) => db.collection('slots');";

describe('checkCollections', () => {
  it('passes when every collection is registered', () => {
    expect(run(READS_SLOTS)).toEqual({
      collections: 2,
      exceptions: 1,
      violations: []
    });
  });

  it.each(['collection', 'collectionGroup'])(
    'flags an unregistered name given to .%s()',
    (method) => {
      const result = run(
        `${READS_SLOTS}\nexport const other = (db: any) => db.${method}('payroll');`
      );
      expect(rules(result)).toEqual(['collection-unregistered']);
      expect(result.violations[0].at).toBe('apps/api/src/slot.repository.ts:2');
      expect(result.violations[0].fix).toContain('payroll');
    }
  );

  it('reports an unregistered collection once, however often it is used', () => {
    const result = run(`${READS_SLOTS}
export const a = (db: any) => db.collection('payroll');
export const b = (db: any) => db.collection('payroll');`);
    expect(rules(result)).toEqual(['collection-unregistered']);
  });

  it('does not take an inherited object key for a registration', () => {
    const result = run(
      `${READS_SLOTS}\nexport const x = (db: any) => db.collection('constructor');`
    );
    expect(rules(result)).toEqual(['collection-unregistered']);
  });

  it('flags a registered collection that nothing uses', () => {
    const result = run(READS_SLOTS, {
      ...SLOTS,
      retired: { codecs: [SLOT] }
    });
    expect(rules(result)).toEqual(['collection-stale-entry']);
    expect(result.violations[0].fix).toContain('retired');
  });

  it.each([
    ['a missing export', 'packages/contracts/src/storage.ts#GoneSchema'],
    ['a missing file', 'packages/contracts/src/gone.ts#SlotSchema'],
    ['a type-only export', 'packages/contracts/src/storage.ts#SlotRecord'],
    [
      'a name that is not exported',
      'packages/contracts/src/storage.ts#HiddenSchema'
    ],
    ['an entry without a name', 'packages/contracts/src/storage.ts']
  ])('flags a codec with %s', (_name, codec) => {
    const result = run(READS_SLOTS, {
      ...SLOTS,
      slots: { codecs: [SLOT, codec] }
    });
    expect(rules(result)).toEqual(['collection-codec-missing']);
  });

  it('accepts a codec exported under another name', () => {
    const codec = 'packages/contracts/src/storage.ts#RenamedSchema';
    expect(
      run(READS_SLOTS, { ...SLOTS, slots: { codecs: [codec] } }).violations
    ).toEqual([]);
  });

  it.each([
    ['no codec and no reason', {}, 'collection-codec-missing'],
    ['an empty codec list', { codecs: [] }, 'collection-codec-missing'],
    ['a blank reason', { exception: ' ' }, 'missing-reason'],
    [
      'both a codec and a reason',
      { codecs: [SLOT], exception: '只寫不讀。' },
      'collection-codec-missing'
    ]
  ])('flags an entry with %s', (_name, slots, rule) => {
    expect(rules(run(READS_SLOTS, { ...SLOTS, slots }))).toEqual([rule]);
  });

  // 名稱的來源：每一種都要真的認得，不能只是沒報錯。
  it.each([
    [
      'a constant',
      "const SLOTS = 'slots';\nexport const read = (db: any) => db.collection(SLOTS);"
    ],
    [
      'an `as const` object',
      "const C = { slots: 'slots' } as const;\nexport const read = (db: any) => db.collection(C.slots);"
    ],
    [
      'a renamed import of a nested constant',
      "import { NAMES as N } from './names.js';\nexport const read = (db: any) => db.collection(N.slots);"
    ],
    [
      'a parameter of a local function',
      "const by = (db: any, name: string) => db.collection(name);\nexport const read = (db: any) => by(db, 'slots');"
    ],
    [
      'a parameter passed through two local functions',
      `function inner(db: any, name: string) { return db.collection(name); }
function outer(db: any, name: string) { return inner(db, name); }
export const read = (db: any) => outer(db, 'slots');`
    ],
    [
      'a fixed document path from the database',
      "const PATH = 'slots/today';\nexport const read = (db: any) => db.doc(PATH);"
    ],
    [
      'a parameter typed as its possible names',
      "export const read = (db: any, name: 'slots') => db.collection(name);"
    ]
  ])('resolves %s', (_name, content) => {
    const names = {
      path: 'apps/api/src/names.ts',
      content:
        "import { S } from './base.js';\nexport const NAMES = { slots: S } as const;"
    };
    const base = {
      path: 'apps/api/src/base.ts',
      content: "export const S = 'slots';"
    };
    const result = run(content, SLOTS, [names, base]);
    expect(result.violations).toEqual([]);
    expect(result.collections).toBe(2);
  });

  it('sees every branch of a conditional name', () => {
    const result = run(
      "export const read = (db: any, f: boolean) => { const n = f ? 'slots' : 'payroll'; return db.collection(n); };"
    );
    expect(rules(result)).toEqual(['collection-unregistered']);
    expect(result.violations[0].fix).toContain('payroll');
  });

  it('sees every call site of a parameter', () => {
    const result = run(`
const by = (db: any, name: string) => db.collection(name);
export const a = (db: any) => by(db, 'slots');
export const b = (db: any) => by(db, 'payroll');`);
    expect(rules(result)).toEqual(['collection-unregistered']);
  });

  it.each([
    [
      'an exported function with a string parameter',
      'export const x = (db: any, name: string) => db.collection(name);'
    ],
    [
      'a string parameter of a method',
      'export class X { read(db: any, name: string) { return db.collection(name); } }'
    ],
    [
      'a local function that is passed on',
      "const by = (db: any, name: string) => db.collection(name);\nexport const x = [by, by({}, 'slots')];"
    ],
    [
      'a call site that cannot be resolved',
      "const by = (db: any, name: string) => db.collection(name);\nexport const x = (db: any, n: string) => [by(db, 'slots'), by(db, n)];"
    ],
    [
      'a parameter that is reassigned',
      "const by = (db: any, name: string) => { name = db.name; return db.collection(name); };\nexport const x = (db: any) => by(db, 'slots');"
    ],
    [
      'a local function that is never called',
      'const by = (db: any, name: string) => db.collection(name);'
    ],
    [
      'an object without `as const`',
      "const C = { slots: 'slots' };\nexport const x = (db: any) => db.collection(C.slots);"
    ],
    [
      'a template string',
      'export const x = (db: any, id: string) => db.collection(`slots_${id}`);'
    ],
    [
      'an import that is not in the scan',
      "import { NAME } from 'elsewhere';\nexport const x = (db: any) => db.collection(NAME);"
    ],
    ['no argument', 'export const x = (db: any) => db.collection();'],
    [
      'a method taken without calling it',
      'export const x = (db: any) => db.collection.bind(db);'
    ],
    [
      'a destructured method',
      'export const x = (db: any) => { const { collection } = db; return collection; };'
    ],
    [
      'an element access',
      "export const x = (db: any) => db['collection']('slots');"
    ],
    ['listCollections', 'export const x = (db: any) => db.listCollections();'],
    [
      'a document path',
      'export const x = (ref: any, id: string) => ref.doc(`payroll/${id}`);'
    ],
    [
      'a fixed path that is not a document',
      "export const x = (db: any) => db.doc('slots');"
    ],
    [
      'a document taken straight from the database',
      'export const x = (path: string, db: any) => db.doc(path);'
    ]
  ])('fails on a name it cannot resolve: %s', (_name, content) => {
    expect(rules(run(`${READS_SLOTS}\n${content}`))).toEqual([
      'collection-unresolved'
    ]);
  });

  it('leaves an ordinary document id alone', () => {
    const result = run(
      "export const read = (db: any, at: string) => db.collection('slots').doc(`run_${at.replace(/x/g, '')}`);"
    );
    expect(result.violations).toEqual([]);
  });

  it('fails an empty scan of either app', () => {
    const empty = checkCollections({ files: [CODEC], registry: {} });
    expect(empty.collections).toBe(0);
    expect(empty.violations.map((v) => [v.at, v.rule])).toEqual([
      ['apps/api/src', 'empty-scan'],
      ['apps/worker/src', 'empty-scan']
    ]);
    const onlyWorker = checkCollections({
      files: [CODEC, WORKER],
      registry: JOBS
    });
    expect(rules(onlyWorker)).toEqual(['empty-scan']);
  });

  it('sees every collection of a nested document path', () => {
    const result = run(
      `${READS_SLOTS}\nexport const x = (db: any) => db.doc('slots/a/payroll/b');`
    );
    expect(rules(result)).toEqual(['collection-unregistered']);
    expect(result.violations[0].fix).toContain('payroll');
  });

  it('scans the packages too', () => {
    const result = run(READS_SLOTS, SLOTS, [
      {
        path: 'packages/domain/src/control.ts',
        content: "export const x = (db: any) => db.doc('payroll/state');"
      }
    ]);
    expect(rules(result)).toEqual(['collection-unregistered']);
    expect(result.violations[0].at).toBe('packages/domain/src/control.ts:1');
  });

  it.each(['mts', 'cts', 'tsx', 'js', 'mjs'])(
    'fails on a .%s file it cannot read instead of skipping it',
    (extension) => {
      const path = `apps/api/src/late.${extension}`;
      const result = run(READS_SLOTS, SLOTS, [{ path, content: '' }]);
      expect(result.violations.map((v) => [v.at, v.rule])).toEqual([
        [path, 'unscanned-file']
      ]);
    }
  );

  it('tells an unrelated object how to stop being flagged', () => {
    const result = run(
      `${READS_SLOTS}\nexport const x = (cards: any, name: string) => cards.collection(name);`
    );
    expect(result.violations[0].fix).toContain(
      '如果這個物件和 Firestore 無關，請改掉 collection 這個名稱'
    );
  });

  it('does not scan scripts', () => {
    const script = {
      path: 'scripts/seed.ts',
      content: "export const x = (db: any) => db.collection('payroll');"
    };
    expect(run(READS_SLOTS, SLOTS, [script]).violations).toEqual([]);
  });
});
