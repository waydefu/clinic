import { Module } from '@nestjs/common';
import { applicationDefault } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

import { FreshReauthenticationVerifier } from '../../business-delivery/reauthentication.js';
import { CalendarPilotModule } from '../../calendar/calendar-pilot.module.js';
import { ApiSafetyModule } from '../../firestore/api-safety.module.js';
import {
  STRUCTURED_LOGGER,
  type StructuredLogger
} from '../../platform/runtime/structured-logger.js';
import { defaultFirebaseApp } from '../../platform/runtime/firebase-admin-app.js';
import { StepUpSessionGuard } from '../calendar-pilot.guard.js';
import { StaffStepUpController } from './staff-step-up.controller.js';
import { StaffStepUpService } from './staff-step-up.service.js';
import {
  readStepUpMode,
  stepUpEnrollmentOpen,
  stepUpKmsKeyName
} from './step-up-config.js';
import { KmsStepUpKeys } from './step-up-keys.js';
import { STAFF_STEP_UP_SERVICE } from './step-up.tokens.js';

/**
 * Staff step-up routes (STAFF-STEP-UP-2026-12-17). Enrollment is closed unless
 * `STAFF_STEP_UP_ENROLLMENT=true`; with no `STAFF_STEP_UP_KMS_KEY` the API
 * still starts and only enrollment and verification answer 503.
 */
@Module({
  imports: [CalendarPilotModule, ApiSafetyModule],
  controllers: [StaffStepUpController],
  providers: [
    StepUpSessionGuard,
    {
      provide: STAFF_STEP_UP_SERVICE,
      inject: [STRUCTURED_LOGGER],
      useFactory: (logger: StructuredLogger) => {
        const app = defaultFirebaseApp();
        const keyName = stepUpKmsKeyName(process.env);
        const project = (process.env['GOOGLE_CLOUD_PROJECT'] ?? '').trim();
        const keys =
          keyName === undefined || project === ''
            ? undefined
            : new KmsStepUpKeys({
                keyName,
                accessToken: async () => {
                  const token = await applicationDefault().getAccessToken();
                  return token.access_token;
                }
              });
        return new StaffStepUpService({
          db: getFirestore(app),
          mode: readStepUpMode(process.env),
          enrollmentOpen: stepUpEnrollmentOpen(process.env),
          keys,
          project,
          reauthentication: new FreshReauthenticationVerifier(getAuth(app)),
          nowUtc: () => new Date().toISOString(),
          logger
        });
      }
    }
  ]
})
export class StaffStepUpModule {}
