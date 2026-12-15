import { createHash, randomUUID } from 'node:crypto';

import type { Role } from '@beauessence/domain';

/**
 * CP-03 usage ingress (ADR-0008). Classified events share a Firestore
 * transaction with the login or booking they describe. An unclassifiable
 * staff login writes a monthly capture-gap marker in the session transaction.
 * Failed transactions persist neither. Records carry no email, UID, name,
 * phone or birth value: staff are represented by a SHA-256 reference of the
 * Firebase UID, used only to count distinct users.
 */
export const BUSINESS_DELIVERY_COLLECTIONS = {
  usageEvents: 'bd_usage_events',
  milestones: 'bd_milestones'
} as const;

/** Document in `bd_milestones` holding the first runtime staff login. */
export const FIRST_ELIGIBLE_USE_DOC = 'first_eligible_use';
/** Prefix for a server-only monthly staff-usage capture gap marker. */
export const STAFF_USAGE_CAPTURE_GAP_PREFIX = 'staff_usage_capture_gap_';
/** Document in `bd_milestones` holding owner confirmations. */
export const MILESTONE_ACKNOWLEDGEMENTS_DOC = 'acknowledgements';

export function staffUsageCaptureGapDocumentId(month: string): string {
  return `${STAFF_USAGE_CAPTURE_GAP_PREFIX}${month}`;
}

export type UsageEventKind = 'staff_login' | 'booking_created';
export type UsageEventClass = 'runtime' | 'maintenance';

const MAINTENANCE_EMAIL_ADDRESS =
  /^[A-Z0-9!#$%&'*+/?=^_`{|}~-]+(?:\.[A-Z0-9!#$%&'*+/?=^_`{|}~-]+)*@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+$/i;

export interface UsageEventRecordV1 {
  readonly schemaVersion: 1;
  readonly eventId: string;
  readonly kind: UsageEventKind;
  readonly eventClass: UsageEventClass;
  readonly occurredAt: string;
  /** Present only for staff_login: sha256(uid), never the UID itself. */
  readonly actorRef?: string;
}

function splitEmails(value: string | undefined): ReadonlySet<string> {
  return new Set(
    (value ?? '')
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item !== '')
  );
}

/** Whether the configured comma-separated maintenance identities can be used safely. */
export function hasValidMaintenanceEmailAllowlist(
  value: string | undefined
): boolean {
  if (value === undefined || value.trim() === '') return false;
  const emails = value.split(',').map((item) => item.trim());
  return (
    emails.length > 0 &&
    emails.every((email) => MAINTENANCE_EMAIL_ADDRESS.test(email))
  );
}

export function actorRefForUid(uid: string): string {
  return createHash('sha256').update(uid).digest('hex');
}

/**
 * Maintenance and developer accounts are listed by configuration
 * (`BUSINESS_DELIVERY_MAINTENANCE_EMAILS`) and classified at login time, so a
 * later configuration change cannot silently rewrite history. A
 * `system_admin` (maintainer) login is always maintenance and never counts as
 * clinic usage (MAINTAINER-ROLE-2026-12-15).
 */
export function staffLoginUsageEvent(input: {
  readonly uid: string;
  readonly email: string | undefined;
  readonly role: Role;
  readonly occurredAt: string;
  readonly environment: NodeJS.ProcessEnv;
}): UsageEventRecordV1 | undefined {
  const maintenanceAllowlist =
    input.environment['BUSINESS_DELIVERY_MAINTENANCE_EMAILS'];
  const maintainer = input.role === 'system_admin';
  // Without a complete allowlist, other staff cannot be safely classified as
  // runtime or maintenance. Let session creation proceed without emitting an
  // event or starting the first-use milestone.
  if (!maintainer && !hasValidMaintenanceEmailAllowlist(maintenanceAllowlist))
    return undefined;

  const email = (input.email ?? '').trim().toLowerCase();
  return {
    schemaVersion: 1,
    eventId: `sl_${randomUUID().replaceAll('-', '')}`,
    kind: 'staff_login',
    eventClass:
      maintainer || splitEmails(maintenanceAllowlist).has(email)
        ? 'maintenance'
        : 'runtime',
    occurredAt: input.occurredAt,
    actorRef: actorRefForUid(input.uid)
  };
}

/**
 * One event per appointment; replays never reach the write, so no duplicates.
 * A booking the maintainer (`system_admin`) creates, or one created in a staff
 * session whose login was classified as maintenance (`usageClass`, decided
 * server-side at login), is maintenance and does not make the month a used
 * month (MAINTAINER-USAGE-2026-12-15). An absent class counts as runtime.
 */
export function bookingCreatedUsageEvent(input: {
  readonly appointmentId: string;
  readonly occurredAt: string;
  readonly actorRole: string;
  readonly usageClass?: UsageEventClass;
}): UsageEventRecordV1 {
  const maintainer: Role = 'system_admin';
  return {
    schemaVersion: 1,
    // Deterministic and bounded: appointment IDs may be up to 128 characters.
    eventId: `bc_${createHash('sha256').update(input.appointmentId).digest('hex').slice(0, 48)}`,
    kind: 'booking_created',
    eventClass:
      input.actorRole === maintainer || input.usageClass === 'maintenance'
        ? 'maintenance'
        : 'runtime',
    occurredAt: input.occurredAt
  };
}
