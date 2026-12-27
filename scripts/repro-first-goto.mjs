// THROWAWAY (W-20261227-webkit-first-goto): how often does the first goto of a
// new WebKit page never finish? One browser, several loops. Not for main.
//
//   ARM=off     the page.goto wrapper that main uses today
//   ARM=on      the wrapper with the pass-through route on the first load
//   ARM=nocoop  main's wrapper, server without Cross-Origin-Opener-Policy
import { createRequire } from 'node:module';
import process from 'node:process';
import { chromium, devices, webkit } from '@playwright/test';

const arm = process.env.ARM ?? 'off';
const label = `${arm}-${process.env.MACHINE ?? 0}-${process.env.BROWSER ?? 0}`;
const loops = Number(process.env.LOOPS ?? 4);
const limit = Number(process.env.OPENS ?? 1e9);
const deadline = Date.now() + Number(process.env.RUN_SECONDS ?? 60) * 1_000;
const BASE = 'http://127.0.0.1:3210';
const TIMEOUT = 30_000;
// Mostly the light page: the swap happens before the page's own files load.
const PATHS = [
  '/privacy',
  '/staff',
  '/privacy',
  '/privacy',
  '/privacy',
  '/booking',
  '/privacy',
  '/privacy'
];

const { finishDownloadsBeforeLeaving: wrap } =
  await import(
    `../tests/e2e/support/test${{ on: '', early: '-early', lite: '-lite' }[arm] ?? '-before'}.ts`
  );

// Keep the protocol messages of every open page, by page proxy.
const fromTest = createRequire(import.meta.resolve('@playwright/test'));
const fromPlaywright = createRequire(fromTest.resolve('playwright'));
const { debug } = fromPlaywright('playwright-core/lib/utilsBundle');
const messages = new Map();
const proxyOf = new Map();
debug.log = (text) => {
  const line = String(text);
  const proxy = /"pageProxyId":"([^"]+)"/u.exec(line)?.[1];
  if (proxy === undefined) return;
  if (!messages.has(proxy)) messages.set(proxy, []);
  messages.get(proxy).push({ at: Date.now(), line });
  if (line.includes('"Playwright.navigate"')) {
    const id = /[?&]run=([\w-]+)/u.exec(line)?.[1];
    if (id !== undefined) proxyOf.set(id, proxy);
  }
};
debug.enable('pw:protocol');

const INTERESTING =
  /Playwright\.(?:navigate|provisionalLoadFailed)|Target\.(?:targetCreated|targetDestroyed|didCommitProvisionalTarget|resume)|Network\.(?:requestWillBeSent|requestIntercepted|interceptWithRequest|responseReceived|loadingFailed|loadingFinished|setInterceptionEnabled)|Page\.(?:frameNavigated|loadEventFired|domContentEventFired)/u;

/** One short line per navigation message, in the order Playwright saw them. */
function trace(id) {
  const lines = messages.get(proxyOf.get(id)) ?? [];
  const start = lines.findIndex(({ line }) =>
    line.includes('"Playwright.navigate"')
  );
  const from = lines.slice(Math.max(start, 0));
  const kept = from
    .map(({ at, line }) => ({ at: at - (from[0]?.at ?? 0), line }))
    .filter(({ line }) => INTERESTING.test(line));
  const text = kept.map(({ at, line }) => {
    const way = line.includes('SEND') ? '>' : '<';
    const names = [...line.matchAll(/method\\*":\\*"([\w.]+)/gu)].map(
      (match) => match[1]
    );
    const facts = [
      ...line.matchAll(
        /(targetId|newTargetId|oldTargetId|loaderId|isProvisional|error|errorText|url|type)\\*":\\*"?([^"\\,}]{1,90})/gu
      )
    ].map((match) => `${match[1]}=${match[2]}`);
    return `  +${at}ms ${way} ${names.join(' ')} ${[...new Set(facts)].slice(0, 6).join(' ')}`;
  });
  const index = (test) => kept.findIndex(({ line }) => test(line));
  return {
    text,
    failedAt: index((line) =>
      line.includes('"Playwright.provisionalLoadFailed"')
    ),
    // The request as the new web process announces it.
    sentAt: kept.findIndex(
      ({ line }, i) =>
        line.includes('Network.requestWillBeSent') &&
        line.includes(`run=${id}`) &&
        i > index((other) => other.includes('Target.targetCreated'))
    )
  };
}
const forget = (id) => {
  messages.delete(proxyOf.get(id));
  proxyOf.delete(id);
};

const engine = process.env.ENGINE === 'chromium' ? chromium : webkit;
const browser = await engine.launch(
  process.env.EXE ? { executablePath: process.env.EXE } : {}
);
const { defaultBrowserType: _type, ...safari } = devices['Desktop Safari'];
const total = {
  opens: 0,
  blank: 0,
  other: 0,
  failedBeforeSent: 0,
  lingered: 0,
  requestFailed: 0,
  unfinished: 0,
  pageErrors: 0,
  notReady: 0
};
const byPath = {};
const times = [];
const samples = new Set();
let serial = 0;

const within = (work, ms) =>
  Promise.race([
    work.catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, ms))
  ]);

async function open() {
  const number = serial++;
  const path = PATHS[number % PATHS.length];
  const id = `${label}-${number}`;
  // Same options as the webkit project in playwright.config.ts.
  const context = await browser.newContext({
    ...safari,
    baseURL: BASE,
    locale: 'zh-TW',
    timezoneId: 'Asia/Taipei',
    reducedMotion: 'reduce'
  });
  context.on('page', wrap);
  const page = await context.newPage();
  const waiting = new Set();
  let failed = 0;
  let errors = 0;
  page.on('request', (request) => waiting.add(request));
  page.on('requestfinished', (request) => waiting.delete(request));
  page.on('requestfailed', (request) => {
    waiting.delete(request);
    failed += 1;
  });
  page.on('pageerror', () => (errors += 1));
  const began = Date.now();
  byPath[path] ??= { opens: 0, blank: 0 };
  byPath[path].opens += 1;
  total.opens += 1;
  try {
    await page.goto(`${path}?run=${id}`, { timeout: TIMEOUT });
    times.push(Date.now() - began);
    (byPath[path].ms ??= []).push(Date.now() - began);
    // Taking the route away while the page still downloads must break nothing.
    if (path !== '/privacy' && number % 5 === 0) {
      total.lingered += 1;
      const ready =
        path === '/staff'
          ? page.getByRole('button', { name: '登入', exact: true })
          : page
              .getByRole('radio', { name: '初診' })
              .or(page.getByText('初診'));
      await ready
        .first()
        .waitFor({ timeout: 15_000 })
        .catch(() => (total.notReady += 1));
      await page.waitForTimeout(800);
      total.requestFailed += failed;
      total.pageErrors += errors;
      total.unfinished += waiting.size;
    }
    if (label.endsWith('-1-0') && !samples.has(path)) {
      samples.add(path);
      console.log(
        [`SAMPLE ${id} ${path} loaded`, ...trace(id).text.slice(0, 10)].join(
          '\n'
        )
      );
    }
  } catch (error) {
    const reason = String(error).split('\n')[0];
    const blank =
      /Timeout \d+ms exceeded/u.test(reason) && page.url() === 'about:blank';
    if (blank) {
      total.blank += 1;
      byPath[path].blank += 1;
    } else total.other += 1;
    const { text, failedAt, sentAt } = trace(id);
    const reversed = failedAt !== -1 && (sentAt === -1 || failedAt < sentAt);
    if (blank && reversed) total.failedBeforeSent += 1;
    console.log(
      [
        `STALL ${id} ${path} blank=${blank} url=${page.url()} provisionalLoadFailedAt=${failedAt} requestWillBeSentAt=${sentAt} :: ${reason}`,
        ...text.slice(0, 40),
        'END'
      ].join('\n')
    );
  }
  forget(id);
  await within(context.close(), 10_000);
}

const started = Date.now();
await Promise.all(
  Array.from({ length: loops }, async () => {
    while (Date.now() < deadline && serial < limit) await open();
  })
);
await within(browser.close(), 10_000);
times.sort((a, b) => a - b);
const at = (share) => times[Math.floor((times.length - 1) * share)];
for (const one of Object.values(byPath)) {
  const ms = (one.ms ?? []).sort((a, b) => a - b);
  one.ms = [0.25, 0.5, 0.75].map((share) => ms[Math.floor((ms.length - 1) * share)]);
}
const result = {
  label,
  ...total,
  byPath,
  seconds: Math.round((Date.now() - started) / 1_000),
  gotoMs: { p50: at(0.5), p95: at(0.95), max: at(1) }
};
console.log(`RESULT ${JSON.stringify(result)}`);
console.log(`::notice title=${label}::${JSON.stringify(result)}`);
process.exit(0);
