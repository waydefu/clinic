import type { Request, Route } from '@playwright/test';

/** 測試正扣著不回答的模擬請求；換頁時不等它們（見 `test.ts`）。 */
export const held = new WeakSet<Request>();

/** 扣住這個模擬請求的回答，直到 `released`。不用這個的話，這段時間換頁會先白等 3 秒。 */
export async function hold(
  route: Route,
  released: Promise<void>
): Promise<void> {
  const request = route.request();
  held.add(request);
  await released;
  held.delete(request);
}
