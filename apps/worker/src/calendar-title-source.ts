import type {
  DocumentReference,
  DocumentSnapshot,
  Firestore
} from 'firebase-admin/firestore';

import { formatClinicAppointmentTitle } from '@beauessence/domain';

import { CLINIC_COLLECTIONS } from './collections.js';

function documentFields(
  value: unknown
): Readonly<Record<string, unknown>> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  return value as Readonly<Record<string, unknown>>;
}

/** A record could not be read. Carries the store's code, never its message. */
export class CalendarTitleReadError extends Error {
  public constructor(public readonly code: unknown) {
    super('Calendar title record could not be read.');
    this.name = 'CalendarTitleReadError';
  }
}

export interface CalendarTitleSource {
  /**
   * Undefined when there is no title to give: the record is missing, archived
   * or unreadable, or cannot be formatted. Rejects with
   * `CalendarTitleReadError` only when a read itself failed, because another
   * attempt may then find the title.
   */
  titleFor(
    appointmentId: string,
    bookingKind?: string
  ): Promise<string | undefined>;
}

async function readDocument(
  reference: DocumentReference
): Promise<DocumentSnapshot> {
  try {
    return await reference.get();
  } catch (error) {
    throw new CalendarTitleReadError(
      (error as { readonly code?: unknown } | null | undefined)?.code
    );
  }
}

/** An unreadable list counts as none, and then the main item is what is left. */
const isItemList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((itemId) => typeof itemId === 'string');

/**
 * Read-only title lookup used only by the isolated C1 appointment test
 * calendar. Patient fields are formatted in memory and never stored in the
 * outbox or logged by this adapter.
 */
export class FirestoreCalendarTitleSource implements CalendarTitleSource {
  public constructor(private readonly db: Firestore) {}

  public async titleFor(
    appointmentId: string,
    bookingKindOverride?: string
  ): Promise<string | undefined> {
    try {
      const appointment = await readDocument(
        this.db.collection(CLINIC_COLLECTIONS.appointments).doc(appointmentId)
      );
      const appointmentData = documentFields(appointment.data());
      if (!appointment.exists || appointmentData === undefined)
        return undefined;

      const patientId = appointmentData['patientId'];
      if (typeof patientId !== 'string' || patientId.trim() === '')
        return undefined;

      const patient = await readDocument(
        this.db.collection(CLINIC_COLLECTIONS.patients).doc(patientId)
      );
      const patientData = documentFields(patient.data());
      if (
        !patient.exists ||
        patientData === undefined ||
        (patientData['archivedAt'] !== undefined &&
          patientData['archivedAt'] !== null)
      )
        return undefined;

      const bookingKind = bookingKindOverride ?? appointmentData['bookingKind'];
      if (typeof bookingKind !== 'string') return undefined;
      const { itemId, itemIds } = appointmentData;
      const name = patientData['name'];
      const phoneDigits = patientData['phoneDigits'];
      const birthMonthDay = patientData['birthMonthDay'];
      const patientNote = appointmentData['patientNote'];
      return formatClinicAppointmentTitle({
        bookingKind,
        ...(typeof itemId === 'string' ? { itemId } : {}),
        ...(isItemList(itemIds) ? { itemIds } : {}),
        ...(typeof name === 'string' ? { name } : {}),
        ...(typeof phoneDigits === 'string' ? { phoneDigits } : {}),
        ...(typeof birthMonthDay === 'string' ? { birthMonthDay } : {}),
        ...(typeof patientNote === 'string' ? { patientNote } : {})
      });
    } catch (error) {
      if (error instanceof CalendarTitleReadError) throw error;
      // Another attempt would find the same record, so the event keeps the
      // short title instead of staying off the calendar.
      return undefined;
    }
  }
}

export const NO_CALENDAR_TITLE: CalendarTitleSource = Object.freeze({
  titleFor: () => Promise.resolve(undefined)
});
