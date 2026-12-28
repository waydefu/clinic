import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import { isSamePhoneNumber } from '@beauessence/domain/patient-lookup-identity.node';
import { FieldPath } from 'firebase-admin/firestore';

import {
  isReschedulableStatus,
  OPEN_STATUSES
} from '../apps/web/public/vendor/domain/appointment-rules.js';
import {
  contactOwnerOf,
  contactReasonFitsStatus,
  followUpContactOf,
  isAppointmentContactOpen,
  isOverdueAppointment,
  parseContactRecord
} from '../apps/web/public/vendor/domain/contact-list.js';
import {
  followUpActivePointerId,
  mayBecomeFollowUpSource,
  resolveEffectiveFollowUpState
} from '../apps/web/public/vendor/domain/follow-up.js';
import { resolveIntakeCandidate } from '../apps/web/public/vendor/domain/patient-identity.js';
import { isUtcIsoTimestamp } from '../apps/web/public/vendor/domain/timestamp.js';
import { isDirectRun } from './direct-run.mjs';
import { isIsolatedC1ProjectId } from './isolated-c1-project-id.mjs';
import { outsideRepository } from './recovery-manifest.mjs';

// Compares every client in the database an incident happened in (`--old`) with
// the database that was restored (`--new`) and writes down each difference, for
// people to put right or to sign. It only reads; it decides nothing.
//
// - Every client is compared, not only the ones that changed. Who has to be
//   called and who has to come back follow the system's own rules, on both
//   sides, at one same moment.
// - Work goes on once the new database is open. A booking that was, at any time
//   since the restore, what the old database says is not a difference: its own
//   audit events show it.
// - What broke may be the old data. `--damaged` says which kind and since when.
//   What that covers is listed apart, to be decided one by one, and so is
//   anything the old database lost without a trace of who removed it.
// - A difference has a code made of its values. A person signs the code; when a
//   value changes so does the code, and the difference is open again.
//
// The file has client ids and visit times, so it is personal data: it is written
// outside the repository, readable by its owner only, and never shown here.

const PAGE_SIZE = 500;
/** `createdAt` is written a moment before the commit, by another clock. */
const WRITE_DELAY_MS = 60_000;
/** Events are read from a little before the restore point, to see both sides of it. */
const EVENT_OVERLAP_MS = 5 * 60_000;

/** What is read, whole or from the restore point on by this field. */
const COLLECTIONS = Object.entries({
  patients: undefined,
  appointments: undefined,
  patient_follow_up_states: undefined,
  follow_ups: undefined,
  consultants: undefined,
  audit_events: 'occurredAt',
  bd_retention_log: 'at',
  outbox_jobs: 'createdAt'
});

export const DAMAGE_KINDS = Object.freeze([
  'bookings',
  'follow-ups',
  'clients'
]);

/** Every kind of difference, in the order the runbook lists them. */
export const FIELDS = Object.freeze({
  預約少了: 'bookings',
  預約時間: 'bookings',
  舊時間還在: 'bookings',
  預約多了: 'bookings',
  預約狀態: 'bookings',
  那次看診: 'bookings',
  要不要回診: 'follow-ups',
  哪一天回診: 'follow-ups',
  要聯絡: 'follow-ups',
  不用聯絡: 'follow-ups',
  聯絡進度: 'follow-ups',
  法律保全: 'clients',
  封存: 'clients',
  注意標記: 'clients',
  合併: 'clients',
  待確認: 'clients',
  已永久刪除: 'clients',
  客人資料: 'clients',
  預約內容: 'bookings',
  讀不懂: 'unreadable',
  認不出: 'unreadable'
});
const FIELD_ORDER = Object.keys(FIELDS);
/**
 * One loss or one move keeps its code while the hours pass: only the name of
 * the field depends on whether its time is still ahead.
 */
const SAME_CODE = { 那次看診: '預約少了', 舊時間還在: '預約時間' };

// The words of the workbench.
const STATUS = {
  confirmed: '已約',
  arrived: '已到診',
  cancellation_requested: '取消待確認',
  completed: '已完成',
  cancelled: '已取消',
  no_show: '爽約'
};
const KIND = { initial: '初診', follow_up: '回診' };
const REASON = {
  cancelled: '診所取消，還沒告訴他',
  rescheduled: '診所改期，還沒告訴他',
  overdue: '時間過了，沒人處理',
  arrived: '到診了，沒按完成',
  undecided: '看完了，沒登錄醫師指示（先問醫師）',
  unbooked: '要回診，還沒約'
};
const OUTCOME = {
  reached: '聯絡到了',
  no_answer: '沒接',
  call_later: '之後再打',
  do_not_contact: '不要再聯絡'
};
const BOOKING_WORDS = {
  itemId: '服務',
  itemIds: '服務',
  noteTags: '備註',
  noteText: '備註',
  patientNote: '客人留言',
  consultantId: '諮詢師',
  intakeNationality: '國籍',
  bookingKind: '初診或回診'
};
const CLIENT_WORDS = {
  name: '姓名',
  phoneDigits: '電話',
  birthMonthDay: '生日'
};
/** Compared as a field of its own, or only says when and by whom it was written. */
const BOOKING_ELSEWHERE = new Set([
  'id',
  'patientId',
  'slotId',
  'startsAt',
  'status',
  'nhiCardMissing',
  'contact',
  'followUpDecision',
  'followUpDueAt',
  'followUpByRole',
  'sourceAppointmentId',
  'sourceFollowUpId',
  'identityReviewRequired',
  'patientArchived',
  'privacyNotice',
  'calendarRescheduledFrom',
  'patientCancelledAt',
  'patientRescheduledAt',
  'completedAt',
  'createdAt',
  'updatedAt',
  'schemaVersion'
]);
const CLIENT_ELSEWHERE = new Set([
  'id',
  'patientId',
  'archivedAt',
  'archivedByRef',
  'restorableUntil',
  'retiredIntoPatientId',
  'legalHold',
  'legalHoldReasonCode',
  'legalHoldUpdatedAt',
  'legalHoldUpdatedByRef',
  'patientFlaggedAt',
  'patientFlagReason',
  'identityReviewRequired',
  'pendingArchivedPatientIds',
  'rejectedArchivedPatientIds',
  'createdAt',
  'updatedAt',
  'schemaVersion'
]);
/** The event a change of this field leaves behind. */
const CONTENT_ACTIONS = {
  noteTags: 'appointment_notes_updated',
  noteText: 'appointment_notes_updated',
  consultantId: 'appointment_consultant_assigned'
};
const CONTACT_ACTIONS = ['contact_outcome_recorded', 'contact_owner_changed'];

// ---- Reading ---------------------------------------------------------------

/** Every page is a read-only transaction of its own, all of one moment. */
async function readCollection(db, name, field, from, readTime) {
  const found = new Map();
  const everything =
    field === undefined
      ? db.collection(name)
      : db.collection(name).where(field, '>=', from).orderBy(field);
  const page = everything.orderBy(FieldPath.documentId()).limit(PAGE_SIZE);
  for (let last; ;) {
    const query = last === undefined ? page : page.startAfter(last);
    const { docs } = await db.runTransaction(
      (transaction) => transaction.get(query),
      { readOnly: true, readTime }
    );
    for (const document of docs)
      found.set(document.id, {
        data: document.data(),
        // The database's own record of the last change; no program sets it.
        changedAt: document.updateTime.toMillis()
      });
    if (docs.length < PAGE_SIZE) return found;
    last = docs.at(-1);
  }
}

async function readDatabase(db, since, readTime) {
  const from = new Date(Date.parse(since) - EVENT_OVERLAP_MS).toISOString();
  const read = {};
  for (const [name, field] of COLLECTIONS)
    read[name] = await readCollection(db, name, field, from, readTime);
  return read;
}

/** Which database could not be read, and the code only: never the message. */
class UnreadableDatabase extends Error {
  constructor(side, error) {
    super(`The ${side} database could not be read.`);
    this.side = side;
    this.code = error?.code ?? 'unknown';
  }
}
const readable = async (side, reading) => {
  try {
    return await reading();
  } catch (error) {
    throw new UnreadableDatabase(side, error);
  }
};

/** Both databases as they were at one moment: now, on the server's clock. */
export async function readBoth(old, restored, since) {
  const { readTime } = await readable('new', () =>
    restored.runTransaction(
      (transaction) =>
        transaction.get(restored.collection('patients').limit(1)),
      { readOnly: true }
    )
  );
  return {
    readTime: readTime.toDate().toISOString(),
    old: await readable('old', () => readDatabase(old, since, readTime)),
    restored: await readable('new', () =>
      readDatabase(restored, since, readTime)
    )
  };
}

// ---- One database ----------------------------------------------------------

const textOf = (value) =>
  typeof value === 'string' && value !== '' ? value : undefined;
const timeOf = (value) =>
  typeof value === 'string' && isUtcIsoTimestamp(value)
    ? Date.parse(value)
    : undefined;

const SLOT = /^slot_(\d{4})(\d\d)(\d\d)_(\d\d)(\d\d)$/u;
/** When a slot starts, from its id; undefined for an id of another form. */
function slotTime(slotId) {
  const [, year, month, day, hour, minute] = SLOT.exec(slotId ?? '') ?? [];
  const time = Date.parse(
    `${year}-${month}-${day}T${hour}:${minute}:00.000+08:00`
  );
  return Number.isNaN(time) ? undefined : time;
}

function bookingOf(id, { data, changedAt }) {
  const at = timeOf(data['startsAt']);
  const slotAt = slotTime(data['slotId']);
  const booking = {
    id,
    data,
    changedAt,
    clientId: textOf(data['patientId']),
    kind: data['bookingKind'] === 'follow_up' ? 'follow_up' : 'initial',
    status: data['status'] ?? 'confirmed',
    slotId: textOf(data['slotId']),
    at
  };
  return {
    ...booking,
    readable:
      at !== undefined &&
      booking.clientId !== undefined &&
      booking.slotId !== undefined &&
      Object.hasOwn(STATUS, booking.status),
    /** A time that is not the slot's: no button writes that. */
    torn: at !== undefined && slotAt !== undefined && at !== slotAt
  };
}

/** One database, and what only it has recorded since the restore. */
function sideOf(read, other) {
  const own = (name) =>
    [...read[name]]
      .filter(([id]) => !other[name].has(id))
      .map(([, { data }]) => data);
  const bookings = new Map(
    [...read.appointments].map(([id, record]) => [id, bookingOf(id, record)])
  );
  const byClient = Map.groupBy(bookings.values(), ({ clientId }) => clientId);
  const events = Map.groupBy(
    own('audit_events'),
    ({ resourceId }) => resourceId
  );
  const survivorOf = (id) => {
    const seen = new Set();
    let at = id;
    while (at !== undefined && !seen.has(at)) {
      seen.add(at);
      const next = textOf(read.patients.get(at)?.data['retiredIntoPatientId']);
      if (next === undefined) return at;
      at = next;
    }
    return id;
  };
  return {
    clients: read.patients,
    bookings,
    states: read.patient_follow_up_states,
    decisions: read.follow_ups,
    retention: own('bd_retention_log'),
    sent: new Set(
      [...read.outbox_jobs.values()]
        .filter(({ data }) => data['status'] === 'completed')
        .map(({ data }) => data['appointmentId'])
    ),
    /** Clients with a record, a booking or a follow-up round. */
    clientIds: new Set(
      [
        ...read.patients.keys(),
        ...byClient.keys(),
        ...read.patient_follow_up_states.keys()
      ].filter((id) => id !== undefined)
    ),
    bookingsOf: (clientId) => byClient.get(clientId) ?? [],
    eventsOf: (bookingId) => events.get(bookingId) ?? [],
    consultant: (id) =>
      id === undefined
        ? undefined
        : (textOf(read.consultants.get(id)?.data['displayName']) ?? id),
    survivorOf
  };
}

const sameState = (left, right) =>
  left.status === right.status &&
  left.slotId === right.slotId &&
  (left.at === undefined || right.at === undefined || left.at === right.at);

/** Every state a booking has had since the restore, the present one first. */
function statesOf(side, booking) {
  const states = [booking];
  for (const { before, after } of side.eventsOf(booking.id))
    for (const state of [before, after])
      if (
        typeof state?.['status'] === 'string' &&
        typeof state['slotId'] === 'string'
      )
        states.push({
          status: state['status'],
          slotId: state['slotId'],
          at: slotTime(state['slotId'])
        });
  return states;
}

const isArchived = (record) =>
  record?.data['archivedAt'] !== undefined &&
  record.data['archivedAt'] !== null;
/** Anything but an absent or false hold holds, as the system reads it. */
const isHeld = (record) =>
  record?.data['legalHold'] !== undefined && record.data['legalHold'] !== false;

/** Where this client stands: a return visit booked, wanted, or not; and why. */
function roundOf(side, clientId) {
  const stored = side.states.get(clientId)?.data;
  const activeId = followUpActivePointerId(stored);
  const effective = resolveEffectiveFollowUpState(
    stored,
    clientId,
    activeId === undefined ? undefined : side.bookings.get(activeId)?.data
  );
  const state = effective.kind === 'resolved' ? effective.state : undefined;
  const source = side.bookings.get(state?.sourceAppointmentId);
  // The visits an instruction can still be written on; the API uses this rule.
  const visits =
    effective.kind === 'invalid'
      ? []
      : side.bookingsOf(clientId).filter(
          ({ id, status, data }) =>
            status === 'completed' &&
            mayBecomeFollowUpSource(
              { id, patientId: clientId, startsAt: data['startsAt'] },
              state,
              source && {
                patientId: source.clientId,
                startsAt: source.data['startsAt']
              }
            )
        );
  // A client from before the system has no source visit: the booking stands in.
  const sourceId =
    state?.sourceAppointmentId ??
    (stored?.['origin'] === 'pre_launch'
      ? textOf(stored['originAppointmentId'])
      : undefined);
  const owner = side.bookings.get(sourceId)?.clientId;
  return {
    unreadable: effective.kind === 'invalid',
    answer:
      state?.activeFollowUpAppointmentId !== undefined
        ? 'booked'
        : state?.required === true
          ? 'wanted'
          : 'no',
    bookedId: state?.activeFollowUpAppointmentId,
    sourceId,
    callable: sourceId !== undefined && (owner ?? clientId) === clientId,
    due: side.decisions.get(sourceId)?.data['dueAt'] ?? null,
    contact: followUpContactOf(parseContactRecord(stored?.['contact']), {
      sourceAppointmentId: sourceId,
      sourceFollowUpId: state?.sourceFollowUpId,
      openedAt: textOf(stored?.['updatedAt'])
    }),
    decidable: visits.length > 0,
    undecided: visits
      .filter(
        ({ data }) =>
          data['followUpDecision'] !== 'required' &&
          data['followUpDecision'] !== 'not_required'
      )
      .map(({ id }) => id)
  };
}

/** One answer for a client whose records are merged on one side only. */
function roundOfAll(side, clientIds) {
  const rounds = clientIds.map((id) => roundOf(side, id));
  const strongest = ['booked', 'wanted', 'no']
    .map((answer) => rounds.find((round) => round.answer === answer))
    .find((round) => round !== undefined);
  return {
    ...(strongest ?? { answer: 'no', due: null }),
    unreadable: rounds.some((round) => round.unreadable),
    decidable: rounds.some((round) => round.decidable),
    undecided: rounds.flatMap((round) => round.undecided)
  };
}

/** Why staff would be asked to call about this booking now, if they would. */
function reasonOf(booking, round, now) {
  if (!booking.readable || booking.data['patientArchived'] === true)
    return undefined;
  const { status, data } = booking;
  const contact = parseContactRecord(data['contact']);
  if (
    isAppointmentContactOpen(contact, now) &&
    contactReasonFitsStatus(contact.reason, status)
  )
    return contact.reason;
  if (isOverdueAppointment({ status, startsAt: data['startsAt'] }, now))
    return 'overdue';
  // The page lists it from the next day on; a restore has to ask at once.
  if (status === 'arrived') return 'arrived';
  return round.undecided.includes(booking.id) ? 'undecided' : undefined;
}

// ---- Which client is which -------------------------------------------------

/** Whether the system would take the two records for one client. */
function isSameClient(left, right) {
  const [mine, theirs] = [left, right].map((record) =>
    ['name', 'phoneDigits', 'birthMonthDay'].map((field) =>
      textOf(record?.data[field])
    )
  );
  if ([...mine, ...theirs].includes(undefined)) return false;
  return (
    isSamePhoneNumber(mine[1], theirs[1]) &&
    mine[2] === theirs[2] &&
    resolveIntakeCandidate([{ patientId: '', name: mine[0] }], theirs[0])
      .kind === 'reuse'
  );
}

/**
 * The client of the old database each client of the new one is. By id; a client
 * who came after the restore point has another id now, so by name, phone and
 * birthday, and only when there is exactly one on each side.
 */
function matchClients(old, restored) {
  const homes = new Map();
  const unsure = new Map();
  for (const id of restored.clientIds)
    if (old.clientIds.has(id)) homes.set(id, old.survivorOf(id));
  const lost = [...old.clientIds].filter((id) => !restored.clientIds.has(id));
  const added = [...restored.clientIds].filter((id) => !homes.has(id));
  for (const id of added) {
    // Merged since: the client is the one it was merged into.
    const survivor = restored.survivorOf(id);
    if (survivor !== id && homes.has(survivor))
      homes.set(id, homes.get(survivor));
  }
  const left = added.filter((id) => !homes.has(id));
  for (const id of lost) {
    const again = left.filter((other) =>
      isSameClient(old.clients.get(id), restored.clients.get(other))
    );
    const rivals = lost.filter((other) =>
      isSameClient(old.clients.get(id), old.clients.get(other))
    );
    const people = new Set(again.map((other) => restored.survivorOf(other)));
    const mine = new Set(rivals.map((other) => old.survivorOf(other)));
    if (people.size === 1 && mine.size === 1)
      for (const other of again) homes.set(other, old.survivorOf(id));
    else if (people.size > 0)
      unsure.set(
        id,
        `新的資料庫有 ${people.size} 位、舊的有 ${mine.size} 位姓名、電話、生日一樣`
      );
  }
  return { homes, unsure };
}

/** The booking of the new database that stands for each one of the old. */
function matchBookings(old, restored, homes) {
  const pairs = new Map();
  const added = Map.groupBy(
    [...restored.bookings.values()].filter(
      ({ id, readable: known }) => known && !old.bookings.has(id)
    ),
    ({ clientId }) => homes.get(clientId)
  );
  const taken = new Set();
  const inOrder = [...old.bookings.values()].toSorted(
    (left, right) => (left.at ?? 0) - (right.at ?? 0)
  );
  for (const booking of inOrder) {
    const same = restored.bookings.get(booking.id);
    const settled =
      booking.status === 'cancelled' ||
      !booking.readable ||
      (same !== undefined &&
        statesOf(restored, same).some((state) => sameState(state, booking)));
    // Booked again by hand it has another id: same client, same kind, and it
    // was in this slot at some time.
    const again = settled
      ? undefined
      : (added.get(old.survivorOf(booking.clientId)) ?? [])
          .filter(
            (candidate) =>
              candidate.kind === booking.kind &&
              !taken.has(candidate.id) &&
              statesOf(restored, candidate).some(
                ({ slotId }) => slotId === booking.slotId
              )
          )
          .toSorted(
            (left, right) =>
              Number(left.slotId !== booking.slotId) -
              Number(right.slotId !== booking.slotId)
          )[0];
    if (again !== undefined) taken.add(again.id);
    pairs.set(booking.id, {
      other: again ?? same,
      ...(again !== undefined && same !== undefined ? { left: same } : {})
    });
  }
  return { pairs, taken };
}

// ---- Words -----------------------------------------------------------------

const TAIPEI = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Taipei',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit'
});
const when = (time) =>
  time === undefined
    ? '看不出時間'
    : TAIPEI.format(new Date(time)).replaceAll('-', '/');
const cardOf = ({ status, data }) =>
  status === 'completed' && data['nhiCardMissing'] === true
    ? '、沒帶健保卡'
    : '';
const stateText = (booking) =>
  `${when(booking.at)} ${STATUS[booking.status] ?? '看不懂的狀態'}${cardOf(booking)}`;
const bookingText = (booking) =>
  `${when(booking.at)} ${KIND[booking.kind]}（${STATUS[booking.status] ?? '看不懂的狀態'}）`;
const dueText = (due) =>
  timeOf(due) === undefined ? '沒有寫哪一天' : when(timeOf(due));
const roundText = ({ answer, due }) =>
  answer === 'no'
    ? '不用回診'
    : answer === 'booked'
      ? '要回診，已經約好'
      : `要回診，${dueText(due)}`;

/** Which fields differ, in the words staff know; a value is never shown. */
function differing(was, is, words, elsewhere) {
  return [...new Set([...Object.keys(was), ...Object.keys(is)])].filter(
    (field) =>
      !elsewhere.has(field) && !isDeepStrictEqual(was[field], is[field])
  );
}
const wordsOf = (fields, words) =>
  [...new Set(fields.map((field) => words[field] ?? `其他（${field}）`))].join(
    '、'
  );

// ---- Comparing -------------------------------------------------------------

/**
 * Nothing newer than the restore point can be in both databases, so a time
 * before the real one shows itself. Left alone it would hide bookings that were
 * restored and should be gone.
 */
function assertRestorePoint(oldRead, restoredRead, sinceMs) {
  for (const [name, field] of [
    ['audit_events', 'occurredAt'],
    ['bd_retention_log', 'at']
  ])
    for (const [id, { data }] of restoredRead[name])
      if (
        oldRead[name].has(id) &&
        timeOf(data[field]) > sinceMs + WRITE_DELAY_MS
      )
        throw new Error(
          '--since is earlier than the restored data. Use the time the new database was restored to.'
        );
}

/**
 * `now` is the moment both were read. `damaged` and `damagedSince` say what may
 * be wrong in the old database; `signed` holds the codes people signed.
 */
export function compareClients(oldRead, restoredRead, options) {
  const {
    now,
    since,
    damaged = [],
    damagedSince,
    signed = new Set()
  } = options;
  const sinceMs = Date.parse(since);
  const nowMs = Date.parse(now);
  assertRestorePoint(oldRead, restoredRead, sinceMs);
  const old = sideOf(oldRead, restoredRead);
  const restored = sideOf(restoredRead, oldRead);
  const { homes, unsure } = matchClients(old, restored);
  const { pairs, taken } = matchBookings(old, restored, homes);
  const pairedWith = new Map(
    [...pairs].flatMap(([id, { other }]) =>
      other === undefined ? [] : [[other.id, old.bookings.get(id)]]
    )
  );
  /** Restored with the rest, not made since. */
  const wasRestored = ({ data }) => {
    const createdAt = timeOf(data['createdAt']);
    return createdAt === undefined || createdAt <= sinceMs + WRITE_DELAY_MS;
  };
  const brokeAt =
    damagedSince === undefined ? undefined : Date.parse(damagedSince);
  const isDamaged = (kind, times) =>
    brokeAt !== undefined &&
    (damaged.includes(kind) ||
      // Whom to call and who comes back are worked out from the bookings too.
      (kind === 'follow-ups' && damaged.includes('bookings'))) &&
    times.some((time) => time >= brokeAt);

  const rows = [];
  const checks = [];
  /**
   * One difference. `touched` is when the old documents behind it last changed;
   * `suspect` is one the old database cannot vouch for, whatever was declared.
   */
  const add = (
    client,
    field,
    { booking, was, is, note, touched, suspect = false, stamp }
  ) => {
    const code = createHash('sha256')
      .update(
        JSON.stringify([
          client,
          SAME_CODE[field] ?? field,
          booking?.id ?? null,
          was,
          is,
          stamp ?? null
        ])
      )
      .digest('hex')
      .slice(0, 12);
    const kind = FIELDS[field];
    rows.push({
      code,
      client,
      field,
      at: booking?.at,
      booking:
        booking === undefined
          ? undefined
          : `${when(booking.at)} ${KIND[booking.kind]}`,
      was,
      is,
      note,
      zone: signed.has(code)
        ? 'signed'
        : kind === 'unreadable'
          ? 'unreadable'
          : suspect || isDamaged(kind, touched)
            ? 'suspect'
            : field === '那次看診'
              ? 'visit'
              : 'redo'
    });
  };
  const check = (client, at, text) => checks.push({ client, at, text });

  // ---- One client

  const compareClient = (home, oldIds, newIds) => {
    const bookings = oldIds.flatMap((id) => old.bookingsOf(id));
    const theirs = newIds.flatMap((id) => restored.bookingsOf(id));
    const records = oldIds.map((id) => old.clients.get(id));
    const record = old.clients.get(home);
    const currentId = restored.clients.has(home)
      ? home
      : newIds.find((id) => restored.survivorOf(id) === id);
    const current = restored.clients.get(currentId);
    const oldRound = roundOfAll(old, oldIds);
    const newRound = roundOfAll(restored, newIds);
    const clientChanges = records.flatMap((item) => item?.changedAt ?? []);
    const roundChanges = [
      ...bookings.map(({ changedAt }) => changedAt),
      ...oldIds.flatMap((id) => old.states.get(id)?.changedAt ?? []),
      ...bookings.flatMap(({ id }) => old.decisions.get(id)?.changedAt ?? [])
    ];
    const elsewhere = theirs.filter(
      ({ id, readable: known, status, at }) =>
        known &&
        !pairedWith.has(id) &&
        OPEN_STATUSES.includes(status) &&
        at > nowMs
    );
    const alsoHas =
      elsewhere.length === 0
        ? undefined
        : `他在新的資料庫另外有：${elsewhere.map(bookingText).join('、')}`;

    // Finished in the new database only: what the doctor says there is news.
    const finished = theirs.filter(
      ({ id, status }) =>
        status === 'completed' &&
        pairedWith.get(id)?.status !== 'completed' &&
        restored
          .eventsOf(id)
          .some(
            ({ before, after }) =>
              after?.['status'] === 'completed' &&
              before?.['status'] !== 'completed'
          )
    );
    const movedOn = finished.length > 0;

    // ---- His bookings
    const unsettled = new Set();
    for (const booking of bookings) {
      const { other, left } = pairs.get(booking.id);
      const row = (field, is, extra = {}) => {
        unsettled.add(booking.id);
        add(home, field, {
          booking,
          was: stateText(booking),
          is,
          touched: [booking.changedAt],
          suspect: booking.torn,
          note: booking.torn ? '舊的時間和時段編號對不上' : undefined,
          ...extra
        });
      };
      if (!booking.readable || other?.readable === false) {
        if (!isDeepStrictEqual(booking.data, other?.data))
          row(
            '讀不懂',
            other === undefined
              ? '沒有'
              : `${stateText(other)}${other.readable ? '' : '（讀不懂）'}`,
            { stamp: [booking.changedAt, other?.changedAt ?? null] }
          );
        continue;
      }
      if (left?.readable && left.status !== 'cancelled')
        row('舊時間還在', stateText(left));
      const states = other === undefined ? [] : statesOf(restored, other);
      const agreed =
        booking.status === 'cancelled'
          ? other === undefined ||
            states.some(({ status }) => status === 'cancelled')
          : states.some((state) => sameState(state, booking)) ||
            // Cancelled outright is what the request asked for.
            (booking.status === 'cancellation_requested' &&
              other?.status === 'cancelled' &&
              other.slotId === booking.slotId);
      if (agreed) {
        if (other === undefined) continue;
        if (!sameState(other, booking) && booking.status !== 'cancelled')
          check(
            home,
            booking.at,
            `開放之後又變了：${bookingText(booking)} → ${stateText(other)}`
          );
        else if (cardOf(booking) !== cardOf(other)) {
          // Set or taken off here since: it was the same at some time.
          const changedHere = restored
            .eventsOf(other.id)
            .some(({ action }) =>
              String(action).startsWith('appointment_nhi_card_missing_')
            );
          if (!changedHere) row('預約狀態', stateText(other));
        }
      } else if (booking.status === 'cancelled')
        row('預約多了', stateText(other));
      else {
        const gone = other === undefined || other.status === 'cancelled';
        const ahead =
          booking.at > nowMs && OPEN_STATUSES.includes(booking.status);
        const now_ = other === undefined ? '沒有' : stateText(other);
        const note = [
          booking.torn ? '舊的時間和時段編號對不上' : undefined,
          other === undefined && old.sent.has(booking.id)
            ? '日曆有舊格'
            : undefined,
          gone ? alsoHas : undefined
        ]
          .filter((part) => part !== undefined)
          .join('；');
        const extra = note === '' ? {} : { note };
        if (gone) row(ahead ? '預約少了' : '那次看診', now_, extra);
        else if (other.slotId === booking.slotId && other.at === booking.at)
          row('預約狀態', now_, extra);
        else if (!ahead) row('舊時間還在', now_, extra);
        else if (isReschedulableStatus(other.status))
          row('預約時間', now_, extra);
        else row('預約少了', now_, extra);
      }
    }
    for (const extra of theirs) {
      if (old.bookings.has(extra.id) || taken.has(extra.id)) continue;
      if (!wasRestored(extra)) {
        check(home, extra.at, `開放之後才約的：${bookingText(extra)}`);
        continue;
      }
      const deleted = old
        .eventsOf(extra.id)
        .find(({ action }) => action === 'appointment_deleted');
      const deletedAt = timeOf(deleted?.['occurredAt']);
      add(home, '預約多了', {
        booking: extra,
        was:
          deletedAt === undefined
            ? '沒有，也沒有刪除紀錄'
            : `主管 ${when(deletedAt)} 按過刪除`,
        is: stateText(extra),
        touched: [deletedAt],
        suspect: deletedAt === undefined
      });
    }

    // ---- What his bookings say
    for (const booking of bookings) {
      const { other } = pairs.get(booking.id);
      if (!booking.readable || other === undefined || !other.readable) continue;
      const again = other.id !== booking.id;
      const named = (side, data) => ({
        ...data,
        consultantId: side.consultant(data['consultantId'])
      });
      const changed = (side, id, action) =>
        side.eventsOf(id).some((event) => event['action'] === action);
      const fields = differing(
        named(old, booking.data),
        named(restored, other.data),
        BOOKING_WORDS,
        BOOKING_ELSEWHERE
      ).filter(
        (field) =>
          // Only a new client is asked for it, so one of the two may lack it.
          !(
            again &&
            field === 'intakeNationality' &&
            (booking.data[field] ?? other.data[field]) !==
              (other.data[field] ?? booking.data[field])
          )
      );
      const here = again
        ? []
        : fields.filter(
            (field) =>
              CONTENT_ACTIONS[field] !== undefined &&
              changed(restored, other.id, CONTENT_ACTIONS[field]) &&
              !changed(old, booking.id, CONTENT_ACTIONS[field])
          );
      if (here.length > 0)
        check(
          home,
          booking.at,
          `開放之後改了${wordsOf(here, BOOKING_WORDS)}：${bookingText(booking)}`
        );
      const rest = fields.filter((field) => !here.includes(field));
      if (rest.length > 0)
        add(home, '預約內容', {
          booking,
          was: wordsOf(rest, BOOKING_WORDS),
          is: '不同',
          touched: [booking.changedAt],
          stamp: [booking.changedAt, other.changedAt]
        });
    }

    // ---- Whom to call
    const archived = isArchived(record);
    const contactRow = (field, reason, booking, is, extra = {}) =>
      add(home, field, {
        booking,
        was: field === '不用聯絡' ? '不用了' : REASON[reason],
        is,
        touched: roundChanges,
        ...extra
      });
    /** The result, the next day and who follows it; names are not shown. */
    const compareProgress = (reason, booking, mine, others, resourceId) => {
      const progress = (side, { contact, consultantId }) => [
        contact?.lastOutcome ?? null,
        contact?.nextCallOn ?? null,
        side.consultant(contactOwnerOf(contact, consultantId)) ?? null
      ];
      const was = progress(old, mine);
      const is = progress(restored, others);
      if (isDeepStrictEqual(was, is)) return;
      if (
        restored
          .eventsOf(resourceId)
          .some(({ action }) => CONTACT_ACTIONS.includes(action))
      ) {
        check(home, booking?.at, `開放之後又聯絡過：${REASON[reason]}`);
        return;
      }
      const words = ([outcome, nextCallOn, owner]) =>
        [
          outcome === null ? '還沒打' : (OUTCOME[outcome] ?? '看不懂的結果'),
          nextCallOn === null
            ? '沒有寫哪天再打'
            : `${nextCallOn.replaceAll('-', '/')} 再打`,
          owner === null ? '沒有人在追' : '有人在追'
        ].join('、');
      const differentOwner =
        was[2] !== is[2] && was[2] !== null && is[2] !== null;
      add(home, '聯絡進度', {
        booking,
        was: words(was),
        is: `${words(is)}${differentOwner ? '（在追的人不同）' : ''}`,
        touched: roundChanges,
        stamp: [mine.contact?.ownerConsultantId, mine.consultantId]
      });
    };

    const suppressed = { old: false, restored: false };
    for (const other of theirs)
      if (reasonOf(other, newRound, now) === 'cancelled')
        suppressed.restored = true;
    for (const booking of bookings) {
      if (!booking.readable) continue;
      const { other } = pairs.get(booking.id);
      const contacts = [booking, other].map((item) => item?.data['contact']);
      const parsed = contacts.map(parseContactRecord);
      if (
        contacts.some(
          (contact, index) =>
            contact !== undefined &&
            contact !== null &&
            parsed[index] === undefined
        ) &&
        !(other !== undefined && isDeepStrictEqual(...contacts))
      ) {
        add(home, '讀不懂', {
          booking,
          was: parsed[0] === undefined ? '聯絡紀錄讀不懂' : '聯絡紀錄讀得懂',
          is: parsed[1] === undefined ? '讀不懂' : '讀得懂',
          touched: roundChanges,
          stamp: [booking.changedAt, other?.changedAt ?? null]
        });
        continue;
      }
      const reason = archived ? undefined : reasonOf(booking, oldRound, now);
      if (reason === 'cancelled') suppressed.old = true;
      const there =
        other === undefined ? undefined : reasonOf(other, newRound, now);
      if (reason === undefined) {
        // Told already; the restored booking still asks for the call.
        if (
          (there === 'cancelled' || there === 'rescheduled') &&
          sameState(booking, other) &&
          !archived
        )
          contactRow('不用聯絡', there, booking, REASON[there]);
        continue;
      }
      if (there === reason) {
        if (reason === 'cancelled' || reason === 'rescheduled')
          compareProgress(
            reason,
            booking,
            {
              contact: parsed[0],
              consultantId: booking.data['consultantId']
            },
            { contact: parsed[1], consultantId: other.data['consultantId'] },
            other.id
          );
        continue;
      }
      // Handled in the new database since, by its own events.
      const events = other === undefined ? [] : restored.eventsOf(other.id);
      const passed =
        other !== undefined &&
        !sameState(other, booking) &&
        statesOf(restored, other).some((state) => sameState(state, booking));
      const handled =
        reason === 'undecided'
          ? movedOn ||
            events.some(({ action }) => action === 'follow_up_decided')
          : passed ||
            events.some(
              ({ action, after }) =>
                CONTACT_ACTIONS.includes(action) && after?.['open'] === false
            );
      if (!handled)
        contactRow(
          '要聯絡',
          reason,
          booking,
          there === undefined ? '沒有' : REASON[there],
          unsettled.has(booking.id)
            ? { note: '先補這一筆預約；補好再跑一次，這一列會自己不見' }
            : {}
        );
    }

    // ---- Whether he has to come back
    if (oldRound.unreadable || newRound.unreadable) {
      const stored = (side, ids) => ids.map((id) => side.states.get(id)?.data);
      if (!isDeepStrictEqual(stored(old, oldIds), stored(restored, newIds)))
        add(home, '讀不懂', {
          was: oldRound.unreadable ? '回診狀態讀不懂' : roundText(oldRound),
          is: newRound.unreadable ? '回診狀態讀不懂' : roundText(newRound),
          touched: roundChanges,
          stamp: roundChanges
        });
    } else if (!movedOn && !archived) {
      const decisions = theirs
        .flatMap(({ id }) => restored.eventsOf(id))
        .filter(({ action }) => action === 'follow_up_decided');
      const saidHere = decisions
        .flatMap(({ before, after }) => [before, after])
        .some(
          (state) =>
            state?.['followUpStatus'] ===
              (oldRound.answer === 'no' ? 'not_required' : 'required') &&
            (oldRound.answer === 'no' ||
              (state['dueAt'] ?? null) === oldRound.due)
        );
      // Booked since the opening, for a client the old one knows nothing of.
      const bookedHere =
        newRound.answer === 'booked' &&
        !old.bookings.has(newRound.bookedId) &&
        !taken.has(newRound.bookedId);
      // The doctor's instruction is only in the old database.
      const waiting = newRound.undecided.filter(
        (id) => pairedWith.get(id)?.status === 'completed'
      );
      const oldWants = oldRound.answer !== 'no';
      const newWants = newRound.answer !== 'no';
      if (oldRound.undecided.length > 0 || saidHere) {
        // Ask the doctor first, or decided here since.
      } else if (
        waiting.length > 0 ||
        (oldWants !== newWants && (newWants ? !bookedHere : newRound.decidable))
      )
        add(home, '要不要回診', {
          was: roundText(oldRound),
          is: waiting.length > 0 ? '還沒登錄' : roundText(newRound),
          touched: roundChanges
        });
      else if (
        oldRound.answer === 'wanted' &&
        newRound.answer === 'wanted' &&
        oldRound.due !== newRound.due
      )
        add(home, '哪一天回診', {
          was: dueText(oldRound.due),
          is: dueText(newRound.due),
          touched: roundChanges
        });

      const call = ({ answer, callable, contact }, hidden) =>
        answer !== 'wanted' || !callable || hidden
          ? undefined
          : contact?.settledAt === undefined
            ? 'open'
            : 'settled';
      const wasCall = call(oldRound, suppressed.old);
      const isCall = isArchived(current)
        ? undefined
        : call(newRound, suppressed.restored);
      const closedHere = restored
        .eventsOf(newRound.sourceId)
        .some(
          ({ action, after }) =>
            CONTACT_ACTIONS.includes(action) && after?.['open'] === false
        );
      if (wasCall === 'open' && isCall === 'open')
        compareProgress(
          'unbooked',
          undefined,
          {
            contact: oldRound.contact,
            consultantId: old.bookings.get(oldRound.sourceId)?.data[
              'consultantId'
            ]
          },
          {
            contact: newRound.contact,
            consultantId: restored.bookings.get(newRound.sourceId)?.data[
              'consultantId'
            ]
          },
          newRound.sourceId
        );
      else if (
        wasCall === 'open' &&
        newRound.answer !== 'booked' &&
        !closedHere &&
        !saidHere &&
        // The instruction can be put right on the page: that row says so.
        !(newRound.answer === 'no' && newRound.decidable)
      )
        contactRow(
          '要聯絡',
          'unbooked',
          undefined,
          suppressed.restored ? REASON.cancelled : '沒有'
        );
      else if (wasCall === 'settled' && isCall === 'open')
        contactRow('不用聯絡', 'unbooked', undefined, REASON.unbooked);
    }

    // ---- The client himself
    const clientRow = (field, was, is, extra = {}) =>
      add(home, field, { was, is, touched: clientChanges, ...extra });
    for (const id of oldIds) {
      if (id === home) continue;
      // Merged in the old database: in the new one it is still a record of its
      // own, under its id or under the one it was given again.
      const apart = newIds.find(
        (other) =>
          other !== currentId &&
          restored.survivorOf(other) === other &&
          (other === id ||
            isSameClient(old.clients.get(id), restored.clients.get(other)))
      );
      if (apart !== undefined)
        clientRow('合併', `${id} 已經併進來`, `${apart} 還沒併`);
    }
    if (record === undefined) {
      // Only his bookings or his follow-up are left of him.
      if (current !== undefined)
        clientRow('客人資料', '沒有這位的資料', '有', { suspect: true });
      return;
    }
    const nobody = '沒有這位';
    const held = records.some(isHeld);
    const heldNow = newIds.some((id) => isHeld(restored.clients.get(id)));
    if (held !== heldNow)
      clientRow(
        '法律保全',
        held ? '有' : '沒有',
        current === undefined ? nobody : heldNow ? '有' : '沒有'
      );
    const mergedNow =
      currentId !== undefined && restored.survivorOf(currentId) !== currentId;
    if (mergedNow) {
      const here = restored.retention.some(
        ({ action, result }) =>
          action === 'confirm_identity' &&
          result?.['provisionalPatientId'] === currentId
      );
      const into = restored.survivorOf(currentId);
      if (here) check(home, undefined, `開放之後併進 ${into}`);
      else clientRow('合併', '沒有合併', `已經併進 ${into}`);
      return;
    }
    if (archived !== isArchived(current) && (archived || current !== undefined))
      clientRow(
        '封存',
        archived ? '已封存' : '沒有封存',
        current === undefined ? nobody : archived ? '沒有封存' : '已封存'
      );
    const flag = (item) =>
      textOf(item?.data['patientFlaggedAt']) === undefined
        ? '沒有'
        : `有（${textOf(item.data['patientFlagReason']) ?? '沒有寫原因'}）`;
    if (flag(record) !== flag(current))
      clientRow(
        '注意標記',
        flag(record),
        current === undefined ? nobody : flag(current)
      );
    if (current === undefined) return;
    const pending = (item) => item.data['identityReviewRequired'] === true;
    if (pending(record) !== pending(current))
      clientRow(
        '待確認',
        pending(record) ? '還沒確認' : '確認過了',
        pending(current) ? '還沒確認' : '確認過了'
      );
    const fields = differing(
      record.data,
      current.data,
      CLIENT_WORDS,
      CLIENT_ELSEWHERE
    );
    if (fields.length > 0)
      clientRow('客人資料', wordsOf(fields, CLIENT_WORDS), '不同', {
        stamp: [record.changedAt, current.changedAt]
      });
  };

  // ---- Every client

  const oldGroups = Map.groupBy(old.clientIds, (id) => old.survivorOf(id));
  const newGroups = Map.groupBy(
    [...restored.clientIds].filter((id) => homes.has(id)),
    (id) => homes.get(id)
  );
  for (const [home, ids] of oldGroups)
    compareClient(home, ids, newGroups.get(home) ?? []);
  for (const [id, reason] of unsure)
    add(old.survivorOf(id), '認不出', {
      was: reason,
      is: '請人對照姓名、電話、生日',
      touched: []
    });

  // Clients of the new database that the old one does not have.
  for (const id of restored.clientIds) {
    if (homes.has(id) || restored.survivorOf(id) !== id) continue;
    const record = restored.clients.get(id);
    const bookings = restored.bookingsOf(id);
    if (
      record === undefined ? !bookings.some(wasRestored) : !wasRestored(record)
    ) {
      for (const booking of bookings)
        check(id, booking.at, `開放之後的新客人：${bookingText(booking)}`);
      continue;
    }
    // Deleted for good under this id, or under the one he had been merged into.
    const goneAs = new Set([id]);
    for (const { action, patientId, result } of old.retention)
      if (
        action === 'confirm_identity' &&
        goneAs.has(result?.['provisionalPatientId'])
      )
        goneAs.add(patientId);
    const deleted = old.retention.find(
      ({ action, patientId }) =>
        action === 'permanent_delete' && goneAs.has(patientId)
    );
    const deletedAt = timeOf(deleted?.['at']);
    const has = `還在，有 ${bookings.length} 筆預約`;
    if (deletedAt === undefined)
      add(id, '客人資料', {
        was: '沒有這位，也沒有刪除紀錄',
        is: has,
        touched: [],
        suspect: true
      });
    else
      add(id, '已永久刪除', {
        was: `主管 ${when(deletedAt)} 永久刪除了`,
        is: has,
        touched: [deletedAt]
      });
  }

  const left = rows.filter(({ zone }) => zone !== 'signed');
  const used = new Set(rows.map(({ code }) => code));
  return {
    result:
      oldGroups.size + restored.clientIds.size === 0 ||
      left.some(({ zone }) => zone === 'unreadable')
        ? 'not_verified'
        : left.length > 0
          ? 'open'
          : 'passed',
    clients: oldGroups.size,
    rows,
    checks,
    unusedCodes: [...signed].filter((code) => !used.has(code)).length
  };
}

// ---- The file --------------------------------------------------------------

const ZONES = [
  [
    'redo',
    '照舊的補',
    '每一列怎麼補，看還原手冊那張表裡名稱一樣的那一列。補完再跑一次，補好的會自己不見。'
  ],
  [
    'suspect',
    '可能是舊的壞了，先不要補',
    '決策者一列一列決定：用舊的（照手冊那張表補）、用新的（簽收）、兩邊都不對（打電話問客人，再簽收）。'
  ],
  [
    'unreadable',
    '讀不懂、認不出',
    '照手冊「舊資料庫讀不到」那一段，用日曆和紙本對這幾位，再簽收。'
  ],
  [
    'visit',
    '那次看診，系統補不進去',
    '可以整張簽一次：紙上寫筆數，只算這一次列出來的代碼。'
  ],
  ['signed', '已簽收', undefined]
];

const byTime = (left, right) =>
  (left.at ?? Infinity) - (right.at ?? Infinity) ||
  left.client.localeCompare(right.client);
/** Clients in the order of their first visit; one client stays together. */
function byClient(rows) {
  return [...Map.groupBy(rows, ({ client }) => client)]
    .map(([client, own]) => ({
      client,
      own,
      at: Math.min(...own.map(({ at }) => at ?? Infinity))
    }))
    .toSorted(byTime);
}

export function reportText(comparison, options) {
  const { rows, checks, clients } = comparison;
  const count = (zone) => rows.filter((row) => row.zone === zone).length;
  const lines = [
    '客人比對',
    `比對的時間：${when(Date.parse(options.now))}（台北時間）`,
    `舊的資料庫：${options.old}　新的資料庫：${options.new}　還原到：${when(Date.parse(options.since))}`,
    `壞掉的資料：${
      options.damaged.length === 0
        ? '決策者寫「沒有」'
        : `${options.damaged
            .map(
              (kind) =>
                ({
                  bookings: '預約',
                  'follow-ups': '回診',
                  clients: '客人資料'
                })[kind]
            )
            .join('、')}，從 ${when(Date.parse(options.damagedSince))} 開始`
    }`,
    `比了 ${clients} 位客人。${ZONES.map(([zone, title]) => `${title} ${count(zone)} 筆`).join('；')}。`,
    '',
    '這份檔案有客人編號和看診時間，算個人資料：不貼進任何聊天，不交給 AI 讀；刪舊的資料庫時一起刪。'
  ];
  for (const [zone, title, advice] of ZONES) {
    const own = rows.filter((row) => row.zone === zone);
    lines.push('', `【${title}】${own.length} 筆`);
    if (own.length === 0) continue;
    if (advice !== undefined) lines.push(advice);
    for (const { client, own: list } of byClient(own)) {
      lines.push('', `客人 ${client}`);
      for (const row of list.toSorted(
        (left, right) =>
          FIELD_ORDER.indexOf(left.field) - FIELD_ORDER.indexOf(right.field) ||
          (left.at ?? 0) - (right.at ?? 0)
      ))
        lines.push(
          `  ${row.code}　${row.field}${row.booking === undefined ? '' : `　${row.booking}`}　舊的：${row.was}　新的：${row.is}${row.note === undefined ? '' : `（${row.note}）`}`
        );
    }
    if (zone === 'visit')
      lines.push(
        '',
        '整張簽一次的，把下面這幾行放進簽收檔：',
        ...own.map(({ code }) => code)
      );
  }
  lines.push('', `【只供核對，不用簽】${checks.length} 筆`);
  for (const { client, own } of byClient(checks)) {
    lines.push('', `客人 ${client}`);
    for (const { text } of own.toSorted(byTime)) lines.push(`  ${text}`);
  }
  return `${lines.join('\n')}\n`;
}

// ---- The command -----------------------------------------------------------

const REQUIRED = [
  '--project',
  '--old',
  '--new',
  '--since',
  '--damaged',
  '--out'
];
const OPTIONAL = ['--damaged-since', '--signed'];
const USAGE = `Usage: --project <id> --old <database> --new <database> --since <UTC> --damaged none|${DAMAGE_KINDS.join(',')} [--damaged-since <UTC>] --out <file> [--signed <file>]`;

export function parse(argv, now) {
  const values = {};
  for (let i = 0; i < argv.length; i += 2) {
    const value = argv[i + 1] ?? '';
    if (
      ![...REQUIRED, ...OPTIONAL].includes(argv[i]) ||
      Object.hasOwn(values, argv[i])
    )
      throw new Error(`Unexpected argument (not shown). ${USAGE}`);
    if (value === '' || value.startsWith('--')) throw new Error(USAGE);
    values[argv[i]] = value;
  }
  if (REQUIRED.some((flag) => !(flag in values))) throw new Error(USAGE);
  if (!isIsolatedC1ProjectId(values['--project']))
    throw new Error('--project must be an isolated C1 project id.');
  if (values['--old'] === values['--new'])
    throw new Error('--old and --new are the same database.');
  const time = (flag) => {
    const value = values[flag];
    if (!isUtcIsoTimestamp(value) || !(Date.parse(value) <= Date.parse(now)))
      throw new Error(
        `${flag} must be a past UTC time such as 2026-09-14T00:00:00Z.`
      );
    return new Date(value).toISOString();
  };
  const since = time('--since');
  const damaged =
    values['--damaged'] === 'none' ? [] : values['--damaged'].split(',');
  if (
    damaged.some(
      (kind, index) =>
        !DAMAGE_KINDS.includes(kind) || damaged.indexOf(kind) !== index
    )
  )
    throw new Error(
      `--damaged must be none, or any of ${DAMAGE_KINDS.join(',')}.`
    );
  if (damaged.length > 0 !== '--damaged-since' in values)
    throw new Error(
      '--damaged-since is needed with --damaged, and has no meaning with none.'
    );
  const damagedSince = damaged.length > 0 ? time('--damaged-since') : undefined;
  if (damagedSince !== undefined && damagedSince < since)
    throw new Error(
      '--damaged-since is before --since, so the restored data is damaged too. Restore an earlier time.'
    );
  return {
    project: values['--project'],
    old: values['--old'],
    new: values['--new'],
    since,
    damaged,
    ...(damagedSince === undefined ? {} : { damagedSince }),
    out: outsideRepository(values['--out']),
    ...('--signed' in values ? { signed: values['--signed'] } : {})
  };
}

/** One code a line; empty lines and lines that start with # say nothing. */
export function signedCodes(text) {
  const codes = new Set();
  for (const [index, line] of text.split('\n').entries()) {
    const code = line.trim();
    if (code === '' || code.startsWith('#')) continue;
    if (!/^[0-9a-f]{12}$/u.test(code))
      throw new Error(
        `Line ${index + 1} of the signed file is not a code (not shown).`
      );
    codes.add(code);
  }
  return codes;
}

/** Compares, writes the file and returns the line for the log: counts only. */
export async function runClientCompare(old, restored, options, signed) {
  const record = 'recovery_client_compare';
  let read;
  try {
    read = await readBoth(old, restored, options.since);
  } catch (error) {
    if (!(error instanceof UnreadableDatabase)) throw error;
    return {
      record,
      result: 'not_verified',
      unreadable: error.side,
      code: error.code
    };
  }
  const settings = { ...options, now: read.readTime, signed };
  const comparison = compareClients(read.old, read.restored, settings);
  const text = reportText(comparison, settings);
  // Never overwrites: what people signed refers to an earlier file.
  writeFileSync(options.out, text, { flag: 'wx', mode: 0o600 });
  const tally = (key) =>
    Object.fromEntries(
      [...Map.groupBy(comparison.rows, (row) => row[key])].map(
        ([name, own]) => [name, own.length]
      )
    );
  return {
    record,
    result: comparison.result,
    readTime: read.readTime,
    clients: comparison.clients,
    zones: tally('zone'),
    fields: tally('field'),
    checks: comparison.checks.length,
    unusedCodes: comparison.unusedCodes,
    fileSha256: createHash('sha256').update(text).digest('hex')
  };
}

async function main() {
  const options = parse(process.argv.slice(2), new Date().toISOString());
  if ((process.env['FIRESTORE_EMULATOR_HOST'] ?? '').trim() !== '')
    throw new Error('Refusing to run: FIRESTORE_EMULATOR_HOST is set.');
  const signed =
    options.signed === undefined
      ? new Set()
      : signedCodes(readFileSync(options.signed, 'utf8'));
  const { openFirestore } = await import('./firestore-database.mjs');
  // The databases named on the command line, whatever the shell is set to.
  const [old, restored] = [options.old, options.new].map((database) =>
    openFirestore(options.project, { FIRESTORE_DATABASE_ID: database })
  );
  const summary = await runClientCompare(old, restored, options, signed);
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  if (summary.result !== 'passed') process.exitCode = 1;
}

if (isDirectRun(import.meta.url))
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
