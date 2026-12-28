import type { Firestore, Transaction } from 'firebase-admin/firestore';

import { deleteAppointmentIdempotency } from '../../idempotency/appointment-idempotency.js';
import { assertUnchangedSince } from '../changed-since-deletion.js';
import type { BookingContext } from './booking-context.js';
import { COLLECTIONS } from './collections.js';
import { deleteAppointment } from './delete-appointment.js';

export interface RedoAppointmentDeletionCommand {
  readonly appointmentId: string;
  /** The audit event of the first deletion, and what it says. */
  readonly redoOf: string;
  readonly deletedAt: string;
  readonly reasonCode: string;
  readonly actorRef: string;
  readonly authorizedByRef: string;
  readonly now: string;
  /** `false` goes through the same deletion and writes nothing. */
  readonly apply: boolean;
}

class Rehearsed extends Error {}

/**
 * Deletes again one booking whom a restored backup brought back
 * (OWNER-ANSWERS-2026-12-28), by the same rules as the first time: a legal hold
 * still refuses. `false` when the booking is not there, which is what a finished
 * run finds. Not a route: only the owner-approved script of the restore runbook
 * calls it.
 */
export async function redoAppointmentDeletion(
  booking: BookingContext,
  command: RedoAppointmentDeletionCommand
): Promise<boolean> {
  const { appointmentId, actorRef, redoOf, reasonCode } = command;
  const ref = booking.db
    .collection(COLLECTIONS.appointments)
    .doc(appointmentId);
  if (!(await ref.get()).exists) return false;
  // Rolls back at the very end, so a rehearsal meets every refusal.
  const rehearsal = Object.create(booking.db, {
    runTransaction: {
      value: (work: (transaction: Transaction) => Promise<unknown>) =>
        booking.db.runTransaction(async (transaction) => {
          await work(transaction);
          throw new Rehearsed();
        })
    }
  }) as Firestore;
  try {
    await deleteAppointment(
      command.apply ? booking : { ...booking, db: rehearsal },
      {
        appointmentId,
        requestedAt: command.now,
        audit: {
          actorId: actorRef,
          // Run by a maintainer from the runbook, not by a signed-in role.
          actorRole: 'restore_runbook',
          // Who said so; the event has no other place for it.
          correlationId: `redo_${command.authorizedByRef}`.slice(0, 128),
          source: 'system',
          reasonCode,
          policyVersion: null
        },
        idempotency: deleteAppointmentIdempotency({
          key: `redo_${redoOf}`.slice(0, 128),
          actorId: actorRef,
          appointmentId,
          reasonCode
        })
      },
      {
        reauthenticated: false,
        // The first read of the transaction, so nothing changes in between.
        confirm: async (transaction) => {
          const document = await transaction.get(ref);
          assertUnchangedSince([document.data()], command.deletedAt);
          return { reauthenticated: false };
        }
      }
    );
  } catch (error) {
    if (!(error instanceof Rehearsed)) throw error;
  }
  return true;
}
