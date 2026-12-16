import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { test as setup } from '@playwright/test';
import { FIRST_SPACE } from './accounts';
import { Api } from './api';
import { ADMIN_PASSWORD, ADMIN_STATE, ADMIN_USERNAME, BASE_URL, STACK_ENV_FILE } from './env';
import { loggedIn } from './session';

/** The second space of the stack of "chromium". Nobody is in it and no test works in it: each one makes its own (`newSpace`). */
const SECOND_SPACE = { slug: 'espacio-2', name: 'Espacio 2' };

/**
 * The project "setup" of playwright.config.ts, which only "chromium" depends on: makes the second
 * space, logs in once as the admin of the stack and goes in to the first one, and keeps the session as
 * the browser keeps it, in the folder of the project (.auth-<project>/), so that the tests start
 * already inside the application.
 *
 * The second space comes before any test: from then on the installation works as one of several teams
 * (the addresses with `/o/<slug>`, the cases numbered by the counter of each space), and no result
 * depends on which test made a space first. An installation of a single space is what "fresh" and
 * "upgrade" look at, which log in by themselves.
 */
setup('sesión del admin de la pila, y un segundo espacio', async ({ request }) => {
  // The health check of the API: it answers once the API is up and reaches its database.
  const response = await request.get('/api/health', { timeout: 10_000 }).catch(() => null);
  if (!response?.ok()) {
    throw new Error(`El API no responde en ${BASE_URL}. Levanta la pila de pruebas con "npm run stack:up" (en e2e/).`);
  }
  if (!ADMIN_PASSWORD) throw new Error(`Falta la contraseña del admin de pruebas: no existe ${STACK_ENV_FILE} ni E2E_ADMIN_PASSWORD.`);

  const admin = { username: ADMIN_USERNAME, password: ADMIN_PASSWORD };
  const api = await Api.loggedIn(admin, FIRST_SPACE.slug);
  try {
    // It is there already when the suite runs again on the same stack.
    if (!(await api.spaces()).some((space) => space.slug === SECOND_SPACE.slug)) await api.createSpace(SECOND_SPACE);
  } finally {
    await api.dispose();
  }

  const state = await loggedIn(admin, FIRST_SPACE.slug);
  mkdirSync(dirname(ADMIN_STATE), { recursive: true });
  writeFileSync(ADMIN_STATE, JSON.stringify(state, null, 2));
});
