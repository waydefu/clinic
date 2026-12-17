import type { Firestore } from 'firebase-admin/firestore';

/**
 * A tiny in-memory stand-in for the parts of Firestore the step-up code uses:
 * documents, equality queries and transactions whose writes land together or
 * not at all. It makes no claim about emulator behaviour; the emulator test
 * covers that.
 */
type Data = Record<string, unknown>;

interface Ref {
  readonly id: string;
  readonly path: string;
  get(): Promise<Snapshot>;
  set(data: Data): Promise<void>;
  update(data: Data): Promise<void>;
}
interface Snapshot {
  readonly id: string;
  readonly exists: boolean;
  readonly ref: Ref;
  data(): Data | undefined;
}

export class MemoryFirestore {
  public readonly docs = new Map<string, Data>();
  /** Return true for a path whose write must fail (the whole commit fails). */
  public failWrite: (path: string) => boolean = () => false;
  private autoId = 0;

  private snapshot(path: string): Snapshot {
    const stored = this.docs.get(path);
    const ref = this.ref(path);
    return {
      id: ref.id,
      exists: stored !== undefined,
      ref,
      data: () => (stored === undefined ? undefined : structuredClone(stored))
    };
  }

  private commit(
    writes: Array<[string, 'set' | 'update' | 'delete' | 'create', Data?]>
  ) {
    for (const [path] of writes)
      if (this.failWrite(path))
        return Promise.reject(new Error('write failed'));
    const next = new Map(this.docs);
    for (const [path, kind, data] of writes) {
      if (kind === 'delete') next.delete(path);
      else if (kind === 'update') {
        const current = next.get(path);
        if (current === undefined) return Promise.reject(new Error('missing'));
        next.set(path, { ...current, ...structuredClone(data) });
      } else if (kind === 'create' && next.has(path))
        return Promise.reject(new Error('exists'));
      else next.set(path, structuredClone(data as Data));
    }
    this.docs.clear();
    for (const [k, v] of next) this.docs.set(k, v);
    return Promise.resolve();
  }

  private ref(path: string): Ref {
    return {
      id: path.split('/').pop() as string,
      path,
      get: () => Promise.resolve(this.snapshot(path)),
      set: (data) => this.commit([[path, 'set', data]]),
      update: (data) => this.commit([[path, 'update', data]])
    };
  }

  private query(name: string, filters: Array<[string, unknown]>) {
    const run = () =>
      Promise.resolve({
        docs: [...this.docs.keys()]
          .filter((path) => path.startsWith(`${name}/`))
          .filter((path) =>
            filters.every(
              ([field, value]) => this.docs.get(path)?.[field] === value
            )
          )
          .map((path) => this.snapshot(path))
      });
    const query = {
      filters,
      get: run,
      where: (field: string, _op: string, value: unknown) =>
        this.query(name, [...filters, [field, value]])
    };
    return query;
  }

  public collection(name: string) {
    return {
      doc: (id?: string) => {
        this.autoId += 1;
        return this.ref(`${name}/${id ?? `auto_${String(this.autoId)}`}`);
      },
      where: (field: string, _op: string, value: unknown) =>
        this.query(name, [[field, value]])
    };
  }

  public async runTransaction<T>(
    work: (transaction: unknown) => Promise<T>
  ): Promise<T> {
    const writes: Array<
      [string, 'set' | 'update' | 'delete' | 'create', Data?]
    > = [];
    const transaction = {
      get: (target: Ref | { get(): Promise<unknown> }) => target.get(),
      set: (ref: Ref, data: Data) => writes.push([ref.path, 'set', data]),
      create: (ref: Ref, data: Data) => writes.push([ref.path, 'create', data]),
      update: (ref: Ref, data: Data) => writes.push([ref.path, 'update', data]),
      delete: (ref: Ref) => writes.push([ref.path, 'delete'])
    };
    const result = await work(transaction);
    await this.commit(writes);
    return result;
  }

  public asFirestore(): Firestore {
    return this as unknown as Firestore;
  }

  public seed(path: string, data: Data): void {
    this.docs.set(path, structuredClone(data));
  }

  public read(path: string): Data | undefined {
    return this.docs.get(path);
  }

  public auditEvents(): Data[] {
    return [...this.docs.entries()]
      .filter(([path]) => path.startsWith('staff_step_up_audit/'))
      .map(([, data]) => data);
  }
}
