import { createHash } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { FIRST_SPACE } from '../support/accounts';
import { Api } from '../support/api';
import { consoleLink, openConsole } from '../support/console';
import { auditRows } from '../support/database-rules';
import { expect, test } from '../support/fixtures';
import { apiLog, loginsFrom, queryJson, sqlInt, sqlText, webhookRequests } from '../support/stack';

// The alerts (docs/multi-tenant.md 10.9): what each one comes from, who sees it and where, and what the
// server of ALERT_WEBHOOK_URL gets, which here is the service `webhook` of docker-compose.e2e.yml. What
// happens when that server fails, and the rest of the arithmetic of the window, is in the tests of the API.
// Only the first few users and addresses of a window have an alert of their own: run more than five times in
// 15 minutes on the same stack, these tests find the one that counts them all instead.

/** The thresholds of an installation that sets none: ALERT_USER_FAILURES and ALERT_ADDRESS_FAILURES, in ALERT_WINDOW_MINUTES. */
const FAILURES = 10;
const MINUTES = 15;
/** The failed logins that lock a username for the address they come from: nobody gets to FAILURES from a single one. */
const LOCKS_AT = 5;

interface Alert {
  id: number;
  createdAt: string;
  kind: string;
  text: string;
  space: { id: number; slug: string; name: string } | null;
  unread: boolean;
}

/** An address for this test alone, of the network nobody has that is kept for trials (198.18.0.0/15). */
function addressFor(uid: string, number: number): string {
  const [a, b, c] = createHash('sha256').update(`${uid}/${number}`).digest();
  return `198.${18 + (a % 2)}.${b}.${c}`;
}

/**
 * The alerts with one of these texts, as the bell (`/api/alerts`) or the console (`/api/admin/alerts`) lists
 * them: the last 20, and the last 10 of failed logins. The console has the ones of every test, so each is
 * looked for as soon as it is made.
 */
async function listed(api: Api, path: '/api/alerts' | '/api/admin/alerts', ...texts: string[]): Promise<Alert[]> {
  return (await api.get<{ items: Alert[] }>(path)).items.filter(({ text }) => texts.includes(text));
}

/** What the webhook got with that text, once there is something: the API sends each alert after what caused it has its answer. */
async function sent(text: string, after = 0): Promise<Record<string, unknown>[]> {
  const bodies = async (): Promise<Record<string, unknown>[]> =>
    (await webhookRequests()).map(({ body }) => JSON.parse(body) as Record<string, unknown>).filter((body) => body.text === text && Number(body.id) > after);
  await expect.poll(async () => (await bodies()).length, { message: `«${text}» en el webhook` }).toBeGreaterThan(0);
  return bodies();
}

const bell = (page: Page, name: string | RegExp): Locator => page.getByRole('button', { name, exact: true }).filter({ visible: true });

/** On the list of cases of their space, with the live updates on. */
async function openCases(page: Page): Promise<void> {
  await page.goto('/casos');
  await expect(page.getByText('En vivo', { exact: true })).toBeVisible();
}

test('diez ingresos fallidos con un usuario avisan una sola vez: a quien administra su espacio, a los superadmins y al webhook', async ({ api, uid, newSpace, newUser, pageAs }) => {
  const space = await newSpace();
  const [admin, agent] = [await newUser('ADMIN', space), await newUser('AGENT', space)];
  const password = `probada-${uid}`;
  const tries = (count: number): { username: string; password: string }[] => Array(count).fill({ username: agent.username, password });
  const text = `${FAILURES} ingresos fallidos en ${MINUTES} minutos con el usuario «${agent.username}».`;
  /** Each alert is written with its row of the audit: once the rows are there, so is whatever alert they make. */
  const failures = (count: number): Promise<void> =>
    expect
      .poll(async () => (await auditRows(`"action" = 'auth.login_failed' AND "spaceId" = ${sqlInt(space.id)} AND "targetId" = ${sqlText(sqlInt(agent.id))}`)).length)
      .toBe(count);

  const page = await pageAs(admin);
  await openCases(page);
  // The one of who made the space, a superadmin who is not in it.
  await expect(bell(page, 'Avisos: 1 alerta nueva')).toBeVisible();

  // Past the fifth, the username is locked for that address: the rest comes from another one.
  expect(await loginsFrom(addressFor(uid, 1), tries(LOCKS_AT + 1))).toEqual([...Array(LOCKS_AT).fill(401), 429]);
  await failures(LOCKS_AT);
  expect(await listed(space.api, '/api/alerts', text)).toEqual([]);

  expect(await loginsFrom(addressFor(uid, 2), tries(LOCKS_AT))).toEqual(Array(LOCKS_AT).fill(401));
  await expect(bell(page, 'Avisos: 2 alertas nuevas')).toBeVisible();
  await bell(page, /^Avisos: /).click();
  await expect(page.getByRole('dialog', { name: 'Avisos' }).getByRole('list', { name: 'Alertas nuevas' })).toContainText(text);
  const stored = await listed(api, '/api/admin/alerts', text);
  expect(stored).toEqual([{ id: expect.any(Number), createdAt: expect.any(String), kind: 'login.user_failures', text, space: null, unread: true }]);

  // One more is of the same: nobody is told twice.
  expect(await loginsFrom(addressFor(uid, 3), tries(1))).toEqual([401]);
  await failures(FAILURES + 1);
  expect(await listed(space.api, '/api/alerts', text)).toHaveLength(1);

  // The one of the superadmins is the one sent, and not the copy of each space.
  expect(await sent(text)).toEqual([
    { id: stored[0].id, kind: 'login.user_failures', createdAt: stored[0].createdAt, text, space: null, details: { failures: FAILURES, minutes: MINUTES, username: agent.username } },
  ]);
  const requests = await webhookRequests();
  const { body, ...request } = requests.find((item) => item.body.includes(agent.username))!;
  expect(request).toEqual({ method: 'POST', url: '/alertas?clave=clave-del-webhook-de-pruebas', type: 'application/json; charset=utf-8' });
  expect(body).not.toContain(password);
  expect(body).not.toContain(agent.password);
});

test('lo que alguien escribió como un usuario que no existe no está en la alerta, y la de una dirección dice cuál es: las dos, solo para los superadmins', async ({ api, uid, newSpace, newUser }) => {
  const space = await newSpace();
  const admin = await newUser('ADMIN', space);
  const { items } = await api.get<{ items: Alert[] }>('/api/admin/alerts');
  const before = items[0]?.id ?? 0;
  // Whoever writes their password in the wrong box.
  const typed = `clave-en-la-casilla-${uid}`;
  const login = (username: string): { username: string; password: string } => ({ username, password: `otra-${uid}` });
  const [first, second] = [addressFor(uid, 1), addressFor(uid, 2)];

  // The second address has FAILURES of its own, whatever the names.
  expect(await loginsFrom(first, Array(LOCKS_AT).fill(login(typed)))).toEqual(Array(LOCKS_AT).fill(401));
  const others = Array.from({ length: FAILURES - LOCKS_AT }, (_, index) => login(`nadie-${index}-${uid}`));
  expect(await loginsFrom(second, [...Array(LOCKS_AT).fill(login(typed)), ...others])).toEqual(Array(FAILURES).fill(401));

  const ofTheName = `${FAILURES} ingresos fallidos en ${MINUTES} minutos con un usuario que no existe (de ${typed.length} caracteres).`;
  const ofTheAddress = `${FAILURES} ingresos fallidos en ${MINUTES} minutos desde la dirección ${second}.`;
  const inTheConsole = async () => (await listed(api, '/api/admin/alerts', ofTheName, ofTheAddress)).filter(({ id }) => id > before);
  await expect.poll(async () => (await inTheConsole()).length).toBe(2);
  const limits = { failures: FAILURES, minutes: MINUTES };
  expect(await sent(ofTheName, before)).toMatchObject([{ kind: 'login.user_failures', space: null, details: { ...limits, usernameLength: typed.length } }]);
  expect(await sent(ofTheAddress, before)).toMatchObject([{ kind: 'login.address_failures', space: null, details: { ...limits, address: second } }]);

  // Of nobody's space: its administrator has only the one of who made it.
  const asAdmin = await Api.loggedIn(admin);
  try {
    expect((await asAdmin.get<{ items: Alert[] }>('/api/alerts')).items.map(({ kind }) => kind)).toEqual(['space.entered']);
  } finally {
    await asAdmin.dispose();
  }

  // Not in the database, nor in what leaves, nor in the log, where the address of the webhook is not either: its key is in it.
  expect(await queryJson<number>(`SELECT count(*) FROM "Alert" WHERE position(${sqlText(uid)} in "Alert"::text) > 0 AND "details" ? 'usernameLength'`)).toBe(0);
  expect(JSON.stringify(await webhookRequests())).not.toContain(typed);
  const log = (await apiLog()).join('\n');
  expect(log).not.toContain(typed);
  expect(log).not.toContain('clave-del-webhook-de-pruebas');
});

test('un superadmin que entra a un espacio que no es suyo avisa a quien lo administra, a los demás superadmins y al webhook', async ({ api, newSpace, newUser, newSuperadmin, pageAs }) => {
  const space = await newSpace();
  const [admin, agent, root] = [await newUser('ADMIN', space), await newUser('AGENT', space), await newSuperadmin()];
  const text = `«${root.username}» entró como superadmin al espacio «${space.name}», del que no es miembro.`;

  const page = await pageAs(admin);
  await openCases(page);
  // Who made the space went in to it too.
  await expect(bell(page, 'Avisos: 1 alerta nueva')).toBeVisible();

  // Without a notice that interrupts: the bell counts one more, by itself.
  const entered = await pageAs(root, { space: space.slug });
  await entered.goto('/casos');
  await expect(entered.getByRole('heading', { name: 'Casos de soporte' })).toBeVisible();
  await expect(bell(page, 'Avisos: 2 alertas nuevas')).toBeVisible();
  await expect(page.locator('app-toasts')).not.toContainText(root.username);

  // For another superadmin it is news. Not for the one who did it, who has it among the ones that are not.
  await expect.poll(async () => (await listed(api, '/api/admin/alerts', text)).map(({ unread }) => unread)).toEqual([true]);
  await openConsole(entered, 'Auditoría');
  await expect(consoleLink(entered, 'Auditoría')).toHaveAccessibleName(/^Auditoría \d+ sin leer$/);
  await entered.getByText(/^Ya leídas \(\d+\)$/).click();
  await expect(entered.getByText(text)).toBeVisible();
  const { id, slug, name } = space;
  expect(await sent(text)).toMatchObject([{ kind: 'space.entered', space: { id, slug, name }, details: {} }]);

  await bell(page, /^Avisos: /).click();
  const drawer = page.getByRole('dialog', { name: 'Avisos' });
  await expect(drawer.getByRole('heading', { name: 'Alertas de seguridad (2)' })).toBeVisible();
  await expect(drawer.getByRole('list', { name: 'Alertas nuevas' }).getByRole('listitem')).toHaveCount(2);
  await expect(drawer.getByText(text)).toBeVisible();
  // Described by the title of its section: the one of the cases assigned to the person is named almost the same («Marcar como leídos»).
  await expect(drawer.getByRole('button', { name: 'Marcar como leídas' })).toHaveAccessibleDescription('Alertas de seguridad (2)');
  await drawer.getByRole('button', { name: 'Marcar como leídas' }).click();
  await expect(drawer.getByText('Ya leídas (2)')).toBeFocused();

  // The server keeps what was read, for this person.
  await page.reload();
  await expect(bell(page, 'Avisos: 0 casos')).toBeVisible();

  const ofTheAgent = await pageAs(agent);
  await openCases(ofTheAgent);
  await bell(ofTheAgent, 'Avisos: 0 casos').click();
  await expect(ofTheAgent.getByRole('dialog', { name: 'Avisos' }).getByRole('heading', { name: /^Casos olvidados/ })).toBeVisible();
  await expect(ofTheAgent.getByRole('heading', { name: /^Alertas/ })).toHaveCount(0);
});

test('dar y quitar el superadmin, y suspender y eliminar un espacio, avisan en la consola y al webhook', async ({ api, newSpace, newUser, newSuperadmin }) => {
  const [suspended, deleted] = [await newSpace(), await newSpace()];
  const [root, person, admin] = [await newSuperadmin(), await newUser(), await newUser('ADMIN', suspended)];
  const who = `«${root.username}»`;
  const suspension = `${who} suspendió el espacio «${suspended.name}».`;
  const expected: [kind: string, text: string, details: Record<string, unknown>][] = [
    ['superadmin.granted', `${who} hizo superadmin a «${person.username}».`, { username: person.username }],
    ['superadmin.revoked', `${who} le quitó el superadmin a «${person.username}».`, { username: person.username }],
    ['space.suspended', suspension, { slug: suspended.slug, name: suspended.name }],
    ['space.deleted', `${who} eliminó el espacio «${deleted.name}», con 0 miembros y 0 casos.`, { slug: deleted.slug, name: deleted.name, members: 0, cases: 0 }],
  ];

  const asRoot = await Api.loggedIn(root, FIRST_SPACE.slug);
  try {
    for (const superadmin of [true, false]) await asRoot.send('PATCH', `/api/admin/users/${person.id}`, { superadmin });
    await asRoot.setSpaceStatus(suspended, 'SUSPENDED');
    await asRoot.send('DELETE', `/api/admin/spaces/${deleted.id}`, { name: deleted.name });
    const texts = expected.map(([, text]) => text);
    const newestFirst = [...expected].reverse();
    expect(await listed(api, '/api/admin/alerts', ...texts)).toMatchObject(newestFirst.map(([kind, text]) => ({ kind, text, space: null, unread: true })));
    // Who did it knows.
    expect(await listed(asRoot, '/api/admin/alerts', ...texts)).toMatchObject(newestFirst.map(([kind, text]) => ({ kind, text, unread: false })));
    for (const [kind, text, details] of expected) expect(await sent(text), text).toMatchObject([{ kind, space: null, details }]);
    await asRoot.setSpaceStatus(suspended, 'ACTIVE');
  } finally {
    await asRoot.dispose();
  }

  // While it is suspended nobody is in it: its administrator finds it when it opens again.
  const asAdmin = await Api.loggedIn(admin);
  try {
    expect(await listed(asAdmin, '/api/alerts', suspension)).toMatchObject([{ kind: 'space.suspended', unread: true }]);
  } finally {
    await asAdmin.dispose();
  }
});
