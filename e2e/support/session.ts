import { readFileSync } from 'node:fs';
import { expect } from '@playwright/test';
import type { BrowserContextOptions } from '@playwright/test';
import { FIRST_SPACE } from './accounts';
import { requests } from './api';
import type { Session } from './api';
import { ADMIN_STATE, BASE_URL } from './env';

type StorageState = Exclude<BrowserContextOptions['storageState'], string | undefined>;

/** The cookie of the session: its name ends in a few letters that each installation has of its own (api/src/common/session-cookie.ts). */
export const SESSION_COOKIE = /^st_session_[0-9a-f]{8}$/;

/** A browser of this site with these keys in its localStorage. */
export function browserWith(stored: Record<string, string>, cookies: StorageState['cookies'] = []): StorageState {
  const localStorage = Object.entries(stored).map(([name, value]) => ({ name, value }));
  return { cookies, origins: [{ origin: new URL(BASE_URL).origin, localStorage }] };
}

/**
 * A browser already logged in as this user, as the web leaves it (web/src/app/core/auth.ts): the
 * session in its cookie, which no script reads, and who it is of in localStorage. In the space
 * `space`, by its slug, or in the one that needs no choice; without either, the web asks for it.
 */
export async function loggedIn(user: { username: string; password: string }, space?: string): Promise<StorageState> {
  const web = await requests({ 'X-Soporte-Client': 'web' });
  try {
    const response = await web.post('/api/auth/login', { data: { username: user.username, password: user.password, space } });
    expect(response.ok(), `el ingreso de ${user.username} → ${response.status()} ${await response.text()}`).toBe(true);
    const { user: person, multiSpace } = (await response.json()) as Session;
    return browserWith({ 'st.user': JSON.stringify({ ...person, multiSpace }) }, (await web.storageState()).cookies);
  } finally {
    await web.dispose();
  }
}

/** The token of the admin session the setup saved, which is what its cookie holds: for the requests of the tests, that go without cookies. */
export function adminToken(): string {
  const state = JSON.parse(readFileSync(ADMIN_STATE, 'utf8')) as StorageState;
  const token = state.cookies.find((cookie) => SESSION_COOKIE.test(cookie.name))?.value;
  if (!token) throw new Error(`${ADMIN_STATE} no tiene la sesión del admin`);
  return token;
}

/**
 * The headers of a request made with the admin session, for a test that calls the API through
 * Playwright's own `request`. A superadmin says in which space: there is more than one.
 */
export function adminHeaders(space: string = FIRST_SPACE.slug): Record<string, string> {
  return { Authorization: `Bearer ${adminToken()}`, 'X-Space': space };
}
