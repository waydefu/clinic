import { createServer, request as ask } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type Page, type Request } from '@playwright/test';

/** 一個檔案沒下載到的三種樣子：測試擋掉、伺服器回 503、伺服器中斷連線。 */
export const FAILURES = ['擋掉', '回 503', '斷線'] as const;
export type Failure = (typeof FAILURES)[number];

/**
 * 讓符合 `file` 的檔案下載失敗，直到 `repair()`。「斷線」不經過攔截：另外開一個
 * 伺服器轉送原本的網站，輪到那個檔案就直接切斷，所以要從 `origin` 打開頁面。
 */
export async function failing(page: Page, how: Failure, file: RegExp) {
  const site = test.info().project.use.baseURL;
  let broken = true;
  const ended: string[] = [];
  const end = (request: Request) => {
    if (file.test(request.url())) ended.push(request.resourceType());
  };
  page.on('requestfinished', end);
  page.on('requestfailed', end);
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
            response.writeHead(answer.statusCode ?? 502, answer.headers);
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
    /**
     * 要過這個檔案、已經有結果（讀完或失敗）的方式，照順序。只看「送出去了」不夠：還在路上
     * 就重新整理，那一次會被取消，Safari 又拿到失敗的那一份。
     */
    ended: () => [...ended],
    repair: () => {
      broken = false;
    }
  };
}
