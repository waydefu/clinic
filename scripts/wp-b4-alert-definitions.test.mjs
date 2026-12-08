import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { WP_B4_IMMEDIATE_ALERTS } from '@beauessence/domain';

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
    ).toHaveLength(3);
    expect(terraform.match(/auto_close\s+= "1800s"/g)).toHaveLength(3);
    expect(
      terraform.match(/notification_prompts = \["OPENED", "CLOSED"\]/g)
    ).toHaveLength(3);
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
    // shortcut: supports only these fixture filter forms, OR-of-AND with
    // parentheses around one whole alternative; an unparenthesised AND/OR mix
    // throws instead of guessing precedence. Upgrade with a real parser for new syntax.
    const matches = (filter, event) => {
      const outer = filter.replace(/\([^()]*\)/g, '()');
      if (outer.includes(' AND ') && outer.includes(' OR ')) {
        throw new Error(`Unsupported filter mix of AND and OR: ${filter}`);
      }
      return filter
        .split(' OR ')
        .map((alternative) => {
          if (alternative.startsWith('(') || alternative.endsWith(')')) {
            if (!alternative.startsWith('(') || !alternative.endsWith(')')) {
              throw new Error(`Unsupported filter group: ${alternative}`);
            }
            alternative = alternative.slice(1, -1);
          }
          return alternative
            .split(' AND ')
            .map((term) => {
              const match =
                /^(jsonPayload|protoPayload)((?:\.[A-Za-z]+)+)(=~|!=|=)(?:"([A-Za-z0-9._]+)"|(\d+))$/.exec(
                  term
                );
              if (!match) throw new Error(`Unsupported filter term: ${term}`);
              const [, object, path, operator, text, number] = match;
              if (operator === '=~' && text === undefined) {
                throw new Error(`Unsupported filter term: ${term}`);
              }
              const value = number === undefined ? text : Number(number);
              const actual = path
                .slice(1)
                .split('.')
                .reduce((current, field) => current?.[field], event[object]);
              if (typeof actual !== typeof value) return false;
              if (operator === '=~') return new RegExp(text).test(actual);
              return operator === '=' ? actual === value : actual !== value;
            })
            .every(Boolean);
        })
        .some(Boolean);
    };
    const cases = [
      {
        id: 'api_outage_or_5xx_burst',
        metric: 'http_5xx',
        events: [
          [{ jsonPayload: { errorCode: 'INTERNAL_ERROR' } }, true],
          [{ jsonPayload: { errorCode: 'SERVICE_UNAVAILABLE' } }, false],
          [{ jsonPayload: { errorCode: 'INTERNAL' } }, true],
          [{ jsonPayload: { errorCode: 'AUTHENTICATION_REQUIRED' } }, false],
          [{ jsonPayload: {} }, false]
        ]
      },
      {
        id: 'durable_booking_write_failure',
        metric: 'booking_write_failure',
        events: [
          [
            {
              jsonPayload: {
                operation: 'POST_v1_bookings',
                result: 'error',
                errorCode: 'INTERNAL_ERROR'
              }
            },
            true
          ],
          [
            {
              jsonPayload: {
                operation: 'POST_v1_bookings',
                result: 'error',
                errorCode: 'SERVICE_UNAVAILABLE'
              }
            },
            false
          ],
          [
            {
              jsonPayload: {
                operation: 'POST_v1_bookings',
                result: 'ok',
                errorCode: 'INTERNAL_ERROR'
              }
            },
            false
          ],
          [
            { jsonPayload: { operation: 'POST_v1_bookings', result: 'ok' } },
            false
          ],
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
          [
            {
              protoPayload: {
                methodName:
                  'google.firestore.admin.v1.FirestoreAdmin.CreateBackup',
                status: { code: 0 }
              }
            },
            false
          ],
          [
            {
              protoPayload: {
                methodName:
                  'google.firestore.admin.v1.FirestoreAdmin.CreateBackup',
                status: { code: 7 }
              }
            },
            true
          ],
          [
            {
              protoPayload: {
                methodName:
                  'google.firestore.admin.v1.FirestoreAdmin.CreateBackup'
              }
            },
            false
          ],
          [
            {
              protoPayload: {
                methodName: 'other.method',
                status: { code: 7 }
              }
            },
            false
          ],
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
    expect(() =>
      matches(
        'jsonPayload.errorCode="INTERNAL" OR protoPayload.status.code>0',
        {
          jsonPayload: { errorCode: 'INTERNAL' }
        }
      )
    ).toThrow(/Unsupported filter term/);
    expect(() =>
      matches('jsonPayload.errorCode="OTHER" AND unsupported', {
        jsonPayload: { errorCode: 'INTERNAL' }
      })
    ).toThrow(/Unsupported filter term/);
    expect(() => matches('a="1" AND b="2" OR c="3"', {})).toThrow(
      /Unsupported filter mix/
    );
    expect(() => matches('(jsonPayload.errorCode="INTERNAL"', {})).toThrow(
      /Unsupported filter group/
    );
    for (const { id, metric, events } of cases) {
      const jsonFilter = policies.immediate.find(
        (item) => item.id === id
      )?.filter;
      const terraformFilter = filters.get(metric);
      expect(typeof jsonFilter).toBe('string');
      expect(typeof terraformFilter).toBe('string');
      for (const [event, expected] of events) {
        expect(matches(jsonFilter, event), `${id} JSON`).toBe(expected);
        expect(matches(terraformFilter, event), `${id} Terraform`).toBe(
          expected
        );
      }
    }
  });

  it('targets the resource types real events land on, never global alone', () => {
    const cloudRun = 'AND resource.type=\\"cloud_run_revision\\""';
    const auditTypes =
      'AND resource.type=one_of(\\"project\\", \\"audited_resource\\", \\"cloud_run_revision\\", \\"pubsub_topic\\", \\"service_account\\")"';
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
    expect(alerting.split(cloudRun)).toHaveLength(3);
    expect(alerting.split(auditTypes)).toHaveLength(2);
    expect(foundation.split(auditTypes)).toHaveLength(2);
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
});
