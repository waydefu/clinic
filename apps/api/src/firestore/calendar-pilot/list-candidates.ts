import {
  CalendarPilotCandidateRecordSchema,
  isUtcIsoTimestamp
} from '@beauessence/contracts';
import type { CalendarChangeCandidate } from '@beauessence/contracts';
import { OPEN_STATUSES } from '@beauessence/domain';
import type {
  DocumentReference,
  DocumentSnapshot,
  QueryDocumentSnapshot
} from 'firebase-admin/firestore';

import { PATIENT_COLLECTIONS } from '../../patients/patient-directory.js';
import { COLLECTIONS } from '../booking/collections.js';
import { CALENDAR_PILOT_COLLECTIONS } from './collections.js';
import {
  type CalendarPilotContext,
  readConfiguration
} from './pilot-context.js';
import { slotEndsAt } from './records.js';

const CANDIDATE_LIST_LIMIT = 100;
// Read past the page so unreadable records do not use up its places.
const CANDIDATE_READ_LIMIT = 150;
// Cards of an earlier source stay stored after a switch. The queue reads past
// them, up to this many pages, so the read stays bounded.
const CANDIDATE_READ_PAGES = 10;
const LINKED_APPOINTMENT_KINDS: ReadonlySet<string> = new Set([
  'update_appointment',
  'cancel_appointment',
  'conflict'
]);

export async function listCandidates(
  context: CalendarPilotContext
): Promise<readonly CalendarChangeCandidate[]> {
  // Changes that act on an appointment come first, so a long run of
  // unmatched events cannot push them out of the page. Both reads use the
  // same (status, createdAt) index. A card of an earlier source version can
  // no longer be answered, so it is left out before the limit applies.
  const { version } = await readConfiguration(context);
  const queue = async (statuses: string[]) => {
    const query = context.db
      .collection(CALENDAR_PILOT_COLLECTIONS.candidates)
      .where('status', 'in', statuses)
      .orderBy('createdAt', 'asc')
      .limit(CANDIDATE_READ_LIMIT);
    const current: QueryDocumentSnapshot[] = [];
    let page = await query.get();
    for (let read = 1; ; read += 1) {
      current.push(
        ...page.docs.filter((document) => {
          const stored: unknown = document.data()['sourceVersion'];
          // An unreadable version stays in, so it is still reported below.
          return typeof stored !== 'number' || stored === version;
        })
      );
      const last = page.docs.at(-1);
      const complete =
        last === undefined ||
        page.docs.length < CANDIDATE_READ_LIMIT ||
        current.length >= CANDIDATE_READ_LIMIT;
      if (!complete && read === CANDIDATE_READ_PAGES)
        console.warn(
          JSON.stringify({
            severity: 'WARNING',
            event: 'calendar_candidate_list_incomplete'
          })
        );
      if (complete || read === CANDIDATE_READ_PAGES)
        return { docs: current.slice(0, CANDIDATE_READ_LIMIT) };
      page = await query.startAfter(last).get();
    }
  };
  const [actionable, unmatched] = await Promise.all([
    queue(['pending', 'conflict']),
    queue(['unmatched'])
  ]);
  const seen = new Set<string>();
  const documents = [...actionable.docs, ...unmatched.docs].filter(
    (document) => !seen.has(document.id) && seen.add(document.id)
  );
  const detectedStarts = new Map<string, string>();
  const readableEntries = new Set<string>();
  const readable = documents.flatMap((document) => {
    // One unreadable candidate is left out; it must not fail the list.
    const stored = CalendarPilotCandidateRecordSchema.strip().safeParse(
      document.exists ? document.data() : undefined
    );
    if (!stored.success) {
      console.warn(
        JSON.stringify({
          severity: 'WARNING',
          event: 'calendar_candidate_unreadable'
        })
      );
      return [];
    }
    const {
      mirrorId: _mirrorId,
      expectedEtag: _expectedEtag,
      parsed,
      previousParsed: _previousParsed,
      localRecordId: _local,
      appointmentStatusAtDetection: _statusAtDetection,
      appointmentStartsAtAtDetection: startsAtAtDetection,
      appointmentPatientName: _storedPatientName,
      sourceId: _sourceId,
      ...publicRecord
    } = stored.data;
    if (startsAtAtDetection !== undefined)
      detectedStarts.set(publicRecord.candidateId, startsAtAtDetection);
    if (parsed.ok) readableEntries.add(publicRecord.candidateId);
    return [publicRecord];
  });
  const candidates = readable.slice(0, CANDIDATE_LIST_LIMIT);
  // Clinic-managed update/cancel/conflict candidates read the clinic time and
  // patient name from the linked appointment. Their title is not a CAL-PILOT
  // title, so their entry does not parse; a CAL-PILOT one of these kinds always
  // does, and links into calendar_pilot_appointments, not appointments.
  const linkedAppointmentId = (
    candidate: (typeof candidates)[number]
  ): string | undefined =>
    LINKED_APPOINTMENT_KINDS.has(candidate.kind) &&
    !readableEntries.has(candidate.candidateId) &&
    typeof candidate.appointmentId === 'string'
      ? candidate.appointmentId
      : undefined;
  const linkedAppointmentIds = [
    ...new Set(
      candidates.flatMap((candidate) => linkedAppointmentId(candidate) ?? [])
    )
  ];
  // Enrichment reads are best-effort: a rejected read leaves the candidate
  // without a clinic time or name instead of failing the whole list.
  const readAll = async (
    references: DocumentReference[],
    // Read only the fields the review card uses, not the whole document.
    fieldMask: string[]
  ): Promise<DocumentSnapshot[]> =>
    references.length === 0
      ? []
      : context.db.getAll(...references, { fieldMask }).catch(() => []);
  const appointmentDocuments = await readAll(
    linkedAppointmentIds.map((appointmentId) =>
      context.db.collection(COLLECTIONS.appointments).doc(appointmentId)
    ),
    ['status', 'startsAt', 'patientId']
  );
  const linkedAppointments = new Map(
    appointmentDocuments.flatMap((document) => {
      const data = document.data() as Record<string, unknown> | undefined;
      const status = data?.['status'];
      const startsAt = data?.['startsAt'];
      const patientId = data?.['patientId'];
      return document.exists &&
        typeof status === 'string' &&
        typeof startsAt === 'string' &&
        isUtcIsoTimestamp(startsAt)
        ? [
            [
              document.id,
              {
                open: (OPEN_STATUSES as readonly string[]).includes(status),
                startsAt,
                patientId:
                  typeof patientId === 'string' && patientId !== ''
                    ? patientId
                    : undefined
              }
            ] as const
          ]
        : [];
    })
  );
  const patientIds = [
    ...new Set([
      ...candidates.flatMap((candidate) =>
        candidate.kind === 'unmatched' &&
        typeof candidate.suggestedPatientId === 'string'
          ? [candidate.suggestedPatientId]
          : []
      ),
      ...[...linkedAppointments.values()].flatMap((appointment) =>
        appointment.patientId === undefined ? [] : [appointment.patientId]
      )
    ])
  ];
  const patientDocuments = await readAll(
    patientIds.map((patientId) =>
      context.db.collection(PATIENT_COLLECTIONS.patients).doc(patientId)
    ),
    ['name', 'archivedAt']
  );
  const activePatientNames = new Map(
    patientDocuments.flatMap((document) => {
      const data = document.data() as Record<string, unknown> | undefined;
      const name = data?.['name'];
      return document.exists &&
        data?.['archivedAt'] == null &&
        typeof name === 'string' &&
        name.trim() !== '' &&
        name.length <= 30
        ? [[document.id, name] as const]
        : [];
    })
  );
  return candidates.map((candidate) => {
    if (candidate.kind !== 'unmatched') {
      const {
        suggestedPatientId: _suggestedPatientId,
        suggestedPatientName: _suggestedPatientName,
        suggestionMethod: _suggestionMethod,
        ...withoutSuggestion
      } = candidate;
      const linkedId = linkedAppointmentId(candidate);
      const appointment =
        linkedId === undefined ? undefined : linkedAppointments.get(linkedId);
      if (appointment === undefined) return withoutSuggestion;
      const appointmentPatientName =
        appointment.patientId === undefined
          ? undefined
          : activePatientNames.get(appointment.patientId);
      // An open appointment is still at its live time; otherwise show the
      // time the clinic had when the Google change was detected.
      const clinicStartsAt = appointment.open
        ? appointment.startsAt
        : detectedStarts.get(candidate.candidateId);
      return {
        ...withoutSuggestion,
        ...(appointmentPatientName === undefined
          ? {}
          : { appointmentPatientName }),
        before:
          candidate.before !== null || clinicStartsAt === undefined
            ? candidate.before
            : {
                kind: 'appointment' as const,
                displayLabel: candidate.displayLabel,
                startsAt: clinicStartsAt,
                endsAt: slotEndsAt(clinicStartsAt)
              }
      };
    }
    const suggestedPatientId = candidate.suggestedPatientId;
    const suggestedPatientName =
      suggestedPatientId === undefined
        ? undefined
        : activePatientNames.get(suggestedPatientId);
    if (suggestedPatientName === undefined) {
      const {
        suggestedPatientId: _suggestedPatientId,
        suggestedPatientName: _suggestedPatientName,
        suggestionMethod: _suggestionMethod,
        ...withoutSuggestion
      } = candidate;
      return withoutSuggestion;
    }
    return { ...candidate, suggestedPatientName };
  });
}
