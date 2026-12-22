import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';

import {
  InternalTestOutboxDrainResponseSchema,
  InternalTestOutboxHealthResponseSchema,
  InternalTestOutboxInvariantsResponseSchema,
  InternalTestOutboxLiveResponseSchema
} from '@beauessence/contracts';
import { createFirestoreMaintenanceControl } from '@beauessence/domain/maintenance-control.node';

import { InMemoryCalendar, type CalendarPort } from './calendar-port.js';
import { FirestoreCalendarTitleSource } from './calendar-title-source.js';
import { createCalendarPort, GoogleCalendarClient } from './google-calendar.js';
import {
  assertInternalTestOutboxBootAllowed,
  createInternalTestOutboxRuntime,
  isInternalTestOutboxProcessingEnabled,
  type InternalTestOutboxExecution,
  type InternalTestOutboxRuntime,
  type InternalTestOutboxRuntimeOptions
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

type FailureRoute =
  '/health' | '/ready' | '/tasks/outbox-drain' | '/calendar/invariants';

/**
 * One line per failed request: event, route and a fixed code, never the error
 * text. INTERNAL_ERROR is the code the 5xx alert counts; a deliberate stop has
 * its own code at WARNING, because the drain is called every minute.
 */
function logFailure(
  route: FailureRoute,
  errorCode:
    | 'INTERNAL_ERROR'
    | 'calendar_unavailable'
    | 'calendar_read_unavailable'
    | 'maintenance_unavailable'
    | 'processing_disabled'
): void {
  const deliberate =
    errorCode === 'maintenance_unavailable' ||
    errorCode === 'processing_disabled';
  (deliberate ? console.warn : console.error)(
    JSON.stringify({
      severity: deliberate ? 'WARNING' : 'ERROR',
      service: 'internal-test-outbox-worker',
      event: 'request_failed',
      route,
      errorCode
    })
  );
}

/**
 * Only an explicit maintenance pause counts. A control that is missing,
 * expired or unreadable also stops the worker, but nobody chose that. Nor does
 * a failure of another kind count because a pause was set in the meantime.
 */
async function isPaused(
  runtime: InternalTestOutboxRuntime,
  error: unknown
): Promise<boolean> {
  if (
    !(error instanceof Error) ||
    error.message !== 'Maintenance control is unavailable.'
  )
    return false;
  try {
    return (await runtime.maintenanceControl?.readState()) === 'paused';
  } catch {
    return false;
  }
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
          async (error: unknown) => {
            const calendarUnavailable =
              error instanceof Error &&
              /Calendar|token|GOOGLE_CALENDAR/iu.test(error.message);
            // Only /ready asks the maintenance control; /health never does.
            const ready = request.url === '/ready';
            logFailure(
              ready ? '/ready' : '/health',
              ready && (await isPaused(runtime, error))
                ? 'maintenance_unavailable'
                : calendarUnavailable
                  ? 'calendar_unavailable'
                  : 'INTERNAL_ERROR'
            );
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
        logFailure('/calendar/invariants', 'calendar_read_unavailable');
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
        () => {
          logFailure('/calendar/invariants', 'INTERNAL_ERROR');
          send(response, 503, { error: 'worker_unavailable' });
        }
      );
      return;
    }
    if (request.method !== 'POST' || request.url !== '/tasks/outbox-drain') {
      send(response, 404, { error: 'not_found' });
      return;
    }
    if (!processingEnabled) {
      logFailure('/tasks/outbox-drain', 'processing_disabled');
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
      async (error: unknown) => {
        logFailure(
          '/tasks/outbox-drain',
          (await isPaused(runtime, error))
            ? 'maintenance_unavailable'
            : 'INTERNAL_ERROR'
        );
        send(response, 503, { error: 'worker_unavailable' });
      }
    );
  });
}

/** What the worker is wired to, apart from the process around it. */
export function internalTestOutboxRuntimeOptions(
  db: Firestore,
  calendar: CalendarPort,
  execution: InternalTestOutboxExecution
): InternalTestOutboxRuntimeOptions {
  return {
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
  };
}

export function startInternalTestOutboxWorker(
  env: NodeJS.ProcessEnv = process.env
): void {
  const execution = assertInternalTestOutboxBootAllowed(env);
  if (getApps().length === 0) initializeApp();
  const db = getFirestore();
  const calendar =
    execution === 'cloud' ? createCalendarPort(env) : new InMemoryCalendar();
  const runtime = createInternalTestOutboxRuntime(
    internalTestOutboxRuntimeOptions(db, calendar, execution)
  );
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
