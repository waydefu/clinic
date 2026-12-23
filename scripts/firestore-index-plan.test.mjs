import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  evaluateFirestoreIndexPlan,
  findUnlistedQueryShapes,
  loadFirestoreIndexes,
  loadQueryIndexMatrix,
  loadQuerySources
} from './firestore-index-plan.mjs';

const fixture = (text, path = 'apps/api/src/firestore/fixture.ts') => [
  { path, text }
];
const entry = (collection, fields, composite) => ({
  id: `${collection}-${fields.join('-')}`,
  collection,
  fields,
  composite
});
const matrixOf = (...queries) => ({ directClientAccess: 'deny', queries });
const issuesFor = (text, ...queries) =>
  findUnlistedQueryShapes(fixture(text), matrixOf(...queries));

describe('code -> matrix direction (B-44)', () => {
  it('fails on a composite query shape that the matrix does not list', () => {
    const issues = issuesFor(`
      class Repo {
        list(owner: string) {
          return this.db
            .collection('widgets')
            .where('owner', '==', owner)
            .orderBy('createdAt', 'asc')
            .limit(10)
            .get();
        }
      }
    `);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('widgets');
    expect(issues[0]).toContain('owner, createdAt');
    expect(issues[0]).toContain('fixture.ts:');
  });

  it('passes the same shape once the matrix lists it', () => {
    const text = `this.db.collection('widgets').where('owner','==',o).orderBy('createdAt')`;
    expect(
      issuesFor(text, entry('widgets', ['owner', 'createdAt'], true))
    ).toEqual([]);
  });

  it('fails when a shape that needs a composite index is listed as composite:false', () => {
    const text = `this.db.collection('widgets').where('owner','==',o).orderBy('createdAt')`;
    const issues = issuesFor(
      text,
      entry('widgets', ['owner', 'createdAt'], false)
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('composite:false');
  });

  it('characterizes duplicate composite flags as last-entry-wins', () => {
    const text = `this.db.collection('widgets').where('owner','==',o).orderBy('createdAt')`;
    const composite = {
      ...entry('widgets', ['owner', 'createdAt'], true),
      id: 'a'
    };
    const nonComposite = {
      ...entry('widgets', ['owner', 'createdAt'], false),
      id: 'b'
    };

    expect(issuesFor(text, nonComposite, composite)).toEqual([]);
    const issues = issuesFor(text, composite, nonComposite);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('widgets: owner, createdAt');
    expect(issues[0]).toContain('composite:false');
  });

  it('requires a listing for equality-only multi-field queries, either flag', () => {
    const text = `this.db.collection('widgets').where('a','==',1).where('b','==',2)`;
    expect(issuesFor(text)).toHaveLength(1);
    expect(issuesFor(text, entry('widgets', ['a', 'b'], false))).toEqual([]);
    expect(issuesFor(text, entry('widgets', ['a', 'b'], true))).toEqual([]);
  });

  it('ignores single-field shapes, including a range plus orderBy on one field', () => {
    expect(
      issuesFor(`
        this.db.collection('widgets').where('at','>=',a).where('at','<',b).orderBy('at').get();
        this.db.collection('widgets').where('enabled','==',true).count().get();
      `)
    ).toEqual([]);
  });

  it('recognizes a single-field range with its same-direction document-name tiebreaker', () => {
    expect(
      issuesFor(`
      this.db.collection('widgets').where('at','<=',now).orderBy('at','asc').orderBy('__name__','asc');
      this.db.collection('widgets').where('at','<=',now).orderBy('at','desc').orderBy(FieldPath.documentId(),'desc');
    `)
    ).toEqual([]);
  });

  it('does not waive composite checks for opposite directions or a distinct equality field', () => {
    expect(
      issuesFor(
        `this.db.collection('widgets').where('at','<=',now).orderBy('at','asc').orderBy('__name__','desc');`
      )
    ).toHaveLength(1);
    expect(
      issuesFor(
        `this.db.collection('widgets').where('owner','==',x).where('at','<=',now).orderBy('at','asc').orderBy('__name__','asc');`
      )
    ).toHaveLength(1);
  });

  it('accepts a listing that omits the implicit trailing document-name tiebreaker', () => {
    const text = `this.db.collection('widgets').where('s','==',1).orderBy('at').orderBy(FieldPath.documentId())`;
    expect(issuesFor(text, entry('widgets', ['s', 'at'], true))).toEqual([]);
    expect(issuesFor(text)).toHaveLength(1);
  });

  it('reports a descending query against an ascending listing', () => {
    const text = `this.db.collection('widgets').where('owner','==',o).orderBy('createdAt','desc')`;
    const issues = issuesFor(
      text,
      entry('widgets', ['owner', 'createdAt'], true)
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('Unlisted');
    expect(issues[0]).toContain('owner, createdAt desc');
    expect(
      issuesFor(text, entry('widgets', ['owner', 'createdAt desc'], true))
    ).toEqual([]);
    // The other way round is a mismatch too.
    expect(
      issuesFor(
        text.replace(",'desc'", ",'asc'"),
        entry('widgets', ['owner', 'createdAt desc'], true)
      )
    ).toHaveLength(1);
  });

  it('gives a range filter the direction of its own orderBy, ascending without one', () => {
    const range = `this.db.collection('widgets').where('owner','==',o).where('at','<',t)`;
    const ascending = entry('widgets', ['owner', 'at'], true);
    const descending = entry('widgets', ['owner', 'at desc'], true);
    expect(issuesFor(range, ascending)).toEqual([]);
    expect(issuesFor(range, descending)).toHaveLength(1);
    expect(issuesFor(`${range}.orderBy('at','desc')`, descending)).toEqual([]);
    expect(issuesFor(`${range}.orderBy('at','desc')`, ascending)).toHaveLength(
      1
    );
  });

  it('accepts either direction for a field that is only compared for equality', () => {
    const text = `this.db.collection('widgets').where('owner','==',o).orderBy('at')`;
    expect(
      issuesFor(text, entry('widgets', ['owner desc', 'at'], true))
    ).toEqual([]);
  });

  it('treats the document-name tiebreaker as implicit only in the direction of the last field', () => {
    const query = (at, name) =>
      `this.db.collection('widgets').where('s','==',1).orderBy('at','${at}').orderBy('__name__','${name}')`;
    const ascending = entry('widgets', ['s', 'at'], true);
    const descending = entry('widgets', ['s', 'at desc'], true);
    expect(issuesFor(query('desc', 'desc'), descending)).toEqual([]);
    expect(issuesFor(query('asc', 'desc'), ascending)).toHaveLength(1);
    expect(issuesFor(query('desc', 'asc'), descending)).toHaveLength(1);
    expect(
      issuesFor(
        query('asc', 'desc'),
        entry('widgets', ['s', 'at', '__name__ desc'], true)
      )
    ).toEqual([]);
  });

  it('fails closed on a direction it cannot read', () => {
    const listed = entry('widgets', ['owner', 'at'], true);
    const issues = issuesFor(
      `this.db.collection('widgets').where('owner','==',o).orderBy('at', direction)`,
      listed
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('Cannot resolve');
    // One field needs no composite index in either direction.
    expect(
      issuesFor(`this.db.collection('widgets').orderBy('at', direction)`)
    ).toEqual([]);
  });

  it('resolves a collection constant declared in the same file or an imported source', () => {
    const sources = [
      {
        path: 'apps/api/src/firestore/names.ts',
        text: `export const COLLECTIONS = { widgets: 'widgets' } as const;`
      },
      {
        path: 'apps/api/src/firestore/local.ts',
        text: `const LOCAL = { gadgets: 'gadgets' } as const;
          this.db.collection(LOCAL.gadgets).where('a','==',1).orderBy('b');`
      },
      {
        path: 'apps/api/src/firestore/imported.ts',
        text: `import { COLLECTIONS } from './names.js';
          this.db.collection(COLLECTIONS.widgets).where('a','==',1).orderBy('b');`
      }
    ];
    const issues = findUnlistedQueryShapes(sources, matrixOf());
    expect(issues).toHaveLength(2);
    expect(issues.join('\n')).toContain('gadgets');
    expect(issues.join('\n')).toContain('widgets');
  });

  it('resolves only unambiguous top-level literal collection constants', () => {
    const query = `this.db.collection(COLLECTION).where('a','==',1).orderBy('b')`;
    const listed = entry('widgets', ['a', 'b'], true);
    expect(issuesFor(`const COLLECTION = 'widgets'; ${query}`, listed)).toEqual(
      []
    );
    expect(issuesFor(`const COLLECTION = 'widgets'; ${query}`)).toHaveLength(1);
    for (const prefix of [
      `let COLLECTION = 'widgets';`,
      `const COLLECTION = 'widgets'; function f(COLLECTION) { ${query} }`,
      `const COLLECTION = 'widgets'; { const COLLECTION = 'other'; ${query} }`,
      `const COLLECTION = 'widgets'; COLLECTION = 'other';`
    ]) {
      expect(issuesFor(`${prefix} ${query}`, listed).join('\n')).toContain(
        'Cannot resolve'
      );
    }
  });

  it('binds a collection constant by scope, not by name', () => {
    const query = `this.db.collection(COLLECTION).where('a','==',1).orderBy('b')`;
    const listed = entry('widgets', ['a', 'b'], true);
    for (const prefix of [
      `const COLLECTION = 'widgets'; log(COLLECTION);`,
      `const COLLECTION = 'widgets'; const o = { COLLECTION: 1 }; o.COLLECTION;`,
      `const COLLECTION = 'widgets'; function f(COLLECTION) { COLLECTION = 'x'; }`,
      `const COLLECTION = 'widgets'; function f() { const COLLECTION = 'other'; return COLLECTION; }`
    ]) {
      expect(issuesFor(`${prefix} ${query}`, listed)).toEqual([]);
      expect(issuesFor(`${prefix} ${query}`).join('\n')).toContain(
        'Unlisted Firestore query shape widgets'
      );
    }
    for (const prefix of [
      `const COLLECTION = 'widgets'; COLLECTION += 'x';`,
      `const COLLECTION = 'widgets'; COLLECTION++;`
    ]) {
      expect(issuesFor(`${prefix} ${query}`, listed).join('\n')).toContain(
        'Cannot resolve'
      );
    }
  });

  it('fails closed when a multi-field chain cannot be analysed', () => {
    const unresolved = issuesFor(
      `this.db.collection(somewhereElse.name).where('a','==',1).orderBy('b')`
    );
    expect(unresolved).toHaveLength(1);
    expect(unresolved[0]).toContain('Cannot resolve');
    const opaque = issuesFor(`helper(base).where('a','==',1).orderBy('b')`);
    expect(opaque).toHaveLength(1);
    expect(opaque[0]).toContain('Cannot resolve');
    const dynamic = issuesFor(
      `this.db.collection('widgets').where(field,'==',1).orderBy('b')`
    );
    expect(dynamic).toHaveLength(1);
    expect(dynamic[0]).toContain('Cannot resolve');
  });

  it('is wired into the plan evaluation and reports the unlisted shape', () => {
    const result = evaluateFirestoreIndexPlan({
      matrix: matrixOf(),
      indexes: { indexes: [] },
      sources: fixture(
        `this.db.collection('widgets').where('a','==',1).orderBy('b')`
      )
    });
    expect(result.ok).toBe(false);
    expect(result.issues.join('\n')).toContain('widgets');
  });
});

describe('matrix <-> index definitions (B-44)', () => {
  const index = {
    collectionGroup: 'widgets',
    queryScope: 'COLLECTION',
    fields: [
      { fieldPath: 'owner', order: 'ASCENDING' },
      { fieldPath: 'createdAt', order: 'ASCENDING' }
    ]
  };
  const matrix = matrixOf(entry('widgets', ['owner', 'createdAt'], true));

  it('accepts matching definitions and rejects an unlisted index', () => {
    expect(
      evaluateFirestoreIndexPlan({
        matrix,
        indexes: { indexes: [index] },
        sources: []
      })
    ).toEqual({ ok: true, issues: [] });
    const result = evaluateFirestoreIndexPlan({
      matrix: matrixOf(),
      indexes: { indexes: [index] },
      sources: []
    });
    expect(result.ok).toBe(false);
    expect(result.issues).toContain(
      'Unlisted composite index widgets (COLLECTION).'
    );
  });

  it('expects the index in the direction the matrix states', () => {
    const descending = matrixOf(
      entry('widgets', ['owner', 'createdAt desc'], true)
    );
    const evaluate = (definition) =>
      evaluateFirestoreIndexPlan({
        matrix: descending,
        indexes: { indexes: [definition] },
        sources: []
      });
    expect(
      evaluate({
        ...index,
        fields: [
          index.fields[0],
          { fieldPath: 'createdAt', order: 'DESCENDING' }
        ]
      })
    ).toEqual({ ok: true, issues: [] });
    expect(evaluate(index).issues).toEqual([
      'Missing composite index for widgets-owner-createdAt desc (widgets: owner, createdAt desc).',
      'Unlisted composite index widgets (COLLECTION).'
    ]);
  });

  it('rejects a matrix field that is neither a name nor "name desc"', () => {
    const { issues } = evaluateFirestoreIndexPlan({
      matrix: matrixOf(entry('widgets', ['owner', 'createdAt DESC'], false)),
      indexes: { indexes: [] },
      sources: []
    });
    expect(issues).toEqual([
      'Matrix field "createdAt DESC" of widgets-owner-createdAt DESC must be a field name, or a field name followed by " desc".'
    ]);
  });

  it('does not accept a collection-group index for a collection query', () => {
    const result = evaluateFirestoreIndexPlan({
      matrix,
      indexes: { indexes: [{ ...index, queryScope: 'COLLECTION_GROUP' }] },
      sources: []
    });
    expect(result.ok).toBe(false);
    expect(result.issues.join('\n')).toContain('Missing composite index');
    expect(result.issues.join('\n')).toContain('Unlisted composite index');
  });
});

describe('repository inventory', () => {
  // The worker's queries name their collections through this file.
  const WORKER_COLLECTIONS = 'apps/worker/src/collections.ts';
  const withWorkerCollections = (path) => {
    const sources = loadQuerySources().filter((source) =>
      [path, WORKER_COLLECTIONS].includes(source.path)
    );
    expect(sources).toHaveLength(2);
    return sources;
  };

  it('scans the API Firestore repositories and skips test files', () => {
    const paths = loadQuerySources().map((source) => source.path);
    expect(paths).toContain(
      'apps/api/src/firestore/calendar-pilot.repository.ts'
    );
    expect(paths).toContain('apps/api/src/firestore/booking/reserve.ts');
    expect(paths).toContain(
      'apps/worker/src/calendar-sync/calendar-pilot-activation.ts'
    );
    expect(paths.some((path) => path.endsWith('.test.ts'))).toBe(false);
  });

  it('finds every composite query shape of the real code listed in the matrix', () => {
    expect(
      findUnlistedQueryShapes(loadQuerySources(), loadQueryIndexMatrix())
    ).toEqual([]);
    expect(
      evaluateFirestoreIndexPlan({
        matrix: loadQueryIndexMatrix(),
        indexes: loadFirestoreIndexes()
      }).ok
    ).toBe(true);
  });

  it.each([
    'apps/api/src/auth/step-up/staff-step-up.service.ts',
    'apps/worker/src/calendar-invariants.ts'
  ])('fails on a new multi-field query in %s', (path) => {
    const sources = loadQuerySources().map((source) =>
      source.path === path
        ? {
            ...source,
            text: `${source.text}
export const probe = (db: Firestore) =>
  db.collection('slots').where('probe', '==', 'c').orderBy('startsAt').get();`
          }
        : source
    );
    expect(findUnlistedQueryShapes(sources, loadQueryIndexMatrix())).toEqual([
      expect.stringContaining('slots: probe, startsAt')
    ]);
  });

  it('requires the session query of the step-up service to stay listed', () => {
    const matrix = loadQueryIndexMatrix();
    expect(
      findUnlistedQueryShapes(loadQuerySources(), {
        ...matrix,
        queries: matrix.queries.filter(
          (query) => query.collection !== 'calendar_pilot_sessions'
        )
      })
    ).toEqual([
      expect.stringContaining('calendar_pilot_sessions: actorId, revokedAt')
    ]);
  });

  it('fails on an unlisted query inside a repository subfolder', () => {
    const sources = loadQuerySources().map((source) =>
      source.path === 'apps/api/src/firestore/booking/reserve.ts'
        ? {
            ...source,
            text: `${source.text}
export const probe = (db: Firestore) =>
  db.collection(COLLECTIONS.appointments).where('consultantId', '==', 'c').orderBy('startsAt').get();`
          }
        : source
    );
    const issues = findUnlistedQueryShapes(sources, loadQueryIndexMatrix());
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('consultantId, startsAt');
  });

  it('fails when the activation worker query is removed from the matrix', () => {
    const matrix = loadQueryIndexMatrix();
    const trimmed = {
      ...matrix,
      queries: matrix.queries.filter(
        (query) => query.id !== 'calendar-pilot-appointments-confirmed-future'
      )
    };
    const sources = withWorkerCollections(
      'apps/worker/src/calendar-sync/calendar-pilot-activation.ts'
    );
    expect(findUnlistedQueryShapes(sources, matrix)).toEqual([]);
    const issues = findUnlistedQueryShapes(sources, trimmed);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('calendar_pilot_appointments');
    expect(issues[0]).toContain('status, startsAt');
  });

  it('scans the real mirror worker query against the matrix', () => {
    const sources = withWorkerCollections(
      'apps/worker/src/calendar-sync/firestore-calendar-sync.repository.ts'
    );
    const matrix = loadQueryIndexMatrix();
    expect(findUnlistedQueryShapes(sources, matrix)).toEqual([]);
    const trimmed = {
      ...matrix,
      queries: matrix.queries.filter(
        (query) => query.id !== 'calendar-mirrors-external-event'
      )
    };
    const missing = findUnlistedQueryShapes(sources, trimmed);
    expect(missing).toHaveLength(1);
    expect(missing[0]).toContain('calendar_pilot_mirrors');
    expect(missing[0]).toContain('sourceId, externalEventId');
  });

  it('characterizes the outbox worker collection alias boundary', () => {
    const path = 'apps/worker/src/outbox-processor.ts';
    const text = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
    expect(text).toContain(
      'export const OUTBOX_COLLECTION = CLINIC_COLLECTIONS.outboxJobs'
    );
    expect(
      readFileSync(new URL(`../${WORKER_COLLECTIONS}`, import.meta.url), 'utf8')
    ).toContain("outboxJobs: 'outbox_jobs'");
    const start = text.indexOf('private async dueCandidates(');
    const end = text.indexOf('private async claim(', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const method = text.slice(start, end);
    const matrix = loadQueryIndexMatrix();
    const sources = fixture(`class Repo { ${method} }`, path);
    const unresolved = findUnlistedQueryShapes(sources, matrix);
    expect(unresolved).toHaveLength(2);
    expect(unresolved.every((issue) => issue.includes('Cannot resolve'))).toBe(
      true
    );

    // Direct chains are an in-memory control, not a runtime replacement.
    const alias = /\bcollection(?=\s*\.where\()/g;
    expect([...method.matchAll(alias)]).toHaveLength(2);
    const direct = fixture(
      `class Repo { ${method.replace(alias, "this.db.collection('outbox_jobs')")} }`,
      path
    );
    expect(findUnlistedQueryShapes(direct, matrix)).toEqual([]);
    const withoutOwner = {
      ...matrix,
      queries: matrix.queries.filter(
        (query) => query.id !== 'outbox-pending-due'
      )
    };
    expect(findUnlistedQueryShapes(direct, withoutOwner)).toEqual([]);
    const withoutShapes = {
      ...matrix,
      queries: matrix.queries.filter(
        (query) =>
          ![
            'outbox-pending-due',
            'outbox-queue-snapshot',
            'monitoring-outbox-age',
            'outbox-expired-lease'
          ].includes(query.id)
      )
    };
    const issues = findUnlistedQueryShapes(direct, withoutShapes);
    expect(issues).toHaveLength(2);
    expect(issues.join('\n')).toContain('status, nextAttemptAt');
    expect(issues.join('\n')).toContain('status, leaseExpiresAt');
  });

  it('checks the activation generation query against the matrix', () => {
    const path = 'apps/worker/src/calendar-sync/calendar-pilot-runtime.ts';
    const text = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
    const start = text.indexOf('private async hasUnfinishedActivation(');
    const end = text.indexOf('public run(', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const [imported] =
      /^import \{ CALENDAR_PILOT_COLLECTIONS \} from .*$/m.exec(text);
    const sources = [
      ...fixture(`${imported}\nclass Repo { ${text.slice(start, end)} }`, path),
      ...loadQuerySources().filter(
        (source) => source.path === WORKER_COLLECTIONS
      )
    ];
    const matrix = loadQueryIndexMatrix();
    expect(findUnlistedQueryShapes(sources, matrix)).toEqual([]);
    const trimmed = {
      ...matrix,
      queries: matrix.queries.filter(
        (query) => query.id !== 'calendar-pilot-outbox-activation-generation'
      )
    };
    const issues = findUnlistedQueryShapes(sources, trimmed);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('calendar_pilot_outbox');
    expect(issues[0]).toContain('kind, generation');
  });

  it('characterizes the patient query split across withinWindow', () => {
    const path = 'apps/api/src/patients/patient-directory.ts';
    const text = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
    const pattern =
      /withinWindow\(\s*(this\.db\.collection\('appointments'\)\.where\('patientId', '==', patientId\)),\s*window\s*\)(\s*\.orderBy\('startsAt', 'asc'\)\s*\.orderBy\('__name__', 'asc'\))/g;
    const matches = [...text.matchAll(pattern)];
    expect(matches).toHaveLength(1);
    const [original, collection, ordering] = matches[0];
    const matrix = loadQueryIndexMatrix();
    const unresolved = findUnlistedQueryShapes(fixture(original, path), matrix);
    expect(unresolved).toHaveLength(1);
    expect(unresolved[0]).toContain('Cannot resolve');

    // A direct in-memory chain is only a scanner control, not runtime code.
    const direct = fixture(`${collection}${ordering}`, path);
    expect(findUnlistedQueryShapes(direct, matrix)).toEqual([]);
    const trimmed = {
      ...matrix,
      queries: matrix.queries.filter(
        (query) => query.id !== 'appointments-by-patient'
      )
    };
    const missing = findUnlistedQueryShapes(direct, trimmed);
    expect(missing).toHaveLength(1);
    expect(missing[0]).toContain('appointments');
    expect(missing[0]).toContain('patientId, startsAt');
  });

  it('would fail if a real listed shape disappeared from the matrix', () => {
    const matrix = loadQueryIndexMatrix();
    const trimmed = {
      ...matrix,
      queries: matrix.queries.filter(
        (query) => query.id !== 'calendar-candidates-review'
      )
    };
    const issues = findUnlistedQueryShapes(loadQuerySources(), trimmed);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('calendar_pilot_candidates');
    expect(issues[0]).toContain('status, createdAt');
  });
});
