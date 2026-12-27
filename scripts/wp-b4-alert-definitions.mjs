import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUTH_SPIKE_ALERT_THRESHOLD,
  AUTHZ_SPIKE_ALERT_THRESHOLD,
  BOOKING_WRITE_FAILURE_ALERT_THRESHOLD,
  HTTP_5XX_ALERT_THRESHOLD,
  HUMAN_NOTIFICATION_PATH,
  OUTBOX_AGE_ALERT_SECONDS,
  WP_B4_IMMEDIATE_ALERTS
} from '@beauessence/domain';

import { isDirectRun } from './direct-run.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

export function loadWpB4Definitions(readFile = readFileSync) {
  const policies = JSON.parse(
    readFile(join(root, 'infra/monitoring/wp-b4-alert-policies.json'), 'utf8')
  );
  const notification = JSON.parse(
    readFile(join(root, 'infra/monitoring/notification-path.json'), 'utf8')
  );
  return { policies, notification };
}

export function evaluateWpB4Definitions({ policies, notification }) {
  const issues = [];
  if (policies?.status !== 'IMPLEMENTED_NOT_DEPLOYED') {
    issues.push('WP-B4 policy catalog must remain IMPLEMENTED_NOT_DEPLOYED.');
  }
  if (notification?.proven === true) {
    issues.push(
      'notification-path.json must not claim proven delivery in git.'
    );
  }
  if (notification?.status !== HUMAN_NOTIFICATION_PATH.status) {
    issues.push(
      `notification path status must be ${HUMAN_NOTIFICATION_PATH.status}.`
    );
  }
  const encoded = JSON.stringify({ policies, notification });
  if (/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(encoded)) {
    issues.push('WP-B4 definitions must not contain email addresses.');
  }
  const immediate = Array.isArray(policies?.immediate)
    ? policies.immediate
    : [];
  const ids = immediate.map((item) => item.id);
  const expected = WP_B4_IMMEDIATE_ALERTS.map((item) => item.id);
  if (JSON.stringify(ids) !== JSON.stringify(expected)) {
    issues.push(
      `WP-B4 JSON ids drifted from domain catalog: ${ids.join(',')} vs ${expected.join(',')}`
    );
  }
  const byId = new Map(immediate.map((item) => [item.id, item]));
  const expectedThreshold = {
    api_outage_or_5xx_burst: HTTP_5XX_ALERT_THRESHOLD,
    durable_booking_write_failure: BOOKING_WRITE_FAILURE_ALERT_THRESHOLD,
    persistent_firestore_transaction_failure:
      BOOKING_WRITE_FAILURE_ALERT_THRESHOLD,
    backup_failure: 1,
    outbox_dead_letter: 1,
    excessive_outbox_age: OUTBOX_AGE_ALERT_SECONDS,
    iam_setiampolicy: 1,
    auth_failure_spike: AUTH_SPIKE_ALERT_THRESHOLD,
    authz_denial_spike: AUTHZ_SPIKE_ALERT_THRESHOLD
  };
  for (const [id, threshold] of Object.entries(expectedThreshold)) {
    if (byId.get(id)?.threshold !== threshold) {
      issues.push(`WP-B4 ${id} threshold must be ${threshold}.`);
    }
  }
  if (
    JSON.stringify(notification?.path) !==
    JSON.stringify(['alert_policy', 'notification_channel', 'human_email'])
  ) {
    issues.push('WP-B4 human path must be alert → channel → human email.');
  }
  if (
    JSON.stringify(policies?.recovery) !==
    JSON.stringify({
      evaluationMissingData: 'EVALUATION_MISSING_DATA_INACTIVE',
      autoClose: '1800s',
      notificationPrompts: ['OPENED', 'CLOSED']
    })
  ) {
    issues.push(
      'WP-B4 recovery must close on missing data within 30 minutes and notify on open/close.'
    );
  }
  const { silence } = policies ?? {};
  if (
    silence?.id !== 'outbox_worker_silent' ||
    silence.threshold !== 1 ||
    silence.comparison !== 'lt' ||
    silence.evaluationMissingData !== 'EVALUATION_MISSING_DATA_ACTIVE'
  ) {
    issues.push(
      'WP-B4 needs the outbox_worker_silent policy: fewer than one heartbeat, with missing data counted as silence.'
    );
  }
  return { ok: issues.length === 0, issues };
}

export function inspectWpB4TerraformSource(readFile = readFileSync) {
  const terraform = readFile(
    join(root, 'infra/terraform/wp-b4-alerting/main.tf'),
    'utf8'
  );
  const issues = [];
  for (const needle of [
    'c1-application-alerts',
    'type         = "email"',
    'wp-b4-http-5xx',
    'wp-b4-booking-write-failure',
    'wp-b4-booking-transaction-failure',
    'wp-b4-backup-failure',
    'wp-b4-outbox-dead-letter',
    'wp-b4-auth-failure',
    'wp-b4-authz-denial',
    'wp-b4-outbox-oldest-age',
    'wp-b4-outbox-heartbeat',
    'resource "google_monitoring_alert_policy" "outbox_silent"',
    'value_type  = "DISTRIBUTION"',
    'ALIGN_PERCENTILE_99',
    'EXTRACT(jsonPayload.oldestPendingAgeSeconds)',
    'c1-iam-setiampolicy',
    'resource "google_monitoring_alert_policy" "iam_setiampolicy_application"'
  ]) {
    if (!terraform.includes(needle)) {
      issues.push(`WP-B4 terraform source missing ${needle}.`);
    }
  }
  for (const [pattern, label] of [
    [/duration\s*=\s*"60s"/, '60-second outbox duration'],
    [/threshold_value\s*=\s*59/, '59-second outbox threshold']
  ]) {
    if (!pattern.test(terraform)) {
      issues.push(`WP-B4 terraform source missing ${label}.`);
    }
  }
  if (/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(terraform)) {
    issues.push('WP-B4 terraform must not contain email addresses.');
  }
  if (terraform.includes('resource.type=\\"global\\"')) {
    issues.push(
      'WP-B4 alert conditions must not require resource.type="global"; Cloud Run log metrics are cloud_run_revision.'
    );
  }
  const conditionFilters = [
    ...terraform.matchAll(/^\s*filter\s*=\s*"(metric\.type=.*)"$/gm)
  ].map((match) => match[1]);
  if (
    conditionFilters.length !== 4 ||
    conditionFilters.some((filter) => !filter.includes(' AND resource.type='))
  ) {
    issues.push(
      'Every WP-B4 alert condition must restrict resource.type; the Monitoring API rejects filters without one.'
    );
  }
  for (const [needle, expectedCount] of [
    // Not on the IAM policy: it opens at once (0s), and Monitoring refuses the
    // field without a duration. Its auto_close is what closes it.
    ['evaluation_missing_data = "EVALUATION_MISSING_DATA_INACTIVE"', 2],
    ['auto_close           = "1800s"', 3],
    // Only the silence policy may treat missing data as a violation.
    ['evaluation_missing_data = "EVALUATION_MISSING_DATA_ACTIVE"', 1],
    ['auto_close           = "604800s"', 1],
    ['notification_prompts = ["OPENED", "CLOSED"]', 4]
  ]) {
    const count = terraform.split(needle).length - 1;
    if (count !== expectedCount) {
      issues.push(
        `WP-B4 terraform must contain ${expectedCount} occurrences of ${needle}; found ${count}.`
      );
    }
  }
  return { ok: issues.length === 0, issues };
}

export function parseTerraformLoggingMetricFilters(terraform) {
  const filters = new Map();
  const blockPattern =
    /resource "google_logging_metric" "[^"]+" \{([\s\S]*?)\n\}/g;
  for (const match of terraform.matchAll(blockPattern)) {
    const block = match[1];
    const nameMatch = /^\s*name\s*=\s*"([^"]+)"/m.exec(block);
    const filterMatch = /^\s*filter\s*=\s*("(?:\\.|[^"\\])*")/m.exec(block);
    if (nameMatch && filterMatch) {
      filters.set(nameMatch[1], JSON.parse(filterMatch[1]));
    }
  }
  return filters;
}

export function evaluateWpB4FilterParity(policies, terraform) {
  const issues = [];
  const tfFilters = parseTerraformLoggingMetricFilters(terraform);
  const immediate = Array.isArray(policies?.immediate)
    ? policies.immediate
    : [];
  for (const item of [...immediate, policies?.silence ?? {}]) {
    if (typeof item.logMetric !== 'string' || typeof item.filter !== 'string') {
      continue;
    }
    if (!tfFilters.has(item.logMetric)) {
      issues.push(`WP-B4 terraform missing logging metric ${item.logMetric}.`);
    } else if (tfFilters.get(item.logMetric) !== item.filter) {
      issues.push(
        `WP-B4 ${item.id} filter drifted between JSON and Terraform.`
      );
    }
  }
  return { ok: issues.length === 0, issues };
}

export function inspectWpB4AlertDefinitions(readFile = readFileSync) {
  const defs = loadWpB4Definitions(readFile);
  const tfPath = join(root, 'infra/terraform/wp-b4-alerting/main.tf');
  const tfSource = readFile(tfPath, 'utf8');
  const json = evaluateWpB4Definitions(defs);
  const terraform = inspectWpB4TerraformSource(readFile);
  const parity = evaluateWpB4FilterParity(defs.policies, tfSource);
  return {
    ok: json.ok && terraform.ok && parity.ok,
    issues: [...json.issues, ...terraform.issues, ...parity.issues]
  };
}

if (isDirectRun(import.meta.url)) {
  const result = inspectWpB4AlertDefinitions();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}
