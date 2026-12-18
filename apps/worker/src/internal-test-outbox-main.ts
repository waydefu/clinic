import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

import {
  InternalTestOutboxDrainResponseSchema,
  InternalTestOutboxHealthResponseSchema,
  InternalTestOutboxInvariantsResponseSchema,
  InternalTestOutboxLiveResponseSchema
} from '@beauessence/contracts';
import { createFirestoreMaintenanceControl } from '@beauessence/domain/maintenance-control.node';

import { InMemoryCalendar } from './calendar-port.js';
import { FirestoreCalendarTitleSource } from './calendar-title-source.js';
import { createCalendarPort, GoogleCalendarClient } from './google-calendar.js';
import {
  assertInternalTestOutboxBootAllowed,
  createInternalTestOutboxRuntime,
  isInternalTestOutboxProcessingEnabled,
  type InternalTestOutboxRuntime
} from './internal-test-outbox-runtime.js';

function send(
  response: import('node:http').ServerResponse,
  status: number,
  body: unknown
) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8'
  });
  response.end(JSON.stringify(body));
}

interface ResponseSchema {
  safeParse(value: unknown): {
    readonly success: boolean;
    readonly data?: unknown;
  };
}

/**
 * Validate a 200 body; a mismatch is a bare 500 with no payload or issues,
 * plus one log line carrying only the event, route and error code.
 */
function sendValidated(
  response: import('node:http').ServerResponse,
  route:
    | '/live'
    | '/health'
    | '/ready'
    | '/tasks/outbox-drain'
    | '/calendar/invariants',
  schema: ResponseSchema,
  body: unknown,
  status = 200
) {
  const result = schema.safeParse(body);
  if (!result.success) {
    console.error(
      JSON.stringify({
        severity: 'ERROR',
        service: 'internal-test-outbox-worker',
        event: 'response_contract_mismatch',
        route,
        errorCode: 'response_contract_mismatch'
      })
    );
    if (response.writableEnded) return;
    response.writeHead(500);
    response.end();
    return;
  }
  send(response, status, result.data);
}

export interface InternalTestOutboxServerOptions {
  readonly processingEnabled?: boolean;
}

export function createInternalTestOutboxServer(
  runtime: InternalTestOutboxRuntime,
  options: InternalTestOutboxServerOptions = {}
) {
  const processingEnabled = options.processingEnabled !== false;
  return createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/live') {
      sendValidated(response, '/live', InternalTestOutboxLiveResponseSchema, {
        service: 'internal-test-outbox-worker',
        status: 'ok'
      });
      return;
    }
    if (
      request.method === 'GET' &&
      (request.url === '/health' || request.url === '/ready')
    ) {
      void Promise.resolve()
        .then(async () => {
          if (request.url === '/ready') {
            await runtime.calendarReady();
          }
          return runtime.inspect();
        })
        .then(
          (inspection) => {
            const degraded = inspection.alerts.some(
              (alert) => alert.severity === 'immediate'
            );
            sendValidated(
              response,
              request.url === '/ready' ? '/ready' : '/health',
              InternalTestOutboxHealthResponseSchema,
              {
                service: 'internal-test-outbox-worker',
                status: degraded ? 'degraded' : 'ok',
                snapshot: inspection.snapshot,
                alerts: inspection.alerts,
                processingEnabled,
                ...(typeof inspection.attemptFailRate10m === 'number'
                  ? { attemptFailRate10m: inspection.attemptFailRate10m }
                  : {})
              },
              request.url === '/ready' && degraded ? 503 : 200
            );
          },
          (error: unknown) => {
            const calendarUnavailable =
              error instanceof Error &&
              /Calendar|token|GOOGLE_CALENDAR/iu.test(error.message);
            send(response, 503, {
              error: calendarUnavailable
                ? 'calendar_unavailable'
                : 'worker_unavailable'
            });
          }
        );
      return;
    }
    if (request.method === 'POST' && request.url === '/calendar/invariants') {
      // Read only. Same Cloud Run invoker identity as the drain; no maintenance
      // gate, because nothing here writes but its own small result document.
      if (runtime.checkInvariants === undefined) {
        send(response, 503, { error: 'calendar_read_unavailable' });
        return;
      }
      const startedAt = performance.now();
      // A label only, never a permission: any caller can send this header.
      const trigger =
        request.headers['x-cloudscheduler'] === 'true' ? 'schedule' : 'manual';
      void runtime.checkInvariants(trigger).then(
        (run) => {
          sendValidated(
            response,
            '/calendar/invariants',
            InternalTestOutboxInvariantsResponseSchema,
            run
          );
          // Counts and fixed codes only: never an id, title or name.
          process.stdout.write(
            `${JSON.stringify({
              severity: run.passed ? 'INFO' : 'WARNING',
              service: 'internal-test-outbox-worker',
              event: 'calendar_invariants_completed',
              passed: run.passed,
              incomplete: run.incomplete,
              ...(run.incompleteReason === undefined
                ? {}
                : { errorCode: run.incompleteReason }),
              violations: run.results.reduce(
                (total, entry) => total + entry.violations,
                0
              ),
              durationMs: Math.round(performance.now() - startedAt)
            })}\n`
          );
        },
        () => send(response, 503, { error: 'worker_unavailable' })
      );
      return;
    }
    if (request.method !== 'POST' || request.url !== '/tasks/outbox-drain') {
      send(response, 404, { error: 'not_found' });
      return;
    }
    if (!processingEnabled) {
      send(response, 503, { error: 'processing_disabled' });
      return;
    }
    void runtime.run().then(
      (drain) =>
        sendValidated(
          response,
          '/tasks/outbox-drain',
          InternalTestOutboxDrainResponseSchema,
          drain
        ),
      () => send(response, 503, { error: 'worker_unavailable' })
    );
  });
}

export function startInternalTestOutboxWorker(
  env: NodeJS.ProcessEnv = process.env
): void {
  const execution = assertInternalTestOutboxBootAllowed(env);
  if (getApps().length === 0) initializeApp();
  const db = getFirestore();
  const calendar =
    execution === 'cloud' ? createCalendarPort(env) : new InMemoryCalendar();
  const runtime = createInternalTestOutboxRuntime({
    db,
    maintenanceControl: createFirestoreMaintenanceControl(db),
    calendar,
    ...(execution === 'cloud'
      ? { titleSource: new FirestoreCalendarTitleSource(db) }
      : {}),
    ...(calendar instanceof GoogleCalendarClient
      ? { readCalendar: calendar }
      : {}),
    // The real client names its calendar; the in-memory one has none to take over.
    ...(calendar instanceof GoogleCalendarClient
      ? { takeover: { calendarId: calendar.calendarId, port: calendar } }
      : {})
  });
  createInternalTestOutboxServer(runtime, {
    processingEnabled: isInternalTestOutboxProcessingEnabled(env)
  }).listen(Number(env['PORT'] ?? '8080'), env['HOST'] ?? '0.0.0.0');
}

const entrypoint = process.argv[1];
if (
  entrypoint !== undefined &&
  fileURLToPath(import.meta.url) === resolve(entrypoint)
)
  startInternalTestOutboxWorker();
