export type { CompletionActorRole } from './roles.js';

export type AppointmentStatus =
  | 'confirmed'
  | 'arrived'
  | 'cancellation_requested'
  | 'cancelled'
  | 'completed'
  | 'no_show';

export interface Appointment {
  readonly id: string;
  readonly patientId: string;
  readonly slotId: string;
  readonly status: AppointmentStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt?: string;
}
