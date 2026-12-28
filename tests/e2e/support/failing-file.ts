import { createServer, request as ask } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type Page } from '@playwright/test';

/** 一個檔案沒下載到的三種樣子：測試擋掉、伺服器回 503、伺服器中斷連線。 */
export const FAILURES = ['擋掉', '回 503', '斷線'] as const;
export type Failure = (typeof FAILURES)[number];

/**
 * 讓符合 `file` 的檔案下載失敗，直到 `repair()`。「斷線」不經過攔截：另外開一個
 * 伺服器轉送原本的網站，輪到那個檔案就直接切斷，所以要從 `origin` 打開頁面。
 *
 * 那個伺服器不留連線，每個請求都用新的連線。留著的連線被切斷時，Linux 上的 WebKit
 * 會自己換一條再送，它的連線庫 libsoup 3.7.1 以前有臭蟲（9ba1243a），整個網路程序
 * 會當掉，重新整理就報「internal error」。iPhone 和 Mac 不用這個連線庫。
 */
export async function failing(page: Page, how: Failure, file: RegExp) {
  const site = test.info().project.use.baseURL;
  let broken = true;
  const asked: string[] = [];
  page.on('request', (request) => {
    if (file.test(request.url())) asked.push(request.resourceType());
  });
  let origin = '';
  if (how === '斷線') {
    const server = createServer((request, response) => {
      if (broken && file.test(request.url ?? '')) {
        request.socket.destroy();
        return;
      }
      request.pipe(
        ask(
          new URL(request.url ?? '/', site),
          { method: request.method, headers: request.headers },
          (answer) => {
            response.writeHead(answer.statusCode ?? 502, {
              ...answer.headers,
              connection: 'close'
            });
            answer.pipe(response);
          }
        )
      );
    });
    await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
    page.once('close', () => {
      server.close();
      server.closeAllConnections();
    });
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  } else
    await page.route(file, (route) =>
      !broken
        ? route.fallback()
        : how === '擋掉'
          ? route.abort()
          : route.fulfill({ status: 503, body: '' })
    );
  return {
    origin,
    /** 到目前為止要過這個檔案的方式，照順序。 */
    asked: () => [...asked],
    repair: () => {
      broken = false;
    }
  };
}
