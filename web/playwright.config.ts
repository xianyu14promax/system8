import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:8796',
    channel: 'msedge',
    locale: 'zh-CN',
    viewport: { width: 1440, height: 960 },
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'node e2e/start.mjs',
    url: 'http://127.0.0.1:8796/health',
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
