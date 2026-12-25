import process from 'node:process';

import base from './playwright.screenshots.config';

// 只跑 acceptance.spec.ts；兩倍解析度，最後由 tests/ui-screenshots/compose.py 縮到長邊 2000px 以內。
export default {
  ...base,
  testMatch: 'acceptance.spec.ts',
  fullyParallel: true,
  workers: 3,
  timeout: 60_000,
  use: {
    ...base.use,
    actionTimeout: 8_000,
    deviceScaleFactor: 2,
    launchOptions: {
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--lang=zh-TW'],
      env: { ...process.env, LANG: 'zh_TW.UTF-8', LANGUAGE: 'zh_TW' }
    }
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }]
};
