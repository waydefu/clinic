// One-off C1 cleanup: candidates still listed for review whose sourceVersion
// predates the active calendar configuration cannot be rejected through the
// staff UI (the reject transaction returns 409 on a source-generation
// mismatch). This script marks exactly those candidates `superseded` in one
// transaction with an audit event. It never touches mirrors, sources,
// appointments or candidates from the current generation.
import { randomUUID } from 'node:crypto';

import { getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';

import { isDirectRun } from './direct-run.mjs';

const APPROVED_PROJECT = 'beauessence-clinic-stg-c1a01';
// Taipei 2026-12-16 23:59:59; covers the merged C1 window and its retest.
const APPROVED_EXPIRY = '2026-12-16T15:59:59Z';
const LISTED_STATUSES = ['pending', 'conflict', 'unmatched'];
const SUPERSEDED_REASON = 'stale_source_generation';
const AUDIT_ACTION = 'calendar_pilot_stale_candidates_superseded';
// Rejecting these kinds queues a calendar_projection_restore (see the reject
// transaction in calendar-pilot/review-candidate.ts); superseding them here
// would skip that restore and leave Calendar and the system permanently apart.
const RESTORE_ON_REJECT_KINDS = ['cancel_appointment', 'update_appointment'];

function assertNotExpired() {
  const now = Date.now();
  if (!Number.isFinite(now) || now >= Date.parse(APPROVED_EXPIRY))
    throw new Error('C1 stale-candidate cleanup authority has expired.');
}

function assertRequest({
  projectId,
  expectedCount,
  staleGeneration,
  currentGeneration
}) {
  if (projectId !== APPROVED_PROJECT)
    throw new Error(`Refusing to run outside ${APPROVED_PROJECT}.`);
  if (
    !Number.isInteger(expectedCount) ||
    expectedCount < 0 ||
    expectedCount > 100
  )
    throw new Error('Expected stale candidate count is invalid.');
  if (
    !Number.isInteger(staleGeneration) ||
    !Number.isInteger(currentGeneration) ||
    staleGeneration < 0 ||
    staleGeneration >= currentGeneration
  )
    throw new Error('Stale and current source generations are invalid.');
}

function isStale(candidate, staleGeneration) {
  return (
    LISTED_STATUSES.includes(candidate.status) &&
    candidate.sourceVersion === staleGeneration
  );
}

function tally(documents, field) {
  const counts = {};
  for (const document of documents) {
    const value = String(document.data()[field]);
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
}

export async function inspectStaleCandidates({
  db,
  projectId,
  expectedCount,
  staleGeneration,
  currentGeneration
}) {
  assertRequest({
    projectId,
    expectedCount,
    staleGeneration,
    currentGeneration
  });
  assertNotExpired();
  const [configurationDocument, listed] = await Promise.all([
    db.collection('calendar_pilot_configuration').doc('active').get(),
    db
      .collection('calendar_pilot_candidates')
      .where('status', 'in', LISTED_STATUSES)
      .get()
  ]);
  if (!configurationDocument.exists)
    throw new Error('CAL-PILOT configuration is missing.');
  if (configurationDocument.data().version !== currentGeneration)
    throw new Error('CAL-PILOT configuration generation drifted.');
  const stale = listed.docs.filter((document) =>
    isStale(document.data(), staleGeneration)
  );
  const byStatus = tally(stale, 'status');
  const byKind = tally(stale, 'kind');
  if (RESTORE_ON_REJECT_KINDS.some((kind) => byKind[kind] !== undefined))
    throw new Error(
      `Stale candidates include kinds that need a Calendar restore: ${JSON.stringify(byKind)}.`
    );
  if (stale.length !== expectedCount)
    throw new Error(
      `Stale candidate count is ${stale.length}, expected ${expectedCount}.`
    );
  return {
    candidateIds: stale.map((document) => document.id),
    byStatus,
    byKind
  };
}

export async function supersedeStaleCandidates({
  db,
  projectId,
  expectedCount,
  staleGeneration,
  currentGeneration,
  auditId = randomUUID(),
  occurredAt = new Date().toISOString()
}) {
  if (expectedCount < 1)
    throw new Error('Apply requires at least one expected candidate.');
  const inspection = await inspectStaleCandidates({
    db,
    projectId,
    expectedCount,
    staleGeneration,
    currentGeneration
  });
  const configRef = db.collection('calendar_pilot_configuration').doc('active');
  const auditRef = db.collection('calendar_pilot_audit_events').doc(auditId);

  await db.runTransaction(async (transaction) => {
    assertNotExpired();
    const configurationDocument = await transaction.get(configRef);
    if (
      !configurationDocument.exists ||
      configurationDocument.data().version !== currentGeneration
    )
      throw new Error(
        'CAL-PILOT configuration changed during the transaction.'
      );
    const candidateDocuments = await Promise.all(
      inspection.candidateIds.map((candidateId) =>
        transaction.get(
          db.collection('calendar_pilot_candidates').doc(candidateId)
        )
      )
    );
    for (const document of candidateDocuments) {
      if (!document.exists) throw new Error('Stale candidate disappeared.');
      const candidate = document.data();
      if (
        !isStale(candidate, staleGeneration) ||
        RESTORE_ON_REJECT_KINDS.includes(candidate.kind) ||
        !Number.isInteger(candidate.expectedVersion)
      )
        throw new Error('Stale candidate changed during the transaction.');
    }
    assertNotExpired();
    for (const document of candidateDocuments)
      transaction.update(document.ref, {
        status: 'superseded',
        expectedVersion: document.data().expectedVersion + 1,
        reviewedBy: 'deployment_operator',
        reviewedAt: occurredAt,
        supersededReason: SUPERSEDED_REASON,
        titlePrefill: FieldValue.delete()
      });
    transaction.create(auditRef, {
      action: AUDIT_ACTION,
      actorId: 'deployment_operator',
      occurredAt,
      sourceGeneration: staleGeneration,
      currentGeneration,
      candidateCount: candidateDocuments.length,
      candidateIds: inspection.candidateIds
    });
  });

  return { supersededCount: expectedCount, auditId };
}

async function main() {
  const integer = (name) => Number.parseInt(process.env[name] ?? '', 10);
  const request = {
    projectId: process.env['GOOGLE_CLOUD_PROJECT'],
    expectedCount: integer('C1_STALE_CANDIDATES_EXPECTED_COUNT'),
    staleGeneration: integer('C1_STALE_CANDIDATES_STALE_GENERATION'),
    currentGeneration: integer('C1_STALE_CANDIDATES_CURRENT_GENERATION')
  };
  const mode = process.env['C1_STALE_CANDIDATES_MODE'] ?? 'plan';
  assertRequest(request);
  assertNotExpired();
  if (getApps().length === 0) initializeApp({ projectId: request.projectId });
  const db = getFirestore();

  if (mode === 'plan') {
    // After apply, rerun plan with an expected count of 0 to verify.
    const { candidateIds, byStatus, byKind } = await inspectStaleCandidates({
      db,
      ...request
    });
    process.stdout.write(
      `Stale candidate preflight passed: ${candidateIds.length} candidates ${JSON.stringify({ byStatus, byKind })}; no changes made.\n`
    );
    return;
  }
  if (mode === 'apply') {
    if (process.env['C1_STALE_CANDIDATES_CONFIRM'] !== 'YES')
      throw new Error(
        'Stale candidate cleanup requires explicit confirmation.'
      );
    const result = await supersedeStaleCandidates({ db, ...request });
    process.stdout.write(
      `Superseded ${result.supersededCount} stale synthetic candidates; audit ${result.auditId}.\n`
    );
    return;
  }
  throw new Error('Unknown stale candidate cleanup mode.');
}

if (isDirectRun(import.meta.url)) await main();
