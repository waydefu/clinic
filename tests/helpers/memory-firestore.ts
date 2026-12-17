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
}
interface Snapshot {
  readonly id: string;
  readonly ref: Reference;
  readonly exists: boolean;
  data(): MemoryDocument | undefined;
}
interface Query {
  run(): Snapshot[];
  where(field: string, operator: string, value: unknown): Query;
  orderBy(field: string, direction?: 'asc' | 'desc'): Query;
  limit(max: number): Query;
  startAfter(document: Snapshot): Query;
  select(...fields: string[]): Query;
  count(): { get(): Promise<{ data(): { readonly count: number } }> };
  get(): Promise<{ readonly docs: Snapshot[] }>;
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
      data: () => structuredClone(data)
    };
  }

  private reference(collection: string, id: string): Reference {
    const ref: Reference = {
      id,
      collection,
      path: `${collection}/${id}`,
      get: () => Promise.resolve(this.snapshot(ref))
    };
    return ref;
  }

  private query(collection: string, spec: QuerySpec): Query {
    const next = (change: Partial<QuerySpec>) =>
      this.query(collection, { ...spec, ...change });
    const run = (): Snapshot[] => {
      const valueOf = (id: string, field: string): unknown =>
        field === '__name__' ? id : this.collections[collection]?.[id]?.[field];
      const orders: readonly Order[] = [...spec.orders, ['__name__', 'asc']];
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
    return {
      run,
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
      get: () => Promise.resolve({ docs: run() })
    };
  }

  public collection(name: string) {
    return {
      ...this.query(name, { filters: [], orders: [] }),
      doc: (id: string) => this.reference(name, id)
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
      writes.push((target) => {
        const bucket = (target[ref.collection] ??= {});
        bucket[ref.id] = apply(bucket[ref.id]);
      });
    };
    const result = await body({
      get: (target: Reference | Query) =>
        read(() =>
          'run' in target ? { docs: target.run() } : this.snapshot(target)
        ),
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
      delete: (ref: Reference) =>
        writes.push((target) => {
          delete target[ref.collection]?.[ref.id];
        })
    });
    const committed = structuredClone(this.collections);
    for (const apply of writes) apply(committed);
    this.collections = committed;
    return result;
  }
}
