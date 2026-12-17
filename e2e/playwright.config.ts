import { defineConfig, devices } from '@playwright/test';
import { ADMIN_STATE, BASE_URL, TIME_ZONE } from './support/env';
import { readSnapshot } from './support/upgrade';

const CI = !!process.env.CI;

/**
 * An upgrade from a copy of a real installation (docs/multi-tenant.md, 6.4) and not from the
 * fixture: no trace, screenshot or video of its screens is kept, not even of a test that fails.
 */
const realCopy = readSnapshot()?.fixture === null;

/**
 * End-to-end tests against a throwaway stack of scripts/stack.mjs, one suite per stack, each in a
 * Docker Compose project of its own (E2E_PROJECT):
 *   - chromium: the application, on a stack of `npm run stack:up`, with several spaces: the project
 *     "setup" makes the second one, and saves the session the tests start with. Every test makes its
 *     own data under unique names, so they run in parallel and in any order on the same database.
 *   - fresh: a new installation, on a stack of `npm run stack:up -- --mcp` that no other test used.
 *     Its only space stays the only one, as in the suite "upgrade".
 *   - upgrade: an installation of the v1 updated by this checkout, on a stack of
 *     `npm run stack:upgrade:v1`. Only reads, so it can run in parallel too.
 * Each suite runs on its own: `npm test` (chromium), `npm run test:fresh`, `npm run test:upgrade`.
 * The project "screenshots" is not a suite: it makes the images of the README (`npm run screenshots`).
 */
export default defineConfig({
  testDir: './tests',
  fullyParallel: true,
  forbidOnly: CI,
  retries: CI ? 2 : 0,
  workers: CI ? 2 : undefined,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: CI ? [['list'], ['html', { open: 'never' }], ['github']] : [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: BASE_URL,
    // The browser in the zone of the application: "today" is the same day for the case form and the API.
    timezoneId: TIME_ZONE,
    locale: 'es-EC',
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    // Makes the second space, logs in once as the admin of the stack and saves the session in .auth-<project>/ (support/admin.setup.ts).
    { name: 'setup', testDir: './support', testMatch: /admin\.setup\.ts$/ },
    {
      name: 'chromium',
      testIgnore: /[\\/]tests[\\/](fresh|upgrade|screenshots)[\\/]/,
      dependencies: ['setup'],
      use: { ...devices['Desktop Chrome'], storageState: ADMIN_STATE },
    },
    { name: 'fresh', testDir: './tests/fresh', use: { ...devices['Desktop Chrome'] } },
    {
      name: 'screenshots',
      testDir: './tests/screenshots',
      // A whole browser and in Spanish: the images have what it writes by itself, as the button that chooses a file.
      use: {
        ...devices['Desktop Chrome'],
        channel: process.env.E2E_CHANNEL?.trim() || 'chromium',
        launchOptions: { args: ['--lang=es-419'], env: { ...process.env, LANGUAGE: 'es_419' } },
      },
    },
    {
      name: 'upgrade',
      testDir: './tests/upgrade',
      use: { ...devices['Desktop Chrome'], ...(realCopy ? { trace: 'off', screenshot: 'off', video: 'off' } : {}) },
    },
  ],
});
