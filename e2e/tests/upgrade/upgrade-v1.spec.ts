import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { APIRequestContext } from '@playwright/test';
import { login, loginStatus } from '../../support/api';
import type { Role } from '../../support/api';
import { E2E_DIR } from '../../support/env';
import { expect, test } from '../../support/fixtures';
import { caseRow, openCase, search } from '../../support/ui';
import { caseCode, currentInvariants, fixtureAdmin, snapshotFixture, upgradeSnapshot, usersAfterStart } from '../../support/upgrade';
import type { Fixture, Invariants, UpgradeSnapshot, VariantEffect } from '../../support/upgrade';

// The suite "upgrade": a backup of the v1, restored by `npm run stack:upgrade:v1` (scripts/stack.mjs
// upgrade) and updated by the API of this checkout, as an installation is updated. Compares the
// database and what the API answers with the snapshot taken before the update, and with the
// fixture the backup came from. Only reads: it can run more than once on the same stack.
//
// With a copy of a real installation (docs/multi-tenant.md, 6.4) there is no fixture: the tests
// that need its passwords are skipped unless E2E_ADMIN_USERNAME and E2E_ADMIN_PASSWORD name an
// administrator of the copy.

const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

/** The snapshot and its fixture, read once per worker. */
let given: { snapshot: UpgradeSnapshot; fixture: Fixture | null } | undefined;
function state(): { snapshot: UpgradeSnapshot; fixture: Fixture | null } {
  if (!given) {
    const snapshot = upgradeSnapshot();
    given = { snapshot, fixture: snapshotFixture(snapshot) };
  }
  return given;
}

/** Someone who can administer after the update, with the password: of the fixture, or given for a real copy. */
function administrator(): { username: string; password: string } | null {
  const { snapshot, fixture } = state();
  if (fixture) return fixtureAdmin(fixture, snapshot);
  const username = process.env.E2E_ADMIN_USERNAME;
  const password = process.env.E2E_ADMIN_PASSWORD;
  return username && password ? { username, password } : null;
}

/**
 * The token of that administrator, from one login per worker: each login costs the API a bcrypt
 * comparison, and a real copy can have thousands of attachments to download. The suite changes no
 * password and ends no session, so the token lasts the whole run (JWT_EXPIRES_IN).
 */
let adminToken: string | undefined;
async function administratorToken(): Promise<string> {
  if (adminToken === undefined) {
    const admin = administrator();
    if (!admin) throw new Error('Sin un administrador con contraseña para esta copia.');
    adminToken = (await login(admin.username, admin.password)).token;
  }
  return adminToken;
}

/** GET of the API as that administrator; fails with its answer when it is refused. */
async function adminGet(request: APIRequestContext, path: string): Promise<{ body: Buffer; headers: Record<string, string> }> {
  const response = await request.get(path, { headers: { Authorization: `Bearer ${await administratorToken()}` } });
  // The answer as text only when it failed: read on every download, each file would be turned into text for nothing.
  if (!response.ok()) throw new Error(`${path} → ${response.status()} ${await response.text()}`);
  return { body: await response.body(), headers: response.headers() };
}

async function adminJson<T>(request: APIRequestContext, path: string): Promise<T> {
  return JSON.parse((await adminGet(request, path)).body.toString('utf8')) as T;
}

/**
 * What downloading the attachments may take on top of the timeout of a test, all of them in one
 * test: by file and by megabyte, so that a real copy with thousands of them fits as the fixture does.
 */
const MS_PER_ATTACHMENT = 250;
const MS_PER_MEGABYTE = 100;

/** What the variant of the snapshot did to the backup, as fixture-v1.mjs measured it (variantEffects); nothing without a variant. */
function variantEffect(fixture: Fixture, variant: string | null): VariantEffect {
  if (!variant) return { added: {}, sequences: fixture.sequences };
  const effect = fixture.variantEffects?.[variant];
  if (!effect) throw new Error(`fixture.json no dice qué hace la variante "${variant}": se escribe de nuevo con "npm run fixture:v1 -- --variants".`);
  return effect;
}

/**
 * The codes of the cases a variant added: one after another from the next one the sequence of the
 * backup gave, as inserts number them, so never the code of a deleted case.
 */
function addedCodes(fixture: Fixture, effect: VariantEffect): string[] {
  if (!effect.newCases) return [];
  const first = fixture.tickets.lastSequenceValue + 1;
  const codes = Array.from({ length: effect.newCases.count }, (_, index) => caseCode(first + index));
  expect([codes[0], codes.at(-1)]).toEqual([effect.newCases.first, effect.newCases.last]);
  return codes;
}

/** The migrations of this checkout (api/prisma/migrations): the update must have applied every one. */
function checkoutMigrations(): string[] {
  return readdirSync(join(E2E_DIR, '..', 'api', 'prisma', 'migrations'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/**
 * What the start-up of the API does with the admin of the .env, as the README tells it (ADMIN_USERNAME):
 * it is made again an administrator only when nobody else can administer. One line per variant of
 * the fixture (scripts/fixture-v1.mjs), and the backup without a variant.
 */
const ENV_ADMIN_AFTER: Record<string, { logsIn: false } | { logsIn: true; role: Role }> = {
  // As it was: an active administrator with its password.
  '': { logsIn: true, role: 'ADMIN' },
  // Deactivated, and rosa.prueba is still an active administrator: the start-up leaves it alone. Nobody
  // reactivates an account that an administrator closed.
  'env-admin-inactive': { logsIn: false },
  // An agent, with rosa.prueba still an administrator: it keeps logging in, as an agent.
  'env-admin-agent': { logsIn: true, role: 'AGENT' },
  // No administrator could log in: the start-up makes it one again, active, with its own password.
  'no-active-admin': { logsIn: true, role: 'ADMIN' },
  // Thousands of cases more and the users as they were: as without a variant.
  'many-cases': { logsIn: true, role: 'ADMIN' },
};

test.describe('actualización de una instalación v1', () => {
  test('el respaldo restaurado es el del fixture', () => {
    const { snapshot, fixture } = state();
    test.skip(!fixture, 'Copia de una instalación real: no hay fixture con qué compararla.');
    if (!fixture) return;
    const before = snapshot.invariants;
    // The rows and the cases the variant added to the backup, if any; the rest is the fixture's as it is.
    const effect = variantEffect(fixture, snapshot.variant);

    expect(snapshot.dump.sha256).toBe(fixture.dump.sha256);
    const { _prisma_migrations: migrationRows, ...counts } = fixture.counts;
    expect(Object.keys(effect.added).filter((table) => !(table in counts)), 'tablas a las que la variante agrega filas y que el fixture no cuenta').toEqual([]);
    expect(before.counts).toEqual(Object.fromEntries(Object.entries(counts).map(([table, rows]) => [table, rows + (effect.added[table] ?? 0)])));
    expect(before.migrations).toEqual(fixture.migrations);
    expect(migrationRows).toBe(fixture.migrations.length);
    expect(before.tickets).toEqual([...fixture.tickets.codes, ...addedCodes(fixture, effect)]);
    expect(before.archived).toEqual(fixture.tickets.archived);
    // The timer the fixture left running, which the fingerprint of each case then follows through the update.
    expect(before.cases.filter((item) => item.timerRunning).map((item) => item.code)).toEqual(fixture.tickets.runningTimer);
    for (const code of fixture.tickets.deletedCodes) expect(before.tickets).not.toContain(code);
    expect(before.sequences).toEqual(effect.sequences);
    expect(before.sequences.Ticket_id_seq).toBe(fixture.tickets.lastSequenceValue + (effect.newCases?.count ?? 0));
    expect(before.sla).toEqual(fixture.sla);
    expect(before.preferences).toEqual(fixture.preferences.map(({ username, key, value }) => ({ user: username, key, value })));
    expect(before.attachments).toEqual(
      fixture.attachments.map(({ id, code, filename, storedName, mime, size }) => ({ id, case: code, filename, storedName, mime, size })),
    );
    expect(snapshot.files).toEqual(Object.fromEntries(fixture.attachments.map((attachment) => [attachment.storedName, attachment.sha256])));
    // The APP_SECRET of the stack opens the keys the v1 stored, before the API of this checkout starts.
    expect(snapshot.ai).toEqual(fixture.ai.map(({ provider, apiKey }) => ({ provider, keyHint: `…${apiKey.slice(-4)}` })));
  });

  test('los invariantes no cambian con la actualización y se aplican todas las migraciones', () => {
    const { snapshot } = state();
    const before = snapshot.invariants;
    const after = currentInvariants();

    const { migrations: migrationsBefore, ...unchanged } = before;
    const { migrations: migrationsAfter, ...rest } = after;
    // The users as the start-up leaves them; it only adds one when a user of the .env it needs is missing.
    const users = usersAfterStart(before.users);
    const added = users.length - before.users.length;
    const expected: Omit<Invariants, 'migrations'> = {
      ...unchanged,
      users,
      counts: { ...before.counts, User: before.counts.User + added },
      sequences: added ? { ...before.sequences, User_id_seq: (before.sequences.User_id_seq ?? 0) + added } : before.sequences,
    };
    // Sorted here as there: the order of the database and the one of this code could differ.
    rest.users.sort((a, b) => (a.username < b.username ? -1 : a.username > b.username ? 1 : 0));
    expect(rest).toEqual(expected);

    // Every migration that was applied still is, and so is every migration of this checkout.
    expect(migrationsAfter).toEqual(expect.arrayContaining(migrationsBefore));
    expect(migrationsAfter).toEqual(expect.arrayContaining(checkoutMigrations()));
  });

  test('los adjuntos de antes se descargan con los mismos bytes y su nombre', async ({ request }) => {
    const { snapshot, fixture } = state();
    test.skip(!administrator(), 'Sin E2E_ADMIN_USERNAME y E2E_ADMIN_PASSWORD de un administrador de la copia.');
    const stored = snapshot.invariants.attachments.filter((attachment) => attachment.storedName in snapshot.files);
    expect(stored.length).toBeGreaterThan(0);
    const megabytes = Math.ceil(stored.reduce((total, attachment) => total + attachment.size, 0) / 1_000_000);
    test.setTimeout(test.info().timeout + stored.length * MS_PER_ATTACHMENT + megabytes * MS_PER_MEGABYTE);
    for (const attachment of stored) {
      const { body, headers } = await adminGet(request, `/api/attachments/${attachment.id}`);
      const digest = sha256(body);
      expect(digest, attachment.storedName).toBe(snapshot.files[attachment.storedName]);
      expect(headers['content-disposition']).toBe(`attachment; filename*=UTF-8''${encodeURIComponent(attachment.filename)}`);
      const uploaded = fixture?.attachments.find((item) => item.id === attachment.id);
      if (fixture) expect(digest).toBe(uploaded?.sha256);
    }
  });

  test('la configuración de IA se sigue descifrando con el APP_SECRET de antes', async ({ request }) => {
    const { snapshot, fixture } = state();
    test.skip(!administrator(), 'Sin E2E_ADMIN_USERNAME y E2E_ADMIN_PASSWORD de un administrador de la copia.');
    const config = await adminJson<{ id: string; hasKey: boolean; keyHint: string | null; baseUrl: string | null; model: string | null; active: boolean }[]>(
      request,
      '/api/ai/config',
    );
    for (const row of snapshot.invariants.ai) {
      const shown = config.find((item) => item.id === row.provider);
      // What Configuración > IA shows of the key: its last characters, which only a key that decrypts has.
      const hint = snapshot.ai.find((item) => item.provider === row.provider)?.keyHint ?? null;
      expect(shown, row.provider).toMatchObject({ hasKey: hint !== null, keyHint: hint, model: row.model, active: row.active });
      if (row.baseUrl !== null) expect(shown?.baseUrl).toBe(row.baseUrl);
      const sent = fixture?.ai.find((item) => item.provider === row.provider);
      if (sent) expect(shown?.keyHint).toBe(`…${sent.apiKey.slice(-4)}`);
    }
    // Whether the AI can be asked for something: an active provider with a model chosen, as before.
    const status = await adminJson<{ ready: boolean }>(request, '/api/ai/status');
    expect(status.ready).toBe(snapshot.invariants.ai.some((row) => row.active && !!row.model));
  });

  test('el logo, el SLA y los recordatorios siguen como en la v1', async ({ request }) => {
    const { fixture } = state();
    test.skip(!fixture, 'Copia de una instalación real: no hay fixture con qué compararla.');
    if (!fixture) return;
    const logo = await request.get('/api/branding/logo');
    expect(logo.ok()).toBe(true);
    expect(logo.headers()['content-type']).toBe(fixture.logo.mime);
    expect(sha256(await logo.body())).toBe(fixture.logo.sha256);
    expect(await (await request.get('/api/branding')).json()).toEqual({ logoVersion: fixture.logo.version });

    const sla = await adminJson<{ priority: string; hours: number }[]>(request, '/api/sla');
    expect(Object.fromEntries(sla.map((item) => [item.priority, item.hours]))).toEqual(fixture.sla);
    expect(await adminJson(request, '/api/settings/reminders')).toEqual(fixture.reminders);
  });

  test('el admin del .env queda como dice el README para la variante del respaldo', async () => {
    const { snapshot, fixture } = state();
    test.skip(!fixture, 'Las variantes son del fixture.');
    if (!fixture) return;
    const documented = ENV_ADMIN_AFTER[snapshot.variant ?? ''];
    expect(documented, `variante sin resultado documentado aquí: ${snapshot.variant}`).toBeDefined();

    // The same, as the users the start-up leaves (support/upgrade.ts): the table and the model agree.
    const modelled = usersAfterStart(snapshot.invariants.users).find((user) => user.username === fixture.admin.username);
    expect(modelled && modelled.active && modelled.hasPassword ? { logsIn: true, role: modelled.role } : { logsIn: false }).toEqual(documented);

    if (documented.logsIn) {
      const session = await login(fixture.admin.username, fixture.admin.password);
      expect(session.user.role).toBe(documented.role);
    } else {
      expect(await loginStatus(fixture.admin.username, fixture.admin.password)).toBe(401);
    }
  });

  test.describe('en el navegador', () => {
    // Starts with no session: the administrator logs in through the login screen.
    test.use({ storageState: { cookies: [], origins: [] } });

    test('un administrador del fixture ingresa y ve los casos de la v1 por su código, y descarga un adjunto', async ({ page }) => {
      const { snapshot, fixture } = state();
      test.skip(!fixture, 'Copia de una instalación real: sin contraseñas.');
      if (!fixture) return;
      const admin = fixtureAdmin(fixture, snapshot);

      await page.goto('/');
      await expect(page).toHaveURL(/\/login$/);
      await page.getByLabel('Usuario').fill(admin.username);
      await page.getByLabel('Contraseña', { exact: true }).fill(admin.password);
      await page.getByRole('button', { name: 'Ingresar', exact: true }).click();
      await expect(page).toHaveURL(/\/casos$/);
      await expect(page.getByRole('heading', { name: 'Casos de soporte' })).toBeVisible();

      // The list of every day: the cases that are not archived, by the code they had. Neither the
      // archived nor the deleted ones. Each one looked up by its code in the search box, as a person
      // would: the list shows 50 cases a page, and with the variant many-cases thousands come first.
      const archived = new Set(fixture.tickets.archived);
      const listed = fixture.tickets.codes.filter((item) => !archived.has(item));
      for (const code of listed) {
        await search(page, code);
        await expect(caseRow(page, code), code).toBeVisible();
      }
      for (const code of [...fixture.tickets.archived, ...fixture.tickets.deletedCodes]) {
        // Each one after a code the list shows: the empty list it then waits for is the answer to its own search.
        await search(page, listed[0]);
        await expect(caseRow(page, listed[0])).toBeVisible();
        await search(page, code);
        await expect(page.getByText('Ningún caso coincide con los filtros.'), code).toBeVisible();
        await expect(caseRow(page, code), code).toHaveCount(0);
      }

      // A file that is not an image downloads as it is, with its name (UTF-8, ñ included).
      const text = fixture.attachments.find((attachment) => attachment.mime === 'text/plain');
      expect(text, 'un adjunto de texto en el fixture').toBeDefined();
      if (!text) return;
      const panel = await openCase(page, text.code);
      const downloading = page.waitForEvent('download');
      await panel.getByRole('button', { name: text.filename, exact: true }).click();
      const download = await downloading;
      expect(download.suggestedFilename()).toBe(text.filename);
      const chunks: Buffer[] = [];
      for await (const chunk of await download.createReadStream()) chunks.push(chunk as Buffer);
      expect(sha256(Buffer.concat(chunks))).toBe(text.sha256);
    });
  });
});
