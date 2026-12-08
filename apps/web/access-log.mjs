import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { URL } from 'node:url';

// Test-only diagnostic: one line per request, pathname only. Never headers,
// bodies or query strings (the pages handle personal data).
export function accessLogLine({ method, url, remotePort }, date = new Date()) {
  const pathname = new URL(url ?? '/', 'http://127.0.0.1').pathname;
  return `${date.toISOString()} ${method} ${pathname} ${remotePort}\n`;
}

// No-op when `logPath` is empty. Fire-and-forget; errors are swallowed so
// logging can never change a response. Returns the promise for tests only.
export function appendAccessLog(logPath, request) {
  if (!logPath) return Promise.resolve();
  // Formatting runs inside the chain: a malformed URL must not throw here.
  return Promise.resolve()
    .then(() =>
      accessLogLine({
        method: request.method,
        url: request.url,
        remotePort: request.socket?.remotePort
      })
    )
    .then(async (line) => {
      await mkdir(dirname(logPath), { recursive: true });
      await appendFile(logPath, line);
    })
    .catch(() => {});
}
