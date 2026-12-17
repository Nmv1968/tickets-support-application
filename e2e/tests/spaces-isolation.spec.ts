import ExcelJS from 'exceljs';
import type { Page } from '@playwright/test';
import { FIRST_SPACE } from '../support/accounts';
import type { SpaceRole } from '../support/accounts';
import { Api, login } from '../support/api';
import type { Assignee, Company, RoleChoice, SupportType, TestUser, Ticket } from '../support/api';
import { expect, test } from '../support/fixtures';
import type { TestSpace } from '../support/fixtures';
import { openLive } from '../support/live';
import { PNG } from '../support/screens';
import { adminToken } from '../support/session';
import { caseRow, chooseOption, openCase, search, toast } from '../support/ui';

// Two teams in one installation (docs/multi-tenant.md, phase 2): nothing of one is seen, found, counted,
// exported or changed from the other, with the same codes and the same names in both. Each test makes
// its own two spaces. What the database refuses by itself is in support/database-rules.ts.

/** The day of every case here, for what counts by period. */
const DAY = '2026-10-05';

/** One of each thing a team has. Its `word` is in every name and text of it, and in nothing of the other team. */
interface Team {
  space: TestSpace;
  word: string;
  company: Company;
  assignee: Assignee;
  supportType: SupportType;
  role: SpaceRole;
  moduleId: number;
  ticket: Ticket;
  noteId: number;
  attachmentId: number;
}

async function makeTeam(space: TestSpace, word: string): Promise<Team> {
  const { api } = space;
  const [company, assignee, supportType, module, role] = [
    await api.createCompany(`Empresa ${word}`),
    await api.createAssignee(`Responsable ${word}`),
    await api.createSupportType(`Tipo ${word}`, '#0c7beb'),
    await api.createModule(`Módulo ${word}`),
    await api.createRole(`Rol ${word}`, ['casos.ver', 'catalogos.editar']),
  ];
  const ticket = await api.createTicket({
    companyId: company.id,
    description: `Caso ${word}`,
    date: DAY,
    priority: 'HIGH',
    assigneeIds: [assignee.id],
    supportTypeIds: [supportType.id],
    moduleId: module.id,
    promisedDate: DAY,
  });
  await api.addNote(ticket.id, `Nota ${word}`);
  await api.attach(ticket.id, [{ name: `${word}.txt`, mimeType: 'text/plain', buffer: Buffer.from(`Archivo ${word}`) }]);
  const detail = await api.get<{ notes: { id: number }[]; attachments: { id: number }[] }>(`/api/tickets/${ticket.id}`);
  return { space, word, company, assignee, supportType, role, moduleId: module.id, ticket, noteId: detail.notes[0].id, attachmentId: detail.attachments[0].id };
}

/** Two teams with one of each thing, and an administrator in each one who is in no other. */
async function twoTeams(
  uid: string,
  newSpace: () => Promise<TestSpace>,
  newUser: (role?: RoleChoice, space?: TestSpace) => Promise<TestUser>,
): Promise<{ teams: [Team, Team]; admins: [TestUser, TestUser] }> {
  const teams = [await makeTeam(await newSpace(), `norte-${uid}`), await makeTeam(await newSpace(), `sur-${uid}`)] as [Team, Team];
  const admins = [await newUser('ADMIN', teams[0].space), await newUser('ADMIN', teams[1].space)] as [TestUser, TestUser];
  return { teams, admins };
}

/** The address of a screen of a team. */
const addressOf = (team: Team, path: string): string => `/o/${team.space.slug}${path}`;

/** The list of cases on screen is the one of `own`, and nothing in it is of `other`. */
async function showsOnly(page: Page, own: Team, other: Team): Promise<void> {
  await expect(page.locator('[data-space]')).toHaveText(own.space.name);
  await expect(page.getByText(`Caso ${own.word}`).first()).toBeVisible();
  await expect(page.getByText(other.word)).toHaveCount(0);
}

/** Every text of every sheet of a spreadsheet, on one line each. */
async function sheetText(file: Buffer): Promise<string> {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(file as unknown as ArrayBuffer);
  const texts: string[] = [];
  for (const sheet of book.worksheets) sheet.eachRow((row) => row.eachCell((cell) => texts.push(cell.text)));
  return texts.join('\n');
}

test('lo que lee un equipo es solo suyo: casos, búsqueda, tablero, dashboard, avisos, catálogos, usuarios, roles, auditoría, alertas y hojas de cálculo', async ({ uid, newSpace, newUser }) => {
  test.slow();
  const { teams, admins } = await twoTeams(uid, newSpace, newUser);

  for (const [index, own] of teams.entries()) {
    const other = teams[1 - index];
    // The administrator of the team, whose only space needs no name, and the superadmin, who names it.
    const asAdmin = await Api.loggedIn(admins[index]);
    try {
      for (const [who, reader] of [['administrador', asAdmin], ['superadmin', own.space.api]] as const) {
        await test.step(`${own.word}, como ${who}`, async () => {
          const paths = [
            '/api/tickets?archived=all',
            // Both teams have it in every text.
            `/api/tickets?q=${uid}&archived=all`,
            // The columns of the board.
            '/api/tickets?status=PENDING&pageSize=50',
            '/api/tickets/reminders',
            `/api/dashboard?from=${DAY}&to=${DAY}`,
            '/api/companies?all=1',
            '/api/assignees?all=1',
            '/api/support-types?all=1',
            '/api/modules?all=1',
            '/api/roles',
            '/api/audit',
            // Both have a case with this code.
            '/api/tickets/by-code/SOP-00001',
          ];
          for (const path of paths) {
            const answer = JSON.stringify(await reader.get(path));
            expect(answer, path).toContain(own.word);
            expect(answer, path).not.toContain(other.word);
          }
          expect((await reader.searchTickets('')).map((ticket) => ticket.id)).toEqual([own.ticket.id]);
          expect(await reader.searchTickets(other.word)).toEqual([]);
          expect(await reader.casesBetween(DAY, DAY)).toBe(1);

          // Only who is in the space: neither the other administrator nor the superadmin, who comes in without being a member.
          expect((await reader.users()).map((user) => user.username)).toEqual([admins[index].username]);
          // That the superadmin did come in is an alert in both, each with its own.
          const { items: alerts } = await reader.get<{ items: { space: { slug: string } }[] }>('/api/alerts');
          expect(alerts.map((alert) => alert.space.slug)).toEqual([own.space.slug]);

          // The exports, and the template of the import, with the lists to choose from.
          for (const path of ['/api/export/xlsx?archived=all', `/api/dashboard/export/xlsx?from=${DAY}&to=${DAY}`, '/api/import/template']) {
            const text = await sheetText(await reader.download(path));
            expect(text, path).toContain(own.word);
            expect(text, path).not.toContain(other.word);
          }
          for (const path of ['/api/export/pdf?archived=all', `/api/dashboard/export/pdf?from=${DAY}&to=${DAY}`]) {
            expect((await reader.download(path)).subarray(0, 5).toString(), path).toBe('%PDF-');
          }
        });
      }
    } finally {
      await asAdmin.dispose();
    }
  }
});

test('el SLA, los avisos, la IA, el logo y las preferencias de un equipo no cambian los del otro', async ({ request, api, uid, newSpace, newUser }) => {
  const [north, south] = [await newSpace(), await newSpace()];
  // The same person in both teams: what they choose for themselves is of each one too.
  const user = await newUser();
  for (const space of [north, south]) await api.addMember(space, user, 'ADMIN');
  const token = (await login(user.username, user.password)).token;
  const [inNorth, inSouth] = [await Api.as(token, north.slug), await Api.as(token, south.slug)];

  const SETTINGS = ['/api/sla', '/api/settings/reminders', '/api/ai/config', '/api/ai/status', '/api/branding/space', '/api/preferences/tickets.columns'];
  const settingsOf = async (reader: Api): Promise<Record<string, unknown>> =>
    Object.fromEntries(await Promise.all(SETTINGS.map(async (path) => [path, await reader.get(path)] as const)));

  try {
    const before = await settingsOf(inSouth);
    expect(await settingsOf(inNorth), 'los dos empiezan igual').toEqual(before);

    await inNorth.send('PUT', '/api/sla', { items: [{ priority: 'CRITICAL', hours: 2 }] });
    await inNorth.send('PUT', '/api/settings/reminders', { staleHours: 7, promiseSoonDays: 3 });
    await inNorth.send('PUT', '/api/ai/config/openai', { apiKey: `sk-demo-${uid}`, model: 'modelo-demo', active: true });
    await inNorth.upload('PUT', '/api/branding/logo', { ...PNG, buffer: Buffer.concat([PNG.buffer, Buffer.from(uid)]) });
    await inNorth.send('PUT', '/api/preferences/tickets.columns', { value: ['code', 'company'] });

    const after = await settingsOf(inNorth);
    for (const path of SETTINGS) expect(after[path], path).not.toEqual(before[path]);
    expect(after['/api/ai/status']).toEqual({ ready: true });
    expect(await settingsOf(inSouth)).toEqual(before);

    // The address of the picture is for anyone who has its version; which version is whose, only for who is in the space.
    const { logoVersion } = after['/api/branding/space'] as { logoVersion: string };
    const logo = await request.get(`/api/branding/logo?v=${logoVersion}`);
    expect(logo.status()).toBe(200);
    // The one answer of the API a browser keeps: the picture of that version, for whoever asks.
    expect(logo.headers()['cache-control']).toBe('public, max-age=31536000, immutable');
    expect((await request.get('/api/branding')).headers()['cache-control']).toBe('no-store');
    expect((await request.get('/api/branding/space')).status()).toBe(401);
  } finally {
    await Promise.all([inNorth.dispose(), inSouth.dispose()]);
  }
});

test('los ids de otro equipo no existen para nadie que esté en este, y nada de aquel cambia', async ({ uid, newSpace, newUser }) => {
  const { teams, admins } = await twoTeams(uid, newSpace, newUser);
  const [north, south] = teams;
  const whole = (): Promise<unknown> =>
    Promise.all([`/api/tickets/${north.ticket.id}`, '/api/companies?all=1', '/api/assignees?all=1', '/api/support-types?all=1', '/api/modules?all=1', '/api/users', '/api/roles'].map((path) => north.space.api.get(path)));
  const before = await whole();

  const asAdmin = await Api.loggedIn(admins[1]);
  try {
    for (const [who, reader] of [['el administrador del otro equipo', asAdmin], ['el superadmin en el otro equipo', south.space.api]] as const) {
      const ticket = `/api/tickets/${north.ticket.id}`;
      const attempts: [method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, data?: unknown][] = [
        ['GET', ticket],
        ['PATCH', ticket, { status: 'RESOLVED' }],
        ['DELETE', ticket],
        ['POST', `${ticket}/notes`, { text: 'No es de este equipo' }],
        ['DELETE', `${ticket}/notes/${north.noteId}`],
        ['POST', `${ticket}/timer/start`],
        ['POST', `${ticket}/timer/stop`],
        ['GET', `/api/attachments/${north.attachmentId}`],
        ['DELETE', `/api/attachments/${north.attachmentId}`],
        ['POST', `/api/ai/reply/${north.ticket.id}`, {}],
        ['PATCH', `/api/companies/${north.company.id}`, { name: 'Otro nombre' }],
        ['DELETE', `/api/companies/${north.company.id}`],
        ['PATCH', `/api/assignees/${north.assignee.id}`, { active: false }],
        ['DELETE', `/api/assignees/${north.assignee.id}`],
        ['PATCH', `/api/support-types/${north.supportType.id}`, { name: 'Otro nombre' }],
        ['DELETE', `/api/support-types/${north.supportType.id}`],
        ['PATCH', `/api/modules/${north.moduleId}`, { name: 'Otro nombre' }],
        ['PATCH', `/api/users/${admins[0].id}`, { name: 'Otro Nombre' }],
        ['DELETE', `/api/users/${admins[0].id}/membership`],
        ['PATCH', `/api/roles/${north.role.id}`, { name: 'Otro nombre' }],
        ['DELETE', `/api/roles/${north.role.id}`],
      ];
      for (const [method, path, data] of attempts) expect((await reader.attempt(method, path, data)).status, `${who}: ${method} ${path}`).toBe(404);
      await expect(reader.attach(north.ticket.id, [PNG]), `${who}: un adjunto`).rejects.toThrow('404');

      // Nor may a case of this team take the entries of the other.
      const own = { companyId: south.company.id, description: `Caso con lo de otro equipo ${uid}` };
      for (const extra of [{ companyId: north.company.id }, { moduleId: north.moduleId }, { assigneeIds: [north.assignee.id] }, { supportTypeIds: [north.supportType.id] }]) {
        expect((await reader.attempt('POST', '/api/tickets', { ...own, ...extra })).status, `${who}: un caso con ${JSON.stringify(extra)}`).toBe(400);
        expect((await reader.attempt('PATCH', `/api/tickets/${south.ticket.id}`, extra)).status, `${who}: su caso con ${JSON.stringify(extra)}`).toBe(400);
      }
      // Nor a user of this team its role, nor a responsible of this team the user of the other one, who is not in it.
      expect(await reader.attempt('POST', '/api/users', { username: `con.rol.${uid}`, name: 'Otro Nombre', password: `clave-${uid}`, roleId: north.role.id }), who).toEqual({ status: 400, message: 'El rol no existe' });
      expect(await reader.attempt('PATCH', `/api/assignees/${south.assignee.id}`, { userId: admins[0].id }), who).toEqual({
        status: 400,
        message: 'Ese usuario no puede ser responsable: no es un miembro activo de este espacio.',
      });
    }
  } finally {
    await asAdmin.dispose();
  }
  expect(await whole()).toEqual(before);
  expect((await south.space.api.searchTickets('')).map((ticket) => ticket.id)).toEqual([south.ticket.id]);
});

test('a un espacio ajeno se le responde como a uno que no existe, y solo X-Space lo elige', async ({ request, uid, api, newSpace, newUser }) => {
  const space = await newSpace();
  const member = await newUser();
  const { token } = await login(member.username, member.password);
  const ask = async (path: string, headers: Record<string, string>): Promise<{ status: number; body: unknown }> => {
    const answer = await request.get(path, { headers: { Authorization: `Bearer ${token}`, ...headers } });
    return { status: answer.status(), body: await answer.json() };
  };

  const refused = { status: 404, body: { message: 'Ese espacio no existe o no tienes acceso a él.', error: 'Not Found', statusCode: 404, code: 'SPACE_NOT_FOUND' } };
  for (const slug of [space.slug, `no-existe-${uid}`]) {
    for (const path of ['/api/tickets', '/api/auth/me', '/api/events', '/api/branding/space']) expect(await ask(path, { 'X-Space': slug }), `${path} en ${slug}`).toEqual(refused);
  }

  // Anything else that names a space is not read: they go on in their own, or the request is refused.
  const own = await ask('/api/auth/me', {});
  expect(own.body).toMatchObject({ space: FIRST_SPACE });
  expect(await ask(`/api/auth/me?space=${space.slug}&spaceId=${space.id}`, { Referer: `/o/${space.slug}/casos`, Cookie: `space=${space.slug}` })).toEqual(own);
  const asMember = await Api.as(token);
  try {
    expect((await asMember.attempt('POST', '/api/companies', { name: `Empresa ${uid}`, spaceId: space.id })).status).toBe(400);
  } finally {
    await asMember.dispose();
  }

  // A superadmin is in no space by themselves: there is more than one.
  const unnamed = await request.get('/api/tickets', { headers: { Authorization: `Bearer ${adminToken()}` } });
  expect(unnamed.status()).toBe(409);
  expect(await unnamed.json()).toMatchObject({ code: 'SPACE_REQUIRED' });
  expect(await space.api.searchTickets('')).toEqual([]);

  // Let in, the same session reads it; taken out, it no longer does.
  await api.addMember(space, member);
  expect((await ask('/api/tickets', { 'X-Space': space.slug })).status).toBe(200);
  await api.removeMember(space, member);
  expect(await ask('/api/tickets', { 'X-Space': space.slug })).toEqual(refused);
});

test('el flujo en vivo de un equipo no recibe nada del otro', async ({ uid, newSpace, newUser }) => {
  const { teams, admins } = await twoTeams(uid, newSpace, newUser);
  const [north, south] = teams;
  const tokens = await Promise.all(admins.map(async (admin) => (await login(admin.username, admin.password)).token));
  // Their only space, and the one a superadmin names.
  const ofNorth = await openLive(tokens[0]);
  const ofSouth = [await openLive(tokens[1]), await openLive(adminToken(), south.space.slug)];
  const scopes = (stream: { messages: { data: string }[] }): unknown[] => stream.messages.map(({ data }) => (JSON.parse(data) as { scope: string }).scope);

  try {
    for (const stream of [ofNorth, ...ofSouth]) expect(stream.status).toBe(200);

    // A change of each kind in the north: a case, a catalog, the users and the settings.
    const created = await north.space.api.createTicket({ companyId: north.company.id, description: `Otro caso ${north.word}` });
    await north.space.api.createCompany(`Otra empresa ${north.word}`);
    await north.space.api.send('PUT', '/api/settings/reminders', { staleHours: 5 });
    await north.space.api.addNote(created.id, `Otra nota ${north.word}`);
    await expect.poll(() => ofNorth.messages.length).toBeGreaterThanOrEqual(4);
    expect(scopes(ofNorth)).toEqual(expect.arrayContaining(['tickets', 'catalogs', 'settings']));
    expect(JSON.stringify(ofNorth.messages)).toContain(created.code);

    // Then one in the south: the first that its streams hear of.
    const last = await south.space.api.createTicket({ companyId: south.company.id, description: `Otro caso ${south.word}` });
    for (const stream of ofSouth) {
      await expect.poll(() => stream.messages.length).toBe(1);
      expect(JSON.parse(stream.messages[0].data)).toMatchObject({ scope: 'tickets', ticketId: last.id });
    }
    expect(JSON.stringify(ofNorth.messages)).not.toContain(`"ticketId":${last.id}`);
  } finally {
    for (const stream of [ofNorth, ...ofSouth]) stream.close();
  }
});

test('cada espacio nuevo numera desde SOP-00001, y los casos que entran a la vez reciben números seguidos', async ({ newSpace }) => {
  const spaces = [await newSpace(), await newSpace()];
  const companies = await Promise.all(spaces.map((space) => space.api.createCompany('Empresa Demo')));
  const AT_ONCE = 15;
  const created = await Promise.all(
    spaces.flatMap((space, team) =>
      Array.from({ length: AT_ONCE }, async (_, index) => ({ team, code: (await space.api.createTicket({ companyId: companies[team].id, description: `Caso ${index}` })).code })),
    ),
  );
  // Every number once, with none skipped, in each of them.
  const expected = Array.from({ length: AT_ONCE }, (_, index) => `SOP-${String(index + 1).padStart(5, '0')}`);
  for (const team of spaces.keys()) expect(created.filter((item) => item.team === team).map((item) => item.code).sort()).toEqual(expected);
});

test('dos pestañas del mismo navegador, cada una en su espacio, no se cruzan', async ({ api, uid, newSpace, newUser, pageAs }) => {
  test.slow();
  const teams = [await makeTeam(await newSpace(), `norte-${uid}`), await makeTeam(await newSpace(), `sur-${uid}`)];
  const user = await newUser();
  for (const { space } of teams) await api.addMember(space, user, 'ADMIN');

  const first = await pageAs(user, { space: teams[0].space.slug });
  const tabs = [first, await first.context().newPage()];
  const showsOnlyItsOwn = (page: Page, team: Team): Promise<void> => showsOnly(page, team, teams[1 - teams.indexOf(team)]);

  for (const [index, team] of teams.entries()) await tabs[index].goto(addressOf(team, '/casos'));
  for (const [index, team] of teams.entries()) await showsOnlyItsOwn(tabs[index], team);

  await test.step('un caso nuevo en una pestaña entra en su espacio, y la otra no se entera', async () => {
    const [page, other] = tabs;
    await page.getByRole('button', { name: 'Nuevo caso' }).click();
    const form = page.getByRole('form', { name: 'Nuevo caso' });
    await chooseOption(form.getByRole('combobox', { name: 'Empresa' }), teams[0].company.name);
    await form.getByLabel('Descripción').fill(`Desde la pestaña ${teams[0].word}`);
    await form.getByRole('button', { name: 'Registrar' }).click();
    await expect(caseRow(page, 'SOP-00002')).toBeVisible();

    // One made by someone else in the other space, at the same code, reaches the other tab by itself and not this one.
    await teams[1].space.api.createTicket({ companyId: teams[1].company.id, description: `Desde otro equipo ${teams[1].word}` });
    await expect(toast(other, 'registró el caso SOP-00002')).toBeVisible();
    await expect(caseRow(other, 'SOP-00002')).toContainText(teams[1].word);
    await expect(caseRow(page, 'SOP-00002')).toContainText(teams[0].word);
    for (const [index, team] of teams.entries()) await showsOnlyItsOwn(tabs[index], team);
  });

  await test.step('el mismo código abre en cada una su propio caso, también tras recargar', async () => {
    for (const [index, team] of teams.entries()) {
      await tabs[index].goto(addressOf(team, '/casos?caso=SOP-00001'));
      await expect(tabs[index].getByRole('dialog', { name: 'Caso SOP-00001' }).getByLabel('Descripción')).toHaveValue(`Caso ${team.word}`);
    }
    // What this browser keeps is of the last tab that went in: each one reads its space from its address.
    for (const [index, team] of teams.entries()) {
      await tabs[index].reload();
      await expect(tabs[index].getByRole('dialog', { name: 'Caso SOP-00001' }).getByLabel('Descripción')).toHaveValue(`Caso ${team.word}`);
      await expect(tabs[index]).toHaveURL(new RegExp(`/o/${team.space.slug}/casos`));
    }
  });

  await test.step('el tablero, el dashboard y la configuración de cada una', async () => {
    for (const [index, team] of teams.entries()) {
      await tabs[index].goto(addressOf(team, '/tablero'));
      await showsOnlyItsOwn(tabs[index], team);
      await tabs[index].goto(addressOf(team, '/dashboard'));
      await expect(tabs[index].getByText(team.company.name).first()).toBeVisible();
      await expect(tabs[index].getByText(teams[1 - index].word)).toHaveCount(0);
      await tabs[index].goto(addressOf(team, '/configuracion'));
      await tabs[index].getByRole('tab', { name: 'Empresas' }).click();
      await expect(tabs[index].getByRole('textbox', { name: `Nombre de la empresa ${team.company.name}`, exact: true })).toBeVisible();
      await expect(tabs[index].getByRole('textbox', { name: `Nombre de la empresa ${teams[1 - index].company.name}`, exact: true })).toHaveCount(0);
    }
  });

  await test.step('lo que se elige en una, como las columnas, no pasa a la otra', async () => {
    for (const [index, team] of teams.entries()) await tabs[index].goto(addressOf(team, '/casos'));
    const [page, other] = tabs;
    await expect(page.getByRole('columnheader', { name: 'Empresa' })).toBeVisible();
    await page.getByRole('button', { name: 'Columnas' }).click();
    const saved = page.waitForResponse((response) => response.url().includes('/api/preferences/tickets.columns') && response.request().method() === 'PUT' && response.ok());
    await page.getByRole('group', { name: 'Columnas de la lista' }).getByRole('checkbox', { name: 'Módulo' }).check();
    await saved;
    for (const tab of tabs) await tab.reload();
    await expect(page.getByRole('columnheader', { name: 'Módulo' })).toBeVisible();
    await expect(other.getByRole('columnheader', { name: 'Empresa' })).toBeVisible();
    await expect(other.getByRole('columnheader', { name: 'Módulo' })).toHaveCount(0);
  });
});

// Going back, a browser takes what it kept of the answers without asking again, if the API let it keep
// any: the ones of the last space it was in, at the same addresses for every space.
test('Atrás y Adelante vuelven al espacio de la dirección, aunque el navegador haya estado después en otro', async ({ api, uid, newSpace, newUser, pageAs }) => {
  const [north, south] = [await makeTeam(await newSpace(), `norte-${uid}`), await makeTeam(await newSpace(), `sur-${uid}`)];
  const user = await newUser();
  for (const { space } of [north, south]) await api.addMember(space, user);
  const page = await pageAs(user, { space: north.space.slug });

  await test.step('con otra pestaña en el otro', async () => {
    await page.goto(addressOf(north, '/casos'));
    await showsOnly(page, north, south);
    await page.goto('about:blank');
    const other = await page.context().newPage();
    await other.goto(addressOf(south, '/casos'));
    await showsOnly(other, south, north);
    await page.goBack();
    await expect(page).toHaveURL(addressOf(north, '/casos'));
    await showsOnly(page, north, south);
  });

  await test.step('en la misma pestaña', async () => {
    await page.goto(addressOf(south, '/casos'));
    await showsOnly(page, south, north);
    await page.goBack();
    await expect(page).toHaveURL(addressOf(north, '/casos'));
    await showsOnly(page, north, south);
    await page.goForward();
    await expect(page).toHaveURL(addressOf(south, '/casos'));
    await showsOnly(page, south, north);
  });
});

test('el panel de un caso descarga su adjunto y el buscador solo encuentra lo del espacio de la pestaña', async ({ api, uid, newSpace, newUser, pageAs }) => {
  const team = await makeTeam(await newSpace(), `norte-${uid}`);
  const company = await api.createCompany(`Empresa de otro equipo ${uid}`);
  const ticket = await api.createTicket({ companyId: company.id, description: `Caso de otro equipo ${uid}` });
  const user = await newUser();
  await api.addMember(team.space, user);
  const page = await pageAs(user, { space: team.space.slug });

  // The address without a space goes to the one they are in.
  const panel = await openCase(page, team.ticket.code);
  await expect(page).toHaveURL(new RegExp(`/o/${team.space.slug}/casos`));
  const downloading = page.waitForEvent('download');
  await panel.getByRole('button', { name: `${team.word}.txt`, exact: true }).click();
  expect((await downloading).suggestedFilename()).toBe(`${team.word}.txt`);
  await panel.getByRole('button', { name: 'Cerrar', exact: true }).click();

  await search(page, `de otro equipo ${uid}`);
  await expect(page.getByText('Ningún caso coincide con los filtros.')).toBeVisible();
  await search(page, ticket.code);
  await expect(page.getByText(company.name)).toHaveCount(0);
});
