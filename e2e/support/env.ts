import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The folder of the end-to-end tests. Playwright runs from it (npm scripts of e2e/). */
export const E2E_DIR = join(__dirname, '..');

/** A file of the repository, as text with \n line ends whatever the checkout left. */
export function repoFile(...path: string[]): string {
  return readFileSync(join(E2E_DIR, '..', ...path), 'utf8').split('\r\n').join('\n');
}

/**
 * The Docker Compose project of the stack the tests run against: E2E_PROJECT, as for
 * scripts/stack.mjs, which names the files of each stack after it.
 */
export const PROJECT = process.env.E2E_PROJECT?.trim() || 'support-e2e';
if (!/^[a-z0-9][a-z0-9_-]*$/.test(PROJECT)) throw new Error(`E2E_PROJECT no es un nombre de proyecto válido: "${PROJECT}".`);

/** Written by `npm run stack:up` or `stack:upgrade` (scripts/stack.mjs): the port and the secrets of the throwaway stack. */
export const STACK_ENV_FILE = join(E2E_DIR, `.stack.${PROJECT}.env`);

function stackEnv(): Readonly<Record<string, string>> {
  if (!existsSync(STACK_ENV_FILE)) return {};
  const values: Record<string, string> = {};
  for (const line of readFileSync(STACK_ENV_FILE, 'utf8').split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match) values[match[1]] = match[2];
  }
  return values;
}

/** What the .env of the stack says: the users the API made at start-up come from it. */
export const STACK_ENV = stackEnv();

export const BASE_URL = process.env.E2E_BASE_URL ?? `http://localhost:${STACK_ENV.WEB_PORT ?? '4321'}`;
export const ADMIN_USERNAME = process.env.E2E_ADMIN_USERNAME ?? STACK_ENV.ADMIN_USERNAME ?? 'admin';
export const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? STACK_ENV.ADMIN_PASSWORD ?? '';

/** The browser of the admin session, saved by the setup project and used by every test of "chromium" unless it says otherwise. */
export const ADMIN_STATE = join(E2E_DIR, `.auth-${PROJECT}`, 'admin.json');

/** What the database held before `npm run stack:upgrade` started the API of this checkout on it. */
export const UPGRADE_SNAPSHOT = join(E2E_DIR, `.upgrade-${PROJECT}.json`);

/** What the console of the stack offers to import from its server, in place of importar/: made by scripts/stack.mjs. */
export const IMPORT_DIR = join(E2E_DIR, `.importar-${PROJECT}`);

/** The zone the application runs in (TZ of docker-compose.yml): "today" must be the same day for the browser and the API. */
export const TIME_ZONE = 'America/Guayaquil';
