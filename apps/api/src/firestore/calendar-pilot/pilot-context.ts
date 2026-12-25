import { CalendarPilotConfigurationRecordSchema } from '@beauessence/contracts';
import type { Firestore } from 'firebase-admin/firestore';

import type { ScheduleRepositoryPort } from '../../schedule/schedule.repository-port.js';
import { CALENDAR_PILOT_COLLECTIONS } from './collections.js';
import { type ConfigurationRecord, documentData } from './records.js';

/** What every Calendar pilot operation needs from the repository that owns it. */
export interface CalendarPilotContext {
  readonly db: Firestore;
  readonly schedules: ScheduleRepositoryPort;
  /** The gate `POST /v1/schedule/publish` runs: throws while bookings are off. */
  readonly assertScheduleWritable: (nowUtc: string) => void;
}

export function configurationRef(context: CalendarPilotContext) {
  return context.db
    .collection(CALENDAR_PILOT_COLLECTIONS.configuration)
    .doc('active');
}

export async function readConfiguration(
  context: CalendarPilotContext
): Promise<ConfigurationRecord> {
  return documentData(
    CalendarPilotConfigurationRecordSchema,
    await configurationRef(context).get()
  );
}
