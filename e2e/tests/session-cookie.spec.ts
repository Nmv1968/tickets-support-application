import { createHmac } from 'node:crypto';
import type { Page } from '@playwright/test';
import { FIRST_SPACE, sessionOf } from '../support/accounts';
import { login, requests } from '../support/api';
import { BASE_URL, STACK_ENV } from '../support/env';
import { expect, test } from '../support/fixtures';
import { browserWith, loggedIn, SESSION_COOKIE } from '../support/session';

// The session of the browser is in a cookie that no script reads, and a request that only the cookie
// lets in has to come from the web of this site (docs/multi-tenant.md 10.2).

/** A token, whatever signed it: three parts of base64url, the first one the start of a JSON object. */
const TOKEN = /eyJ[\w-]+\.[\w-]+\.[\w-]+/;

/** What a script of the page could take: everything this browser keeps for the site. */
function readable(page: Page): Promise<string> {
  return page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie]));
}

test.describe('en el navegador', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('la web deja la sesión en una cookie que ningún script lee, y «Salir» la quita', async ({ page, newUser }) => {
    const user = await newUser();
    const sent: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.startsWith('/api/')) sent.push(JSON.stringify(request.headers()));
    });
    await page.goto('/login');
    await page.getByLabel('Usuario').fill(user.username);
    await page.getByLabel('Contraseña', { exact: true }).fill(user.password);
    const answer = page.waitForResponse('**/api/auth/login');
    await page.getByRole('button', { name: 'Ingresar', exact: true }).click();
    expect(await (await answer).text()).not.toMatch(TOKEN);
    await expect(page.getByText('En vivo', { exact: true })).toBeVisible();

    const [cookie, ...rest] = await page.context().cookies();
    expect(rest).toEqual([]);
    expect(cookie).toMatchObject({ name: expect.stringMatching(SESSION_COOKIE), httpOnly: true, sameSite: 'Strict', path: '/api', value: expect.stringMatching(TOKEN) });
    expect(await readable(page)).not.toMatch(TOKEN);
    expect(sent.length).toBeGreaterThan(5);
    for (const headers of sent) {
      expect(headers).toContain('"x-soporte-client":"web"');
      expect(headers).not.toContain('authorization');
    }

    await page.getByRole('button', { name: 'Salir' }).click();
    await expect(page).toHaveURL('/login');
    expect(await page.context().cookies()).toEqual([]);
    await page.goto('/casos');
    await expect(page).toHaveURL('/login');
  });

  // What the v1 kept: its token, and the user with no more than a role. The token of a v1 itself is in the suite "upgrade".
  test('una sesión abierta con la versión anterior sigue sin volver a entrar, y su token sale del navegador', async ({ browser, newUser }) => {
    const user = await newUser();
    const { token } = await login(user.username, user.password);
    const { id, username, name } = user;
    const context = await browser.newContext({ baseURL: BASE_URL, storageState: browserWith({ 'st.token': token, 'st.user': JSON.stringify({ id, username, name, role: 'AGENT' }) }) });
    try {
      const page = await context.newPage();
      await page.goto('/tablero');
      await expect(page).toHaveURL(`/o/${FIRST_SPACE.slug}/tablero`);
      await expect(page.getByRole('heading', { name: 'Tablero' })).toBeVisible();
      await expect(page.getByText(user.name, { exact: true })).toBeVisible();
      expect(await readable(page)).not.toMatch(TOKEN);
      expect((await context.cookies()).map((cookie) => cookie.name)).toEqual([expect.stringMatching(SESSION_COOKIE)]);
      // It is the same session, no longer than it was.
      const [cookie] = await context.cookies();
      const expires = (text: string): number => (JSON.parse(Buffer.from(text.split('.')[1], 'base64url').toString()) as { exp: number }).exp;
      expect(expires(cookie.value)).toBe(expires(token));
      await page.reload();
      await expect(page.getByRole('heading', { name: 'Tablero' })).toBeVisible();
    } finally {
      await context.close();
    }
  });
});

test('un cambio pedido con la cookie solo se acepta desde la página de la aplicación', async ({ newUser, uid }) => {
  const user = await newUser();
  const [cookie] = (await loggedIn(user)).cookies;
  const session = { Cookie: `${cookie.name}=${cookie.value}` };
  const web = { ...session, 'X-Soporte-Client': 'web' };
  const refusal = { status: 403, message: 'Esta petición no viene de la página de la aplicación. Recarga la página y vuelve a intentarlo.' };
  const http = await requests();
  const create = async (name: string, headers: Record<string, string>): Promise<{ status: number; message?: string }> => {
    const answer = await http.post('/api/companies', { headers, data: { name } });
    return { status: answer.status(), message: ((await answer.json()) as { message?: string }).message };
  };
  try {
    // The form of another site: the cookie goes by itself, and no header of the web with it.
    expect(await create(`Sin cabecera ${uid}`, session)).toEqual(refusal);
    expect(await create(`Otro cliente ${uid}`, { ...session, 'X-Soporte-Client': 'mcp/2' })).toEqual(refusal);
    // A page of another address, or of this machine on another port.
    for (const Origin of ['http://otro-sitio.ejemplo.test', 'http://localhost:1', 'null']) expect(await create(`Otro origen ${uid}`, { ...web, Origin }), Origin).toEqual(refusal);
    // As a browser says it, whatever the address.
    expect(await create(`Otro sitio ${uid}`, { ...web, Origin: BASE_URL, 'Sec-Fetch-Site': 'cross-site' })).toEqual(refusal);
    expect((await http.post('/api/auth/logout', { headers: session })).status(), 'salir').toBe(403);

    expect((await create(`De la web ${uid}`, { ...web, Origin: BASE_URL })).status).toBe(201);
    const companies = (await (await http.get('/api/companies', { headers: session })).json()) as { name: string }[];
    expect(companies.map((company) => company.name).filter((name) => name.endsWith(uid))).toEqual([`De la web ${uid}`]);
  } finally {
    await http.dispose();
  }
});

test('un token firmado con otro algoritmo, o sin firma, se rechaza', async ({ request, newUser }) => {
  const user = await newUser();
  const { token } = await login(user.username, user.password);
  const me = async (bearer: string): Promise<{ status: number; user: unknown }> => {
    const answer = await request.get('/api/auth/me', { headers: { Authorization: `Bearer ${bearer}` } });
    return { status: answer.status(), user: await answer.json() };
  };
  expect(await me(token)).toEqual({ status: 200, user: { ...sessionOf({ ...user, role: 'AGENT' }), multiSpace: true } });

  const payload = token.split('.')[1];
  const header = (alg: string): string => Buffer.from(JSON.stringify({ alg, typ: 'JWT' })).toString('base64url');
  // Even with the secret of the installation.
  const signed = (alg: string, hash: string): string => {
    const text = `${header(alg)}.${payload}`;
    return `${text}.${createHmac(hash, STACK_ENV.JWT_SECRET).update(text).digest('base64url')}`;
  };
  // This is how a good one is made, so it is only the algorithm that the other ones fail for.
  expect((await me(signed('HS256', 'sha256'))).status).toBe(200);
  for (const [alg, forged] of [
    ['HS512', signed('HS512', 'sha512')],
    ['HS384', signed('HS384', 'sha384')],
    ['none', `${header('none')}.${payload}.`],
  ]) {
    expect((await me(forged)).status, alg).toBe(401);
  }
});
