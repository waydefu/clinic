import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { getFirestore } from 'firebase-admin/firestore';

import { ApiSafetyModule } from '../firestore/api-safety.module.js';
import { CalendarPilotSessionGuard } from '../auth/calendar-pilot.guard.js';
import {
  CalendarPilotModule,
  defaultFirebaseApp,
  vitestWithoutFirestoreEmulator
} from '../calendar/calendar-pilot.module.js';
import { FirestoreBusinessDeliveryRepository } from '../firestore/business-delivery.repository.js';
import { FirestoreBusinessExportRepository } from '../firestore/business-delivery-export.repository.js';
import { FirestoreBusinessRetentionRepository } from '../firestore/business-delivery-retention.repository.js';
import { FirestoreBusinessTerminationRepository } from '../firestore/business-delivery-termination.repository.js';
import { BusinessExportApplicationService } from './business-export.application-service.js';
import { BusinessExportController } from './business-export.controller.js';
import { BusinessRetentionApplicationService } from './business-retention.application-service.js';
import { BusinessRetentionController } from './business-retention.controller.js';
import { BusinessTerminationApplicationService } from './business-termination.application-service.js';
import { BusinessTerminationController } from './business-termination.controller.js';
import { BusinessDeliveryApplicationService } from './business-delivery.application-service.js';
import {
  readBusinessDeliveryConfig,
  reportBusinessDeliveryAllowlistNotice
} from './business-delivery.config.js';
import { BusinessDeliveryController } from './business-delivery.controller.js';
import {
  BUSINESS_DELIVERY_APPLICATION,
  BUSINESS_EXPORT_APPLICATION,
  BUSINESS_RETENTION_APPLICATION,
  BUSINESS_TERMINATION_APPLICATION
} from './business-delivery.tokens.js';
import { SENSITIVE_OPERATION_GATE } from '../auth/step-up/step-up.tokens.js';
import type { SensitiveOperationGate } from '../auth/step-up/sensitive-operation-gate.js';
import {
  STRUCTURED_LOGGER,
  type StructuredLogger
} from '../platform/runtime/structured-logger.js';

/**
 * CP-03～07 business-delivery routes (ADR-0008～0011). Mounted in AppModule but inert
 * unless `readBusinessDeliveryConfig` finds a complete, approved
 * configuration; every route then still needs the manager staff session.
 */
@Module({
  imports: [CalendarPilotModule, ApiSafetyModule],
  controllers: [
    BusinessDeliveryController,
    BusinessExportController,
    BusinessRetentionController,
    BusinessTerminationController
  ],
  providers: [
    CalendarPilotSessionGuard,
    {
      provide: BUSINESS_DELIVERY_APPLICATION,
      inject: [SENSITIVE_OPERATION_GATE],
      useFactory: (gate: SensitiveOperationGate) => {
        const config = readBusinessDeliveryConfig(process.env);
        const clock = () => new Date().toISOString();
        if (!config.enabled || vitestWithoutFirestoreEmulator()) {
          // Disabled: no Firebase client is created; every route answers 404.
          return new BusinessDeliveryApplicationService(
            { enabled: false },
            {
              usageEventsBetween: () => Promise.reject(new Error('disabled')),
              hasStaffUsageCaptureGap: () =>
                Promise.reject(new Error('disabled')),
              milestoneState: () => Promise.reject(new Error('disabled')),
              acknowledge: () => Promise.reject(new Error('disabled')),
              correctLaunchDate: () => Promise.reject(new Error('disabled'))
            },
            {
              assertFresh: () => Promise.reject(new Error('disabled')),
              assertServerStepUp: () => Promise.reject(new Error('disabled'))
            },
            clock
          );
        }
        const app = defaultFirebaseApp();
        return new BusinessDeliveryApplicationService(
          config,
          new FirestoreBusinessDeliveryRepository(getFirestore(app)),
          gate,
          clock
        );
      }
    },
    {
      provide: BUSINESS_EXPORT_APPLICATION,
      inject: [SENSITIVE_OPERATION_GATE],
      useFactory: (gate: SensitiveOperationGate) => {
        const config = readBusinessDeliveryConfig(process.env);
        const clock = () => new Date().toISOString();
        const refuse = () => Promise.reject(new Error('disabled'));
        if (!config.enabled || vitestWithoutFirestoreEmulator()) {
          // Disabled: no Firebase client is created; every route answers 404.
          return new BusinessExportApplicationService(
            { enabled: false },
            {
              create: refuse,
              get: refuse,
              list: refuse,
              download: refuse,
              revoke: refuse
            },
            { assertFresh: refuse, assertServerStepUp: refuse },
            clock
          );
        }
        const app = defaultFirebaseApp();
        return new BusinessExportApplicationService(
          config,
          new FirestoreBusinessExportRepository(getFirestore(app)),
          gate,
          clock
        );
      }
    },
    {
      provide: BUSINESS_RETENTION_APPLICATION,
      inject: [SENSITIVE_OPERATION_GATE],
      useFactory: (gate: SensitiveOperationGate) => {
        const config = readBusinessDeliveryConfig(process.env);
        const clock = () => new Date().toISOString();
        const refuse = () => Promise.reject(new Error('disabled'));
        if (!config.enabled || vitestWithoutFirestoreEmulator()) {
          return new BusinessRetentionApplicationService(
            { enabled: false },
            {
              archive: refuse,
              restore: refuse,
              confirmArchivedIdentity: refuse,
              identityCandidates: refuse,
              permanentlyDelete: refuse,
              setLegalHold: refuse,
              pendingDeletion: refuse,
              searchPatients: refuse,
              identityReviews: refuse
            },
            { assertFresh: refuse, assertServerStepUp: refuse },
            clock
          );
        }
        const app = defaultFirebaseApp();
        return new BusinessRetentionApplicationService(
          config,
          new FirestoreBusinessRetentionRepository(getFirestore(app)),
          gate,
          clock
        );
      }
    },
    {
      provide: BUSINESS_TERMINATION_APPLICATION,
      inject: [STRUCTURED_LOGGER, SENSITIVE_OPERATION_GATE],
      useFactory: (logger: StructuredLogger, gate: SensitiveOperationGate) => {
        const config = readBusinessDeliveryConfig(process.env);
        const clock = () => new Date().toISOString();
        const refuse = () => Promise.reject(new Error('disabled'));
        if (!config.enabled || vitestWithoutFirestoreEmulator()) {
          return new BusinessTerminationApplicationService(
            { enabled: false },
            {
              create: refuse,
              get: refuse,
              list: refuse,
              acknowledge: refuse,
              close: refuse,
              cancel: refuse
            },
            { assertFresh: refuse, assertServerStepUp: refuse },
            clock
          );
        }
        const app = defaultFirebaseApp();
        return new BusinessTerminationApplicationService(
          config,
          new FirestoreBusinessTerminationRepository(getFirestore(app), logger),
          gate,
          clock
        );
      }
    }
  ]
})
export class BusinessDeliveryModule implements OnModuleInit {
  public constructor(
    @Inject(STRUCTURED_LOGGER) private readonly logger: StructuredLogger
  ) {}

  /**
   * The routes fail closed (404) when the maintenance allowlist is unusable.
   * Say so once at startup, without the payload, so it is not a silent 404.
   */
  public onModuleInit(): void {
    reportBusinessDeliveryAllowlistNotice(process.env, this.logger);
  }
}
