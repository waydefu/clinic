import { randomUUID } from 'node:crypto';

import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

import { isDirectRun } from './direct-run.mjs';
import { isUtcIsoTimestamp } from '../apps/web/public/vendor/domain/timestamp.js';
import { ISOLATED_C1_PROJECT_ID } from './internal-test-c1-identity.mjs';

export const C1_CALENDAR_SYNC_PROJECT = ISOLATED_C1_PROJECT_ID;
export const C1_CALENDAR_SYNC_SOURCE_ID = 'c1_synthetic_calendar';
// CALENDAR-EXPIRY-2026-12-23 ceiling; the runbooks name this constant as the C1 limit.
export const C1_CALENDAR_SYNC_MAX_EXPIRES_AT = '2027-03-31T04:51:37Z';
const BOOTSTRAP_MAX_LIFETIME_MS = 31 * 24 * 60 * 60 * 1000;

function utc(value, name) {
  if (!isUtcIsoTimestamp(value))
    throw new Error(`${name} must be an exact UTC timestamp.`);
  return value;
}

function planC1CalendarSync(environment, now) {
  if (environment['GOOGLE_CLOUD_PROJECT'] !== C1_CALENDAR_SYNC_PROJECT)
    throw new Error(
      'Refusing C1 Calendar sync bootstrap outside the isolated project.'
    );
  if (environment['C1_CALENDAR_SYNC_BOOTSTRAP_CONFIRM'] !== 'YES')
    throw new Error(
      'C1 Calendar sync bootstrap requires explicit confirmation.'
    );
  const sourceSha = environment['C1_CALENDAR_SYNC_AUTHORITY_SHA'];
  if (typeof sourceSha !== 'string' || !/^[a-f0-9]{40}$/u.test(sourceSha))
    throw new Error('C1 Calendar sync bootstrap requires an exact source SHA.');
  const expiresAt = utc(
    environment['C1_CALENDAR_SYNC_EXPIRES_AT'],
    'C1_CALENDAR_SYNC_EXPIRES_AT'
  );
  const nowMs = now.getTime();
  const expiresAtMs = Date.parse(expiresAt);
  if (expiresAtMs <= nowMs)
    throw new Error('C1 Calendar sync expiry must be future.');
  const occurredAt = now.toISOString();
  return {
    sourceSha,
    configuration: {
      activeSourceId: C1_CALENDAR_SYNC_SOURCE_ID,
      previousSourceId: null,
      version: 1,
      expiresAt,
      health: 'idle',
      lastSuccessfulSyncAt: null,
      nextScheduledSyncAt: null,
      inboundEnabled: true,
      outboundEnabled: true,
      workerLeaseOwner: null,
      workerLeaseExpiresAt: null,
      synthetic: true,
      sourceSha,
      createdAt: occurredAt
    },
    source: {
      displayName: 'C1 synthetic Calendar',
      enabled: true,
      state: 'active',
      syncToken: null,
      lastSyncedAt: null,
      lastFullSyncAt: null,
      lastErrorCode: null,
      synthetic: true,
      sourceSha,
      createdAt: occurredAt
    },
    audit: {
      action: 'c1_calendar_sync_bootstrapped',
      sourceId: C1_CALENDAR_SYNC_SOURCE_ID,
      sourceSha,
      occurredAt
    }
  };
}

export function planC1CalendarSyncBootstrap(environment, now = new Date()) {
  const plan = planC1CalendarSync(environment, now);
  if (
    Date.parse(plan.configuration.expiresAt) - now.getTime() >
    BOOTSTRAP_MAX_LIFETIME_MS
  )
    throw new Error('C1 Calendar sync expiry must be no more than 31 days.');
  return plan;
}

export async function bootstrapC1CalendarSync(environment = process.env) {
  const plan = planC1CalendarSyncBootstrap(environment);
  if (getApps().length === 0)
    initializeApp({ projectId: C1_CALENDAR_SYNC_PROJECT });
  const db = getFirestore();
  const configurationRef = db
    .collection('calendar_pilot_configuration')
    .doc('active');
  const sourceRef = db
    .collection('calendar_pilot_sources')
    .doc(C1_CALENDAR_SYNC_SOURCE_ID);
  const auditRef = db
    .collection('calendar_pilot_audit_events')
    .doc(randomUUID());

  await db.runTransaction(async (transaction) => {
    const [configuration, source] = await Promise.all([
      transaction.get(configurationRef),
      transaction.get(sourceRef)
    ]);
    if (configuration.exists || source.exists)
      throw new Error('C1 Calendar sync bootstrap refuses to overwrite state.');
    transaction.create(configurationRef, plan.configuration);
    transaction.create(sourceRef, plan.source);
    transaction.create(auditRef, plan.audit);
  });
  return {
    projectId: C1_CALENDAR_SYNC_PROJECT,
    sourceId: C1_CALENDAR_SYNC_SOURCE_ID,
    sourceSha: plan.sourceSha
  };
}

function requiredText(environment, name) {
  const value = environment[name];
  if (typeof value !== 'string' || value.trim() === '')
    throw new Error(`${name} is required for C1 Calendar sync renewal.`);
  return value.trim();
}

// Mirrors hasCalendarPilotWorkerLease in packages/contracts (parity-tested);
// the contracts package is not resolvable from scripts at runtime.
export function hasCalendarPilotWorkerLease(configuration) {
  return (
    configuration['workerLeaseOwner'] != null ||
    configuration['workerLeaseExpiresAt'] != null
  );
}

export function planC1CalendarSyncRenewal(environment, now = new Date()) {
  // Not held to 31 days: the approved ceiling below is the limit for a renewal.
  const plan = planC1CalendarSync(environment, now);
  // Date.parse keeps milliseconds only, so finer digits would slip past the ceiling.
  if (/\.\d{4,}/u.test(plan.configuration.expiresAt))
    throw new Error(
      'C1_CALENDAR_SYNC_EXPIRES_AT allows at most millisecond precision.'
    );
  const expectedVersion = environment['C1_CALENDAR_SYNC_EXPECTED_VERSION'];
  if (typeof expectedVersion !== 'string' || !/^\d+$/u.test(expectedVersion))
    throw new Error(
      'C1_CALENDAR_SYNC_EXPECTED_VERSION must be the version read before renewal.'
    );
  if (
    Date.parse(plan.configuration.expiresAt) >
    Date.parse(C1_CALENDAR_SYNC_MAX_EXPIRES_AT)
  )
    throw new Error(
      `C1 Calendar sync renewal cannot pass the approved ceiling ${C1_CALENDAR_SYNC_MAX_EXPIRES_AT}.`
    );
  return {
    sourceSha: plan.sourceSha,
    expiresAt: plan.configuration.expiresAt,
    expectedVersion: Number(expectedVersion),
    restoreSwitches: environment['C1_CALENDAR_SYNC_RESTORE_SWITCHES'] === 'YES',
    operator: requiredText(environment, 'C1_CALENDAR_SYNC_OPERATOR'),
    reason: requiredText(environment, 'C1_CALENDAR_SYNC_RENEW_REASON')
  };
}

export function assertC1CalendarSyncRenewable(configuration, source, plan) {
  if (!configuration.exists || !source.exists)
    throw new Error('C1 Calendar sync renewal requires existing state.');
  const config = configuration.data();
  const sourceData = source.data();
  if (
    config['synthetic'] !== true ||
    config['activeSourceId'] !== C1_CALENDAR_SYNC_SOURCE_ID ||
    sourceData['synthetic'] !== true
  )
    throw new Error('C1 Calendar sync renewal refuses non-C1 state.');
  if (hasCalendarPilotWorkerLease(config))
    throw new Error('C1 Calendar sync renewal refuses a held worker lease.');
  const expiresAt = config['expiresAt'];
  if (typeof expiresAt !== 'string' || !isUtcIsoTimestamp(expiresAt))
    throw new Error(
      'C1 Calendar sync renewal requires a valid current expiry.'
    );
  // The worker's expiry branch writes this same state whatever the switches
  // were, so a manual stop is indistinguishable; reopen only with consent.
  const restorable =
    config['health'] === 'expired' &&
    config['inboundEnabled'] === false &&
    config['outboundEnabled'] === false &&
    config['disabledAt'] == null;
  // Refuse before writing, so a failed reopen does not spend the ceiling.
  if (plan.restoreSwitches && !restorable)
    throw new Error(
      'C1_CALENDAR_SYNC_RESTORE_SWITCHES=YES needs health expired, both switches off and no disabledAt; nothing written.'
    );
  const requestedMs = Date.parse(plan.expiresAt);
  const currentMs = Date.parse(expiresAt);
  // With consent an unchanged expiry is allowed: reopen without extending.
  if (
    requestedMs < currentMs ||
    (requestedMs === currentMs && !plan.restoreSwitches)
  )
    throw new Error('C1 Calendar sync renewal must move expiry later.');
  if (config['version'] !== plan.expectedVersion)
    throw new Error(
      'C1 Calendar sync renewal refuses a version other than C1_CALENDAR_SYNC_EXPECTED_VERSION.'
    );
  return {
    previousExpiresAt: expiresAt,
    version: config['version'],
    previousHealth: config['health'] ?? null,
    previousInboundEnabled: config['inboundEnabled'] ?? null,
    previousOutboundEnabled: config['outboundEnabled'] ?? null,
    restoreSwitches: plan.restoreSwitches
  };
}

export async function renewC1CalendarSync(
  environment = process.env,
  now = new Date(),
  database = undefined
) {
  const plan = planC1CalendarSyncRenewal(environment, now);
  let db = database;
  if (db === undefined) {
    if (getApps().length === 0)
      initializeApp({ projectId: C1_CALENDAR_SYNC_PROJECT });
    db = getFirestore();
  }
  const configurationRef = db
    .collection('calendar_pilot_configuration')
    .doc('active');
  const sourceRef = db
    .collection('calendar_pilot_sources')
    .doc(C1_CALENDAR_SYNC_SOURCE_ID);
  const auditRef = db
    .collection('calendar_pilot_audit_events')
    .doc(randomUUID());

  // Version stays put, so these stay reviewable/dispatchable; shown for the record.
  const [pendingCandidates, queuedOutboxJobs] = await Promise.all([
    db
      .collection('calendar_pilot_candidates')
      .where('status', '==', 'pending')
      .count()
      .get(),
    db
      .collection('calendar_pilot_outbox')
      .where('status', 'in', ['pending', 'processing'])
      .count()
      .get()
  ]).then((snapshots) => snapshots.map((snapshot) => snapshot.data().count));
  process.stderr.write(
    `${JSON.stringify({ pendingCandidates, queuedOutboxJobs })}\n`
  );

  const current = await db.runTransaction(async (transaction) => {
    const [configuration, source] = await Promise.all([
      transaction.get(configurationRef),
      transaction.get(sourceRef)
    ]);
    const renewable = assertC1CalendarSyncRenewable(
      configuration,
      source,
      plan
    );
    // Expiry only: version is the source-generation fence (candidates, outbox).
    transaction.update(configurationRef, {
      expiresAt: plan.expiresAt,
      ...(renewable.restoreSwitches
        ? { inboundEnabled: true, outboundEnabled: true, health: 'idle' }
        : {})
    });
    transaction.create(auditRef, {
      action: 'c1_calendar_sync_renewed',
      sourceId: C1_CALENDAR_SYNC_SOURCE_ID,
      sourceSha: plan.sourceSha,
      occurredAt: now.toISOString(),
      previousExpiresAt: renewable.previousExpiresAt,
      expiresAt: plan.expiresAt,
      previousHealth: renewable.previousHealth,
      previousInboundEnabled: renewable.previousInboundEnabled,
      previousOutboundEnabled: renewable.previousOutboundEnabled,
      switchesRestored: renewable.restoreSwitches,
      operator: plan.operator,
      reason: plan.reason
    });
    return renewable;
  });

  const after = (await configurationRef.get()).data();
  if (after?.expiresAt !== plan.expiresAt || after?.version !== current.version)
    throw new Error('C1 Calendar sync renewal readback failed.');
  const readback = {
    expiresAt: after.expiresAt,
    version: after.version,
    health: after.health,
    inboundEnabled: after.inboundEnabled,
    outboundEnabled: after.outboundEnabled
  };
  if (after.inboundEnabled !== true || after.outboundEnabled !== true)
    throw new Error(
      `C1 Calendar sync expiry renewed, but sync is still disabled: ${JSON.stringify(readback)}`
    );
  return {
    projectId: C1_CALENDAR_SYNC_PROJECT,
    sourceId: C1_CALENDAR_SYNC_SOURCE_ID,
    ...readback,
    pendingCandidates,
    queuedOutboxJobs
  };
}

if (isDirectRun(import.meta.url)) {
  (process.argv.includes('--renew-expired')
    ? renewC1CalendarSync()
    : bootstrapC1CalendarSync()
  ).then(
    (result) => process.stdout.write(`${JSON.stringify(result)}\n`),
    (error) => {
      process.stderr.write(
        `${error instanceof Error ? error.message : 'Bootstrap failed.'}\n`
      );
      process.exitCode = 1;
    }
  );
}
