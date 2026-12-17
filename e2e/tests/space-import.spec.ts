import { createHash, randomBytes } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { expectAccessible } from '../support/a11y';
import { FIRST_SPACE } from '../support/accounts';
import { Api, login, requests } from '../support/api';
import type { Space } from '../support/api';
import { findUser, openConsole, spaceRow } from '../support/console';
import { auditRows, rowsOf } from '../support/database-rules';
import { IMPORT_DIR } from '../support/env';
import { expect, test } from '../support/fixtures';
import { PACKAGE_FILE, V1_DIR, V1_FIXTURE, clearTransfers, currentImport, importedUser, openImportPage, settledImport, stage, v1Entries } from '../support/imports';
import type { ImportJob } from '../support/imports';
import { PNG } from '../support/screens';
import { adminToken } from '../support/session';
import { queryJson, spaceFiles, sqlInt, sqlText } from '../support/stack';
import { chooseOption, selectBox } from '../support/ui';
import { LINK, zipOf, zipParts } from '../support/zip';

// A space taken out in a file, and one made from a file: the backup of an installation of the v1 and the
// package of a space (docs/multi-tenant.md, phase 6). What each table and each column becomes, and the rest of
// the files that are refused, are in the tests of the API (src/spaces and src/database).
//
// One after another: the installation does one import and one export at a time.
test.describe.configure({ mode: 'serial' });

test.beforeEach(({ api }) => clearTransfers(api));
test.afterEach(({ api }) => clearTransfers(api));

const sha256 = (content: Buffer): string => createHash('sha256').update(content).digest('hex');

/** The tables whose rows an import brings as they were, with how many the installation of the v1 had. */
const V1_TABLES = [
  'AiProviderConfig',
  'Assignee',
  'Attachment',
  'Company',
  'SlaPolicy',
  'SupportType',
  'SystemModule',
  'Ticket',
  'TicketAssignee',
  'TicketHistory',
  'TicketNote',
  'TicketSupportType',
  'UserPreference',
];
const V1_ROWS = Object.fromEntries(V1_TABLES.map((table) => [table, V1_FIXTURE.counts[table]]));

/** The space has what the installation of the v1 had, its users under the names they got here (`renamed`), and nobody came with more than their role. */
async function expectV1Space(space: Space, renamed: (username: string) => string): Promise<void> {
  expect(await rowsOf(space.id), 'las filas del espacio').toMatchObject(V1_ROWS);

  const api = await Api.as(adminToken(), space.slug);
  try {
    expect((await api.searchTickets('')).map(({ code }) => code).sort(), 'los códigos de los casos').toEqual(V1_FIXTURE.tickets.codes);

    const files = await queryJson<{ id: number; storedName: string; filename: string; code: string }[]>(
      `SELECT json_agg(json_build_object('id', a.id, 'storedName', a."storedName", 'filename', a.filename, 'code', 'SOP-' || lpad(t.number::text, 5, '0'))) FROM "Attachment" a JOIN "Ticket" t ON t.id = a."ticketId" WHERE a."spaceId" = ${sqlInt(space.id)}`,
    );
    const names = files.map(({ storedName }) => storedName);
    // Each under a name of its own, in the folder of the space and in no other.
    expect(names.filter((name) => V1_FIXTURE.attachments.some(({ storedName }) => storedName === name))).toEqual([]);
    expect(Object.values(await spaceFiles(space.id, names))).not.toContain(null);
    expect(Object.values(await spaceFiles(FIRST_SPACE.id, names))).toEqual(names.map(() => null));
    const told = (list: { code: string; filename: string; sha256: string }[]): string[] => list.map((file) => `${file.code} ${file.filename} ${file.sha256}`).sort();
    const contents = await Promise.all(files.map(async ({ id, filename, code }) => ({ code, filename, sha256: sha256(await api.download(`/api/attachments/${id}`)) })));
    expect(told(contents), 'los adjuntos').toEqual(told(V1_FIXTURE.attachments));

    // The AI comes without its keys, and off.
    const ai = await queryJson(`SELECT json_agg(json_build_object('key', "apiKeyEnc", 'active', active)) FROM "AiProviderConfig" WHERE "spaceId" = ${sqlInt(space.id)}`);
    expect(ai).toEqual(V1_FIXTURE.ai.map(() => ({ key: null, active: false })));

    // The cases go on being numbered from where they were.
    const company = await api.createCompany('Empresa nueva de la prueba');
    expect((await api.createTicket({ companyId: company.id, description: 'El primero después de importar' })).code).toBe(V1_FIXTURE.tickets.nextCode);
  } finally {
    await api.dispose();
  }

  const usernames = V1_FIXTURE.users.map(({ username }) => sqlText(renamed(username))).join(', ');
  const people = await queryJson<{ username: string; superadmin: boolean; canLogin: boolean; assistant: boolean; spaces: number[] }[]>(
    `SELECT coalesce(json_agg(json_build_object('username', u.username, 'superadmin', u."isSuperadmin", 'canLogin', u."passwordHash" IS NOT NULL, 'assistant', u."isAssistant", 'spaces', (SELECT json_agg(m."spaceId") FROM "Membership" m WHERE m."userId" = u.id))), '[]') FROM "User" u WHERE u.username IN (${usernames})`,
  );
  expect(people.length).toBeGreaterThanOrEqual(V1_FIXTURE.users.length - 1);
  for (const { username, ...account } of people) {
    expect(account, username).toEqual({ superadmin: false, canLogin: false, assistant: username === renamed(V1_FIXTURE.mcpUser.username), spaces: [space.id] });
  }
}

/** Makes the space of the import that is ready, with everybody under a username nobody else has: the ones of `uid`. */
async function start(api: Api, { id, preview }: ImportJob, slug: string, name: string, uid: string): Promise<Space> {
  const users = preview!.users.map(({ sourceId, username, state }) => ({ sourceId, action: state === 'active' ? 'create' : 'createInactive', username: `${username}.${uid}` }));
  await api.send('POST', `/api/admin/imports/${id}/start`, { slug, name, users, assistantSourceId: preview!.users.find(({ assistant }) => assistant)!.sourceId });
  const { state, error, result } = await settledImport(api);
  expect({ state, error }).toEqual({ state: 'done', error: null });
  return result!.space;
}

/** All that the rows of a space say, in one hash. */
async function fingerprint(space: Space): Promise<string> {
  const rows = Object.keys(await rowsOf(space.id)).map(
    (table) => `(SELECT coalesce(md5(string_agg(to_jsonb(r)::text, '' ORDER BY to_jsonb(r)::text)), '') FROM "${table}" r WHERE r."spaceId" = ${sqlInt(space.id)})`,
  );
  return queryJson<string>(`SELECT to_json(md5(concat(${rows.join(', ')})))`);
}

/** The field of a file of the screen: the one there is. */
const fileField = (page: Page): Locator => page.locator('input[type=file]');
const importButton = (page: Page): Locator => page.getByRole('button', { name: 'Importar espacio' });
const actionOf = (row: Locator): Locator => row.getByRole('combobox', { name: /^Qué se hace con / });

test('el respaldo de una instalación 1.0.0 llega desde la carpeta del servidor: se ve lo que trae, se decide quién es cada uno y queda con sus mismos casos', async ({
  api,
  uid,
  newSpace,
  newUser,
  newSuperadmin,
  pageAs,
}) => {
  test.slow();
  const [root, person, other] = [await newSuperadmin(), await newUser(), await newSpace()];
  await other.api.createTicket({ companyId: (await other.api.createCompany(`Empresa ${uid}`)).id, description: `Caso de otro espacio ${uid}` });
  // That a superadmin entered it is written after their request, some seconds later when others wait too.
  await expect.poll(async () => (await auditRows(`"action" = 'auth.space_entered' AND "spaceId" = ${sqlInt(other.id)}`)).length).toBe(1);
  const untouched = await fingerprint(other);
  const renamed = (username: string): string => `${username}.${uid}`;

  const folder = `respaldos-${uid}`;
  mkdirSync(join(IMPORT_DIR, folder));
  try {
    // As backup.sh leaves it.
    cpSync(join(V1_DIR, V1_FIXTURE.dump.file), join(IMPORT_DIR, folder, 'soporte-2026-12-08.dump'));
    cpSync(join(V1_DIR, 'adjuntos'), join(IMPORT_DIR, folder, 'adjuntos'), { recursive: true });

    const page = await pageAs(root);
    const preview = page.locator('app-import-preview');
    await openConsole(page, 'Espacios');
    await page.getByRole('link', { name: 'Importar instalación' }).click();
    await expect(page).toHaveTitle('Importar instalación · Consola · Soporte');
    await page.getByRole('button', { name: `Revisar ${folder}` }).click();
    await expect(stage(page, 'Lo que trae el archivo')).toBeVisible();
    await expect(preview).toContainText(`${folder} · Respaldo del`);
    await expect(preview).toContainText('de una instalación 1.0.0');
    const { counts } = V1_FIXTURE;
    expect((await preview.locator('dl > div').allInnerTexts()).map((tile) => tile.split(/\s*\n\s*/).sort().join(' '))).toEqual([
      `${counts.Ticket} Casos`,
      `${counts.TicketNote} Observaciones`,
      expect.stringMatching(new RegExp(`^${counts.Attachment} Adjuntos`)),
      `${counts.User} Usuarios`,
    ]);
    await expect(preview).toContainText(`El próximo caso que se registre será ${V1_FIXTURE.tickets.nextCode}.`);
    await expect(page.getByRole('list', { name: 'Para tener en cuenta' })).toContainText('La IA llega apagada y sin su clave');
    await expectAccessible(page, 'lo que trae un respaldo de la v1');

    await importButton(page).click();
    await expect(page.locator('#space-name-error')).toContainText('Escribe el nombre del espacio.');
    const [name, slug] = [`Equipo Importado ${uid}`, `equipo-importado-${uid}`];
    await page.getByLabel('Nombre del espacio', { exact: true }).fill(name);
    await expect(page.getByLabel('Identificador')).toHaveValue(slug);
    // Its admin has the username of the one of this installation, and only a person knows whether they are the same.
    await importButton(page).click();
    const admin = importedUser(page, 'admin');
    await expect(admin.getByText('Elige qué hacer.')).toBeVisible();
    await chooseOption(actionOf(admin), 'Vincular a');
    await chooseOption(admin.getByRole('combobox', { name: /^Cuenta a la que se vincula / }), `${person.name} (${person.username})`, person.username);

    for (const user of (await currentImport(api))!.preview!.users.filter(({ username }) => username !== 'admin')) {
      const row = importedUser(page, user.username);
      // Nothing is proposed for one that another run on this same stack made.
      if (!user.suggestion.action) await chooseOption(actionOf(row), user.state === 'active' ? 'Crear' : 'Crear sin acceso');
      await row.getByRole('textbox', { name: `Nombre de usuario de ${user.name}` }).fill(renamed(user.username));
    }
    await expect(selectBox(actionOf(importedUser(page, 'bruno.demo')))).toContainText('Crear sin acceso');
    await expect(selectBox(page.getByRole('combobox', { name: 'Asistente MCP del espacio' }))).toContainText(renamed('claude'));
    await expect(page.locator('[data-summary]')).toContainText('Al importar, se crean 5 usuarios, se vincula 1 a una cuenta de aquí y quedan 2 sin acceso.');
    await importButton(page).click();

    await expect(stage(page, `«${name}» ya está aquí`)).toBeVisible({ timeout: 60_000 });
    const done = page.locator('section', { has: page.locator('[data-stage]') });
    for (const line of ['9 casos y 4 adjuntos', '5 usuarios creados, 1 vinculado a una cuenta que ya había, 2 sin acceso', `El próximo caso será ${V1_FIXTURE.tickets.nextCode}`]) {
      await expect(done.getByText(line, { exact: true })).toBeVisible();
    }
    await expect(done).toContainText('Ponerles una contraseña temporal a 4 personas');
    await expect(done).toContainText(`Sacar la contraseña del asistente, ${renamed('claude')}`);
    const { space } = (await currentImport(api))!.result!;
    expect(space).toEqual({ id: space.id, slug, name });
    await done.getByRole('button', { name: 'Entrar al espacio' }).click();
    await expect(page).toHaveURL(`/o/${slug}/casos`);
    await expect(page.getByRole('button', { name: 'SOP-00001', exact: true })).toBeVisible();

    await expectV1Space(space, renamed);
    expect(await fingerprint(other), 'otro espacio').toBe(untouched);

    // Who was linked is there with the account they had, as the administrator they were in the file.
    expect((await login(person.username, person.password, slug)).user).toMatchObject({ name: person.name, superadmin: false, role: 'ADMIN', space });
    // Who was made gets a password from the console, and nothing of the console.
    await openConsole(page, 'Usuarios');
    const rosa = { username: renamed('rosa.prueba'), password: randomBytes(12).toString('hex') };
    await (await findUser(page, rosa)).getByRole('button', { name: /^Restablecer contraseña de / }).click();
    const reset = page.getByRole('dialog');
    await reset.getByLabel(/^Contraseña/).fill(rosa.password);
    await reset.getByRole('button', { name: 'Restablecer contraseña' }).click();
    await expect(reset).toHaveCount(0);
    expect((await login(rosa.username, rosa.password)).user).toMatchObject({ superadmin: false, role: 'ADMIN', space, mustChangePassword: true });

    const audited = await auditRows(`"actorUsername" = ${sqlText(root.username)} AND "action" LIKE 'space.import%' AND "spaceId" IS NULL`);
    expect(audited.map(({ action, details }) => [action, details])).toEqual([
      ['space.import_started', expect.objectContaining({ slug, name, source: 'v1', cases: 9, users: 8 })],
      ['space.import_completed', expect.objectContaining({ slug, name, cases: 9, attachments: 4 })],
    ]);
  } finally {
    rmSync(join(IMPORT_DIR, folder), { recursive: true, force: true });
  }
});

test('el paquete de un espacio sube desde el navegador y deja uno nuevo con los mismos casos', async ({ api, uid, newSuperadmin, pageAs }) => {
  const page = await pageAs(await newSuperadmin());
  await openImportPage(page);
  await fileField(page).setInputFiles(PACKAGE_FILE);
  await expect(stage(page, 'Lo que trae el archivo')).toBeVisible();
  await expect(page.locator('app-import-preview')).toContainText(/espacio-1\.zip · Paquete del .* del espacio «Espacio 1»/);

  const space = await start(api, (await currentImport(api))!, `paquete-${uid}`, `Equipo del Paquete ${uid}`, uid);
  // Whoever opens the screen sees how it went, whoever began it.
  await page.reload();
  await expect(stage(page, `«${space.name}» ya está aquí`)).toBeVisible();
  await expectV1Space(space, (username) => `${username}.${uid}`);

  await page.getByRole('button', { name: 'Importar otra' }).click();
  await expect(page.getByRole('heading', { name: 'Subir un archivo' })).toBeVisible();
  expect(await currentImport(api)).toBeNull();
});

test('un archivo más grande que lo que nginx deja pasar sube por partes, y una subida que se corta sigue desde donde iba', async ({ api, uid, newSuperadmin, pageAs }, testInfo) => {
  test.slow();
  // The backup in a .zip, beside something nobody reads: over the 151 MB of the largest request nginx takes.
  const [file, another] = [testInfo.outputPath('respaldo-completo.zip'), testInfo.outputPath('otro-respaldo.zip')];
  await writeFile(file, zipParts([...v1Entries(), { name: 'otras-cosas.bin', content: Buffer.alloc(160 * 1024 * 1024, 7) }]));
  writeFileSync(another, zipOf(v1Entries()));
  const uploads = new Set<string>();
  const sent: number[] = [];
  try {
    const page = await pageAs(await newSuperadmin());
    await openImportPage(page);
    page.on('request', (request) => {
      const [, id, part] = /\/uploads\/([^/]+)\/parts\/(\d+)$/.exec(request.url()) ?? [];
      if (!part) return;
      uploads.add(id);
      sent.push(Number(part));
    });
    // The fourth part never gets there: the page goes while it is on its way.
    await page.route('**/api/admin/imports/uploads/*/parts/4', () => undefined);
    const cut = page.waitForRequest(/\/parts\/4$/);
    await fileField(page).setInputFiles(file);
    await cut;
    await expect(stage(page, 'Subiendo el archivo…')).toBeVisible();
    await page.reload();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    expect(sent).toEqual([1, 2, 3, 4]);

    await expect(stage(page, 'Quedó una subida a medias')).toBeVisible();
    await expect(page.getByRole('progressbar', { name: 'Subido' })).toHaveAttribute('aria-valuetext', '24.0 MB de 160.0 MB · 14 %');
    await fileField(page).setInputFiles(another);
    await expect(page.locator('.alert-error')).toContainText('«otro-respaldo.zip» no es el archivo que se estaba subiendo');
    sent.length = 0;
    await fileField(page).setInputFiles(file);
    await expect(stage(page, 'Lo que trae el archivo')).toBeVisible({ timeout: 90_000 });
    // Only what was left.
    expect(sent).toEqual(Array.from({ length: 18 }, (_, index) => index + 4));

    const job = (await currentImport(api))!;
    expect(job.preview).toMatchObject({ kind: 'v1', attachments: { found: 4, missing: 0 } });
    await expectV1Space(await start(api, job, `grande-${uid}`, `Equipo Grande ${uid}`, uid), (username) => `${username}.${uid}`);
  } finally {
    rmSync(file, { force: true });
    // Nothing once it was imported. Left there, it would take the place of one of the few there may be at once.
    for (const id of uploads) await api.attempt('DELETE', `/api/admin/imports/uploads/${id}`);
  }
});

test('un archivo con algo que no debe traer se rechaza, y la pantalla dice por qué', async ({ api, uid, newSuperadmin, pageAs }) => {
  const page = await pageAs(await newSuperadmin());
  const choose = async (name: string, buffer: Buffer): Promise<void> => {
    await openImportPage(page);
    await fileField(page).setInputFiles({ name, mimeType: 'application/zip', buffer });
  };
  const chooseAgain = async (button: string): Promise<void> => {
    await page.getByRole('button', { name: button }).click();
    await expect(page.getByRole('heading', { name: 'Subir un archivo' })).toBeVisible();
  };

  // No .zip at all, whatever its name says: the server does not keep it.
  await choose('notas.zip', Buffer.from(`Notas de una reunión inventada ${uid}`));
  await expect(stage(page, 'Ese archivo no se puede importar')).toBeVisible();
  await expect(page.locator('.alert-error')).toHaveText('El archivo no es un paquete de Soporte ni un respaldo de la versión 1.0.0.');
  expect(await currentImport(api)).toBeNull();
  await chooseAgain('Elegir otro archivo');

  const link = { name: 'adjuntos/enlace.txt', content: Buffer.from('/proc/self/environ'), mode: LINK };
  const outside = { name: `adjuntos/../../${FIRST_SPACE.id}/${uid}.txt`, content: Buffer.from('fuera de su carpeta') };
  const refused: [file: string, buffer: Buffer, message: string][] = [
    ['con-enlace.zip', zipOf([...v1Entries(), link]), 'El archivo .zip tiene un enlace u otra cosa que no es un archivo. No se importa.'],
    ['con-otra-ruta.zip', zipOf([...v1Entries(), outside]), 'El archivo .zip está dañado o incompleto. Copia el archivo otra vez e inténtalo de nuevo.'],
    ['otra-cosa.zip', zipOf([{ name: 'notas.txt', content: Buffer.from('notas') }]), 'El archivo .zip no tiene un paquete de Soporte ni un respaldo de la versión 1.0.0 (un archivo .dump).'],
  ];
  for (const [name, buffer, message] of refused) {
    await choose(name, buffer);
    await expect(stage(page, 'No se importó'), name).toBeVisible();
    await expect(page.locator('.alert-error')).toHaveText(message);
    await expect(page.getByText('No se creó ningún espacio, y los que hay están como estaban.')).toBeVisible();
    await chooseAgain('Empezar de nuevo');
  }
  expect(await spaceFiles(FIRST_SPACE.id, [`${uid}.txt`])).toEqual({ [`${uid}.txt`]: null });
});

test('un espacio se exporta cifrado desde la consola, y con lo que se descarga se hace otro igual, al que cada uno entra con su contraseña', async ({ api, uid, newSpace, newUser, newSuperadmin, pageAs }, testInfo) => {
  test.slow();
  const space = await newSpace();
  const role = await space.api.createRole(`Solo lectura ${uid}`, ['casos.ver']);
  const [admin, reader] = [await newUser('ADMIN', space), await newUser(role, space)];
  const company = await space.api.createCompany(`Óptica Demo ${uid}`);
  // Responsibles with their users: the one of the admin, who is the same person in the copy, and the one of the reader, who is made again.
  const [adminAssignee, readerAssignee] = [await space.api.createAssignee(`Responsable Demo ${uid}`), await space.api.createAssignee(`Lectora Demo ${uid}`)];
  await space.api.linkAssignee(adminAssignee, admin);
  await space.api.linkAssignee(readerAssignee, reader);
  const ticket = await space.api.createTicket({ companyId: company.id, description: `Caso que viaja ${uid}` });
  await space.api.addNote(ticket.id, `Observación que viaja ${uid}`);
  await space.api.attach(ticket.id, [PNG]);

  const root = await newSuperadmin();
  const page = await pageAs(root);
  await openConsole(page, 'Espacios');
  await spaceRow(page, space).getByRole('button', { name: `Exportar ${space.name}` }).click();
  const dialog = page.getByRole('dialog', { name: `Exportar «${space.name}»` });
  const prepare = dialog.getByRole('button', { name: 'Preparar el archivo' });
  const passphrase = `frase de paso ${randomBytes(8).toString('hex')}`;
  await dialog.getByLabel(/^Frase de paso/).fill(passphrase);
  await dialog.getByText('Incluir las contraseñas de sus usuarios').click();
  await prepare.click();
  await expect(dialog.getByText('No es igual a la frase de paso.')).toBeVisible();
  await dialog.getByLabel('Repite la frase de paso').fill(passphrase);
  await prepare.click();
  await expect(dialog.getByRole('heading', { name: 'El archivo está listo' })).toBeVisible();
  await expect(dialog).toContainText('1 caso · 1 adjunto · con las contraseñas');

  const download = page.waitForEvent('download');
  await dialog.getByRole('link', { name: 'Descargar' }).click();
  const file = testInfo.outputPath('paquete.zip.cifrado');
  expect((await download).suggestedFilename()).toMatch(new RegExp(`^soporte-${space.slug}-\\d{4}-\\d{2}-\\d{2}\\.zip\\.cifrado$`));
  await (await download).saveAs(file);
  // Nothing of it can be read.
  const bytes = readFileSync(file);
  expect(bytes.includes('PK\x03\x04', 0, 'latin1') || bytes.includes(uid)).toBe(false);
  const { id } = (await api.get<{ id: string }[]>('/api/admin/exports'))[0];
  await dialog.getByRole('button', { name: 'Borrar del servidor' }).click();
  await expect(prepare).toBeVisible();
  expect((await api.attempt('GET', `/api/admin/exports/${id}/file`)).status).toBe(404);

  // Who administers the team is told that a copy of everything is out, and the audit says with what.
  const ofTheAdmin = await Api.loggedIn(admin);
  const { items } = await ofTheAdmin.get<{ items: { text: string }[] }>('/api/alerts');
  await ofTheAdmin.dispose();
  expect(items.map(({ text }) => text)).toContain(`«${root.username}» exportó una copia completa de los datos de «${space.name}», con 1 caso y las contraseñas de sus usuarios.`);
  const audited = await auditRows(`"action" = 'space.exported' AND "spaceId" = ${sqlInt(space.id)}`);
  expect(audited.map(({ details }) => details)).toEqual([expect.objectContaining({ slug: space.slug, encrypted: true, passwords: true, cases: 1, attachments: 1 })]);
  expect(await auditRows(`position(${sqlText(passphrase)} in "AuditLog"::text) > 0`)).toEqual([]);

  await openImportPage(page);
  await fileField(page).setInputFiles(file);
  await expect(stage(page, 'El paquete está cifrado')).toBeVisible();
  const box = page.getByLabel('Frase de paso', { exact: true });
  await box.fill('una frase que no es');
  await page.getByRole('button', { name: 'Abrir' }).click();
  await expect(page.locator('#import-passphrase-error')).toContainText('La frase de paso no es la de este paquete');
  await expect(box).toBeFocused();
  await box.fill(passphrase);
  await page.getByRole('button', { name: 'Abrir' }).click();
  await expect(stage(page, 'Lo que trae el archivo')).toBeVisible();
  await expect(page.locator('app-import-preview')).toContainText('Llegan con la contraseña que ya tenían.');
  await expect(page.getByRole('heading', { name: 'Roles propios del equipo' })).toBeVisible();

  // Both usernames are of somebody here: one is the same person, and the other is made again with another one.
  await page.getByRole('button', { name: 'Vincular a todos' }).click();
  const again = { username: `${reader.username}.copia`, password: reader.password };
  const row = importedUser(page, reader.username);
  await chooseOption(actionOf(row), 'Crear');
  await row.getByRole('textbox', { name: `Nombre de usuario de ${reader.name}` }).fill(again.username);
  const [name, slug] = [`Copia ${uid}`, `copia-${uid}`];
  await page.getByLabel('Nombre del espacio', { exact: true }).fill(name);
  await expect(page.getByLabel('Identificador')).toHaveValue(slug);
  await importButton(page).click();
  await expect(stage(page, `«${name}» ya está aquí`)).toBeVisible();

  const madeAgain = (await login(again.username, again.password)).user;
  expect(madeAgain).toMatchObject({ space: { slug, name }, spaceRole: { name: role.name, systemKey: null }, permissions: ['casos.ver'], superadmin: false });
  const copy = await Api.loggedIn(admin, slug);
  try {
    // Each responsible is the one of the same person: the admin, in the same account, and the reader, in the new one.
    const linked = (await copy.assignees()).map(({ name, userId, userName }) => ({ name, userId, userName }));
    expect(linked.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: readerAssignee.name, userId: madeAgain.id, userName: reader.name },
      { name: adminAssignee.name, userId: admin.id, userName: admin.name },
    ]);
    const [found] = await copy.searchTickets(uid);
    expect(found).toMatchObject({ code: ticket.code, company: company.name, description: ticket.description });
    const { notes, attachments } = await copy.get<{ notes: { text: string }[]; attachments: { id: number; filename: string }[] }>(`/api/tickets/${found.id}`);
    expect(notes.map(({ text }) => text)).toEqual([`Observación que viaja ${uid}`]);
    expect(attachments.map(({ filename }) => filename)).toEqual([PNG.name]);
    expect((await copy.download(`/api/attachments/${attachments[0].id}`)).equals(PNG.buffer)).toBe(true);
  } finally {
    await copy.dispose();
  }
});

test('una parte de una subida no pasa de su tamaño', async () => {
  const http = await requests({ Authorization: `Bearer ${adminToken()}` });
  try {
    const upload = (await (await http.post('/api/admin/imports/uploads', { data: { name: 'grande.zip', size: 20 * 1024 * 1024 } })).json()) as { id: string; partSize: number };
    const send = (bytes: number) => http.put(`/api/admin/imports/uploads/${upload.id}/parts/1`, { data: Buffer.alloc(bytes), headers: { 'Content-Type': 'application/octet-stream' } });
    // It is nginx who answers, with a message as the ones of the API.
    const refused = await send(10 * 1024 * 1024);
    expect(refused.status()).toBe(413);
    expect((await refused.json()) as object).toMatchObject({ statusCode: 413, message: 'Cada parte del archivo puede pesar hasta 8 MB.' });
    // One of its size gets to the API, which sees in its first bytes that it is no file to import, and forgets it.
    expect((await send(upload.partSize)).status()).toBe(422);
    expect((await http.get(`/api/admin/imports/uploads/${upload.id}`)).status()).toBe(404);
  } finally {
    await http.dispose();
  }
});
