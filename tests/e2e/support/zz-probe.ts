// @ts-nocheck
/* 暫時的實驗，查完就刪。 */
import { createServer, request as ask } from 'node:http';
import { execSync } from 'node:child_process';
import { test, webkit, chromium } from '@playwright/test';

const FILE = /\/patient-app[^/]*\.js/;
const nap = (ms) => new Promise((k) => setTimeout(k, ms));
const pids = () => {
  const all = execSync('ps -eo pid,ppid,stat,args', { maxBuffer: 1e8 }).toString().split('\n').map((l) => l.trim().split(/\s+/));
  const mine = new Set([String(process.pid)]);
  for (let grew = true; grew; ) { grew = false; for (const [a, b] of all) if (mine.has(b) && !mine.has(a)) { mine.add(a); grew = true; } }
  return all.filter((r) => mine.has(r[0]) && /NetworkProcess|network.mojom/.test(r.slice(3).join(' '))).map((r) => r[0] + (r[2].startsWith('Z') ? 'Z' : '')).sort().join(',');
};
const THEMES = {
  now: "fetch(H)",
  none: "Promise.reject(new Error('none'))",
  keepalive: "fetch(H,{keepalive:true})",
  twice: "fetch(H,{signal:AbortSignal.timeout(2000)}).catch(()=>fetch(H,{cache:'reload',signal:AbortSignal.timeout(2000)}))"
};
export async function probe(name, { how = 'destroy', close = false, wait = 'asked', theme = 'now', slow = 0, times = Number(process.env.TIMES ?? 60) }) {
  test.setTimeout(600_000);
  const site = test.info().project.use.baseURL;
  let broken = true, log = [], t0 = 0;
  const handle = (q, r) => {
    q.socket.n = (q.socket.n ?? 0) + 1;
    if (close) r.setHeader('connection', 'close');
    if (slow && broken && FILE.test(q.url) && q.headers['sec-fetch-dest'] === 'empty' && !q.held) { q.held = true; log.push(`${Date.now() - t0}:held`); return setTimeout(() => handle(q, r), slow); }
    if (broken && FILE.test(q.url)) {
      log.push(`${Date.now() - t0}:${q.headers['sec-fetch-dest'] ?? '?'}#${q.socket.n}`);
      if (how === 'destroy') return q.socket.destroy();
      if (how === 'rst') return q.socket.resetAndDestroy();
      if (how === '503') { r.writeHead(503); return r.end(); }
    }
    if (q.socket.destroyed) return;
    const up = ask(new URL(q.url, site), { method: q.method, headers: { ...q.headers, 'accept-encoding': 'identity' } }, (a) => {
      const h = { ...a.headers }; if (close) h.connection = 'close';
      if (/\/theme/.test(q.url)) {
        let b = ''; a.on('data', (d) => (b += d)); a.on('end', () => {
          const n = b.replace(/fetch\(([^)]*)\)\.catch\(\(\)\s*=>\s*\{\s*\}\)/, (_, href) => `(window.__a=performance.now(),${THEMES[theme].replaceAll('H', href)}.then(x=>{window.__f='ok'+x.status+' '+Math.round(performance.now()-__a)},e=>{window.__f='fail '+Math.round(performance.now()-__a)}))`);
          if (n === b) console.log('PROBE theme not patched');
          h['content-length'] = Buffer.byteLength(n); r.writeHead(200, h); r.end(n); });
        return;
      }
      r.writeHead(a.statusCode, h); a.pipe(r);
    });
    up.on('error', () => {}); up.end();
  };
  const server = createServer(handle);
  await new Promise((k) => server.listen(0, '127.0.0.1', k));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const said = [];
  const type = test.info().project.name === 'webkit' ? webkit : chromium;
  const open = () => type.launch({ ...test.info().project.use.launchOptions, logger: { isEnabled: (n) => n === 'browser', log: (n, s, m) => said.push(String(m).slice(0, 300)) } });
  let browser = await open();
  console.log(`PROBE ${name} ${type.name()} ${browser.version()}`);
  const sum = {}, took = [];
  const once = async (i) => {
    broken = true; log = [];
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    const internal = []; let state = 'first', asked = 0, ended = 0;
    page.on('request', (q) => { if (FILE.test(q.url()) && q.resourceType() === 'fetch') asked++; });
    const end = (q) => { if (FILE.test(q.url()) && q.resourceType() === 'fetch') ended++; };
    page.on('requestfinished', end);
    page.on('requestfailed', (q) => { end(q); const e = q.failure()?.errorText ?? ''; if (/internal/i.test(e)) internal.push(`${state}:${q.resourceType()}`); });
    t0 = Date.now(); let bad = '';
    const p0 = pids();
    try {
      await page.goto(`${origin}/booking`);
      await page.getByRole('heading', { name: '線上預約暫時無法顯示' }).waitFor({ timeout: 5000 });
      const w = Date.now();
      while (theme !== 'none' && !(wait === 'asked' ? asked : ended) && Date.now() - w < 5000) await nap(20);
      if (theme === 'none') await nap(100);
    } catch (e) { bad += ' first:' + e.message.split('\n')[0].slice(0, 80); }
    const f = await page.evaluate(() => window.__f ?? null).catch(() => 'x');
    const p1 = pids(); broken = false; state = 'second';
    await page.reload().catch((e) => (bad += ' reload:' + e.message.split('\n')[0].slice(0, 80)));
    let ok = await page.locator('#patient-title').waitFor({ timeout: 3000 }).then(() => true, () => false);
    let again = '';
    if (!ok) { state = 'third'; await page.reload().catch((e) => (again += e.message.split('\n')[0].slice(0, 60))); again += await page.locator('#patient-title').waitFor({ timeout: 3000 }).then(() => 'ok', () => 'bad'); }
    const p2 = pids();
    const net = `${p0 === p1 ? 'same' : 'CHANGED'}/${p1 === p2 ? 'same' : 'CHANGED'}`;
    const fk = f === null ? 'pending' : String(f).split(' ')[0]; if (/ /.test(String(f))) took.push(+String(f).split(' ')[1]);
    const key = `${ok ? 'OK' : 'BAD'} fetch=${fk} net=${net} internal=${internal.length ? 'yes' : 'no'}${again && ' again=' + again}`;
    sum[key] = (sum[key] ?? 0) + 1;
    if (i < 2 || !ok || /CHANGED/.test(net) || internal.length || (ended === 0 && wait === 'ended')) console.log(`PROBE ${name} #${i} ok=${ok} f=${f} asked=${asked} ended=${ended} net=${p0}>${p1}>${p2} internal=[${internal}] ${bad} again=${again} | ${log.join(' ')}`);
    await context.close().catch(() => {});
  };
  for (let i = 0; i < times; i++) {
    const r = await Promise.race([once(i).then(() => '', (e) => 'ERR ' + e.message.split('\n')[0].slice(0, 90)), nap(25_000).then(() => 'STUCK')]);
    if (r) { sum[r] = (sum[r] ?? 0) + 1; console.log(`PROBE ${name} #${i} ${r} net=${pids()} | ${log.join(' ')}`); browser.close().catch(() => {}); browser = await open(); }
  }
  took.sort((a, b) => a - b);
  console.log(`PROBE SUM ${name} ${JSON.stringify(sum)} ms: min ${took[0]} mid ${took[took.length >> 1]} max ${took.at(-1)}`);
  const lines = said.filter((l) => /crash|segv|sig|soup|assert|critical|warn|error|terminated/i.test(l));
  console.log(`PROBE SAID ${name} ${said.length} ${JSON.stringify([...new Set(lines)].slice(0, 12))}`);
  await Promise.race([browser.close().catch(() => {}), nap(5000)]); server.closeAllConnections(); server.close();
  if (process.env.CI) { try { console.log('PROBE KERNEL ' + execSync('sudo -n journalctl -k --no-pager 2>/dev/null | grep -iE "segfault|trap|general protection|abort" | tail -8 || true').toString()); console.log('PROBE CORE ' + execSync('sudo -n coredumpctl list --no-pager 2>/dev/null | tail -5; ls -la /var/crash 2>/dev/null | tail -5; cat /proc/sys/kernel/core_pattern').toString()); } catch (e) { console.log('PROBE KERNEL x ' + e.message); } }
}
