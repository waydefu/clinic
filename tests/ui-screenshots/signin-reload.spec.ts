// 登入後的連續截圖（W-20261228-signin-reload）：同一份腳本拍改前與改後。
// 從按下登入、伺服器收下的那一刻起，把瀏覽器畫出來的每一格存下來，標上第幾秒。
// 伺服器的回答固定慢 0.12 秒。姓名、電話、預約都是合成資料。
/* eslint-disable */
// @ts-nocheck
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { expect, test } from '../e2e/support/test';
import { serve, visit } from '../e2e/support/followup';
import { serveSignIn } from '../e2e/support/google-sign-in';

const OUT = process.env.SHOT_DIR ?? 'test-results/signin-reload';
const SIDE = process.env.SHOT_SIDE === 'after' ? '改後' : '改前';
mkdirSync(OUT, { recursive: true });

const at = (time) => new Date(`2030-10-16T${time}:00+08:00`).toISOString();
const row = (id, name, phone, time, status) =>
  visit(id, {
    status,
    startsAt: at(time),
    endsAt: at(time),
    patient: { name, phone, birthMonthDay: '05-20' }
  });

for (const [width, height] of [
  [390, 844],
  [1280, 800]
])
  test(`${width}`, async ({ page, browser }) => {
    await page.setViewportSize({ width, height });
    await page.clock.setFixedTime(new Date(at('09:30')));
    await serve(page, {
      rows: [
        row('appointment_a', '林淑芬', '0912345678', '10:00', 'confirmed'),
        row('appointment_b', '陳建宏', '0922333444', '11:30', 'confirmed'),
        row('appointment_c', '王美玲', '0933555666', '14:00', 'confirmed')
      ]
    });
    const signIn = await serveSignIn(page);
    signIn.expired = true;
    await page.route(
      (url) => url.protocol === 'http:' && url.pathname.startsWith('/v1/'),
      async (route) => {
        // 准不准看收到的那一刻，和真的伺服器一樣。
        const refused =
          signIn.expired &&
            !/\/v1\/(calendar-session|slots|schedule)/.test(route.request().url());
        await new Promise((resolve) => setTimeout(resolve, 120));
        if (refused)
          return route.fulfill({
            status: 401,
            json: { error: { code: 'AUTHENTICATION_REQUIRED' } }
          });
        return route.fallback();
      }
    );
    let from = 0;
    page.on('request', (request) => {
      if (
        request.method() === 'POST' &&
        request.url().endsWith('/v1/calendar-session')
      ) {
        from = Date.now();
        signIn.expired = false;
      }
    });
    await page.goto('/staff?internalTestBooking=1#overview');
    const enter = page.getByRole('button', { name: '用 Google 帳號登入' });
    await expect(enter).toBeVisible();
    const cdp = await page.context().newCDPSession(page);
    const frames = [];
    cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
      const now = Date.now();
      void cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
      if (from > 0) frames.push({ at: now - from, data });
      else frames[0] = { at: 0, data };
    });
    await cdp.send('Page.startScreencast', {
      format: 'png',
      everyNthFrame: 1
    });
    const cut = [];
    page.on('requestfailed', (request) => {
      const { protocol, pathname } = new URL(request.url());
      if (from > 0 && protocol === 'http:') cut.push(pathname);
    });
    await enter.click();
    await expect(page.locator('.app-shell')).toBeVisible();
    await page.waitForFunction(
      () =>
        document
          .querySelector('#today-list [data-appointment-card]')
          ?.checkVisibility(),
      undefined,
      { polling: 'raf' }
    );
    console.log(
      `BAR ${SIDE} ${width} 名單出現 ${Date.now() - from} 取消 ${cut.length} ${cut.join(' ')}`
    );
    await page.waitForTimeout(1500);
    await cdp.send('Page.stopScreencast');
    const seen = [];
    let last = '';
    for (const frame of frames) {
      const hash = createHash('sha1').update(frame.data).digest('hex');
      if (hash === last) continue;
      last = hash;
      seen.push(frame);
    }
    console.log(`BAR ${SIDE} ${width}: ${seen.map((f) => f.at).join(' ')}`);
    const w = width === 390 ? 195 : 400;
    const cols = width === 390 ? 6 : 3;
    const sheet = await browser.newPage({
      viewport: { width: cols * (w + 16) + 16, height: 400 },
      deviceScaleFactor: 2
    });
    await sheet.setContent(`<style>body{margin:16px 0 0 16px;font:14px sans-serif;background:#fff;color:#222}h1{font-size:16px;margin:0 0 12px}
      main{display:flex;flex-wrap:wrap;gap:16px}figure{margin:0;width:${w}px}img{width:100%;border:1px solid #999;display:block}figcaption{margin:4px 0}</style>
      <h1>${SIDE}，${width} 寬：從送出登入開始，畫面每變一次拍一格</h1><main>${seen
        .map(
          (f, i) =>
            `<figure><img src="data:image/png;base64,${f.data}"><figcaption>${i + 1}．${f.at === 0 ? '送出登入' : `第 ${(f.at / 1000).toFixed(2)} 秒`}</figcaption></figure>`
        )
        .join('')}</main>`);
    await sheet.screenshot({ path: `${OUT}/${width}.png`, fullPage: true });
    await sheet.close();
  });
