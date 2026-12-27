import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { WP_B4_IMMEDIATE_ALERTS } from '@beauessence/domain';

import { BACKUP_MAX_AGE_HOURS as WORKER_BACKUP_MAX_AGE_HOURS } from '../apps/worker/src/backup-watch.ts';
import { BACKUP_MAX_AGE_HOURS } from './internal-test-backup-inspect.mjs';
import { matchesLoggingFilter } from './logging-filter.mjs';
import { inspectWpB4AlertDefinitions } from './wp-b4-alert-definitions.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

describe('WP-B4 alert definitions', () => {
  it('matches the signed domain catalog and keeps recipients out of git', () => {
    const result = inspectWpB4AlertDefinitions();
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
    expect(WP_B4_IMMEDIATE_ALERTS).toHaveLength(9);
    const terraform = readFileSync(
      join(root, 'infra/terraform/wp-b4-alerting/main.tf'),
      'utf8'
    );
    expect(terraform).toContain(
      'apply_enabled = var.exact_apply_authority_sha != "not_granted"'
    );
    expect(terraform).toContain('c1-application-alerts');
    expect(terraform).toContain('type         = "email"');
    expect(terraform).toContain('wp-b4-outbox-oldest-age');
    expect(terraform).toContain(
      'resource "google_monitoring_alert_policy" "outbox_age"'
    );
    expect(terraform).toMatch(/threshold_value\s*=\s*59/);
    expect(terraform).toMatch(/duration\s*=\s*"60s"/);
    expect(terraform).toContain('value_type  = "DISTRIBUTION"');
    expect(terraform).toContain('ALIGN_PERCENTILE_99');
    expect(terraform).toContain('EXTRACT(jsonPayload.oldestPendingAgeSeconds)');
    expect(
      terraform.match(
        /evaluation_missing_data = "EVALUATION_MISSING_DATA_INACTIVE"/g
      )
    ).toHaveLength(2);
    expect(terraform.match(/auto_close\s+= "1800s"/g)).toHaveLength(3);
    expect(
      terraform.match(/notification_prompts = \["OPENED", "CLOSED"\]/g)
    ).toHaveLength(4);
    expect(terraform).toContain('c1-iam-setiampolicy');
    expect(terraform).toContain(
      'resource "google_monitoring_alert_policy" "iam_setiampolicy_application"'
    );
    expect(terraform).not.toMatch(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
    const example = readFileSync(
      join(root, 'infra/terraform/wp-b4-alerting/terraform.tfvars.example'),
      'utf8'
    );
    expect(example).toContain('exact_apply_authority_sha = "not_granted"');
    expect(example).toContain('alert_email_address       = ""');
    const policies = JSON.parse(
      readFileSync(
        join(root, 'infra/monitoring/wp-b4-alert-policies.json'),
        'utf8'
      )
    );
    expect(policies.recovery).toEqual({
      evaluationMissingData: 'EVALUATION_MISSING_DATA_INACTIVE',
      autoClose: '1800s',
      notificationPrompts: ['OPENED', 'CLOSED']
    });
  });

  it('classifies synthetic alert events consistently in JSON and Terraform', () => {
    const policies = JSON.parse(
      readFileSync(
        join(root, 'infra/monitoring/wp-b4-alert-policies.json'),
        'utf8'
      )
    );
    const terraform = readFileSync(
      join(root, 'infra/terraform/wp-b4-alerting/main.tf'),
      'utf8'
    );
    const filters = new Map(
      [
        ...terraform.matchAll(
          /resource "google_logging_metric" "([^"]+)" \{[\s\S]*?\n\s*filter\s*=\s*("(?:\\.|[^"\\])*")/g
        )
      ].map(([, name, filter]) => [name, JSON.parse(filter)])
    );
    const cases = [
      {
        id: 'api_outage_or_5xx_burst',
        metric: 'http_5xx',
        events: [
          [{ jsonPayload: { errorCode: 'INTERNAL_ERROR' } }, true],
          [{ jsonPayload: { errorCode: 'SERVICE_UNAVAILABLE' } }, false],
          [{ jsonPayload: { errorCode: 'AUTHENTICATION_REQUIRED' } }, false],
          [{ jsonPayload: {} }, false]
        ]
      },
      {
        id: 'durable_booking_write_failure',
        metric: 'booking_write_failure',
        events: [
          ...[
            'POST_v1_bookings',
            'POST_v1_bookings__appointmentId_reschedule',
            'POST_v1_bookings__appointmentId_cancel'
          ].flatMap((operation) =>
            [
              ['INTERNAL_ERROR', true],
              ['CONFLICT', false],
              ['SERVICE_UNAVAILABLE', false],
              ['VALIDATION_FAILED', false]
            ].map(([errorCode, expected]) => [
              { jsonPayload: { operation, result: 'error', errorCode } },
              expected
            ])
          ),
          [
            {
              jsonPayload: {
                operation: 'GET_v1_bookings',
                result: 'error',
                errorCode: 'INTERNAL_ERROR'
              }
            },
            false
          ],
          [
            {
              jsonPayload: {
                operation: 'v1_bookings',
                result: 'error',
                errorCode: 'INTERNAL_ERROR'
              }
            },
            false
          ]
        ]
      },
      {
        id: 'persistent_firestore_transaction_failure',
        metric: 'booking_transaction_failure',
        events: [
          [
            {
              jsonPayload: { operation: 'booking_transaction', result: 'error' }
            },
            true
          ],
          [
            { jsonPayload: { operation: 'booking_transaction', result: 'ok' } },
            false
          ],
          [{ jsonPayload: { errorCode: 'SLOT_UNAVAILABLE' } }, false],
          [{ jsonPayload: { operation: 'other', result: 'error' } }, false]
        ]
      },
      {
        id: 'backup_failure',
        metric: 'backup_failure',
        events: [
          [{ jsonPayload: { errorCode: 'BACKUP_FAILED' } }, true],
          [{ jsonPayload: { errorCode: 'BACKUP_CHECK_FAILED' } }, true],
          [{ jsonPayload: { errorCode: 'INTERNAL_ERROR' } }, false],
          [{ jsonPayload: {} }, false]
        ]
      },
      {
        id: 'outbox_dead_letter',
        metric: 'outbox_dead_letter',
        events: [
          [{ jsonPayload: { retryState: 'dead_lettered' } }, true],
          [{ jsonPayload: { retryState: 'retrying' } }, false],
          [{ jsonPayload: { retryState: 'none' } }, false]
        ]
      },
      {
        id: 'auth_failure_spike',
        metric: 'auth_failure',
        events: [
          [{ jsonPayload: { errorCode: 'AUTHENTICATION_REQUIRED' } }, true],
          [{ jsonPayload: { errorCode: 'AUTHORIZATION_DENIED' } }, false]
        ]
      },
      {
        id: 'authz_denial_spike',
        metric: 'authz_denial',
        events: [
          [{ jsonPayload: { errorCode: 'AUTHORIZATION_DENIED' } }, true],
          [{ jsonPayload: { errorCode: 'AUTHENTICATION_REQUIRED' } }, false]
        ]
      }
    ];
    for (const { id, metric, events } of cases) {
      const jsonFilter = policies.immediate.find(
        (item) => item.id === id
      )?.filter;
      const terraformFilter = filters.get(metric);
      expect(typeof jsonFilter).toBe('string');
      expect(typeof terraformFilter).toBe('string');
      for (const [event, expected] of events) {
        expect(matchesLoggingFilter(jsonFilter, event), `${id} JSON`).toBe(
          expected
        );
        expect(
          matchesLoggingFilter(terraformFilter, event),
          `${id} Terraform`
        ).toBe(expected);
      }
    }
  });

  it.each([
    'jsonPayload.errorCode="INTERNAL" OR protoPayload.status.code>0',
    'jsonPayload.errorCode="OTHER" AND unsupported',
    'jsonPayload.errorCode=~"INTERNAL"',
    'NOT jsonPayload.errorCode="INTERNAL"',
    'a="1" AND b="2" OR c="3"',
    '(jsonPayload.errorCode="INTERNAL"',
    'jsonPayload.errorCode="INTERNAL")',
    'jsonPayload.errorCode=INTERNAL',
    ''
  ])('refuses to guess what the filter %j means', (filter) => {
    expect(() => matchesLoggingFilter(filter, {})).toThrow(/logging filter/i);
  });

  it('evaluates groups, numbers and missing fields like Cloud Logging', () => {
    const entry = {
      jsonPayload: { code: 'A', age: 60, build: '60', quoted: 'a "b"' }
    };
    for (const [filter, expected] of [
      [
        'jsonPayload.code="A" AND (jsonPayload.age=1 OR jsonPayload.age=60)',
        true
      ],
      [
        'jsonPayload.code="B" AND (jsonPayload.age=1 OR jsonPayload.age=60)',
        false
      ],
      [
        '(jsonPayload.code="A" AND jsonPayload.age=1) OR jsonPayload.age>=60',
        true
      ],
      ['jsonPayload.age>=61', false],
      ['jsonPayload.age="60"', true],
      ['jsonPayload.age>="61"', false],
      ['jsonPayload.build=60', true],
      ['jsonPayload.code="a"', true],
      ['jsonPayload.code!="a"', false],
      ['jsonPayload.code="Ａ"', true],
      ['jsonPayload.code!="B"', true],
      ['jsonPayload.missing!="B"', false],
      ['jsonPayload.quoted="a \\"b\\""', true]
    ])
      expect(matchesLoggingFilter(filter, entry), filter).toBe(expected);
  });

  it.each([
    ['text on a number', 'jsonPayload.age="old"', { age: 60 }],
    ['text on a truth value', 'jsonPayload.ok="true"', { ok: true }],
    ['a value on a group', 'jsonPayload.age=60', { age: { seconds: 60 } }]
  ])('refuses %s instead of never matching', (_name, filter, jsonPayload) => {
    expect(() => matchesLoggingFilter(filter, { jsonPayload })).toThrow(
      /another type/
    );
  });

  it('targets the resource types real events land on, never global alone', () => {
    const cloudRun = 'AND resource.type=\\"cloud_run_revision\\""';
    const auditTypes =
      'AND resource.type=one_of(\\"project\\", \\"audited_resource\\", \\"cloud_run_revision\\", \\"pubsub_topic\\", \\"pubsub_subscription\\", \\"service_account\\", \\"gcs_bucket\\")"';
    const alerting = readFileSync(
      join(root, 'infra/terraform/wp-b4-alerting/main.tf'),
      'utf8'
    );
    const foundation = readFileSync(
      join(root, 'infra/terraform/c1-foundation/main.tf'),
      'utf8'
    );
    for (const terraform of [alerting, foundation]) {
      expect(terraform).not.toContain('resource.type=\\"global\\"');
    }
    expect(alerting.split(cloudRun)).toHaveLength(4);
    expect(alerting.split(auditTypes)).toHaveLength(2);
    expect(foundation.split(auditTypes)).toHaveLength(2);
  });

  it('opens on a single IAM change, with settings Monitoring accepts', () => {
    const conditions = [
      'infra/terraform/wp-b4-alerting/main.tf',
      'infra/terraform/c1-foundation/main.tf'
    ].flatMap((file) =>
      readFileSync(join(root, file), 'utf8')
        .split('condition_threshold {')
        .slice(1)
        .map((rest) => rest.split('\n  }\n')[0])
    );
    const seconds = (condition) =>
      Number(/\bduration\s*=\s*"(\d+)s"/u.exec(condition)?.[1]);
    // Monitoring answers 400 to evaluation_missing_data with a shorter duration.
    for (const condition of conditions)
      if (/\bevaluation_missing_data\s*=/u.test(condition))
        expect(seconds(condition), condition).toBeGreaterThanOrEqual(60);
    const iam = conditions.filter((condition) =>
      condition.includes('c1-iam-setiampolicy')
    );
    expect(iam.map(seconds)).toEqual([0, 0]);
  });

  it('rejects JSON and Terraform filter drift', () => {
    const result = inspectWpB4AlertDefinitions((filePath, encoding) => {
      const content = readFileSync(filePath, encoding);
      if (filePath.endsWith('wp-b4-alert-policies.json')) {
        return content.replace('POST_v1_bookings', 'v1_bookings');
      }
      return content;
    });
    expect(result.ok).toBe(false);
    expect(result.issues.join('\n')).toContain('durable_booking_write_failure');
  });

  it.each([
    [
      'a silence policy that ignores missing data',
      '"EVALUATION_MISSING_DATA_ACTIVE"',
      '"EVALUATION_MISSING_DATA_INACTIVE"'
    ],
    [
      'a heartbeat filter that drifted',
      'outbox_drain_answered',
      'outbox_drain_attempted'
    ]
  ])('rejects %s', (_label, from, to) => {
    const result = inspectWpB4AlertDefinitions((filePath, encoding) => {
      const content = readFileSync(filePath, encoding);
      return filePath.endsWith('main.tf') ? content.replace(from, to) : content;
    });
    expect(result.ok).toBe(false);
  });

  it('gives a missed backup the same 48 hours as the manual check', () => {
    expect(WORKER_BACKUP_MAX_AGE_HOURS).toBe(BACKUP_MAX_AGE_HOURS);
  });
});
