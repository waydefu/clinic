import { phoneNumberForms } from '@beauessence/domain/phone-booking-guard.node';
import type {
  DocumentSnapshot,
  Firestore,
  Transaction
} from 'firebase-admin/firestore';
import { FieldValue } from 'firebase-admin/firestore';

import { CALENDAR_PILOT_COLLECTIONS } from './calendar-pilot/collections.js';

/** Everything on a Calendar review card that says who the patient is. */
const PERSONAL_FIELDS = [
  'titlePrefill',
  'suggestedPatientId',
  'suggestedPatientName',
  'suggestionMethod'
] as const;
const OPEN_CARD: ReadonlySet<unknown> = new Set([
  'pending',
  'unmatched',
  'conflict'
]);

const compact = (name: unknown): string | undefined =>
  typeof name === 'string' && name.trim() !== ''
    ? name.normalize('NFKC').replace(/\s+/gu, '').toLowerCase()
    : undefined;

/**
 * Takes a person's details off the Calendar review cards when their records
 * are archived or deleted. The card itself stays, open or closed as it was:
 * staff still settle the event, and type the details themselves. Reads inside
 * the caller's transaction; run `apply` after its last read and count `size`
 * in its write limit.
 *
 * A card belongs to the person when it suggests one of the records, or when
 * its title has the phone, birthday and name of one. People may share a phone,
 * even with the same birthday, so another name leaves the card alone.
 */
export async function planReviewCardCleanupWithin(
  transaction: Transaction,
  db: Firestore,
  records: readonly DocumentSnapshot[],
  /** Closed cards keep only an id: it goes when the record itself does. */
  cards: 'open' | 'all'
): Promise<{ readonly size: number; readonly apply: () => void }> {
  const candidates = db.collection(CALENDAR_PILOT_COLLECTIONS.candidates);
  const found = new Map<string, DocumentSnapshot>();
  for (const record of records) {
    const suggested = await transaction.get(
      candidates.where('suggestedPatientId', '==', record.id)
    );
    for (const card of suggested.docs) found.set(card.id, card);

    const phone: unknown = record.data()?.['phoneDigits'];
    const birthMonthDay: unknown = record.data()?.['birthMonthDay'];
    if (typeof phone !== 'string' || !/^\d{8,20}$/.test(phone)) continue;
    const titled = await transaction.get(
      candidates.where('titlePrefill.phoneDigits', 'in', [
        ...phoneNumberForms(phone)
      ])
    );
    const name = compact(record.data()?.['name']);
    for (const card of titled.docs) {
      const title = card.get('titlePrefill') as Record<string, unknown>;
      if (title['birthMonthDay'] !== birthMonthDay) continue;
      if (name === undefined || compact(title['name']) === name)
        found.set(card.id, card);
    }
  }
  const affected = [...found.values()].filter(
    (card) =>
      cards === 'all' ||
      OPEN_CARD.has(card.get('status')) ||
      card.get('titlePrefill') !== undefined
  );
  return {
    size: affected.length,
    apply: () => {
      for (const card of affected)
        transaction.update(
          card.ref,
          Object.fromEntries(
            PERSONAL_FIELDS.map((field) => [field, FieldValue.delete()])
          )
        );
    }
  };
}
