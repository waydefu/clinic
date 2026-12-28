import { FieldValue, type Firestore } from 'firebase-admin/firestore';

/**
 * In-memory Firestore for unit tests that run the real repositories.
 *
 * It keeps the rules a response mapping can trip over: a transaction reads
 * before it writes and commits all or nothing, `undefined` is refused, a query
 * skips documents without the ordered field, and reads return copies. It is
 * not evidence about the real database (the emulator suites are), and anything
 * it does not model throws instead of being ignored.
 */

export type MemoryDocument = Record<string, unknown>;
/** Collection name, then document id. */
export type MemoryCollections = Record<string, Record<string, MemoryDocument>>;

interface Reference {
  readonly id: string;
  readonly path: string;
  readonly collection: string;
  get(): Promise<Snapshot>;
  create(data: MemoryDocument): Promise<void>;
  set(data: MemoryDocument): Promise<void>;
}
interface Snapshot {
  readonly id: string;
  readonly ref: Reference;
  readonly exists: boolean;
  data(): MemoryDocument | undefined;
  get(field: string): unknown;
}
interface Query {
  run(): Snapshot[];
  result(): QueryResult;
  where(field: string, operator: string, value: unknown): Query;
  orderBy(field: string, direction?: 'asc' | 'desc'): Query;
  limit(max: number): Query;
  startAfter(document: Snapshot): Query;
  select(...fields: string[]): Query;
  count(): { get(): Promise<{ data(): { readonly count: number } }> };
  get(): Promise<QueryResult>;
}
interface QueryResult {
  readonly docs: Snapshot[];
  readonly size: number;
}
type Filter = readonly [field: string, operator: string, value: unknown];
type Order = readonly [field: string, direction: 'asc' | 'desc'];
interface QuerySpec {
  readonly filters: readonly Filter[];
  readonly orders: readonly Order[];
  readonly max?: number;
  readonly after?: string;
  readonly fields?: readonly string[];
}

function matches(actual: unknown, [, operator, value]: Filter): boolean {
  if (actual === undefined) return false;
  if (operator === '==') return actual === value;
  if (operator === 'in') return (value as unknown[]).includes(actual);
  if (typeof actual !== typeof value) return false;
  const left = actual as string;
  const right = value as string;
  if (operator === '<') return left < right;
  if (operator === '<=') return left <= right;
  if (operator === '>') return left > right;
  if (operator === '>=') return left >= right;
  throw new Error(`Unsupported Firestore operator ${operator}`);
}

function assertNoUndefined(value: unknown, path: string): void {
  if (value === undefined)
    throw new Error(`Cannot use "undefined" as a Firestore value (${path}).`);
  if (value === null || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value))
    assertNoUndefined(item, `${path}.${key}`);
}

const isDelete = (value: unknown): boolean =>
  value instanceof FieldValue && value.isEqual(FieldValue.delete());

/** A copy as it would be stored; other sentinels and field paths are refused. */
function stored(data: MemoryDocument): MemoryDocument {
  for (const [key, value] of Object.entries(data))
    if (value instanceof FieldValue || key.includes('.'))
      throw new Error(`Unsupported Firestore write to field ${key}.`);
  return structuredClone(data);
}

function pick(
  data: MemoryDocument | undefined,
  fields: readonly string[] | undefined
): MemoryDocument | undefined {
  if (data === undefined || fields === undefined) return structuredClone(data);
  return structuredClone(
    Object.fromEntries(
      Object.entries(data).filter(([key]) => fields.includes(key))
    )
  );
}

export class MemoryFirestore {
  public constructor(public collections: MemoryCollections = {}) {}

  /** Writes to a path matching this predicate make the whole commit fail. */
  public failWrite: (path: string) => boolean = () => false;
  private autoId = 0;

  /** Step-up tests: seed a document by `collection/id` path. */
  public seed(path: string, data: MemoryDocument): void {
    assertNoUndefined(data, path);
    const [collection, id] = path.split('/') as [string, string];
    (this.collections[collection] ??= {})[id] = structuredClone(data);
  }

  /** Step-up tests: a copy of the document at `collection/id`, if any. */
  public read(path: string): MemoryDocument | undefined {
    const [collection, id] = path.split('/') as [string, string];
    return structuredClone(this.collections[collection]?.[id]);
  }

  /** Step-up tests: every stored document keyed by `collection/id`. */
  public get docs(): Map<string, MemoryDocument> {
    return new Map(
      Object.entries(this.collections).flatMap(([collection, bucket]) =>
        Object.entries(bucket).map(
          ([id, data]) => [`${collection}/${id}`, data] as const
        )
      )
    );
  }

  public auditEvents(): MemoryDocument[] {
    return Object.values(this.collections['staff_step_up_audit'] ?? {});
  }

  /** The double implements only the calls the repositories under test make. */
  public asFirestore(): Firestore {
    return this as unknown as Firestore;
  }

  private snapshot(ref: Reference, fields?: readonly string[]): Snapshot {
    const data = pick(this.collections[ref.collection]?.[ref.id], fields);
    return {
      id: ref.id,
      ref,
      exists: data !== undefined,
      data: () => structuredClone(data),
      get: (field) => {
        if (field.includes('.'))
          throw new Error(`Unsupported Firestore read of field ${field}.`);
        return structuredClone(data?.[field]);
      }
    };
  }

  private reference(collection: string, id: string): Reference {
    const alone = (
      write: 'create' | 'set',
      data: MemoryDocument
    ): Promise<void> =>
      this.runTransaction((transaction) => {
        (
          transaction as Record<
            typeof write,
            (ref: Reference, data: MemoryDocument) => void
          >
        )[write](ref, data);
        return Promise.resolve();
      });
    const ref: Reference = {
      id,
      collection,
      path: `${collection}/${id}`,
      get: () => Promise.resolve(this.snapshot(ref)),
      create: (data) => alone('create', data),
      set: (data) => alone('set', data)
    };
    return ref;
  }

  private query(collection: string, spec: QuerySpec): Query {
    const next = (change: Partial<QuerySpec>) =>
      this.query(collection, { ...spec, ...change });
    const run = (): Snapshot[] => {
      const valueOf = (id: string, field: string): unknown =>
        field === '__name__' ? id : this.collections[collection]?.[id]?.[field];
      // The document name breaks ties in the direction of the last ordering.
      const orders: readonly Order[] = [
        ...spec.orders,
        ['__name__', spec.orders.at(-1)?.[1] ?? 'asc']
      ];
      const ids = Object.keys(this.collections[collection] ?? {})
        .filter((id) =>
          spec.filters.every((filter) =>
            matches(valueOf(id, filter[0]), filter)
          )
        )
        .filter((id) =>
          orders.every(([field]) => valueOf(id, field) !== undefined)
        )
        .sort((left, right) => {
          for (const [field, direction] of orders) {
            const a = valueOf(left, field) as string;
            const b = valueOf(right, field) as string;
            if (a !== b) return a < b === (direction === 'asc') ? -1 : 1;
          }
          return 0;
        });
      const start = spec.after === undefined ? 0 : ids.indexOf(spec.after) + 1;
      return ids
        .slice(start, start + (spec.max ?? Infinity))
        .map((id) =>
          this.snapshot(this.reference(collection, id), spec.fields)
        );
    };
    const result = (): QueryResult => {
      const docs = run();
      return { docs, size: docs.length };
    };
    return {
      run,
      result,
      where: (field, operator, value) =>
        next({ filters: [...spec.filters, [field, operator, value]] }),
      orderBy: (field, direction = 'asc') =>
        next({ orders: [...spec.orders, [field, direction]] }),
      limit: (max) => next({ max }),
      startAfter: (document) => next({ after: document.id }),
      select: (...fields) => next({ fields }),
      count: () => ({
        get: () => Promise.resolve({ data: () => ({ count: run().length }) })
      }),
      get: () => Promise.resolve(result())
    };
  }

  public collection(name: string) {
    return {
      ...this.query(name, { filters: [], orders: [] }),
      doc: (id?: string) => {
        this.autoId += 1;
        return this.reference(name, id ?? `auto_${String(this.autoId)}`);
      }
    };
  }

  public getAll(...input: unknown[]): Promise<Snapshot[]> {
    const last = input.at(-1) as { fieldMask?: string[] } | undefined;
    const fields = last?.fieldMask;
    const refs = (
      fields === undefined ? input : input.slice(0, -1)
    ) as Reference[];
    return Promise.resolve(refs.map((ref) => this.snapshot(ref, fields)));
  }

  public async runTransaction<T>(
    body: (transaction: unknown) => Promise<T>
  ): Promise<T> {
    const writes: ((target: MemoryCollections) => void)[] = [];
    const paths: string[] = [];
    const read = <R>(value: () => R): Promise<R> => {
      if (writes.length > 0)
        throw new Error('Firestore transactions read before they write.');
      return Promise.resolve(value());
    };
    const write = (
      ref: Reference,
      data: MemoryDocument,
      apply: (current: MemoryDocument | undefined) => MemoryDocument
    ): void => {
      assertNoUndefined(data, ref.path);
      paths.push(ref.path);
      writes.push((target) => {
        const bucket = (target[ref.collection] ??= {});
        bucket[ref.id] = apply(bucket[ref.id]);
      });
    };
    const result = await body({
      get: (target: Reference | Query) =>
        read(() => ('run' in target ? target.result() : this.snapshot(target))),
      getAll: (...refs: Reference[]) =>
        read(() => refs.map((ref) => this.snapshot(ref))),
      create: (ref: Reference, data: MemoryDocument) =>
        write(ref, data, (current) => {
          if (current !== undefined)
            throw new Error(`ALREADY_EXISTS ${ref.path}`);
          return stored(data);
        }),
      set: (
        ref: Reference,
        data: MemoryDocument,
        options?: { readonly merge?: boolean }
      ) =>
        write(ref, data, (current) => ({
          ...(options?.merge === true ? current : {}),
          ...stored(data)
        })),
      update: (ref: Reference, data: MemoryDocument) =>
        write(ref, data, (current) => {
          if (current === undefined) throw new Error(`NOT_FOUND ${ref.path}`);
          const kept = Object.entries({ ...current, ...data }).filter(
            ([, value]) => !isDelete(value)
          );
          return stored(Object.fromEntries(kept));
        }),
      delete: (ref: Reference) => {
        paths.push(ref.path);
        writes.push((target) => {
          delete target[ref.collection]?.[ref.id];
        });
      }
    });
    if (paths.some(this.failWrite)) throw new Error('write failed');
    // A write replaces a whole document, so the others need no copy.
    const committed = Object.fromEntries(
      Object.entries(this.collections).map(([name, bucket]) => [
        name,
        { ...bucket }
      ])
    );
    for (const apply of writes) apply(committed);
    this.collections = committed;
    return result;
  }
}
