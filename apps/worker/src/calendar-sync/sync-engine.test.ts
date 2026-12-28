import { describe, expect, it, vi } from 'vitest';

import {
  buildClinicCalendarEventBody,
  calendarEventIdForAppointment,
  calendarEventIdForRescheduled,
  calendarEventIdForFollowUp
} from '@beauessence/domain';

import { calendarEventId } from './calendar-pilot-event-id.js';
import { deletionEtag } from './deletion-etag.js';
import {
  CalendarSyncEngine,
  CalendarSyncTokenExpiredError,
  type CalendarCardState,
  type CalendarEventPage,
  type CalendarEventReader,
  type CalendarListRequest,
  type CalendarMirrorRecord,
  type CalendarStoredMirror,
  type CalendarSyncCommit,
  type CalendarSyncConfiguration,
  type CalendarSyncRepository,
  type CalendarSyncState,
  type ExternalCalendarEvent
} from './sync-engine.js';

const NOW = '2026-08-28T08:00:00.000Z';

class FakeReader implements CalendarEventReader {
  public readonly requests: CalendarListRequest[] = [];
  /** The events read one by one, for the version of their deletion. */
  public readonly versionsRead: string[] = [];
  public constructor(
    private readonly pages: Array<CalendarEventPage | Error>,
    private readonly deletedVersion?: string | Error
  ) {}

  public getDeletedEventVersion(eventId: string): Promise<string | undefined> {
    this.versionsRead.push(eventId);
    return this.deletedVersion instanceof Error
      ? Promise.reject(this.deletedVersion)
      : Promise.resolve(this.deletedVersion);
  }

  public listEvents(request: CalendarListRequest): Promise<CalendarEventPage> {
    this.requests.push(request);
    const next = this.pages.shift();
    if (next instanceof Error) return Promise.reject(next);
    if (next === undefined) throw new Error('No fake page configured.');
    return Promise.resolve(next);
  }
}

/** The links a commit expects on the mirrors of the event, as it read them. */
const linksOf = (
  mutation: CalendarSyncCommit['mutations'][number] | undefined
) => [...(mutation?.mirrorLinks?.values() ?? [])];

class MemoryRepository implements CalendarSyncRepository {
  public configuration: CalendarSyncConfiguration = {
    activeSourceId: 'source_a',
    sourceVersion: 3,
    expiresAt: '2026-09-27T08:00:00.000Z',
    pseudonymKey: 'synthetic-pseudonym-key',
    knownPatientCodes: new Set(['A17'])
  };
  public state: CalendarSyncState = { sourceId: 'source_a' };
  public readonly mirrors = new Map<string, CalendarStoredMirror>();
  public readonly managedLinks = new Set<string>();
  public readonly clinicAppointments = new Map<
    string,
    {
      readonly appointmentId: string;
      readonly status: string;
      readonly startsAt: string;
      readonly bookingKind: 'initial' | 'follow_up';
    }
  >();
  public readonly commits: CalendarSyncCommit[] = [];
  public cleared = 0;

  public loadConfiguration(): Promise<CalendarSyncConfiguration> {
    return Promise.resolve(this.configuration);
  }
  public loadSyncState(): Promise<CalendarSyncState> {
    return Promise.resolve(this.state);
  }
  public findMirror(
    _sourceId: string,
    externalEventId: string
  ): Promise<CalendarStoredMirror | undefined> {
    return Promise.resolve(this.mirrors.get(externalEventId));
  }
  public readonly pendingProjections = new Set<string>();
  public hasPendingClinicProjection(appointmentId: string): Promise<boolean> {
    return Promise.resolve(this.pendingProjections.has(appointmentId));
  }
  public hasOtherEvent(
    _sourceId: string,
    linkId: string,
    mirrorId: string
  ): Promise<boolean> {
    return Promise.resolve(
      [...this.mirrors.values()].some(
        (mirror) => mirror.linkId === linkId && mirror.mirrorId !== mirrorId
      )
    );
  }
  public isLinkOfAnotherEvent(
    linkId: string,
    externalEventId: string
  ): Promise<boolean> {
    const events = [...this.mirrors].flatMap(([id, mirror]) =>
      mirror.linkId === linkId ? [id] : []
    );
    return Promise.resolve(
      events.length > 0 && !events.includes(externalEventId)
    );
  }
  /** The cards staff decided; any other is open until a commit replaces it. */
  public readonly decided = new Set<string>();
  public cardState(
    candidateId: string
  ): Promise<CalendarCardState | undefined> {
    const mutations = this.commits.flatMap((commit) => commit.mutations);
    const asked = mutations.some(
      (mutation) => mutation.candidate?.candidateId === candidateId
    );
    const replaced = mutations.some(
      (mutation) => mutation.supersedesCandidateId === candidateId
    );
    return Promise.resolve(
      !asked
        ? undefined
        : this.decided.has(candidateId)
          ? 'decided'
          : replaced
            ? 'closed'
            : 'open'
    );
  }
  /** Mirrors whose event staff were asked to add and never took. */
  public readonly unadopted = new Set<string>();
  public isUnadoptedAddition(mirrorIds: readonly string[]): Promise<boolean> {
    return Promise.resolve(mirrorIds.some((id) => this.unadopted.has(id)));
  }
  public readonly projectionVersions = new Map<
    string,
    { readonly seconds: number; readonly nanoseconds: number }
  >();
  /** Confirmed bookings, by link: the deletion of their event is not ours. */
  public readonly keptBookings = new Map<
    string,
    import('@beauessence/domain').ParsedCalendarEntry
  >();
  public matchesManagedProjection(
    linkId: string,
    _parsed: import('@beauessence/domain').ParsedCalendarEntry,
    deleted = false
  ): Promise<{
    readonly matches: boolean;
    readonly readVersion?: { seconds: number; nanoseconds: number };
    readonly booking?: import('@beauessence/domain').ParsedCalendarEntry;
  }> {
    const readVersion = this.projectionVersions.get(linkId);
    const booking = this.keptBookings.get(linkId);
    return Promise.resolve({
      matches:
        this.managedLinks.has(linkId) && !(deleted && booking !== undefined),
      ...(readVersion === undefined ? {} : { readVersion }),
      ...(booking === undefined ? {} : { booking })
    });
  }
  public readonly adoptedBusy = new Map<
    string,
    import('@beauessence/domain').ParsedCalendarEntry | 'absent' | 'unreadable'
  >();
  public loadAdoptedBusy(linkId: string) {
    return Promise.resolve(this.adoptedBusy.get(linkId));
  }
  public isReleasedLink(linkId: string): Promise<boolean> {
    return Promise.resolve(
      this.adoptedBusy.get(linkId) === 'absent' &&
        !this.projectionVersions.has(linkId) &&
        !this.clinicAppointments.has(linkId)
    );
  }
  public loadAuthoritativeAppointment(appointmentId: string): Promise<
    | {
        readonly appointmentId: string;
        readonly status: string;
        readonly startsAt: string;
        readonly bookingKind: 'initial' | 'follow_up';
      }
    | undefined
  > {
    return Promise.resolve(this.clinicAppointments.get(appointmentId));
  }
  public commitSync(commit: CalendarSyncCommit): Promise<void> {
    if (commit.expectedSourceVersion !== this.configuration.sourceVersion)
      return Promise.reject(new Error('stale source generation'));
    this.commits.push(commit);
    for (const mutation of commit.mutations)
      this.mirrors.set(mutation.mirror.externalEventId, mutation.mirror);
    if (commit.nextSyncToken !== undefined)
      this.state = {
        sourceId: commit.sourceId,
        syncToken: commit.nextSyncToken,
        ...(commit.fullSync && commit.completedAt !== undefined
          ? { lastFullSyncAt: commit.completedAt }
          : this.state.lastFullSyncAt === undefined
            ? {}
            : { lastFullSyncAt: this.state.lastFullSyncAt }),
        ...(commit.completedAt === undefined
          ? {}
          : { lastSuccessfulSyncAt: commit.completedAt })
      };
    return Promise.resolve();
  }
  public clearSyncToken(): Promise<void> {
    this.cleared += 1;
    this.state = { sourceId: this.state.sourceId };
    return Promise.resolve();
  }
}

function appointment(id: string, etag: string) {
  return {
    id,
    etag,
    status: 'confirmed' as const,
    summary: '[預約] A17｜初診｜止鼾',
    start: { dateTime: '2026-09-02T14:00:00+08:00' },
    end: { dateTime: '2026-09-02T14:30:00+08:00' }
  };
}

describe('CalendarSyncEngine', () => {
  it.each([
    '2026-02-30T00:00:00Z',
    '2026-02-29T00:00:00Z',
    '2026-02-28T24:00:00Z',
    '2026-02-28T00:00:00',
    '2026-02-28T08:00:00+08:00',
    'Feb 28 2026 GMT'
  ])(
    'rejects noncanonical sync clock %s before repository or provider reads',
    async (now) => {
      const repository = new MemoryRepository();
      const load = vi.spyOn(repository, 'loadConfiguration');
      const reader = new FakeReader([
        { events: [], nextSyncToken: 'synthetic-token' }
      ]);
      await expect(
        new CalendarSyncEngine(reader, repository).run(now)
      ).rejects.toThrow(/UTC/iu);
      expect(load).not.toHaveBeenCalled();
      expect(reader.requests).toEqual([]);
      expect(repository.commits).toEqual([]);
    }
  );

  it('lets the first day of a series go on as the event even when both have one version', async () => {
    const repository = new MemoryRepository();
    const busy = {
      ...appointment('event-series', 'etag-same'),
      summary: '[忙碌] 會議',
      extendedProperties: { private: { beauessenceLinkId: 'block_1' } }
    };
    const run = (event: ExternalCalendarEvent) =>
      new CalendarSyncEngine(
        new FakeReader([{ events: [event], nextSyncToken: 'next' }]),
        repository
      ).run(NOW);
    await run(busy);
    const series = repository.mirrors.get('event-series')!;
    repository.mirrors.set('event-series', { ...series, linkId: 'block_1' });
    repository.adoptedBusy.set('block_1', series.parsed);
    await run({
      ...busy,
      id: 'event-day',
      recurringEventId: 'event-series',
      originalStartTime: busy.start
    });
    expect(repository.commits.at(-1)?.mutations).toMatchObject([
      {
        mirror: { linkId: 'block_1', continuesEventId: 'event-series' },
        replacesMirrorIds: [series.mirrorId]
      }
    ]);
    expect(repository.commits.at(-1)?.mutations[0]?.candidate).toBeUndefined();
  });

  it('keeps a real leap day with fractional UTC precision', async () => {
    const repository = new MemoryRepository();
    repository.configuration = {
      ...repository.configuration,
      expiresAt: '2028-03-01T00:00:00Z'
    };
    const reader = new FakeReader([
      { events: [], nextSyncToken: 'synthetic-token' }
    ]);
    const now = '2028-02-29T00:00:00.123456Z';
    await expect(
      new CalendarSyncEngine(reader, repository).run(now)
    ).resolves.toMatchObject({ completedAt: now });
  });
  it('mirrors an initial system-linked write without creating a duplicate candidate', async () => {
    const repository = new MemoryRepository();
    repository.managedLinks.add('appointment_001');
    const linked = {
      ...appointment('event-managed', 'etag-managed'),
      extendedProperties: {
        private: { beauessenceLinkId: 'appointment_001' }
      }
    };
    const reader = new FakeReader([
      { events: [linked], nextSyncToken: 'sync-managed' }
    ]);
    const summary = await new CalendarSyncEngine(reader, repository).run(NOW);
    expect(summary.candidates).toBe(0);
    expect(repository.commits[0]?.mutations[0]?.candidate).toBeUndefined();
  });

  describe('deleting the event of a booking kept under its link', () => {
    const typed = {
      ...appointment('event-managed', 'etag-1'),
      extendedProperties: { private: { beauessenceLinkId: 'appointment_001' } }
    };
    const gone = {
      id: 'event-managed',
      etag: 'etag-gone',
      status: 'cancelled' as const
    };
    /** The clinic adopted the event as typed, and keeps the booking. */
    async function adopted() {
      const repository = new MemoryRepository();
      const versionsRead: string[] = [];
      const run = async (
        next: ExternalCalendarEvent,
        deletedVersion?: string | Error
      ) => {
        const reader = new FakeReader(
          [{ events: [next], nextSyncToken: next.etag }],
          deletedVersion
        );
        await new CalendarSyncEngine(reader, repository).run(NOW);
        versionsRead.push(...reader.versionsRead);
      };
      repository.managedLinks.add('appointment_001');
      await run(typed);
      const booking = repository.mirrors.get('event-managed')!.parsed;
      repository.keptBookings.set('appointment_001', booking);
      const lastCard = () =>
        repository.commits.at(-1)?.mutations.at(-1)?.candidate;
      return { repository, run, booking, lastCard, versionsRead };
    }

    it('asks staff although the event still said what the clinic keeps', async () => {
      const { repository, run, booking, lastCard } = await adopted();
      await run(gone);

      expect(lastCard()).toMatchObject({
        kind: 'cancel_appointment',
        localRecordId: 'appointment_001',
        parsed: booking,
        previousParsed: booking
      });
      // The same deletion read again.
      const commits = repository.commits.length;
      await run(gone);
      expect(
        repository.commits.slice(commits).flatMap((commit) => commit.mutations)
      ).toEqual([]);
    });

    it.each([
      ['a title we cannot read', { summary: '老師開會' }],
      ['a busy time', { summary: '[忙碌] 會議' }],
      [
        'another time',
        {
          start: { dateTime: '2026-09-02T16:00:00+08:00' },
          end: { dateTime: '2026-09-02T16:30:00+08:00' }
        }
      ]
    ])(
      'names the booking when the event was changed to %s first',
      async (_, change) => {
        const { repository, run, booking, lastCard } = await adopted();
        repository.managedLinks.clear();
        await run({ ...typed, ...change, etag: 'etag-2' });
        await run(gone);

        expect(lastCard()).toMatchObject({
          kind: 'cancel_appointment',
          localRecordId: 'appointment_001',
          parsed: booking,
          previousParsed: booking
        });
      }
    );

    it.each([
      ['a move while the clinic keeps the booking', true, 'update_appointment'],
      ['a booking to add once it is cancelled', false, 'create_appointment']
    ])(
      'takes an event restored to another time for %s',
      async (_, kept, kind) => {
        const { repository, run, booking, lastCard } = await adopted();
        await run(gone);
        repository.managedLinks.clear();
        if (!kept) repository.keptBookings.clear();
        await run({
          ...typed,
          etag: 'etag-back',
          start: { dateTime: '2026-09-02T16:00:00+08:00' },
          end: { dateTime: '2026-09-02T16:30:00+08:00' }
        });
        expect(lastCard()).toMatchObject({
          kind,
          localRecordId: 'appointment_001',
          previousParsed: booking
        });
      }
    );

    it('says nothing when the clinic cancelled the booking itself', async () => {
      const { repository, run, lastCard } = await adopted();
      repository.keptBookings.clear();
      await run(gone);
      expect(repository.mirrors.get('event-managed')?.externalStatus).toBe(
        'cancelled'
      );
      expect(lastCard()).toBeUndefined();
    });

    it('says nothing about a duplicate the reconciliation removed, whatever its version', async () => {
      const { run, lastCard } = await adopted();
      const duplicate = { ...typed, ...gone, id: 'event-never-mirrored' };
      await run({ ...duplicate, etag: deletionEtag(duplicate.id) });
      expect(lastCard()).toBeUndefined();
      for (const etag of ['etag-later', 'etag-latest']) {
        await run({ ...duplicate, etag });
        expect(lastCard()).toBeUndefined();
      }
    });

    it('asks about the only event of a booking when it was gone at the first read', async () => {
      const { repository, run, booking, lastCard } = await adopted();
      repository.mirrors.clear();
      await run({ ...typed, ...gone });
      expect(lastCard()).toMatchObject({
        kind: 'cancel_appointment',
        localRecordId: 'appointment_001',
        previousParsed: booking
      });
    });

    it('takes our event first read at another time for a move of the booking', async () => {
      const { repository, run, booking, lastCard } = await adopted();
      repository.mirrors.clear();
      repository.managedLinks.clear();
      await run({
        ...typed,
        id: calendarEventId('appointment_001'),
        etag: 'etag-2'
      });
      expect(lastCard()).toMatchObject({
        kind: 'update_appointment',
        localRecordId: 'appointment_001',
        previousParsed: booking
      });
    });

    it('takes any other event that names the booking for one to add', async () => {
      const { repository, run, lastCard } = await adopted();
      repository.managedLinks.clear();
      await run({ ...typed, id: 'event-copied', etag: 'etag-2' });
      expect(lastCard()).toMatchObject({ kind: 'create_appointment' });
      expect(lastCard()).not.toHaveProperty('localRecordId');
      expect(lastCard()).not.toHaveProperty('previousParsed');
    });

    it('names the clinic time on the card however often the event is moved', async () => {
      const { repository, run, booking, lastCard } = await adopted();
      repository.managedLinks.clear();
      for (const hour of ['16', '18']) {
        await run({
          ...typed,
          etag: `etag-${hour}`,
          start: { dateTime: `2026-09-02T${hour}:00:00+08:00` },
          end: { dateTime: `2026-09-02T${hour}:30:00+08:00` }
        });
        expect(lastCard()).toMatchObject({
          kind: 'update_appointment',
          previousParsed: booking
        });
      }
    });

    describe('listed without a version', () => {
      const unversioned = { ...gone, etag: deletionEtag(gone.id) };

      it.each([
        ['with the version Google has when it is read', true],
        ['with no version anywhere', false]
      ])(
        'is another deletion each time the event was back, %s',
        async (_, reads) => {
          const { run, lastCard } = await adopted();
          const ids = new Set<string>();
          for (const etag of ['etag-back', 'etag-back-again', 'etag-last']) {
            await run(unversioned, reads ? `${etag}-gone` : undefined);
            const card = lastCard();
            expect(card).toMatchObject({ kind: 'cancel_appointment' });
            ids.add(card!.candidateId);
            await run({ ...typed, etag });
          }
          expect(ids.size).toBe(3);
        }
      );

      it.each([
        ['without one as well', unversioned],
        ['with one', gone]
      ])('is the deletion already stored %s', async (_, stored) => {
        const { repository, run } = await adopted();
        await run(stored, gone.etag);
        const commits = repository.commits.length;
        await run(unversioned, gone.etag);
        await run(unversioned, gone.etag);
        expect(
          repository.commits
            .slice(commits)
            .flatMap((commit) => commit.mutations)
        ).toEqual([]);
      });

      it.each([
        ['Google has another version now', 'etag-gone-again', false],
        ['staff decided, and Google has no version anywhere', undefined, true]
      ])(
        'is another deletion although nothing showed the event back: %s',
        async (_, version, decided) => {
          const { repository, run, lastCard } = await adopted();
          await run(unversioned, version && gone.etag);
          const first = lastCard()!;
          if (decided) repository.decided.add(first.candidateId);
          await run(unversioned, version);
          const second = lastCard()!;
          expect(second).toMatchObject({ kind: 'cancel_appointment' });
          expect(second.candidateId).not.toBe(first.candidateId);
          expect(
            repository.commits.at(-1)?.mutations[0]?.supersedesCandidateId
          ).toBe(first.candidateId);
        }
      );

      it.each([
        ['with a version', gone.etag],
        ['without one', undefined]
      ])(
        'replaces the card staff have not decided when no version is read, first read %s',
        async (_, first) => {
          const { repository, run, lastCard } = await adopted();
          await run(unversioned, first);
          const asked = [lastCard()!.candidateId];
          for (let again = 0; again < 2; again += 1) {
            await run(unversioned, undefined);
            const [mutation] = repository.commits.at(-1)!.mutations;
            expect(mutation?.supersedesCandidateId).toBe(asked.at(-1));
            expect(mutation?.candidate).toMatchObject({
              kind: 'cancel_appointment'
            });
            expect(asked).not.toContain(mutation!.candidate!.candidateId);
            asked.push(mutation!.candidate!.candidateId);
          }
          // Read again, it is the same deletion: that card stays.
          await run(unversioned, gone.etag);
          if (first !== undefined)
            expect(repository.commits.at(-1)?.mutations).toEqual([]);
        }
      );

      it('never uses the card of an earlier reading again', async () => {
        const { repository, run, lastCard } = await adopted();
        // Read, decided, then without a version: staff are asked once more.
        await run(unversioned, gone.etag);
        const first = lastCard()!;
        repository.decided.add(first.candidateId);
        await run(unversioned, undefined);
        const second = lastCard()!;
        expect(second.candidateId).not.toBe(first.candidateId);
        // The version they decided about is back, and that question stays.
        await run(unversioned, gone.etag);
        expect(repository.commits.at(-1)?.mutations).toEqual([]);
        // Decided too: the same deletion, and then perhaps another one.
        repository.decided.add(second.candidateId);
        await run(unversioned, gone.etag);
        expect(repository.commits.at(-1)?.mutations).toEqual([]);
        await run(unversioned, undefined);
        const third = lastCard()!;
        expect(third).toMatchObject({ kind: 'cancel_appointment' });
        expect([first.candidateId, second.candidateId]).not.toContain(
          third.candidateId
        );
      });

      it('does not take the version of a deletion before the event was back', async () => {
        const { repository, run, lastCard } = await adopted();
        await run(unversioned, gone.etag);
        const first = lastCard()!;
        repository.decided.add(first.candidateId);
        await run({ ...typed, etag: 'etag-back' });
        // Reading it still gives what Google had before.
        await run(unversioned, gone.etag);
        expect(lastCard()).toMatchObject({ kind: 'cancel_appointment' });
        expect(lastCard()!.candidateId).not.toBe(first.candidateId);
      });

      it('fails the run, and loses nothing, when the version cannot be read', async () => {
        const { repository, run, lastCard } = await adopted();
        const commits = repository.commits.length;
        await expect(run(unversioned, new Error('offline'))).rejects.toThrow(
          'offline'
        );
        expect(repository.commits).toHaveLength(commits);
        await run(unversioned, gone.etag);
        expect(lastCard()).toMatchObject({ kind: 'cancel_appointment' });
      });

      it('is not read for an event the clinic keeps nothing under', async () => {
        const { repository, run, versionsRead } = await adopted();
        const other = appointment('event-other', 'etag-other');
        await run(other);
        const deleted = {
          id: other.id,
          etag: deletionEtag(other.id),
          status: 'cancelled' as const
        };
        await run(deleted);
        const commits = repository.commits.length;
        await run(deleted);
        await run({ ...gone, etag: 'etag-gone' });
        expect(versionsRead).toEqual([]);
        expect(repository.commits[commits]?.mutations).toEqual([]);
      });
    });
  });

  it('rebuilds the rolling window at least once per night', async () => {
    const repository = new MemoryRepository();
    repository.state = {
      sourceId: 'source_a',
      syncToken: 'incremental-token',
      lastFullSyncAt: '2026-08-27T07:59:59.000Z'
    };
    const reader = new FakeReader([
      { events: [], nextSyncToken: 'last-incremental-token' },
      { events: [], nextSyncToken: 'nightly-token' }
    ]);
    const summary = await new CalendarSyncEngine(reader, repository).run(NOW);
    expect(summary).toMatchObject({ mode: 'full', pages: 2 });
    expect(reader.requests).toEqual([
      { syncToken: 'incremental-token' },
      {
        timeMin: '2026-07-29T08:00:00.000Z',
        timeMax: '2026-10-27T08:00:00.000Z'
      }
    ]);
    expect(repository.state).toMatchObject({
      syncToken: 'nightly-token',
      lastFullSyncAt: NOW
    });
  });

  // Google ignores the milliseconds of these bounds, so ours say none:
  // https://developers.google.com/workspace/calendar/api/v3/reference/events/list
  it('asks a full read for whole seconds', async () => {
    const reader = new FakeReader([{ events: [], nextSyncToken: 'sync-1' }]);
    await new CalendarSyncEngine(reader, new MemoryRepository()).run(
      NOW.replace('.000Z', '.999Z')
    );
    expect(reader.requests).toEqual([
      {
        timeMin: '2026-07-29T08:00:00.000Z',
        timeMax: '2026-10-27T08:00:00.000Z'
      }
    ]);
  });

  describe('the daily full read, with a change beyond its window', () => {
    const appointmentId = 'appointment_far';
    const dueForFullRead = () => {
      const repository = new MemoryRepository();
      repository.state = {
        sourceId: 'source_a',
        syncToken: 'old-token',
        lastFullSyncAt: '2026-08-27T07:59:59.000Z'
      };
      // 70 days ahead: the full read stops at 60.
      repository.clinicAppointments.set(appointmentId, {
        appointmentId,
        status: 'confirmed',
        startsAt: '2026-11-06T04:00:00.000Z',
        bookingKind: 'initial'
      });
      return repository;
    };
    const moved: ExternalCalendarEvent = {
      id: calendarEventIdForAppointment(appointmentId),
      etag: 'etag-moved',
      status: 'confirmed',
      summary: 'synthetic',
      start: { dateTime: '2026-11-07T04:00:00.000Z' },
      end: { dateTime: '2026-11-07T05:00:00.000Z' }
    };

    it('opens the review card for a booking moved in Google', async () => {
      const repository = dueForFullRead();
      // Like Google: the change is behind the old token, never in the window.
      const reader: CalendarEventReader = {
        listEvents: ({ syncToken }) =>
          Promise.resolve(
            syncToken === 'old-token'
              ? { events: [moved], nextSyncToken: 'token-after-changes' }
              : { events: [], nextSyncToken: 'token-after-full' }
          )
      };
      const summary = await new CalendarSyncEngine(reader, repository).run(NOW);
      expect(summary).toMatchObject({ mode: 'full', seen: 1, candidates: 1 });
      expect(repository.commits[0]?.mutations[0]?.candidate).toMatchObject({
        kind: 'update_appointment',
        localRecordId: appointmentId
      });
    });

    it('keeps the old token and skips the full read when the changes cannot be read', async () => {
      const repository = dueForFullRead();
      const reader = new FakeReader([
        new Error('synthetic outage'),
        { events: [], nextSyncToken: 'token-after-full' }
      ]);
      await expect(
        new CalendarSyncEngine(reader, repository).run(NOW)
      ).rejects.toThrow('synthetic outage');
      expect(reader.requests).toEqual([{ syncToken: 'old-token' }]);
      expect(repository.commits).toEqual([]);
      expect(repository.state.syncToken).toBe('old-token');
    });

    it('reads everything once when the old token has expired', async () => {
      const repository = dueForFullRead();
      const reader = new FakeReader([
        new CalendarSyncTokenExpiredError('gone'),
        { events: [], nextSyncToken: 'token-after-full' }
      ]);
      const summary = await new CalendarSyncEngine(reader, repository).run(NOW);
      expect(summary).toMatchObject({
        mode: 'full',
        rebuiltAfterExpiredToken: true
      });
      expect(reader.requests).toHaveLength(2);
    });
  });

  describe('the events that a full read did not list', () => {
    const FAR_ON = '2026-12-02T04:00:00.000Z';
    const event = (id: string): ExternalCalendarEvent => ({
      id: calendarEventIdForAppointment(id),
      etag: `etag-${id}`,
      status: 'confirmed',
      summary: 'synthetic',
      start: { dateTime: FAR_ON },
      end: { dateTime: '2026-12-02T04:30:00.000Z' }
    });
    const idOf = calendarEventIdForAppointment;
    type Answer =
      ExternalCalendarEvent | 'not_found' | 'unreadable' | Error | undefined;
    /**
     * Bookings whose events were read once, and the answers to reading each of
     * them alone, in turn. The lists come from a queue: an expired token and a
     * full read, and then nothing any more.
     */
    function unlisted(
      answers: Readonly<Record<string, readonly Answer[]>>,
      status: 'confirmed' | 'cancelled' | 'none' = 'confirmed'
    ) {
      const repository = new MemoryRepository();
      repository.state = {
        sourceId: 'source_a',
        syncToken: 'expired',
        lastFullSyncAt: '2026-08-28T07:00:00.000Z'
      };
      const ids = Object.keys(answers);
      for (const id of ids) {
        repository.clinicAppointments.set(id, {
          appointmentId: id,
          status: 'confirmed',
          startsAt: '2026-09-02T04:00:00.000Z',
          bookingKind: 'initial'
        });
        if (status !== 'none')
          repository.mirrors.set(idOf(id), {
            mirrorId: `mirror_${id}`,
            sourceId: 'source_a',
            externalEventId: idOf(id),
            etag: 'etag-before',
            externalStatus: status,
            sourceVersion: 3,
            parsed: { ok: false, errors: ['title_format_invalid'] },
            linkId: id,
            localDirty: false,
            updatedAt: NOW
          });
      }
      const looked: object[] = [];
      const findUnlistedEvents: NonNullable<
        CalendarSyncRepository['findUnlistedEvents']
      > = ({ listed, ...days }) => {
        looked.push({ ...days, listed: [...listed] });
        return Promise.resolve(ids.map(idOf));
      };
      const asked: string[] = [];
      const queues = new Map(ids.map((id) => [idOf(id), [...answers[id]!]]));
      const lists: (CalendarEventPage | Error)[] = [
        new CalendarSyncTokenExpiredError('gone'),
        { events: [appointment('listed-1', 'etag-1')], nextPageToken: 'more' },
        { events: [appointment('listed-2', 'etag-2')], nextSyncToken: 'fresh' }
      ];
      const reader: CalendarEventReader = {
        listEvents: ({ syncToken }) => {
          asked.push(`list ${syncToken ?? 'the days'}`);
          const next = lists.shift() ?? { events: [], nextSyncToken: 'later' };
          return next instanceof Error
            ? Promise.reject(next)
            : Promise.resolve(next);
        },
        readEvent: (id) => {
          asked.push(ids.find((one) => idOf(one) === id)!);
          const queue = queues.get(id)!;
          const next = queue.length > 1 ? queue.shift() : queue[0];
          return next instanceof Error
            ? Promise.reject(next)
            : Promise.resolve(next!);
        }
      };
      Object.assign(repository, { findUnlistedEvents });
      const run = () => new CalendarSyncEngine(reader, repository).run(NOW);
      const kinds = () =>
        repository.commits.flatMap(({ mutations }) =>
          mutations.flatMap(({ candidate }) =>
            candidate?.localRecordId === undefined
              ? []
              : [`${candidate.kind} ${candidate.localRecordId}`]
          )
        );
      const READ_DAYS = ['list expired', 'list the days', 'list the days'];
      return {
        repository,
        reader,
        lists,
        looked,
        run,
        kinds,
        /** What was read after the whole window was. */
        after: () => {
          expect(asked.slice(0, READ_DAYS.length)).toEqual(READ_DAYS);
          return asked.slice(READ_DAYS.length);
        }
      };
    }
    const outage = () => new Error('synthetic outage');

    it('are looked for on the days it asked for, without those it listed', async () => {
      const { looked, run } = unlisted({ a: [event('a')] });
      await run();
      expect(looked).toEqual([
        {
          sourceId: 'source_a',
          from: '2026-07-29T08:00:00.000Z',
          to: '2026-10-27T08:00:00.000Z',
          now: NOW,
          listed: ['listed-1', 'listed-2']
        }
      ]);
    });

    it('are read alone and asked about like any other', async () => {
      const { after, kinds, run } = unlisted({ a: [event('a')] });
      await expect(run()).resolves.toMatchObject({
        mode: 'full',
        seen: 3,
        malformed: 0
      });
      expect(after()).toEqual(['a']);
      expect(kinds()).toEqual(['update_appointment a']);
    });

    it('are read after the new token is kept, and end the full read', async () => {
      const { repository, run } = unlisted({ a: [event('a')] });
      await run();
      expect(
        repository.commits.map(({ nextSyncToken, completedAt, fullSync }) => ({
          nextSyncToken,
          isDone: fullSync && completedAt !== undefined
        }))
      ).toEqual([
        { nextSyncToken: undefined, isDone: false },
        { nextSyncToken: 'fresh', isDone: false },
        { nextSyncToken: 'fresh', isDone: true }
      ]);
    });

    it('are none mostly, and then the last page ends the full read', async () => {
      const { after, repository, run } = unlisted({});
      await run();
      expect(after()).toEqual([]);
      expect(repository.commits).toHaveLength(2);
      expect(repository.commits.at(-1)).toMatchObject({
        fullSync: true,
        completedAt: NOW
      });
    });

    it('are not looked for after an incremental read, or by a reader of lists only', async () => {
      const { looked, lists, reader, repository, run } = unlisted({
        a: [event('a')]
      });
      repository.state = {
        sourceId: 'source_a',
        syncToken: 'good',
        lastFullSyncAt: NOW
      };
      lists.splice(0, lists.length, { events: [], nextSyncToken: 'next' });
      await expect(run()).resolves.toMatchObject({ mode: 'incremental' });
      repository.state = { sourceId: 'source_a' };
      await new CalendarSyncEngine(
        { listEvents: (request) => reader.listEvents(request) },
        repository
      ).run(NOW);
      expect(looked).toEqual([]);
    });

    it('are deleted when Google does not find them twice, with a list in between', async () => {
      const { after, kinds, run } = unlisted({
        a: ['not_found'],
        b: [event('b')]
      });
      await run();
      expect(after()).toEqual(['a', 'b', 'list fresh', 'a']);
      expect(kinds()).toEqual(['update_appointment b', 'cancel_appointment a']);
    });

    it('are not deleted when Google finds them the second time', async () => {
      const { kinds, run } = unlisted({ a: ['not_found', event('a')] });
      await run();
      expect(kinds()).toEqual(['update_appointment a']);
    });

    it('are not deleted when the calendar cannot be listed any more', async () => {
      const { kinds, lists, repository, run } = unlisted({ a: ['not_found'] });
      lists.push(new Error('Google Calendar list failed (404).'));
      await expect(run()).rejects.toThrow('(404)');
      expect(kinds()).toEqual([]);
      expect(repository.state).toEqual({
        sourceId: 'source_a',
        syncToken: 'fresh',
        lastSuccessfulSyncAt: NOW
      });
    });

    it.each([
      ['none', 'was never read, so it may not be written yet'],
      ['cancelled', 'was deleted when it was read last']
    ] as const)(
      'are no news when Google does not find one that %s: %s',
      async (status, _why) => {
        const { after, repository, run } = unlisted(
          { a: ['not_found'] },
          status
        );
        await run();
        expect(after()).toEqual(['a']);
        expect(repository.commits.at(-1)).toMatchObject({
          mutations: [],
          fullSync: true
        });
      }
    );

    it.each([
      ['confirmed', ['cancel_appointment a']],
      ['none', ['cancel_appointment a']],
      ['cancelled', []]
    ] as const)(
      'are asked about once when deleted without a version and %s before',
      async (status, asked) => {
        const { kinds, run } = unlisted(
          {
            a: [
              {
                id: idOf('a'),
                etag: `cancelled:${idOf('a')}`,
                status: 'cancelled'
              }
            ]
          },
          status
        );
        await run();
        expect(kinds()).toEqual(asked);
      }
    );

    it('hold nothing back when Google refuses to show one', async () => {
      const { after, kinds, repository, run } = unlisted({
        a: ['unreadable'],
        b: [event('b')]
      });
      await expect(run()).resolves.toMatchObject({ malformed: 1 });
      expect(after()).toEqual(['a', 'b']);
      expect(kinds()).toEqual(['update_appointment b']);
      expect(repository.state.lastFullSyncAt).toBe(NOW);
    });

    it('are read once more after the others when one read fails', async () => {
      const { after, kinds, run } = unlisted({
        a: [outage(), event('a')],
        b: [event('b')]
      });
      await expect(run()).resolves.toMatchObject({ malformed: 0 });
      expect(after()).toEqual(['a', 'b', 'a']);
      expect(kinds()).toEqual(['update_appointment b', 'update_appointment a']);
    });

    it('leave one that fails twice to the next full read', async () => {
      const { after, kinds, repository, run } = unlisted({
        a: [outage()],
        b: [event('b')]
      });
      await expect(run()).resolves.toMatchObject({ malformed: 1 });
      expect(after()).toEqual(['a', 'b', 'a']);
      expect(kinds()).toEqual(['update_appointment b']);
      expect(repository.state).toMatchObject({
        syncToken: 'fresh',
        lastFullSyncAt: NOW
      });
    });

    it('end the round when another one fails too, with the new token kept', async () => {
      const { after, kinds, repository, run } = unlisted({
        a: [outage()],
        b: [outage()],
        c: [event('c')]
      });
      await expect(run()).rejects.toThrow('synthetic outage');
      expect(after()).toEqual(['a', 'b']);
      expect(kinds()).toEqual([]);
      expect(repository.state).toEqual({
        sourceId: 'source_a',
        syncToken: 'fresh',
        lastSuccessfulSyncAt: NOW
      });
    });

    it('may have the same one fail again while a deletion is confirmed, but no other', async () => {
      const same = unlisted({ a: [outage(), 'not_found', outage()] });
      await expect(same.run()).resolves.toMatchObject({ malformed: 1 });
      expect(same.after()).toEqual(['a', 'a', 'list fresh', 'a', 'a']);
      expect(same.kinds()).toEqual([]);

      const other = unlisted({
        a: [outage(), event('a')],
        b: ['not_found', outage()]
      });
      await expect(other.run()).rejects.toThrow('synthetic outage');
    });
  });

  it('does a paginated bounded full sync and creates review candidates', async () => {
    const repository = new MemoryRepository();
    const reader = new FakeReader([
      { events: [appointment('event-1', 'etag-1')], nextPageToken: 'page-2' },
      {
        events: [
          {
            id: 'event-2',
            etag: 'etag-2',
            status: 'confirmed',
            summary: '[忙碌] 會議',
            start: { dateTime: '2026-09-03T14:00:00+08:00' },
            end: { dateTime: '2026-09-03T15:00:00+08:00' }
          }
        ],
        nextSyncToken: 'sync-1'
      }
    ]);

    await expect(
      new CalendarSyncEngine(reader, repository).run(NOW)
    ).resolves.toMatchObject({
      mode: 'full',
      pages: 2,
      seen: 2,
      candidates: 2
    });
    expect(reader.requests[0]).toMatchObject({
      timeMin: '2026-07-29T08:00:00.000Z',
      timeMax: '2026-10-27T08:00:00.000Z'
    });
    expect(reader.requests[1]).toMatchObject({ pageToken: 'page-2' });
    expect(
      repository.commits
        .flatMap((commit) => commit.mutations)
        .map((mutation) => mutation.candidate?.kind)
    ).toEqual(['create_appointment', 'create_block']);
    expect(
      repository.commits
        .flatMap((commit) => commit.mutations)
        .map((mutation) => mutation.candidate?.expectedEtag)
    ).toEqual(['etag-1', 'etag-2']);
    expect(repository.state.syncToken).toBe('sync-1');
  });

  it('uses the sync token, emits a cancellation review and deduplicates etags', async () => {
    const repository = new MemoryRepository();
    const firstReader = new FakeReader([
      { events: [appointment('event-1', 'etag-1')], nextSyncToken: 'sync-1' }
    ]);
    await new CalendarSyncEngine(firstReader, repository).run(NOW);
    // Staff adopted it: of any other event a deletion takes nothing back.
    const stored = repository.mirrors.get('event-1')!;
    repository.mirrors.set('event-1', { ...stored, linkId: 'booking_1' });

    const incremental = new FakeReader([
      {
        events: [
          appointment('event-1', 'etag-1'),
          { id: 'event-1', etag: 'etag-2', status: 'cancelled' }
        ],
        nextSyncToken: 'sync-2'
      }
    ]);
    const summary = await new CalendarSyncEngine(incremental, repository).run(
      '2026-08-28T08:05:00.000Z'
    );

    expect(incremental.requests).toEqual([{ syncToken: 'sync-1' }]);
    expect(summary).toMatchObject({
      mode: 'incremental',
      candidates: 1,
      skipped: 1
    });
    expect(repository.commits.at(-1)?.mutations[0]?.candidate?.kind).toBe(
      'cancel_appointment'
    );
  });

  it.each([
    ['deleted as adopted', undefined],
    ['renamed to a title we cannot read, then deleted', '老師開會'],
    [
      'renamed to a booking nobody reviewed, then deleted',
      '[預約] A17｜回診｜服務:止鼾'
    ]
  ])(
    'asks to release an adopted busy time when its event is %s',
    async (_name, renamed) => {
      const repository = new MemoryRepository();
      const event = {
        id: 'event-busy',
        etag: 'etag-1',
        status: 'confirmed' as const,
        summary: '[忙碌] 會議',
        start: { dateTime: '2026-09-02T14:00:00+08:00' },
        end: { dateTime: '2026-09-02T15:00:00+08:00' }
      };
      const run = (next: ExternalCalendarEvent) =>
        new CalendarSyncEngine(
          new FakeReader([{ events: [next], nextSyncToken: next.etag }]),
          repository
        ).run(NOW);
      await run(event);
      // Staff adopted it as block_1, 14:00 to 15:00.
      const stored = repository.mirrors.get('event-busy')!;
      repository.mirrors.set('event-busy', { ...stored, linkId: 'block_1' });
      repository.adoptedBusy.set('block_1', stored.parsed);
      if (renamed !== undefined)
        await run({
          ...event,
          etag: 'etag-2',
          summary: renamed,
          start: { dateTime: '2026-09-02T16:00:00+08:00' },
          end: { dateTime: '2026-09-02T17:00:00+08:00' }
        });

      await run({ id: 'event-busy', etag: 'etag-3', status: 'cancelled' });

      const mutation = repository.commits.at(-1)?.mutations[0];
      expect(linksOf(mutation)).toEqual(['block_1']);
      const adopted = {
        ok: true,
        kind: 'busy',
        startsAt: '2026-09-02T06:00:00.000Z',
        endsAt: '2026-09-02T07:00:00.000Z'
      };
      // The card names the time that is closed, not the last one in Google.
      expect(mutation?.candidate).toMatchObject({
        kind: 'release_block',
        localRecordId: 'block_1',
        parsed: adopted,
        previousParsed: adopted
      });
    }
  );

  describe('an adopted busy time whose event is edited again before review', () => {
    const at = (
      etag: string,
      hour: number,
      summary = '[忙碌] 會議'
    ): ExternalCalendarEvent => ({
      id: 'event-busy',
      etag,
      status: 'confirmed',
      summary,
      start: { dateTime: `2026-09-02T${hour}:00:00+08:00` },
      end: { dateTime: `2026-09-02T${hour + 1}:00:00+08:00` }
    });
    /** The candidate of the last edit; the clinic closed 14:00 to 15:00. */
    async function lastCandidate(...edits: readonly ExternalCalendarEvent[]) {
      const repository = new MemoryRepository();
      const run = (next: ExternalCalendarEvent) =>
        new CalendarSyncEngine(
          new FakeReader([{ events: [next], nextSyncToken: next.etag }]),
          repository
        ).run(NOW);
      await run(at('etag-1', 14));
      const stored = repository.mirrors.get('event-busy')!;
      repository.mirrors.set('event-busy', { ...stored, linkId: 'block_1' });
      repository.adoptedBusy.set('block_1', stored.parsed);
      for (const edit of edits) await run(edit);
      return repository.commits.at(-1)?.mutations[0];
    }
    const closed = {
      ok: true,
      kind: 'busy',
      startsAt: '2026-09-02T06:00:00.000Z',
      endsAt: '2026-09-02T07:00:00.000Z'
    };

    const deleted: ExternalCalendarEvent = {
      id: 'event-busy',
      etag: 'etag-gone',
      status: 'cancelled'
    };

    it('asks nothing when the deleted event is back as adopted', async () => {
      const mutation = await lastCandidate(deleted, at('etag-3', 14));
      expect(mutation?.mirror.externalStatus).toBe('confirmed');
      expect(mutation?.candidate).toBeUndefined();
    });

    it('takes a deleted event that is back at another time for a move', async () => {
      const mutation = await lastCandidate(deleted, at('etag-3', 16));
      expect(mutation?.candidate).toMatchObject({
        kind: 'update_block',
        localRecordId: 'block_1',
        previousParsed: closed
      });
    });

    it('shows the time the clinic keeps closed, not the previous Google time', async () => {
      const mutation = await lastCandidate(at('etag-2', 16), at('etag-3', 18));
      expect(mutation?.candidate).toMatchObject({
        kind: 'update_block',
        localRecordId: 'block_1',
        parsed: { startsAt: '2026-09-02T10:00:00.000Z' },
        previousParsed: closed
      });
    });

    describe('restored in Google after the time was closed under a link', () => {
      const LINK = 'block_1';
      /** The event as a correction wrote it back, with the link it was given. */
      const marked = (event: ExternalCalendarEvent) => ({
        ...event,
        extendedProperties: { private: { beauessenceLinkId: LINK } }
      });
      /** Closed as block_1, deleted in Google, and the deletion was accepted. */
      async function released(change: Partial<CalendarStoredMirror> = {}) {
        const repository = new MemoryRepository();
        const run = async (next: ExternalCalendarEvent) => {
          await new CalendarSyncEngine(
            new FakeReader([{ events: [next], nextSyncToken: next.etag }]),
            repository
          ).run(NOW);
          return repository.commits.at(-1)!.mutations[0]!;
        };
        await run(at('etag-1', 14));
        repository.mirrors.set('event-busy', {
          ...repository.mirrors.get('event-busy')!,
          externalStatus: 'cancelled',
          linkId: LINK,
          ...change
        });
        repository.adoptedBusy.set(LINK, 'absent');
        return { repository, run };
      }

      it.each([
        ['adopted', (event: ExternalCalendarEvent) => event],
        ['corrected', marked]
      ])(
        'is a new event however often it is renamed, once %s and released',
        async (_name, as) => {
          const { run } = await released();
          const first = await run(as(at('etag-2', 14, '老師開會')));
          const second = await run(as(at('etag-3', 14, '老師出國')));

          for (const [mutation, kind] of [
            [first, 'invalid_format'],
            [second, 'unmatched']
          ] as const) {
            const { mirror, candidate } = mutation;
            expect(candidate?.kind).toBe(kind);
            // The review compares the two, so they are dropped together.
            expect(mirror).not.toHaveProperty('linkId');
            expect(candidate).not.toHaveProperty('localRecordId');
          }
          expect(linksOf(first)).toEqual([LINK]);
          expect(first.releasedLinkIds).toEqual([LINK]);
          expect(linksOf(second)).toEqual([undefined]);
        }
      );

      it.each([
        [
          'the busy time is there but cannot be read',
          (repository: MemoryRepository) => {
            repository.adoptedBusy.delete(LINK);
          }
        ],
        [
          'the link names a booking, cancelled or not',
          (repository: MemoryRepository) => {
            repository.projectionVersions.set(LINK, {
              seconds: 1,
              nanoseconds: 2
            });
          }
        ]
      ])('keeps its link while %s', async (_name, keep) => {
        for (const as of [(event: ExternalCalendarEvent) => event, marked]) {
          const { repository, run } = await released();
          keep(repository);
          for (const event of [
            at('etag-2', 14, '老師開會'),
            at('etag-3', 14, '老師出國')
          ]) {
            const { mirror, candidate, releasedLinkIds } = await run(as(event));
            expect(mirror.linkId).toBe(LINK);
            expect(candidate?.localRecordId).toBe(LINK);
            expect(releasedLinkIds).toBeUndefined();
          }
        }
      });

      it('goes by the link it was given since, not by the marker still on it', async () => {
        const { repository, run } = await released();
        await run(marked(at('etag-2', 14)));
        // Adopted again. Google is not told, so the event keeps the old marker.
        const stored = repository.mirrors.get('event-busy')!;
        repository.mirrors.set('event-busy', { ...stored, linkId: 'block_2' });
        repository.adoptedBusy.set('block_2', stored.parsed);

        const renamed = await run(marked(at('etag-3', 14, '老師開會')));
        expect(renamed.mirror.linkId).toBe('block_2');
        const deleted = await run({
          ...marked(at('etag-4', 14, '老師開會')),
          status: 'cancelled'
        });
        // Without the link the deletion could not open the time again.
        expect(deleted.candidate).toMatchObject({
          kind: 'release_block',
          localRecordId: 'block_2'
        });
      });

      it.each([
        ['adopted', (event: ExternalCalendarEvent) => event],
        ['corrected', marked]
      ])(
        'keeps the link of the card it already has when nothing changed, once %s',
        async (_name, as) => {
          // A card written before released links were dropped still carries one.
          const { run } = await released({
            etag: 'etag-2',
            externalStatus: 'confirmed',
            unreadable: true
          });
          const { mirror, candidate, releasedLinkIds } = await run(
            as(at('etag-2', 14, '老師開會'))
          );
          expect(candidate).toBeUndefined();
          expect(mirror.linkId).toBe(LINK);
          expect(releasedLinkIds).toBeUndefined();
        }
      );
    });

    it('stays correctable when it was renamed and then moved', async () => {
      const mutation = await lastCandidate(
        at('etag-2', 14, '老師開會'),
        at('etag-3', 15, '老師開會')
      );
      expect(mutation?.candidate).toMatchObject({
        kind: 'invalid_format',
        localRecordId: 'block_1',
        previousParsed: closed
      });
    });
  });

  it('gives a card that needs a corrected title the time of its event', async () => {
    const repository = new MemoryRepository();
    const event = {
      ...appointment('event-1', 'etag-1'),
      summary: '[忙碌] 院內會議'
    };
    const run = (next: ExternalCalendarEvent) =>
      new CalendarSyncEngine(
        new FakeReader([{ events: [next], nextSyncToken: next.etag }]),
        repository
      ).run(NOW);
    await run(event);
    const mutation = repository.commits[0]?.mutations[0];
    expect(mutation?.candidate?.kind).toBe('invalid_format');
    expect(mutation?.unmatchedRange).toEqual({
      startsAt: '2026-09-02T06:00:00.000Z',
      endsAt: '2026-09-02T06:30:00.000Z'
    });
    expect(mutation?.candidate).not.toHaveProperty('allDay');

    // An all-day event has no clock time to show, only its day.
    await run({
      ...event,
      etag: 'etag-2',
      start: { date: '2026-09-02' },
      end: { date: '2026-09-03' }
    });
    expect(repository.commits.at(-1)?.mutations[0]?.unmatchedRange).toBe(
      undefined
    );
    expect(repository.commits.at(-1)?.mutations[0]?.candidate).toMatchObject({
      kind: 'invalid_format',
      allDay: { startDate: '2026-09-02' }
    });
  });

  // `start.date` is inclusive and `end.date` exclusive:
  // https://developers.google.com/workspace/calendar/api/v3/reference/events
  describe('the days of an all-day event', () => {
    const firstMutation = async (event: Partial<ExternalCalendarEvent>) => {
      const repository = new MemoryRepository();
      await new CalendarSyncEngine(
        new FakeReader([
          {
            events: [
              {
                id: 'manual-all-day',
                etag: 'etag-all-day',
                status: 'confirmed',
                summary: '合成患者甲 看診',
                ...event
              }
            ],
            nextSyncToken: 'sync-all-day'
          }
        ]),
        repository
      ).run(NOW);
      return repository.commits[0]?.mutations[0];
    };

    it.each([
      ['one day', '2026-12-28', { startDate: '2026-12-27' }],
      [
        'several days',
        '2026-12-30',
        { startDate: '2026-12-27', endDate: '2026-12-30' }
      ]
    ])(
      'are on the card of an unmatched event over %s, as dates and without the title',
      async (_name, end, allDay) => {
        const mutation = await firstMutation({
          start: { date: '2026-12-27' },
          end: { date: end }
        });
        expect(mutation?.candidate).toMatchObject({
          kind: 'unmatched',
          allDay
        });
        // A day never becomes an instant.
        expect(mutation?.unmatchedRange).toBeUndefined();
        expect(JSON.stringify(mutation?.candidate)).not.toContain('T16:00');
        expect(JSON.stringify(mutation?.candidate)).not.toContain('合成患者');
      }
    );

    it('are not on the card of a timed event', async () => {
      const mutation = await firstMutation({
        start: { dateTime: '2026-09-02T14:00:00+08:00' },
        end: { dateTime: '2026-09-02T14:30:00+08:00' }
      });
      expect(mutation?.candidate?.kind).toBe('unmatched');
      expect(mutation?.candidate).not.toHaveProperty('allDay');
      expect(mutation?.unmatchedRange).toEqual({
        startsAt: '2026-09-02T06:00:00.000Z',
        endsAt: '2026-09-02T06:30:00.000Z'
      });
    });

    it('leave the card without a day when Google gives none that can be read', async () => {
      for (const event of [
        { start: { date: '2026-02-30' }, end: { date: '2026-03-02' } },
        { start: { date: '2026-12-27' }, end: { date: '2026-12-27' } },
        { start: { date: '2026-12-27' } },
        {}
      ]) {
        const mutation = await firstMutation(event);
        expect(mutation?.candidate?.kind).toBe('unmatched');
        expect(mutation?.candidate).not.toHaveProperty('allDay');
      }
    });

    it('stay where they are for an all-day busy time that reads back', async () => {
      const mutation = await firstMutation({
        summary: '[忙碌] 會議',
        start: { date: '2026-12-27' },
        end: { date: '2026-12-28' }
      });
      expect(mutation?.candidate).toMatchObject({
        kind: 'create_block',
        parsed: {
          ok: true,
          allDay: true,
          startDate: '2026-12-27',
          endDate: '2026-12-28'
        }
      });
      expect(mutation?.candidate).not.toHaveProperty('allDay');
    });
  });

  it('guards every mirror of an event under its own id, whatever key made it', async () => {
    const repository = new MemoryRepository();
    const run = async (etag: string) => {
      await new CalendarSyncEngine(
        new FakeReader([
          { events: [appointment('event-1', etag)], nextSyncToken: etag }
        ]),
        repository
      ).run(NOW);
      return repository.commits.at(-1)!.mutations[0]!;
    };
    const { mirror, ...first } = await run('etag-1');
    expect(first.mirrorLinks).toEqual(new Map([[mirror.mirrorId, undefined]]));
    repository.mirrors.set('event-1', { ...mirror, linkId: 'booking_1' });
    expect((await run('etag-2')).mirrorLinks).toEqual(
      new Map([[mirror.mirrorId, 'booking_1']])
    );

    repository.configuration = {
      ...repository.configuration,
      pseudonymKey: 'another-synthetic-pseudonym-key'
    };
    const another = await run('etag-3');
    expect(another.mirror.mirrorId).not.toBe(mirror.mirrorId);
    expect(another.mirrorLinks).toEqual(
      new Map([
        [another.mirror.mirrorId, undefined],
        [mirror.mirrorId, 'booking_1']
      ])
    );
  });

  it('recovers once from a 410 with a non-destructive full rebuild', async () => {
    const repository = new MemoryRepository();
    repository.state = {
      sourceId: 'source_a',
      syncToken: 'expired-token',
      lastFullSyncAt: '2026-08-28T07:00:00.000Z'
    };
    const reader = new FakeReader([
      new CalendarSyncTokenExpiredError('gone'),
      { events: [appointment('event-1', 'etag-1')], nextSyncToken: 'fresh' }
    ]);

    await expect(
      new CalendarSyncEngine(reader, repository).run(NOW)
    ).resolves.toMatchObject({
      mode: 'full',
      rebuiltAfterExpiredToken: true,
      candidates: 1
    });
    expect(repository.cleared).toBe(1);
    expect(reader.requests[0]).toEqual({ syncToken: 'expired-token' });
    expect(reader.requests[1]).toHaveProperty('timeMin');
  });

  it.each(['Jul 25 2026 Z', 'not-a-date', '2026-09-27T08:00:00'])(
    'fails closed on a non-UTC configuration expiry %s',
    async (expiresAt) => {
      const repository = new MemoryRepository();
      repository.configuration = { ...repository.configuration, expiresAt };
      const reader = new FakeReader([]);
      await expect(
        new CalendarSyncEngine(reader, repository).run(
          '2026-08-28T08:00:00.000Z'
        )
      ).rejects.toThrow('UTC timestamp');
      expect(reader.requests).toEqual([]);
    }
  );

  it('fails closed after the 30-day expiry', async () => {
    const repository = new MemoryRepository();
    const reader = new FakeReader([]);
    await expect(
      new CalendarSyncEngine(reader, repository).run('2026-09-27T08:00:00.000Z')
    ).rejects.toThrow('expired');
    expect(reader.requests).toEqual([]);
  });

  it('fences a stale source generation before committing a page', async () => {
    const repository = new MemoryRepository();
    const reader = new FakeReader([
      { events: [appointment('event-1', 'etag-1')], nextSyncToken: 'sync-1' }
    ]);
    const originalCommit = repository.commitSync.bind(repository);
    repository.commitSync = (commit) => {
      repository.configuration = {
        ...repository.configuration,
        sourceVersion: 4
      };
      return originalCommit(commit);
    };

    await expect(
      new CalendarSyncEngine(reader, repository).run(NOW)
    ).rejects.toThrow('stale source generation');
  });

  it('does not open a review candidate for a clinic outbound patch replay', async () => {
    const repository = new MemoryRepository();
    const eventId = calendarEventIdForAppointment('appointment_001');
    repository.clinicAppointments.set('appointment_001', {
      appointmentId: 'appointment_001',
      status: 'confirmed',
      startsAt: '2030-01-02T04:00:00.000Z',
      bookingKind: 'initial'
    });
    const payload = buildClinicCalendarEventBody({
      eventId,
      appointmentId: 'appointment_001',
      appointmentStatus: 'confirmed',
      bookingKind: 'initial',
      startsAt: '2030-01-02T04:00:00.000Z',
      endsAt: '2030-01-02T05:00:00.000Z',
      colorId: '10',
      clinicName: '一森渼診所',
      clinicAddress: 'synthetic-location',
      correlationId: 'corr_calendar_001'
    });
    const reader = new FakeReader([
      {
        events: [
          {
            id: eventId,
            etag: 'etag-echo',
            status: 'confirmed',
            summary: payload.summary,
            start: payload.start,
            end: payload.end,
            extendedProperties: payload.extendedProperties
          }
        ],
        nextSyncToken: 'sync-echo'
      }
    ]);
    const summary = await new CalendarSyncEngine(reader, repository).run(NOW);
    expect(summary.candidates).toBe(0);
    expect(repository.commits[0]?.mutations[0]?.candidate).toBeUndefined();
  });

  it.each([
    ['an old one-hour event', 3_600_000],
    ['a new thirty-minute event', 1_800_000]
  ])(
    'opens no candidate for %s that keeps the clinic start time',
    async (_name, lengthMs) => {
      const repository = new MemoryRepository();
      const appointmentId = 'appointment_001';
      const eventId = calendarEventIdForAppointment(appointmentId);
      const startsAt = '2030-01-02T04:00:00.000Z';
      repository.clinicAppointments.set(appointmentId, {
        appointmentId,
        status: 'confirmed',
        startsAt,
        bookingKind: 'initial'
      });
      const payload = buildClinicCalendarEventBody({
        eventId,
        appointmentId,
        appointmentStatus: 'confirmed',
        bookingKind: 'initial',
        startsAt,
        endsAt: new Date(Date.parse(startsAt) + lengthMs).toISOString(),
        colorId: '10',
        clinicName: '一森渼診所',
        clinicAddress: 'synthetic-location',
        correlationId: 'corr_calendar_001'
      });
      const event = (etag: string) => ({
        id: eventId,
        etag,
        status: 'confirmed' as const,
        summary: payload.summary,
        start: payload.start,
        end: payload.end,
        extendedProperties: payload.extendedProperties
      });
      // Run twice: the second delivery has a new etag, so it is judged again
      // and must still be seen as our own projection (the end time is ignored).
      for (const [etag, token] of [
        ['etag-one', 'sync-one'],
        ['etag-two', 'sync-two']
      ] as const) {
        const summary = await new CalendarSyncEngine(
          new FakeReader([{ events: [event(etag)], nextSyncToken: token }]),
          repository
        ).run(NOW);
        expect(summary.candidates).toBe(0);
      }
      expect(
        repository.commits.every((c) =>
          c.mutations.every((m) => m.candidate === undefined)
        )
      ).toBe(true);
    }
  );

  // CALENDAR-KEEP-EVENTS-2026-12-15 rule 6: the events we leave behind are
  // judged against the database, whatever staff do to them in Google.
  it.each(['cancelled', 'no_show'])(
    'opens no candidate when staff move, rename or delete the kept event of a %s booking',
    async (status) => {
      const repository = new MemoryRepository();
      const appointmentId = 'appointment_alpha';
      const startsAt = '2030-01-02T04:00:00.000Z';
      repository.clinicAppointments.set(appointmentId, {
        appointmentId,
        status,
        startsAt,
        bookingKind: 'initial'
      });
      const eventId = calendarEventIdForAppointment(appointmentId);
      const kept = buildClinicCalendarEventBody({
        eventId,
        appointmentId,
        appointmentStatus: status,
        bookingKind: 'initial',
        startsAt,
        endsAt: '2030-01-02T04:30:00.000Z',
        colorId: '10',
        clinicName: '一森渼診所',
        clinicAddress: 'synthetic-location',
        correlationId: 'corr_alpha'
      });
      const event = (etag: string, change: Record<string, unknown>) => ({
        id: eventId,
        etag,
        status: 'confirmed' as const,
        summary: kept.summary,
        start: kept.start,
        end: kept.end,
        extendedProperties: kept.extendedProperties,
        ...change
      });
      const edits = [
        {
          start: { dateTime: '2030-01-03T04:00:00.000Z' },
          end: { dateTime: '2030-01-03T04:30:00.000Z' }
        },
        { summary: 'someone renamed it', extendedProperties: {} },
        { status: 'cancelled' as const }
      ];
      for (const [index, change] of edits.entries()) {
        const summary = await new CalendarSyncEngine(
          new FakeReader([
            {
              events: [event(`etag-${index}`, change)],
              nextSyncToken: `sync-${index}`
            }
          ]),
          repository
        ).run(NOW);
        expect(summary.candidates).toBe(0);
      }
      expect(
        repository.commits.every((c) =>
          c.mutations.every((m) => m.candidate === undefined)
        )
      ).toBe(true);
    }
  );

  it('leaves the 改期 event out of the mirror and of the candidates, moved, renamed, deleted or stripped of markers', async () => {
    const repository = new MemoryRepository();
    const eventId = calendarEventIdForRescheduled(
      'appointment_alpha',
      '2030-01-02T04:00:00.000Z'
    );
    const left = {
      id: eventId,
      etag: 'etag-left',
      status: 'confirmed' as const,
      summary: '改期｜止鼾初診/合成患者甲99999999 0520',
      start: { dateTime: '2030-01-02T04:00:00.000Z' },
      end: { dateTime: '2030-01-02T04:30:00.000Z' },
      extendedProperties: { private: { beauessenceRole: 'history' } }
    };
    const events = [
      left,
      { ...left, etag: 'e1', start: { dateTime: '2030-01-05T04:00:00.000Z' } },
      { ...left, etag: 'e2', summary: '[忙碌]會議', extendedProperties: {} },
      { ...left, etag: 'e3', status: 'cancelled' as const },
      // A copy Google gave a new id keeps the role marker.
      { ...left, id: 'abcdefgh', etag: 'e4' }
    ];
    for (const [index, event] of events.entries()) {
      const summary = await new CalendarSyncEngine(
        new FakeReader([{ events: [event], nextSyncToken: `sync-${index}` }]),
        repository
      ).run(NOW);
      expect(summary.candidates).toBe(0);
    }
    expect(repository.mirrors.size).toBe(0);
    expect(
      repository.commits.every((c) =>
        c.mutations.every((m) => m.candidate === undefined)
      )
    ).toBe(true);
  });

  it('turns a later manual edit of a projected event into a linked review candidate', async () => {
    const repository = new MemoryRepository();
    const appointmentId = 'appointment_001';
    const eventId = calendarEventIdForAppointment(appointmentId);
    repository.clinicAppointments.set(appointmentId, {
      appointmentId,
      status: 'confirmed',
      startsAt: '2030-01-02T04:00:00.000Z',
      bookingKind: 'initial'
    });
    const payload = buildClinicCalendarEventBody({
      eventId,
      appointmentId,
      appointmentStatus: 'confirmed',
      bookingKind: 'initial',
      startsAt: '2030-01-02T04:00:00.000Z',
      endsAt: '2030-01-02T05:00:00.000Z',
      colorId: '10',
      clinicName: '一森渼診所',
      clinicAddress: 'synthetic-location',
      correlationId: 'corr_calendar_001'
    });
    const baseline = {
      id: eventId,
      etag: 'etag-echo',
      status: 'confirmed' as const,
      summary: payload.summary,
      start: payload.start,
      end: payload.end,
      extendedProperties: payload.extendedProperties
    };
    await new CalendarSyncEngine(
      new FakeReader([{ events: [baseline], nextSyncToken: 'sync-echo' }]),
      repository
    ).run(NOW);

    const changed = {
      ...baseline,
      etag: 'etag-manual-edit',
      start: { dateTime: '2030-01-03T04:00:00.000Z' },
      end: { dateTime: '2030-01-03T05:00:00.000Z' }
    };
    const summary = await new CalendarSyncEngine(
      new FakeReader([{ events: [changed], nextSyncToken: 'sync-edit' }]),
      repository
    ).run(NOW);
    expect(summary.candidates).toBe(1);
    expect(repository.commits[1]?.mutations[0]?.candidate).toMatchObject({
      kind: 'update_appointment',
      localRecordId: appointmentId,
      changedFields: expect.arrayContaining(['startsAt'])
    });
  });

  describe('a clinic change whose Calendar projection is still pending', () => {
    const appointmentId = 'appointment_001';
    const eventId = calendarEventIdForAppointment(appointmentId);
    const OLD = '2030-01-02T04:00:00.000Z';
    const NEW = '2030-01-02T04:30:00.000Z';
    const THIRD = '2030-01-03T04:00:00.000Z';
    const at = (startsAt: string, etag: string) => {
      const payload = buildClinicCalendarEventBody({
        eventId,
        appointmentId,
        appointmentStatus: 'confirmed',
        bookingKind: 'initial',
        startsAt,
        endsAt: new Date(Date.parse(startsAt) + 3_600_000).toISOString(),
        colorId: '10',
        clinicName: '一森渼診所',
        clinicAddress: 'synthetic-location',
        correlationId: 'corr_calendar_001'
      });
      return {
        id: eventId,
        etag,
        status: 'confirmed' as const,
        summary: payload.summary,
        start: payload.start,
        end: payload.end,
        extendedProperties: payload.extendedProperties
      };
    };
    async function sync(
      repository: MemoryRepository,
      event: ExternalCalendarEvent
    ) {
      return new CalendarSyncEngine(
        new FakeReader([{ events: [event], nextSyncToken: 'sync-next' }]),
        repository
      ).run(NOW);
    }
    /** Mirrors the event at OLD, then the clinic moves the booking to NEW. */
    async function rescheduledAndPending(status = 'confirmed', to = NEW) {
      const repository = new MemoryRepository();
      repository.clinicAppointments.set(appointmentId, {
        appointmentId,
        status: 'confirmed',
        startsAt: OLD,
        bookingKind: 'initial'
      });
      await sync(repository, at(OLD, 'etag-1'));
      repository.clinicAppointments.set(appointmentId, {
        appointmentId,
        status,
        startsAt: to,
        bookingKind: 'initial'
      });
      repository.pendingProjections.add(appointmentId);
      return repository;
    }

    it('opens no candidate while the old time is the last projected one', async () => {
      const repository = await rescheduledAndPending();
      const summary = await sync(repository, at(OLD, 'etag-2'));
      expect(summary.candidates).toBe(0);
      expect(repository.commits[1]?.mutations[0]?.candidate).toBeUndefined();
      expect(repository.commits[1]?.mutations[0]?.mirror.etag).toBe('etag-2');
    });

    it.each([
      ['cancelled at its time', OLD],
      ['moved and then cancelled', NEW]
    ])(
      'opens no candidate for a clinic cancellation not yet delivered (%s)',
      async (_label, to) => {
        const repository = await rescheduledAndPending('cancelled', to);
        const summary = await sync(repository, at(OLD, 'etag-2'));
        expect(summary.candidates).toBe(0);
        expect(repository.commits[1]?.mutations[0]?.candidate).toBeUndefined();
      }
    );

    it('still opens a candidate when Google moved the event to a third time', async () => {
      const repository = await rescheduledAndPending();
      // A Google edit moves the times but keeps the markers we wrote at OLD.
      const moved = {
        ...at(OLD, 'etag-2'),
        start: at(THIRD, '').start,
        end: at(THIRD, '').end
      };
      const summary = await sync(repository, moved);
      expect(summary.candidates).toBe(1);
      expect(repository.commits[1]?.mutations[0]?.candidate).toMatchObject({
        kind: 'update_appointment',
        localRecordId: appointmentId
      });
    });

    it('still opens a candidate once the job is delivered and Google moves it back', async () => {
      const repository = await rescheduledAndPending();
      repository.pendingProjections.delete(appointmentId);
      const summary = await sync(repository, at(OLD, 'etag-2'));
      expect(summary.candidates).toBe(1);
    });

    it('opens a candidate for an unmarked event even while a job is pending', async () => {
      const repository = new MemoryRepository();
      repository.clinicAppointments.set(appointmentId, {
        appointmentId,
        status: 'confirmed',
        startsAt: NEW,
        bookingKind: 'initial'
      });
      repository.pendingProjections.add(appointmentId);
      const { extendedProperties: _markers, ...unmarked } = at(OLD, 'etag-1');
      const summary = await sync(repository, unmarked);
      expect(summary.candidates).toBe(1);
    });
  });

  describe('the appointment status a linked candidate records', () => {
    const appointmentId = 'appointment_001';
    const eventId = calendarEventIdForAppointment(appointmentId);

    /** Mirrors the projected event, then returns the engine inputs for a change. */
    async function projectedEvent(status: string) {
      const repository = new MemoryRepository();
      repository.clinicAppointments.set(appointmentId, {
        appointmentId,
        status,
        startsAt: '2030-01-02T04:00:00.000Z',
        bookingKind: 'initial'
      });
      const payload = buildClinicCalendarEventBody({
        eventId,
        appointmentId,
        appointmentStatus: 'confirmed',
        bookingKind: 'initial',
        startsAt: '2030-01-02T04:00:00.000Z',
        endsAt: '2030-01-02T05:00:00.000Z',
        colorId: '10',
        clinicName: '一森渼診所',
        clinicAddress: 'synthetic-location',
        correlationId: 'corr_calendar_001'
      });
      const baseline = {
        id: eventId,
        etag: 'etag-echo',
        status: 'confirmed' as const,
        summary: payload.summary,
        start: payload.start,
        end: payload.end,
        extendedProperties: payload.extendedProperties
      };
      await new CalendarSyncEngine(
        new FakeReader([{ events: [baseline], nextSyncToken: 'sync-echo' }]),
        repository
      ).run(NOW);
      return { repository, baseline };
    }

    it('keeps the status the appointment had when a manual move was detected', async () => {
      const { repository, baseline } = await projectedEvent('confirmed');

      await new CalendarSyncEngine(
        new FakeReader([
          {
            events: [
              {
                ...baseline,
                etag: 'etag-manual-edit',
                start: { dateTime: '2030-01-03T04:00:00.000Z' },
                end: { dateTime: '2030-01-03T05:00:00.000Z' }
              }
            ],
            nextSyncToken: 'sync-edit'
          }
        ]),
        repository
      ).run(NOW);

      expect(repository.commits[1]?.mutations[0]?.candidate).toMatchObject({
        kind: 'update_appointment',
        localRecordId: appointmentId,
        appointmentStatusAtDetection: 'confirmed'
      });
    });

    // An all-day event has `start.date` and no `start.dateTime`:
    // https://developers.google.com/workspace/calendar/api/v3/reference/events
    it('opens a candidate without a time when staff turn the event into an all-day one', async () => {
      const { repository, baseline } = await projectedEvent('confirmed');

      const summary = await new CalendarSyncEngine(
        new FakeReader([
          {
            events: [
              {
                ...baseline,
                etag: 'etag-all-day',
                start: { date: '2030-01-02' },
                end: { date: '2030-01-03' }
              }
            ],
            nextSyncToken: 'sync-all-day'
          }
        ]),
        repository
      ).run(NOW);

      expect(summary.candidates).toBe(1);
      const mutation = repository.commits[1]?.mutations[0];
      expect(mutation?.candidate).toMatchObject({
        kind: 'update_appointment',
        localRecordId: appointmentId,
        changedFields: ['startsAt', 'endsAt'],
        allDay: { startDate: '2030-01-02' }
      });
      expect(mutation?.proposedRange).toBeUndefined();
    });

    it('keeps the status the appointment had when a manual Calendar delete was detected', async () => {
      const { repository, baseline } = await projectedEvent('arrived');

      await new CalendarSyncEngine(
        new FakeReader([
          {
            events: [
              { ...baseline, etag: 'etag-manual-delete', status: 'cancelled' }
            ],
            nextSyncToken: 'sync-delete'
          }
        ]),
        repository
      ).run(NOW);

      expect(repository.commits[1]?.mutations[0]?.candidate).toMatchObject({
        kind: 'cancel_appointment',
        localRecordId: appointmentId,
        appointmentStatusAtDetection: 'arrived'
      });
    });

    it('records nothing for an event that matches no clinic appointment', async () => {
      const repository = new MemoryRepository();
      await new CalendarSyncEngine(
        new FakeReader([
          {
            events: [
              {
                id: 'manual_event_001',
                etag: 'etag-manual',
                status: 'confirmed',
                summary: '會議',
                start: { dateTime: '2026-09-02T14:00:00+08:00' },
                end: { dateTime: '2026-09-02T14:30:00+08:00' }
              }
            ],
            nextSyncToken: 'sync-manual'
          }
        ]),
        repository
      ).run(NOW);

      const candidate = repository.commits[0]?.mutations[0]?.candidate;
      expect(candidate).toBeDefined();
      expect(candidate).not.toHaveProperty('appointmentStatusAtDetection');
    });
  });

  describe('the appointment start a linked candidate records', () => {
    const appointmentId = 'appointment_001';
    const eventId = calendarEventIdForAppointment(appointmentId);
    const APP_STARTS_AT = '2030-01-02T04:00:00.000Z';

    function repositoryWithAppointment(status = 'confirmed') {
      const repository = new MemoryRepository();
      repository.clinicAppointments.set(appointmentId, {
        appointmentId,
        status,
        startsAt: APP_STARTS_AT,
        bookingKind: 'initial'
      });
      return repository;
    }

    function projectedBody(startsAt: string, endsAt: string) {
      return buildClinicCalendarEventBody({
        eventId,
        appointmentId,
        appointmentStatus: 'confirmed',
        bookingKind: 'initial',
        startsAt,
        endsAt,
        colorId: '10',
        clinicName: '一森渼診所',
        clinicAddress: 'synthetic-location',
        correlationId: 'corr_calendar_001'
      });
    }

    it('records the start the appointment had for an event seen for the first time, which has no earlier entry to compare with', async () => {
      const repository = repositoryWithAppointment();
      // The event was never mirrored before and already shows another time.
      const moved = projectedBody(
        '2030-01-03T04:00:00.000Z',
        '2030-01-03T05:00:00.000Z'
      );

      await new CalendarSyncEngine(
        new FakeReader([
          {
            events: [
              {
                id: eventId,
                etag: 'etag-first-seen',
                status: 'confirmed',
                summary: moved.summary,
                start: moved.start,
                end: moved.end,
                extendedProperties: moved.extendedProperties
              }
            ],
            nextSyncToken: 'sync-first-seen'
          }
        ]),
        repository
      ).run(NOW);

      const candidate = repository.commits[0]?.mutations[0]?.candidate;
      expect(candidate).toMatchObject({
        kind: 'update_appointment',
        localRecordId: appointmentId,
        appointmentStatusAtDetection: 'confirmed',
        appointmentStartsAtAtDetection: APP_STARTS_AT
      });
      expect(candidate).not.toHaveProperty('previousParsed');
    });

    /** Mirrors the projected event, then returns the engine inputs for a change. */
    async function mirroredEvent(status = 'confirmed') {
      const repository = repositoryWithAppointment(status);
      const body = projectedBody(APP_STARTS_AT, '2030-01-02T05:00:00.000Z');
      const baseline = {
        id: eventId,
        etag: 'etag-echo',
        status: 'confirmed' as const,
        summary: body.summary,
        start: body.start,
        end: body.end,
        extendedProperties: body.extendedProperties
      };
      await new CalendarSyncEngine(
        new FakeReader([{ events: [baseline], nextSyncToken: 'sync-echo' }]),
        repository
      ).run(NOW);
      return { repository, baseline };
    }

    it('records the start the appointment had when a manual move was detected on a mirrored event', async () => {
      const { repository, baseline } = await mirroredEvent();

      await new CalendarSyncEngine(
        new FakeReader([
          {
            events: [
              {
                ...baseline,
                etag: 'etag-manual-edit',
                start: { dateTime: '2030-01-03T04:00:00.000Z' },
                end: { dateTime: '2030-01-03T05:00:00.000Z' }
              }
            ],
            nextSyncToken: 'sync-edit'
          }
        ]),
        repository
      ).run(NOW);

      expect(repository.commits[1]?.mutations[0]?.candidate).toMatchObject({
        kind: 'update_appointment',
        appointmentStartsAtAtDetection: APP_STARTS_AT
      });
    });

    // The appointment is no longer in the status its projection shows, so the
    // cancelled event is not taken for the echo of the app's own projection.
    it('records the start the appointment had when a manual Calendar delete was detected', async () => {
      const { repository, baseline } = await mirroredEvent('arrived');

      await new CalendarSyncEngine(
        new FakeReader([
          {
            events: [
              { ...baseline, etag: 'etag-manual-delete', status: 'cancelled' }
            ],
            nextSyncToken: 'sync-delete'
          }
        ]),
        repository
      ).run(NOW);

      expect(repository.commits[1]?.mutations[0]?.candidate).toMatchObject({
        kind: 'cancel_appointment',
        appointmentStartsAtAtDetection: APP_STARTS_AT
      });
    });

    it('records nothing for an event that matches no clinic appointment', async () => {
      const repository = new MemoryRepository();
      await new CalendarSyncEngine(
        new FakeReader([
          {
            events: [
              {
                id: 'manual_event_001',
                etag: 'etag-manual',
                status: 'confirmed',
                summary: '會議',
                start: { dateTime: '2026-09-02T14:00:00+08:00' },
                end: { dateTime: '2026-09-02T14:30:00+08:00' }
              }
            ],
            nextSyncToken: 'sync-manual'
          }
        ]),
        repository
      ).run(NOW);

      expect(repository.commits[0]?.mutations[0]?.candidate).not.toHaveProperty(
        'appointmentStartsAtAtDetection'
      );
    });
  });

  it('carries the moved event range on a reschedule candidate and nothing on a delete', async () => {
    const repository = new MemoryRepository();
    const appointmentId = 'appointment_001';
    const eventId = calendarEventIdForAppointment(appointmentId);
    repository.clinicAppointments.set(appointmentId, {
      appointmentId,
      status: 'confirmed',
      startsAt: '2030-01-02T04:00:00.000Z',
      bookingKind: 'initial'
    });
    const payload = buildClinicCalendarEventBody({
      eventId,
      appointmentId,
      appointmentStatus: 'confirmed',
      bookingKind: 'initial',
      startsAt: '2030-01-02T04:00:00.000Z',
      endsAt: '2030-01-02T05:00:00.000Z',
      colorId: '10',
      clinicName: '一森渼診所',
      clinicAddress: 'synthetic-location',
      correlationId: 'corr_calendar_001'
    });
    const baseline = {
      id: eventId,
      etag: 'etag-echo',
      status: 'confirmed' as const,
      summary: payload.summary,
      start: payload.start,
      end: payload.end,
      extendedProperties: payload.extendedProperties
    };
    await new CalendarSyncEngine(
      new FakeReader([{ events: [baseline], nextSyncToken: 'sync-echo' }]),
      repository
    ).run(NOW);

    await new CalendarSyncEngine(
      new FakeReader([
        {
          events: [
            {
              ...baseline,
              etag: 'etag-moved',
              start: { dateTime: '2030-01-03T12:30:00+08:00' },
              end: { dateTime: '2030-01-03T13:30:00+08:00' }
            }
          ],
          nextSyncToken: 'sync-moved'
        }
      ]),
      repository
    ).run(NOW);
    const moved = repository.commits[1]?.mutations[0];
    expect(moved?.candidate?.kind).toBe('update_appointment');
    expect(moved?.proposedRange).toEqual({
      startsAt: '2030-01-03T04:30:00.000Z',
      endsAt: '2030-01-03T05:30:00.000Z'
    });
    expect(moved?.unmatchedRange).toBeUndefined();

    await new CalendarSyncEngine(
      new FakeReader([
        {
          events: [
            { id: eventId, etag: 'etag-deleted', status: 'cancelled' as const }
          ],
          nextSyncToken: 'sync-deleted'
        }
      ]),
      repository
    ).run(NOW);
    const deleted = repository.commits[2]?.mutations[0];
    expect(deleted?.candidate?.kind).toBe('cancel_appointment');
    expect(deleted?.proposedRange).toBeUndefined();
    expect(moved?.candidate).not.toHaveProperty('allDay');
    expect(deleted?.candidate).not.toHaveProperty('allDay');
  });

  describe('classifying a deleted clinic event against the live appointment', () => {
    const appointmentId = 'appointment_001';
    const eventId = calendarEventIdForAppointment(appointmentId);
    const STARTS_AT = '2030-01-02T04:00:00.000Z';

    /** Mirrors the confirmed projection, then sets the live status. */
    async function projected(liveStatus: string) {
      const repository = new MemoryRepository();
      repository.clinicAppointments.set(appointmentId, {
        appointmentId,
        status: 'confirmed',
        startsAt: STARTS_AT,
        bookingKind: 'initial'
      });
      const payload = buildClinicCalendarEventBody({
        eventId,
        appointmentId,
        appointmentStatus: 'confirmed',
        bookingKind: 'initial',
        startsAt: STARTS_AT,
        endsAt: '2030-01-02T05:00:00.000Z',
        colorId: '10',
        clinicName: '一森渼診所',
        clinicAddress: 'synthetic-location',
        correlationId: 'corr_calendar_001',
        title: '醫美初診/合成患者甲0900000001 0520'
      });
      const baseline = {
        id: eventId,
        etag: 'etag-echo',
        status: 'confirmed' as const,
        summary: payload.summary,
        start: payload.start,
        end: payload.end,
        extendedProperties: payload.extendedProperties
      };
      await new CalendarSyncEngine(
        new FakeReader([{ events: [baseline], nextSyncToken: 'sync-echo' }]),
        repository
      ).run(NOW);
      repository.clinicAppointments.set(appointmentId, {
        appointmentId,
        status: liveStatus,
        startsAt: STARTS_AT,
        bookingKind: 'initial'
      });
      return { repository, baseline };
    }

    async function sync(
      repository: MemoryRepository,
      event: ExternalCalendarEvent
    ) {
      return new CalendarSyncEngine(
        new FakeReader([{ events: [event], nextSyncToken: 'sync-next' }]),
        repository
      ).run(NOW);
    }

    // worker-calendar-sync-1-1 / F-1201-04
    it('opens a cancel candidate when a still-confirmed booking loses its event with the projected body intact', async () => {
      const { repository, baseline } = await projected('confirmed');
      const summary = await sync(repository, {
        ...baseline,
        etag: 'etag-manual-delete',
        status: 'cancelled'
      });
      expect(summary.candidates).toBe(1);
      expect(repository.commits[1]?.mutations[0]?.candidate).toMatchObject({
        kind: 'cancel_appointment',
        localRecordId: appointmentId,
        appointmentStatusAtDetection: 'confirmed'
      });
    });

    it('opens a cancel candidate when the deleted event arrives with only its id', async () => {
      const { repository } = await projected('confirmed');
      await sync(repository, {
        id: eventId,
        etag: 'etag-bare-delete',
        status: 'cancelled'
      });
      expect(repository.commits[1]?.mutations[0]?.candidate?.kind).toBe(
        'cancel_appointment'
      );
    });

    // worker-calendar-sync-1-2 / domain-calendar-auth-1 / F-1201-05: the
    // outbox deletes the event after the clinic cancels or marks a no-show.
    it.each(['cancelled', 'no_show'] as const)(
      'opens no candidate when the clinic itself deleted the event of a %s booking',
      async (status) => {
        for (const bare of [false, true]) {
          const { repository, baseline } = await projected(status);
          const summary = await sync(
            repository,
            bare
              ? { id: eventId, etag: 'etag-outbox-delete', status: 'cancelled' }
              : { ...baseline, etag: 'etag-outbox-delete', status: 'cancelled' }
          );
          expect(summary.candidates).toBe(0);
          expect(
            repository.commits[1]?.mutations[0]?.candidate
          ).toBeUndefined();
          expect(repository.mirrors.get(eventId)?.externalStatus).toBe(
            'cancelled'
          );
        }
      }
    );

    // F-W12-03 / PHASE1-AUDIT-GOVERNANCE-2026-12-07: a completed visit whose
    // event disappears is recorded on the mirror, never offered as a cancel.
    it('records the delete of a completed visit on the mirror without a cancel candidate', async () => {
      for (const bare of [false, true]) {
        const { repository, baseline } = await projected('completed');
        const summary = await sync(
          repository,
          bare
            ? { id: eventId, etag: 'etag-completed-gone', status: 'cancelled' }
            : { ...baseline, etag: 'etag-completed-gone', status: 'cancelled' }
        );
        expect(summary.candidates).toBe(0);
        expect(summary.skipped).toBe(1);
        expect(repository.commits[1]?.mutations[0]?.candidate).toBeUndefined();
        expect(repository.mirrors.get(eventId)).toMatchObject({
          externalStatus: 'cancelled',
          etag: 'etag-completed-gone'
        });
      }
    });

    it('opens no candidate when the deleted event belongs to an appointment that no longer exists', async () => {
      const { repository } = await projected('confirmed');
      repository.clinicAppointments.delete(appointmentId);
      const summary = await sync(repository, {
        id: eventId,
        etag: 'etag-removed',
        status: 'cancelled'
      });
      expect(summary.candidates).toBe(0);
    });

    // F-1201-03: the clinic title is not a CAL-PILOT title; identity comes
    // from the event id, so its parse errors must not reach staff.
    it('does not label clinic candidates with CAL-PILOT title errors', async () => {
      const { repository, baseline } = await projected('confirmed');
      await sync(repository, {
        ...baseline,
        etag: 'etag-moved',
        start: { dateTime: '2030-01-03T12:30:00+08:00' },
        end: { dateTime: '2030-01-03T13:30:00+08:00' }
      });
      await sync(repository, {
        id: eventId,
        etag: 'etag-deleted',
        status: 'cancelled'
      });
      const moved = repository.commits[1]?.mutations[0]?.candidate;
      const deleted = repository.commits[2]?.mutations[0]?.candidate;
      expect(moved?.kind).toBe('update_appointment');
      expect(moved?.validationErrors).toEqual([]);
      expect(deleted?.kind).toBe('cancel_appointment');
      expect(deleted?.validationErrors).toEqual([]);
    });

    // api-calendar-2: the commit closes the replaced revision's candidate.
    it('names the candidate of the replaced mirror revision for the commit to supersede', async () => {
      const { repository, baseline } = await projected('confirmed');
      await sync(repository, {
        ...baseline,
        etag: 'etag-moved',
        start: { dateTime: '2030-01-03T12:30:00+08:00' },
        end: { dateTime: '2030-01-03T13:30:00+08:00' }
      });
      await sync(repository, { ...baseline, etag: 'etag-moved-back' });
      expect(
        repository.commits[0]?.mutations[0]?.supersedesCandidateId
      ).toBeUndefined();
      const moved = repository.commits[1]?.mutations[0];
      const reverted = repository.commits[2]?.mutations[0];
      expect(moved?.candidate?.candidateId).toBeDefined();
      // The move back is an echo with no candidate of its own, yet it still
      // replaces the revision the pending move candidate was fenced to.
      expect(reverted?.candidate).toBeUndefined();
      expect(reverted?.supersedesCandidateId).toBe(
        moved?.candidate?.candidateId
      );
    });

    it('does not label a manual clinic-format event with CAL-PILOT title errors', async () => {
      const repository = new MemoryRepository();
      await sync(repository, {
        id: 'manual-clinic-format',
        etag: 'etag-manual',
        status: 'confirmed',
        summary: '醫美初診/合成患者甲0900000001 0520',
        start: { dateTime: '2026-09-02T14:00:00+08:00' },
        end: { dateTime: '2026-09-02T14:30:00+08:00' }
      });
      const candidate = repository.commits[0]?.mutations[0]?.candidate;
      expect(candidate?.kind).toBe('unmatched');
      expect(candidate?.validationErrors).toEqual([]);
    });
  });

  // domain-calendar-auth-2
  describe('a worker-written follow-up reminder', () => {
    const sourceId = 'appointment_visit_001';
    const reminderId = calendarEventIdForFollowUp(sourceId);
    const reminder = buildClinicCalendarEventBody({
      eventId: reminderId,
      appointmentId: sourceId,
      appointmentStatus: 'follow_up_required',
      bookingKind: 'follow_up',
      startsAt: '2030-02-02T04:00:00.000Z',
      endsAt: '2030-02-02T05:00:00.000Z',
      colorId: '10',
      clinicName: '一森渼診所',
      clinicAddress: 'synthetic-location',
      correlationId: 'corr_followup_001'
    });

    it('opens no candidate when the reminder is written and later deleted', async () => {
      const repository = new MemoryRepository();
      repository.clinicAppointments.set(sourceId, {
        appointmentId: sourceId,
        status: 'completed',
        startsAt: '2030-01-02T04:00:00.000Z',
        bookingKind: 'initial'
      });
      const written = await new CalendarSyncEngine(
        new FakeReader([
          {
            events: [
              {
                id: reminderId,
                etag: 'etag-reminder',
                status: 'confirmed',
                summary: reminder.summary,
                start: reminder.start,
                end: reminder.end,
                extendedProperties: reminder.extendedProperties
              }
            ],
            nextSyncToken: 'sync-reminder'
          }
        ]),
        repository
      ).run(NOW);
      const deleted = await new CalendarSyncEngine(
        new FakeReader([
          {
            events: [
              {
                id: reminderId,
                etag: 'etag-reminder-gone',
                status: 'cancelled'
              }
            ],
            nextSyncToken: 'sync-reminder-gone'
          }
        ]),
        repository
      ).run(NOW);
      expect(written.candidates).toBe(0);
      expect(deleted.candidates).toBe(0);
      expect(
        repository.commits.flatMap((commit) =>
          commit.mutations.map((mutation) => mutation.candidate)
        )
      ).toEqual([undefined, undefined]);
    });
  });

  it('marks an unknown manually created Calendar event unmatched', async () => {
    const repository = new MemoryRepository();
    const reader = new FakeReader([
      {
        events: [
          {
            id: 'manual-event',
            etag: 'etag-manual',
            status: 'confirmed',
            summary: 'Lunch with a friend',
            start: { dateTime: '2026-09-02T14:00:00+08:00' },
            end: { dateTime: '2026-09-02T15:00:00+08:00' }
          }
        ],
        nextSyncToken: 'sync-unmatched'
      }
    ]);
    const summary = await new CalendarSyncEngine(reader, repository).run(NOW);
    expect(summary.candidates).toBe(1);
    expect(repository.commits[0]?.mutations[0]?.candidate?.kind).toBe(
      'unmatched'
    );
    expect(repository.clinicAppointments.size).toBe(0);
  });

  it('passes only a transient parsed contact and event range for unmatched entries', async () => {
    const repository = new MemoryRepository();
    const reader = new FakeReader([
      {
        events: [
          {
            id: 'manual-contact-event',
            etag: 'etag-manual-contact',
            status: 'confirmed',
            summary: '合成患者甲0900000001 0520',
            start: { dateTime: '2026-09-02T14:00:00+08:00' },
            end: { dateTime: '2026-09-02T14:30:00+08:00' }
          }
        ],
        nextSyncToken: 'sync-manual-contact'
      }
    ]);

    await new CalendarSyncEngine(reader, repository).run(NOW);

    const mutation = repository.commits[0]?.mutations[0];
    expect(mutation?.suggestionContact).toEqual({
      phoneDigits: '0900000001',
      birthMonthDay: '--05-20'
    });
    expect(mutation?.unmatchedRange).toEqual({
      startsAt: '2026-09-02T06:00:00.000Z',
      endsAt: '2026-09-02T06:30:00.000Z'
    });
    expect(mutation?.candidate).not.toHaveProperty('suggestionContact');
    expect(mutation?.candidate).not.toHaveProperty('phoneDigits');
    expect(mutation?.candidate).not.toHaveProperty('birthMonthDay');
  });

  it('deduplicates the same change notification to one candidate', async () => {
    const repository = new MemoryRepository();
    const page = {
      events: [appointment('event-1', 'etag-dup')],
      nextSyncToken: 'sync-dup'
    };
    await new CalendarSyncEngine(new FakeReader([page]), repository).run(NOW);
    const second = await new CalendarSyncEngine(
      new FakeReader([
        {
          events: [appointment('event-1', 'etag-dup')],
          nextSyncToken: 'sync-dup-2'
        }
      ]),
      repository
    ).run('2026-08-28T08:05:00.000Z');
    const created = repository.commits.flatMap((commit) =>
      commit.mutations.filter((mutation) => mutation.candidate !== undefined)
    );
    expect(created).toHaveLength(1);
    expect(second.candidates).toBe(0);
  });

  it('keeps the previous sync token when the committing page fails', async () => {
    const repository = new MemoryRepository();
    repository.state = {
      sourceId: 'source_a',
      syncToken: 'old-token',
      lastFullSyncAt: '2026-08-28T07:30:00.000Z'
    };
    const original = repository.commitSync.bind(repository);
    repository.commitSync = (commit) => {
      if (commit.nextSyncToken !== undefined)
        return Promise.reject(new Error('crash before token persist'));
      return original(commit);
    };
    await expect(
      new CalendarSyncEngine(
        new FakeReader([
          {
            events: [appointment('event-1', 'etag-1')],
            nextSyncToken: 'new-token'
          }
        ]),
        repository
      ).run('2026-08-28T08:05:00.000Z')
    ).rejects.toThrow('crash before token persist');
    expect(repository.state.syncToken).toBe('old-token');
  });

  it('rebuilds after 410 without writing authoritative appointments', async () => {
    const repository = new MemoryRepository();
    const live = {
      appointmentId: 'appointment_001',
      status: 'confirmed',
      startsAt: '2030-01-02T04:00:00.000Z',
      bookingKind: 'initial' as const
    };
    repository.clinicAppointments.set('appointment_001', live);
    repository.state = {
      sourceId: 'source_a',
      syncToken: 'expired-token',
      lastFullSyncAt: '2026-08-28T07:00:00.000Z'
    };
    const reader = new FakeReader([
      new CalendarSyncTokenExpiredError('gone'),
      { events: [appointment('event-1', 'etag-1')], nextSyncToken: 'fresh' }
    ]);
    await new CalendarSyncEngine(reader, repository).run(NOW);
    expect(repository.cleared).toBe(1);
    expect(repository.state.syncToken).toBe('fresh');
    expect(repository.clinicAppointments.get('appointment_001')).toEqual(live);
  });
});

describe('bounded inbound commit and terminal checkpoint protocol', () => {
  const page = () => ({
    events: Array.from({ length: 47 }, (_, index) =>
      appointment(`bounded_event_${index}`, `bounded_etag_${index}`)
    ),
    nextSyncToken: 'bounded-complete'
  });
  it('commits at most20 mutations and advances the checkpoint only on the last chunk', async () => {
    const repository = new MemoryRepository();
    const result = await new CalendarSyncEngine(
      new FakeReader([page()]),
      repository
    ).run(NOW);
    expect(result.candidates).toBe(47);
    expect(repository.commits.map((commit) => commit.mutations.length)).toEqual(
      [20, 20, 7]
    );
    for (const commit of repository.commits.slice(0, -1)) {
      expect(commit.nextSyncToken).toBeUndefined();
      expect(commit.completedAt).toBeUndefined();
    }
    expect(repository.commits.at(-1)?.nextSyncToken).toBe('bounded-complete');
  });
  it.each([20, 40])(
    'checkpoints exactly full chunks without an extra empty commit: %i',
    async (size) => {
      const repository = new MemoryRepository();
      const events = Array.from({ length: size }, (_, index) =>
        appointment(`exact_event_${index}`, `exact_etag_${index}`)
      );
      await new CalendarSyncEngine(
        new FakeReader([{ events, nextSyncToken: 'exact-complete' }]),
        repository
      ).run(NOW);
      expect(repository.commits).toHaveLength(size / 20);
      for (const commit of repository.commits) {
        expect(commit.mutations).toHaveLength(20);
      }
      for (const commit of repository.commits.slice(0, -1))
        expect(commit.nextSyncToken).toBeUndefined();
      expect(repository.commits.at(-1)?.nextSyncToken).toBe('exact-complete');
    }
  );
  it('resumes a failed middle chunk from the unchanged sync token without replaying the durable prefix', async () => {
    class Interrupted extends MemoryRepository {
      attempts = 0;
      fail = true;
      override async commitSync(commit: CalendarSyncCommit): Promise<void> {
        if (++this.attempts === 2 && this.fail)
          throw new Error('synthetic middle stop');
        await super.commitSync(commit);
      }
    }
    const repository = new Interrupted();
    await expect(
      new CalendarSyncEngine(new FakeReader([page()]), repository).run(NOW)
    ).rejects.toThrow('synthetic middle stop');
    expect(repository.mirrors.size).toBe(20);
    expect(repository.state.syncToken).toBeUndefined();
    repository.fail = false;
    await new CalendarSyncEngine(new FakeReader([page()]), repository).run(NOW);
    expect(repository.mirrors.size).toBe(47);
    const candidates = repository.commits.flatMap((commit) =>
      commit.mutations.flatMap((mutation) =>
        mutation.candidate === undefined ? [] : [mutation.candidate.candidateId]
      )
    );
    expect(candidates).toHaveLength(47);
    expect(new Set(candidates).size).toBe(47);
    expect(repository.state.syncToken).toBe('bounded-complete');
  });
  it('fences a changed source generation between bounded chunks without advancing the checkpoint', async () => {
    class GenerationChanges extends MemoryRepository {
      override async commitSync(commit: CalendarSyncCommit): Promise<void> {
        await super.commitSync(commit);
        if (this.commits.length === 1) {
          this.configuration = {
            ...this.configuration,
            sourceVersion: this.configuration.sourceVersion + 1
          };
        }
      }
    }

    const repository = new GenerationChanges();
    const originalState = repository.state;
    await expect(
      new CalendarSyncEngine(new FakeReader([page()]), repository).run(NOW)
    ).rejects.toThrow('stale source generation');
    expect(repository.commits).toHaveLength(1);
    expect(repository.commits[0]?.mutations).toHaveLength(20);
    expect(repository.mirrors.size).toBe(20);
    expect(repository.commits[0]?.nextSyncToken).toBeUndefined();
    expect(repository.commits[0]?.completedAt).toBeUndefined();
    expect(repository.state).toEqual(originalState);
  });
  it.each([undefined, '', ' '])(
    'does not persist a healthy terminal checkpoint without a valid sync token: %s',
    async (token) => {
      const repository = new MemoryRepository();
      const response = {
        events: [appointment('bounded_single', 'etag_single')],
        ...(token === undefined ? {} : { nextSyncToken: token })
      };
      await expect(
        new CalendarSyncEngine(new FakeReader([response]), repository).run(NOW)
      ).rejects.toThrow('nextSyncToken');
      expect(repository.commits).toHaveLength(0);
      expect(repository.mirrors.size).toBe(0);
    }
  );
  it('rejects mutually inconsistent page/sync tokens before persisting the premature token', async () => {
    const repository = new MemoryRepository();
    await expect(
      new CalendarSyncEngine(
        new FakeReader([
          { events: [], nextPageToken: 'next', nextSyncToken: 'premature' },
          { events: [], nextSyncToken: 'done' }
        ]),
        repository
      ).run(NOW)
    ).rejects.toThrow('token');
    expect(repository.commits).toHaveLength(0);
  });
  it('rejects a repeated page token before committing that repeated page', async () => {
    const repository = new MemoryRepository();
    const reader = new FakeReader([
      { events: [], nextPageToken: 'same' },
      { events: [], nextPageToken: 'same' }
    ]);
    await expect(
      new CalendarSyncEngine(reader, repository).run(NOW)
    ).rejects.toThrow('token');
    expect(reader.requests).toHaveLength(2);
    expect(repository.commits).toHaveLength(1);
  });
  it('keeps malformed pilot entries visible as invalid candidates rather than claiming dead-letter delivery', async () => {
    const repository = new MemoryRepository();
    const summary = await new CalendarSyncEngine(
      new FakeReader([
        {
          events: [
            {
              ...appointment('invalid_title', 'invalid_etag'),
              summary: '[預約] 無效格式'
            },
            appointment('', 'empty-id')
          ],
          nextSyncToken: 'counted'
        }
      ]),
      repository
    ).run(NOW);
    expect(summary).toMatchObject({
      seen: 2,
      candidates: 1,
      skipped: 1,
      parseFailures: 1,
      malformed: 1
    });
    expect(repository.commits[0]?.mutations[0]?.candidate).toMatchObject({
      kind: 'invalid_format',
      validationErrors: ['title_format_invalid']
    });
  });
  it('carries the version of the projection document the match read', async () => {
    const repository = new MemoryRepository();
    repository.managedLinks.add('appointment_link');
    repository.projectionVersions.set('appointment_link', {
      seconds: 7,
      nanoseconds: 9
    });
    await new CalendarSyncEngine(
      new FakeReader([
        {
          events: [
            {
              ...appointment('plain_event_id', 'etag_link'),
              extendedProperties: {
                private: { beauessenceLinkId: 'appointment_link' }
              }
            }
          ],
          nextSyncToken: 'guarded'
        }
      ]),
      repository
    ).run(NOW);
    expect(repository.commits[0]?.mutations[0]?.managedProjectionGuard).toEqual(
      {
        linkId: 'appointment_link',
        readVersion: { seconds: 7, nanoseconds: 9 }
      }
    );
  });
});

describe('an event this code cannot read, or a link it must not trust', () => {
  const manual = (id: string, over: Partial<ExternalCalendarEvent> = {}) => ({
    id,
    etag: `etag-${id}`,
    status: 'confirmed' as const,
    summary: 'Lunch with a friend',
    start: { dateTime: '2026-09-02T14:00:00+08:00' },
    end: { dateTime: '2026-09-02T15:00:00+08:00' },
    ...over
  });
  const run = (repository: MemoryRepository, events: ExternalCalendarEvent[]) =>
    new CalendarSyncEngine(
      new FakeReader([{ events, nextSyncToken: 'sync-next' }]),
      repository
    ).run(NOW);

  it('opens no new unmatched candidate for a deleted event that matches no appointment', async () => {
    const repository = new MemoryRepository();
    const first = await run(repository, [manual('manual-gone')]);
    expect(first.candidates).toBe(1);
    const summary = await run(repository, [
      { id: 'manual-gone', etag: 'etag-deleted', status: 'cancelled' }
    ]);
    expect(summary.candidates).toBe(0);
    const mutation = repository.commits[1]?.mutations[0];
    expect(mutation?.candidate).toBeUndefined();
    expect(mutation?.supersedesCandidateId).toBeDefined();
    expect(repository.mirrors.get('manual-gone')?.externalStatus).toBe(
      'cancelled'
    );
  });

  it('keeps a link that names a clinic appointment off an event id that does not decode', async () => {
    const repository = new MemoryRepository();
    repository.clinicAppointments.set('appointment_001', {
      appointmentId: 'appointment_001',
      status: 'confirmed',
      startsAt: '2030-01-02T04:00:00.000Z',
      bookingKind: 'initial'
    });
    await run(repository, [
      {
        ...appointment('opaque-event', 'etag-opaque'),
        extendedProperties: {
          private: { beauessenceLinkId: 'appointment_001' }
        }
      }
    ]);
    const mutation = repository.commits[0]?.mutations[0];
    expect(mutation?.candidate?.kind).toBe('unmatched');
    expect(mutation?.candidate?.localRecordId).toBeUndefined();
    expect(mutation?.mirror.linkId).toBeUndefined();
  });

  it.each([
    ['says the same', '[預約] A17｜初診｜止鼾'],
    ['was given the title of a busy time', '[忙碌] 會議'],
    ['has a title nobody can read', 'lunch']
  ])(
    'leaves a copy of the event of a clinic booking unmatched when it %s',
    async (_name, summary) => {
      const repository = new MemoryRepository();
      const own = calendarEventIdForAppointment('appointment_001');
      repository.clinicAppointments.set('appointment_001', {
        appointmentId: 'appointment_001',
        status: 'confirmed',
        startsAt: '2030-01-02T04:00:00.000Z',
        bookingKind: 'initial'
      });
      const marked = { private: { beauessenceLinkId: 'appointment_001' } };
      await run(repository, [manual(own, { extendedProperties: marked })]);
      expect(repository.mirrors.get(own)?.linkId).toBe('appointment_001');

      await run(repository, [
        {
          ...appointment('opaque-copy', 'etag-copy'),
          summary,
          extendedProperties: marked
        }
      ]);
      const copied = repository.commits.at(-1)?.mutations[0];
      expect(copied?.candidate?.kind).toBe('unmatched');
      expect(copied?.candidate?.localRecordId).toBeUndefined();
      expect(copied?.mirror.linkId).toBeUndefined();

      repository.unadopted.add(String(copied?.mirror.mirrorId));
      await run(repository, [
        { id: 'opaque-copy', etag: 'etag-gone', status: 'cancelled' }
      ]);
      expect(
        repository.commits.at(-1)?.mutations[0]?.candidate
      ).toBeUndefined();
    }
  );

  it('trusts the event id over a private link that names another appointment', async () => {
    const repository = new MemoryRepository();
    repository.clinicAppointments.set('appointment_001', {
      appointmentId: 'appointment_001',
      status: 'confirmed',
      startsAt: '2030-01-02T04:00:00.000Z',
      bookingKind: 'initial'
    });
    await run(repository, [
      manual(calendarEventIdForAppointment('appointment_001'), {
        extendedProperties: {
          private: { beauessenceLinkId: 'appointment_002' }
        }
      })
    ]);
    const mutation = repository.commits[0]?.mutations[0];
    expect(mutation?.mirror.linkId).toBe('appointment_001');
    expect(mutation?.candidate?.localRecordId).toBe('appointment_001');
  });

  it('drops a link that is not a plain opaque id', async () => {
    const repository = new MemoryRepository();
    await run(repository, [
      manual('manual-reserved', {
        extendedProperties: { private: { beauessenceLinkId: '__name__' } }
      })
    ]);
    expect(repository.commits[0]?.mutations[0]?.mirror.linkId).toBeUndefined();
  });

  it('skips one unreadable existing mirror, counts it and still advances the sync token', async () => {
    const repository = new MemoryRepository();
    repository.mirrors.set('bad-mirror', {
      mirrorId: 'm',
      sourceId: 'source_a',
      externalEventId: 'bad-mirror',
      etag: 'old',
      externalStatus: 'confirmed',
      sourceVersion: 3,
      linkId: 'block_1',
      localDirty: false,
      updatedAt: NOW
    } as unknown as CalendarMirrorRecord);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const summary = await run(repository, [
      { id: 'bad-mirror', etag: 'new', status: 'cancelled' },
      manual('manual-ok')
    ]);
    expect(summary.malformed).toBe(1);
    expect(summary.candidates).toBe(1);
    expect(repository.state.syncToken).toBe('sync-next');
    expect(repository.mirrors.has('manual-ok')).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(
      'calendar_sync_event_unreadable'
    );
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
      errorCode: 'calendar_record_unreadable',
      errorName: 'TypeError'
    });
    warn.mockRestore();
  });

  function unreadableMirror(
    externalEventId: string,
    change: Partial<CalendarStoredMirror> = {}
  ): CalendarStoredMirror {
    return {
      mirrorId: '',
      sourceId: 'source_a',
      externalEventId,
      etag: 'old',
      externalStatus: 'confirmed',
      sourceVersion: 3,
      parsed: { ok: false, errors: ['title_missing'] },
      localDirty: false,
      updatedAt: '',
      unreadable: true,
      ...change
    };
  }

  it('asks staff about a deleted event whose stored mirror is unreadable', async () => {
    const repository = new MemoryRepository();
    repository.mirrors.set('lost', unreadableMirror('lost'));
    const summary = await run(repository, [
      {
        id: 'lost',
        etag: 'new',
        status: 'cancelled',
        summary: '合成客人 0912000111 1/2'
      }
    ]);
    const mutation = repository.commits[0]?.mutations[0];
    expect(mutation?.candidate?.kind).toBe('unmatched');
    // Google may still return the title; a deleted event suggests nobody.
    expect(mutation).not.toHaveProperty('suggestionContact');
    expect(mutation?.supersedesCandidateId).toBeDefined();
    expect(mutation?.mirror).not.toHaveProperty('unreadable');
    expect(summary).toMatchObject({ malformed: 1, candidates: 1 });
  });

  it('keeps that deletion in review when the salvaged link names a clinic booking', async () => {
    const repository = new MemoryRepository();
    repository.clinicAppointments.set('appointment_001', {
      appointmentId: 'appointment_001',
      status: 'confirmed',
      startsAt: '2030-01-02T04:00:00.000Z',
      bookingKind: 'initial'
    });
    repository.mirrors.set(
      'lost',
      unreadableMirror('lost', { linkId: 'appointment_001', etag: '' })
    );
    await run(repository, [{ id: 'lost', etag: 'new', status: 'cancelled' }]);
    const mutation = repository.commits[0]?.mutations[0];
    expect(mutation?.candidate?.kind).toBe('unmatched');
    expect(mutation?.candidate?.localRecordId).toBeUndefined();
    // Without a stored etag the earlier candidate cannot be named.
    expect(mutation?.supersedesCandidateId).toBeUndefined();
  });

  it('only rewrites an unreadable mirror when the event itself did not change', async () => {
    const repository = new MemoryRepository();
    repository.mirrors.set(
      'same',
      unreadableMirror('same', { etag: 'etag-1' })
    );
    const summary = await run(repository, [manual('same', { etag: 'etag-1' })]);
    const mutation = repository.commits[0]?.mutations[0];
    expect(mutation?.mirror.etag).toBe('etag-1');
    expect(mutation?.candidate).toBeUndefined();
    // The same revision keeps its candidate; closing it would lose the review.
    expect(mutation?.supersedesCandidateId).toBeUndefined();
    expect(summary).toMatchObject({ malformed: 1, skipped: 1, candidates: 0 });
  });

  it('counts events the reader dropped and warns with a fixed code only', async () => {
    const repository = new MemoryRepository();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const summary = await new CalendarSyncEngine(
      {
        listEvents: () =>
          Promise.resolve({
            events: [manual('manual-ok')],
            malformedEvents: 2,
            nextSyncToken: 'sync-next'
          })
      },
      repository
    ).run(NOW);
    expect(summary).toMatchObject({ seen: 3, skipped: 2, malformed: 2 });
    expect(repository.state.syncToken).toBe('sync-next');
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
      severity: 'WARNING',
      service: 'calendar-pilot-worker',
      errorCode: 'calendar_record_unreadable',
      event: 'calendar_sync_event_malformed',
      count: 2
    });
    warn.mockRestore();
  });

  it('does not swallow a repository failure while reading one event', async () => {
    const repository = new MemoryRepository();
    vi.spyOn(repository, 'findMirror').mockRejectedValue(
      new Error('storage unavailable')
    );
    await expect(run(repository, [manual('manual-a')])).rejects.toThrow(
      'storage unavailable'
    );
    expect(repository.commits).toEqual([]);
  });

  it('stores nothing when it cannot find out whether the marker is of another event', async () => {
    const repository = new MemoryRepository();
    repository.adoptedBusy.set('block_1', {
      ok: true,
      kind: 'busy',
      busyReason: 'meeting',
      displayLabel: '忙碌：會議',
      startsAt: '2026-09-02T04:00:00.000Z',
      endsAt: '2026-09-02T04:30:00.000Z'
    });
    vi.spyOn(repository, 'isLinkOfAnotherEvent').mockRejectedValue(
      new Error('storage unavailable')
    );
    await expect(
      run(repository, [
        manual('manual-copy', {
          extendedProperties: { private: { beauessenceLinkId: 'block_1' } }
        })
      ])
    ).rejects.toThrow('storage unavailable');
    expect(repository.commits).toEqual([]);
    expect(repository.state.syncToken).toBeUndefined();
  });
});
