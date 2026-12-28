import { describe, expect, it } from 'vitest';

import {
  buildClinicCalendarEventBody,
  type ParsedCalendarEntry
} from '@beauessence/domain';

import {
  CalendarSyncEngine,
  type CalendarEventPage,
  type CalendarEventReader,
  type CalendarStoredMirror,
  type CalendarSyncCommit,
  type CalendarSyncConfiguration,
  type CalendarSyncRepository,
  type CalendarSyncState,
  type ExternalCalendarEvent
} from './sync-engine.js';

/**
 * A hand-made event a booking took over (HANDMADE-TITLE-2026-12-14, PHASE1-
 * CALENDAR-DELIVERY-2026-12-01): once it carries our markers it is that
 * booking's event, so the sync opens no new candidate for it, and a title in
 * the standard format reaches the approval form as a pre-fill.
 */

const NOW = '2026-08-28T08:00:00.000Z';
const START = '2030-01-02T04:00:00.000Z';
const END = '2030-01-02T04:30:00.000Z';
const APPOINTMENT_ID = 'appointment_alpha';
const HAND_ID = 'handmadeevent01';
const TITLE = '止鼾初診/合成患者甲0900000000 0520';

class Reader implements CalendarEventReader {
  public constructor(private readonly page: CalendarEventPage) {}
  public listEvents(): Promise<CalendarEventPage> {
    return Promise.resolve(this.page);
  }
}

class Repository implements CalendarSyncRepository {
  public readonly commits: CalendarSyncCommit[] = [];
  public readonly takeovers = new Map<string, string>();
  public readonly lookups: string[] = [];
  public readonly unreadableAppointments = new Set<string>();
  public appointments = new Map<
    string,
    {
      appointmentId: string;
      status: string;
      startsAt: string;
      bookingKind: 'initial' | 'follow_up';
    }
  >();
  public loadConfiguration(): Promise<CalendarSyncConfiguration> {
    return Promise.resolve({
      activeSourceId: 'source_a',
      sourceVersion: 3,
      expiresAt: '2026-09-27T08:00:00.000Z',
      pseudonymKey: 'synthetic-pseudonym-key',
      knownPatientCodes: new Set(['A17'])
    });
  }
  public loadSyncState(): Promise<CalendarSyncState> {
    return Promise.resolve({ sourceId: 'source_a' });
  }
  public findMirror(): Promise<CalendarStoredMirror | undefined> {
    return Promise.resolve(undefined);
  }
  public hasOtherEvent(): Promise<boolean> {
    return Promise.resolve(false);
  }
  /** The booking had an event before, whose stored copy names it as well. */
  public hadAnotherEvent = false;
  public isLinkOfAnotherEvent(): Promise<boolean> {
    return Promise.resolve(this.hadAnotherEvent);
  }
  public cardState(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
  public isUnadoptedAddition(): Promise<boolean> {
    return Promise.resolve(false);
  }
  public matchesManagedProjection() {
    return Promise.resolve({ matches: false });
  }
  public loadAdoptedBusy(): Promise<ParsedCalendarEntry | undefined> {
    return Promise.resolve(undefined);
  }
  public loadAuthoritativeAppointment(appointmentId: string) {
    if (this.unreadableAppointments.has(appointmentId))
      return Promise.resolve({
        unreadable: true as const,
        readVersion: { seconds: 1, nanoseconds: 0 }
      });
    return Promise.resolve(this.appointments.get(appointmentId));
  }
  public hasPendingClinicProjection(): Promise<boolean> {
    return Promise.resolve(false);
  }
  public loadTakeover(_sourceId: string, externalEventId: string) {
    this.lookups.push(externalEventId);
    const appointmentId = this.takeovers.get(externalEventId);
    return Promise.resolve(
      appointmentId === undefined ? undefined : { appointmentId }
    );
  }
  public commitSync(commit: CalendarSyncCommit): Promise<void> {
    this.commits.push(commit);
    return Promise.resolve();
  }
  public clearSyncToken(): Promise<void> {
    return Promise.resolve();
  }
}

/** The hand-made event as it looks once the worker has written it. */
function takenOverEvent(
  overrides: Partial<ExternalCalendarEvent> = {}
): ExternalCalendarEvent {
  const body = buildClinicCalendarEventBody({
    eventId: HAND_ID,
    appointmentId: APPOINTMENT_ID,
    appointmentStatus: 'confirmed',
    bookingKind: 'initial',
    startsAt: START,
    endsAt: END,
    colorId: '10',
    clinicName: '一森渼診所',
    clinicAddress: 'synthetic-location',
    correlationId: 'corr_alpha',
    title: TITLE
  });
  return {
    id: HAND_ID,
    etag: '"v2"',
    status: 'confirmed',
    summary: body.summary,
    start: body.start,
    end: body.end,
    extendedProperties: body.extendedProperties,
    ...overrides
  };
}

function repositoryWithBooking(): Repository {
  const repository = new Repository();
  repository.appointments.set(APPOINTMENT_ID, {
    appointmentId: APPOINTMENT_ID,
    status: 'confirmed',
    startsAt: START,
    bookingKind: 'initial'
  });
  return repository;
}

async function sync(
  repository: Repository,
  ...events: ExternalCalendarEvent[]
) {
  const summary = await new CalendarSyncEngine(
    new Reader({ events, nextSyncToken: 'sync-token' }),
    repository
  ).run(NOW);
  return {
    summary,
    candidate: repository.commits[0]?.mutations[0]?.candidate,
    suggestionContact: repository.commits[0]?.mutations[0]?.suggestionContact,
    mirror: repository.commits[0]?.mutations[0]?.mirror
  };
}

describe('an event the system took over', () => {
  it('opens no candidate for it: it is the booking’s own event', async () => {
    const repository = repositoryWithBooking();
    repository.takeovers.set(HAND_ID, APPOINTMENT_ID);
    const { summary, candidate, mirror } = await sync(
      repository,
      takenOverEvent()
    );
    expect(summary.candidates).toBe(0);
    expect(candidate).toBeUndefined();
    // And the stored copy now knows which booking it belongs to.
    expect(mirror?.linkId).toBe(APPOINTMENT_ID);
  });

  it.each([
    ['', true],
    [', even when that booking cannot be found', false]
  ])(
    'stays the event of the booking that had another one before%s',
    async (_name, found) => {
      const repository = found ? repositoryWithBooking() : new Repository();
      repository.takeovers.set(HAND_ID, APPOINTMENT_ID);
      repository.hadAnotherEvent = true;
      const { mirror } = await sync(repository, takenOverEvent());
      expect(mirror?.linkId).toBe(APPOINTMENT_ID);
    }
  );

  it('the same event without a takeover would be a new unmatched candidate', async () => {
    const repository = repositoryWithBooking();
    const { summary, candidate } = await sync(repository, takenOverEvent());
    expect(summary.candidates).toBe(1);
    expect(candidate).toMatchObject({ kind: 'unmatched' });
  });

  it('a later move in Google is an ordinary change to that booking', async () => {
    const repository = repositoryWithBooking();
    repository.takeovers.set(HAND_ID, APPOINTMENT_ID);
    const moved = takenOverEvent({
      start: { dateTime: '2030-01-02T05:00:00.000Z' },
      end: { dateTime: '2030-01-02T05:30:00.000Z' }
    });
    const { candidate } = await sync(repository, moved);
    expect(candidate).toMatchObject({
      kind: 'update_appointment',
      localRecordId: APPOINTMENT_ID
    });
  });

  it('deleting it in Google offers to cancel that booking, like any clinic event', async () => {
    const repository = repositoryWithBooking();
    repository.takeovers.set(HAND_ID, APPOINTMENT_ID);
    const { candidate } = await sync(
      repository,
      takenOverEvent({ status: 'cancelled' })
    );
    expect(candidate).toMatchObject({
      kind: 'cancel_appointment',
      localRecordId: APPOINTMENT_ID
    });
  });

  it('only an event without a decodable id of ours is looked up', async () => {
    const repository = repositoryWithBooking();
    await sync(repository, takenOverEvent());
    expect(repository.lookups).toEqual([HAND_ID]);
  });
});

describe('the title pre-fill on an unmatched event', () => {
  const handMade = (summary: unknown, status: 'confirmed' | 'cancelled') =>
    ({
      id: HAND_ID,
      etag: '"v1"',
      status,
      summary,
      start: { dateTime: START },
      end: { dateTime: END }
    }) satisfies ExternalCalendarEvent;

  it('carries what a standard-format title says', async () => {
    const { candidate } = await sync(
      new Repository(),
      handMade(TITLE, 'confirmed')
    );
    expect(candidate).toMatchObject({
      kind: 'unmatched',
      titlePrefill: {
        bookingKind: 'initial',
        serviceId: 'service_snoring',
        name: '合成患者甲',
        phoneDigits: '0900000000',
        birthMonthDay: '--05-20'
      }
    });
  });

  it.each([
    ['any other title', 'lunch with the vendor'],
    ['no title', undefined],
    ['an impossible date', '止鼾初診/合成患者甲0900000000 0230']
  ])(
    'has none for %s, and the event is still a candidate (A)',
    async (_name, title) => {
      const { candidate } = await sync(
        new Repository(),
        handMade(title, 'confirmed')
      );
      expect(candidate).toMatchObject({ kind: 'unmatched' });
      expect(candidate).not.toHaveProperty('titlePrefill');
    }
  );

  it('has none, nor a patient to look up, for the clinic’s own event moved while its booking cannot be read', async () => {
    const repository = new Repository();
    repository.takeovers.set(HAND_ID, APPOINTMENT_ID);
    repository.unreadableAppointments.add(APPOINTMENT_ID);
    const { candidate, suggestionContact } = await sync(
      repository,
      takenOverEvent({
        summary: TITLE,
        start: { dateTime: '2030-01-02T05:00:00.000Z' },
        end: { dateTime: '2030-01-02T05:30:00.000Z' }
      })
    );
    expect(candidate).toMatchObject({
      kind: 'unmatched',
      localRecordId: APPOINTMENT_ID
    });
    expect(candidate).not.toHaveProperty('titlePrefill');
    expect(suggestionContact).toBeUndefined();
    // The same event made by hand is one staff may book.
    const byHand = await sync(new Repository(), handMade(TITLE, 'confirmed'));
    expect(byHand.candidate).toHaveProperty('titlePrefill');
    expect(byHand.suggestionContact).toBeDefined();
  });

  it('opens nothing, so has no pre-fill, once the event is deleted in Google', async () => {
    const repository = new Repository();
    const { candidate } = await sync(repository, handMade(TITLE, 'cancelled'));
    expect(candidate).toBeUndefined();
  });
});
