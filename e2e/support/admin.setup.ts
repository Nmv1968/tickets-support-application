import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { test as setup } from '@playwright/test';
import { login } from './api';
import { ADMIN_PASSWORD, ADMIN_STATE, ADMIN_USERNAME, BASE_URL, STACK_ENV_FILE } from './env';
import { storageStateFor } from './session';

/**
 * The project "setup" of playwright.config.ts, which only "chromium" depends on: logs in once as the
 * admin of the stack and keeps the session as the browser keeps it, in the folder of the project
 * (.auth-<project>/), so that the tests start already inside the application. The login screen
 * has a test of its own; "fresh" and "upgrade" log in by themselves.
 */
setup('sesión del admin de la pila', async ({ request }) => {
  // The health check of the API: it answers once the API is up and reaches its database.
  const response = await request.get('/api/health', { timeout: 10_000 }).catch(() => null);
  if (!response?.ok()) {
    throw new Error(`El API no responde en ${BASE_URL}. Levanta la pila de pruebas con "npm run stack:up" (en e2e/).`);
  }
  if (!ADMIN_PASSWORD) throw new Error(`Falta la contraseña del admin de pruebas: no existe ${STACK_ENV_FILE} ni E2E_ADMIN_PASSWORD.`);

  const session = await login(ADMIN_USERNAME, ADMIN_PASSWORD);
  mkdirSync(dirname(ADMIN_STATE), { recursive: true });
  writeFileSync(ADMIN_STATE, JSON.stringify(storageStateFor(session), null, 2));
});
