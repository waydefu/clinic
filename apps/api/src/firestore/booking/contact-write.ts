import {
  parseContactRecord,
  planAppointmentContact,
  type AppointmentContactChange,
  type ChangeRequestedBy,
  type ContactRecord
} from '@beauessence/domain';
import type { DocumentSnapshot } from 'firebase-admin/firestore';

/**
 * The `contact` field to write with an appointment change (CONTACT-TASKS-2026-12-17),
 * or nothing. It is part of the caller's own `transaction.update` on the
 * appointment, so the contact and the change commit together or not at all.
 */
export function appointmentContactFields(input: {
  readonly document: DocumentSnapshot;
  readonly change: AppointmentContactChange;
  readonly requestedBy: ChangeRequestedBy;
  readonly now: string;
  readonly previousStartsAt?: string | undefined;
  readonly startsAt?: string | undefined;
}): { readonly contact: ContactRecord } | Record<string, never> {
  const record = planAppointmentContact({
    existing: parseContactRecord(input.document.data()?.['contact']),
    change: input.change,
    requestedBy: input.requestedBy,
    now: input.now,
    previousStartsAt: input.previousStartsAt,
    startsAt: input.startsAt
  });
  return record === undefined ? {} : { contact: record };
}
