import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const files = vi.hoisted(() => ({
  mkdir: vi.fn(async () => {}),
  writeFile: vi.fn(async () => {})
}));
vi.mock('node:fs/promises', () => files);
vi.mock('node:child_process', () => ({ execFile: vi.fn() }));
const origin =
  'https://beauessence-clinic-staging--synthetic-review-synthetic.web.app';
const originalExitCode = process.exitCode;
// The page that is really served, with its unhashed local assets swapped for one
// content-hashed script as the build does.
const bookingHtml =
  readFileSync(
    new URL('../apps/web/public/patient.html', import.meta.url),
    'utf8'
  ).replace(/\b(?:src|href)="[^"]+\.(?:js|css)"/g, '') +
  '<script src="/app.1234567890.js"></script>';

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.stubEnv('PREVIEW_URL', origin);
  vi.stubEnv('GITHUB_SHA', 'a'.repeat(40));
  files.mkdir.mockClear();
  files.writeFile.mockClear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  process.exitCode = originalExitCode;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function securityHeaders(asset, extra = {}) {
  return new Headers({
    'content-security-policy':
      "default-src 'self'; frame-ancestors 'none'; require-trusted-types-for 'script'",
    'cross-origin-opener-policy': 'same-origin-allow-popups',
    'cross-origin-resource-policy': 'same-origin',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'x-robots-tag': 'noindex',
    'cache-control': asset ? 'public, max-age=31536000, immutable' : 'no-cache',
    ...extra
  });
}

function redirectResponse(url, location) {
  return {
    status: 302,
    url: String(url),
    headers: securityHeaders(false, { location }),
    text: () => Promise.resolve('')
  };
}

function response(url, status = 200) {
  const target = String(url);
  if (target === `${origin}/` && status === 200) {
    return redirectResponse(url, '/booking');
  }
  const asset = target.endsWith('.js');
  const body = bookingHtml;
  return {
    status,
    url: target,
    headers: securityHeaders(asset),
    text: () => Promise.resolve(body)
  };
}
function report() {
  return JSON.parse(
    files.writeFile.mock.calls.find(([path]) =>
      path.endsWith('preview-deployment.json')
    )[1]
  );
}
async function started(fetch) {
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled(), {
    timeout: 1000,
    interval: 1
  });
}

describe('preview request deadlines with synthetic HTTP and memory-only evidence', () => {
  it('records each hanging page as failed without retrying it', async () => {
    const fetch = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal('fetch', fetch);
    const completion = import('./verify-preview-deployment.mjs');
    await started(fetch);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(files.writeFile).toHaveBeenCalledTimes(2);
    await completion;
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.every(([, init]) => init.signal.aborted)).toBe(
      true
    );
    expect(report().conclusion).toBe('failure');
    expect(
      report().checks.filter((check) => check.name.endsWith('fetch completed'))
    ).toHaveLength(2);
    expect(process.exitCode).toBe(1);
  });

  it('bounds HTML response-body consumption as well as fetch', async () => {
    const fetch = vi.fn((url) =>
      String(url) === `${origin}/`
        ? Promise.resolve(response(url))
        : Promise.resolve({
            ...response(url),
            text: () => new Promise(() => {})
          })
    );
    vi.stubGlobal('fetch', fetch);
    const completion = import('./verify-preview-deployment.mjs');
    await started(fetch);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(files.writeFile).toHaveBeenCalledTimes(2);
    await completion;
    expect(report().conclusion).toBe('failure');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('bounds the independently fetched asset and keeps failed evidence', async () => {
    const fetch = vi.fn((url) =>
      String(url).endsWith('.js')
        ? new Promise(() => {})
        : Promise.resolve(response(url))
    );
    vi.stubGlobal('fetch', fetch);
    const completion = import('./verify-preview-deployment.mjs');
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(4), {
      timeout: 1000,
      interval: 1
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await completion;
    expect(report().conclusion).toBe('failure');
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(fetch.mock.calls[3][1].signal.aborted).toBe(true);
  });

  it('bounds cancellation of an unused asset body before declaring success', async () => {
    const cancel = vi.fn(() => new Promise(() => {}));
    const fetch = vi.fn((url) =>
      Promise.resolve({
        ...response(url),
        ...(String(url).endsWith('.js') ? { body: { cancel } } : {})
      })
    );
    vi.stubGlobal('fetch', fetch);
    const completion = import('./verify-preview-deployment.mjs');
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1), {
      timeout: 1000,
      interval: 1
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await completion;
    expect(report().conclusion).toBe('failure');
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(fetch.mock.calls[3][1].signal.aborted).toBe(true);
  });

  it('preserves successful 302 booking redirect, booking HTML and immutable asset checks', async () => {
    const fetch = vi.fn((url) => Promise.resolve(response(url)));
    vi.stubGlobal('fetch', fetch);
    await import('./verify-preview-deployment.mjs');
    expect(report().conclusion).toBe('success');
    expect(report().commitSource).toBe('local checkout');
    expect(report().checks.every((check) => check.passed)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(
      fetch.mock.calls.every(
        ([, init]) =>
          init.signal instanceof AbortSignal && init.redirect === 'manual'
      )
    ).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails closed on cross-host redirect from / without following it', async () => {
    const fetch = vi.fn((url) =>
      Promise.resolve(
        String(url) === `${origin}/`
          ? redirectResponse(url, 'https://evil.example/clinic')
          : response(url)
      )
    );
    vi.stubGlobal('fetch', fetch);
    await import('./verify-preview-deployment.mjs');
    expect(report().conclusion).toBe('failure');
    expect(process.exitCode).toBe(1);
    const calledUrls = fetch.mock.calls.map(([u]) => String(u));
    expect(calledUrls).not.toContain('https://evil.example/clinic');
    expect(
      report().checks.some(
        (c) => c.name.includes('redirect stays on staging host') && !c.passed
      )
    ).toBe(true);
  });

  it('fails closed on wrong redirect target or missing booking marker', async () => {
    const wrongTarget = vi.fn((url) =>
      Promise.resolve(
        String(url) === `${origin}/`
          ? redirectResponse(url, '/unexpected')
          : response(url)
      )
    );
    vi.stubGlobal('fetch', wrongTarget);
    await import('./verify-preview-deployment.mjs');
    expect(report().conclusion).toBe('failure');
    expect(wrongTarget.mock.calls.map(([u]) => String(u))).not.toContain(
      `${origin}/unexpected`
    );

    vi.resetModules();
    files.writeFile.mockClear();
    process.exitCode = originalExitCode;

    const missingMarker = vi.fn((url) => {
      if (String(url) !== `${origin}/booking`) {
        return Promise.resolve(response(url));
      }
      return Promise.resolve({
        ...response(url),
        text: () => Promise.resolve('ONLINE PREVIEW')
      });
    });
    vi.stubGlobal('fetch', missingMarker);
    await import('./verify-preview-deployment.mjs');
    expect(report().conclusion).toBe('failure');
    expect(
      report().checks.some(
        (c) => c.name.includes('id="patient-name"') && !c.passed
      )
    ).toBe(true);
  });

  it('preserves HTTP failure evidence without automatic retries', async () => {
    const fetch = vi.fn((url) => Promise.resolve(response(url, 503)));
    vi.stubGlobal('fetch', fetch);
    await import('./verify-preview-deployment.mjs');
    expect(report().conclusion).toBe('failure');
    expect(
      report()
        .checks.filter(
          (check) =>
            check.name.endsWith('HTTP 302 redirect') ||
            check.name.endsWith('HTTP 200')
        )
        .every((check) => !check.passed)
    ).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
