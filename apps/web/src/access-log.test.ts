import { mkdtempSync, readFileSync } from 'node:fs';
import * as files from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { accessLogLine, appendAccessLog } from '../access-log.mjs';

type FilesModule = typeof files;

// The real functions, only watched: the other cases still write files.
vi.mock('node:fs/promises', async (original) => {
  const real = await original<FilesModule>();
  return {
    ...real,
    mkdir: vi.fn(real.mkdir),
    appendFile: vi.fn(real.appendFile)
  };
});

const request = {
  method: 'GET',
  url: '/booking?name=secret#frag',
  socket: { remotePort: 4242 }
};

describe('test-only web access log', () => {
  it('logs the pathname only, never the query string or hash', () => {
    const line = accessLogLine(
      { method: 'GET', url: request.url, remotePort: 4242 },
      new Date('2026-12-08T00:00:00.000Z')
    );
    expect(line).toBe('2026-12-08T00:00:00.000Z GET /booking 4242\n');
  });

  it('writes nothing when the path is unset', async () => {
    vi.mocked(files.mkdir).mockClear();
    vi.mocked(files.appendFile).mockClear();
    await appendAccessLog(undefined, request);
    await appendAccessLog('', request);
    expect(files.mkdir).not.toHaveBeenCalled();
    expect(files.appendFile).not.toHaveBeenCalled();
  });

  it('appends exactly one line per request, creating the directory', async () => {
    const file = join(
      mkdtempSync(join(tmpdir(), 'access-log-')),
      'sub',
      'a.log'
    );
    await appendAccessLog(file, request);
    const lines = readFileSync(file, 'utf8').split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\S+ GET \/booking 4242$/);
  });
  it('never throws for a malformed URL', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'access-log-'));
    const file = join(dir, 'access.log');
    const request = { method: 'POST', url: '//', socket: { remotePort: 1 } };
    expect(() => appendAccessLog(file, request)).not.toThrow();
    await appendAccessLog(file, request);
  });
});
