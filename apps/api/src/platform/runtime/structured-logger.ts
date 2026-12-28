import {
  MAX_STRUCTURED_LOGS_PER_MINUTE,
  sanitizeStructuredLog,
  type StructuredLog
} from '@beauessence/domain';

export const STRUCTURED_LOGGER = 'StructuredLogger';

export interface StructuredLogger {
  emit(entry: StructuredLog): void;
}

export const NOOP_STRUCTURED_LOGGER: StructuredLogger = {
  emit: () => undefined
};

/**
 * The stored rows one read had to leave out, in one line. Nobody sees them on a
 * screen, so it carries the code the WP-B4 5xx alert counts. The document id of
 * the first one is opaque and stands in for a correlation id: it is how that
 * row is found again. `rowCount` says how many there are.
 */
export function emitUnreadableRow(
  logger: StructuredLogger,
  operation: 'appointment_list_read' | 'slot_list_read',
  documentId: string,
  rowCount: number
): void {
  try {
    logger.emit(
      sanitizeStructuredLog({
        timestamp: new Date().toISOString(),
        environment: 'internal_test',
        service: 'api',
        correlationId: /^[A-Za-z0-9_-]{1,128}$/.test(documentId)
          ? documentId
          : 'unreadable_document_id',
        operation,
        result: 'error',
        errorCode: 'INTERNAL_ERROR',
        durationMs: 0,
        retryState: 'none',
        rowCount
      })
    );
  } catch {
    // Logging must never change the answer.
  }
}

/**
 * JSON stdout logger with a per-minute volume cap so isolated tests cannot
 * run away on log cost. Forbidden PII keys throw rather than print.
 */
export class StdoutStructuredLogger implements StructuredLogger {
  private windowStartMs = 0;
  private emitted = 0;

  public constructor(
    private readonly nowMs: () => number = Date.now,
    private readonly write: (line: string) => void = (line) => {
      process.stdout.write(`${line}\n`);
    }
  ) {}

  public emit(entry: StructuredLog): void {
    const safe = sanitizeStructuredLog(entry);
    const now = this.nowMs();
    if (now - this.windowStartMs >= 60_000) {
      this.windowStartMs = now;
      this.emitted = 0;
    }
    if (this.emitted >= MAX_STRUCTURED_LOGS_PER_MINUTE) return;
    this.emitted += 1;
    this.write(JSON.stringify(safe));
  }
}
