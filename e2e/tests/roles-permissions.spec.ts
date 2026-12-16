import type { Locator, Page } from '@playwright/test';
import { FIRST_SPACE } from '../support/accounts';
import { Api, login } from '../support/api';
import type { Ticket } from '../support/api';
import { expect, test } from '../support/fixtures';
import type { TestSpace } from '../support/fixtures';
import { openLive } from '../support/live';
import { PNG } from '../support/screens';
import { casePanel, chooseOption, openCase, selectBox, toast } from '../support/ui';

// What each role lets see and do (docs/multi-tenant.md phase 4 and 10.6): the two of every space, as in the
// v1, and the ones a team makes. Those are made in a space of the test alone: the first one, which is of every
// test of this stack, has only the two. Which permission each route and each field asks for, one by one, is in
// the tests of the API; what each screen shows with each one, in the ones of the web.

const ADMIN_TABS = ['Usuarios', 'Roles', 'SLA', 'Recordatorios', 'IA', 'Logo', 'Auditoría'];
const CATALOG_TABS = ['Responsables', 'Empresas', 'Tipos de soporte', 'Módulos'];

/** What somebody with one of the two roles of every space reads when theirs does not let them, as in the v1. */
const ADMIN_ONLY = { status: 403, message: 'Solo un administrador puede hacer esto.' };
/** The same with a role of the team. */
const NO_PERMISSION = { status: 403, message: 'No tienes permiso para hacer esto en este espacio.' };

const tabs = (page: Page): Locator => page.getByRole('tablist').getByRole('tab');
const screens = (page: Page): Locator => page.getByRole('navigation', { name: 'Principal' }).filter({ visible: true }).getByRole('link');
/** The select of the role of a user, in their row of Usuarios. */
const roleOf = (page: Page, name: string): Locator => page.getByRole('combobox', { name: `Rol de ${name}`, exact: true });

async function openTab(page: Page, name: string): Promise<void> {
  await page.getByRole('tab', { name, exact: true }).click();
  await expect(page.getByRole('tab', { name, exact: true })).toHaveAttribute('aria-selected', 'true');
}

/** A case with a note and an attachment, in the space given, and the id of the attachment. */
async function caseIn(space: TestSpace, uid: string): Promise<{ ticket: Ticket; attachment: number }> {
  const company = await space.api.createCompany(`Ferretería Demo ${uid}`);
  const ticket = await space.api.createTicket({ companyId: company.id, description: `El lector no lee ${uid}`, priority: 'HIGH' });
  await space.api.addNote(ticket.id, `Se pidió una foto ${uid}`);
  await space.api.attach(ticket.id, [PNG]);
  const { attachments } = await space.api.get<{ attachments: { id: number }[] }>(`/api/tickets/${ticket.id}`);
  return { ticket, attachment: attachments[0].id };
}

test('un agente no ve lo que es de administradores y el API le responde 403', async ({ newUser, pageAs }) => {
  const agent = await newUser();
  const page = await pageAs(agent);

  await page.goto('/configuracion');
  await expect(tabs(page)).toHaveText([...CATALOG_TABS, 'Mi cuenta']);
  for (const name of ADMIN_TABS) await expect(page.getByRole('tab', { name, exact: true })).toHaveCount(0);
  // The catalogs stay theirs: the case forms add entries to them.
  await expect(page.getByLabel('Nombre del responsable', { exact: true })).toBeVisible();

  // Hidden is not all: the API refuses it too, in Spanish.
  const session = await login(agent.username, agent.password);
  const asAgent = await Api.as(session.token);
  try {
    expect(session.user.role).toBe('AGENT');
    expect(await asAgent.attempt('POST', '/api/users', { username: `otro.${agent.username}`, name: 'Otro', password: 'secreto1', role: 'ADMIN' })).toEqual(ADMIN_ONLY);
    expect(await asAgent.attempt('PATCH', `/api/users/${agent.id}`, { role: 'ADMIN' })).toEqual(ADMIN_ONLY);
    expect(await asAgent.attempt('DELETE', `/api/users/${agent.id}/membership`)).toEqual(ADMIN_ONLY);
    expect(await asAgent.attempt('POST', '/api/roles', { name: 'Otro', permissions: ['casos.ver'] })).toEqual(ADMIN_ONLY);
    expect(await asAgent.attempt('GET', '/api/ai/config')).toEqual(ADMIN_ONLY);
    expect(await asAgent.attempt('PUT', '/api/settings/reminders', { staleHours: 1 })).toEqual(ADMIN_ONLY);
    // What the screens of an agent read is open to them.
    expect((await asAgent.attempt('GET', '/api/users')).status).toBe(200);
    expect(await asAgent.attempt('GET', '/api/ai/status')).toEqual({ status: 200, message: undefined });
  } finally {
    await asAgent.dispose();
  }
});

test('un administrador hace administrador a un agente, que entonces ve Usuarios', async ({ page, api, newUser, pageAs }) => {
  const agent = await newUser();

  await page.goto('/configuracion');
  await expect(page.getByRole('tab', { name: 'Usuarios', selected: true })).toBeVisible();
  const role = roleOf(page, agent.name);
  await expect(selectBox(role)).toContainText('Agente');
  await chooseOption(role, 'Administrador');
  await expect(toast(page, `Rol de ${agent.name}: Administrador`)).toBeVisible();
  await expect(selectBox(role)).toContainText('Administrador');
  expect((await api.users()).find((user) => user.id === agent.id)?.role).toBe('ADMIN');

  // Nobody changes their own role: the row of the session only says it.
  const own = page.getByRole('row').filter({ has: page.getByRole('textbox', { name: 'Nombre de admin', exact: true }) });
  await expect(own.getByRole('cell', { name: 'Administrador', exact: true })).toBeVisible();
  await expect(own.getByRole('combobox')).toHaveCount(0);

  const promoted = await pageAs(agent);
  await promoted.goto('/configuracion');
  const [users, roles, ...rest] = ADMIN_TABS;
  await expect(tabs(promoted)).toHaveText([users, roles, ...CATALOG_TABS, ...rest, 'Mi cuenta']);
});

test('quien administra el espacio crea un rol, se lo da a alguien, lo cambia y lo elimina', async ({ newSpace, newUser, pageAs }) => {
  const space = await newSpace();
  const [admin, person] = [await newUser('ADMIN', space), await newUser('AGENT', space)];
  const page = await pageAs(admin);
  const stored = async (name: string) => (await space.api.roles()).find((role) => role.name === name);
  await page.goto('/configuracion');
  await openTab(page, 'Roles');
  const panel = page.getByRole('tabpanel');
  await expect(panel.getByText('Del sistema', { exact: true })).toHaveCount(2);
  await expect(panel.getByRole('button', { name: /^(Editar|Eliminar) / })).toHaveCount(0);

  await test.step('uno nuevo, con el permiso que los demás necesitan', async () => {
    await panel.getByRole('button', { name: 'Nuevo rol' }).click();
    const form = panel.getByRole('form', { name: 'Nuevo rol' });
    await expect(form.getByLabel('Nombre del rol')).toBeFocused();
    await form.getByLabel('Nombre del rol').fill('Supervisión');
    const see = form.getByRole('checkbox', { name: 'Ver los casos' });
    await expect(see).not.toBeChecked();
    await form.getByRole('checkbox', { name: 'Resolver y reabrir casos' }).check();
    await expect(see).toBeChecked();
    await expect(see).toBeDisabled();
    await expect(form.getByText('Está marcado porque «Resolver y reabrir casos» lo necesita: solo se trabaja un caso que se puede ver.')).toBeVisible();
    await form.getByRole('button', { name: 'Crear rol' }).click();
    await expect(toast(page, 'Rol creado')).toBeVisible();
    await expect(panel.getByText('Ver los casos · Resolver y reabrir casos.')).toBeVisible();
    expect(await stored('Supervisión')).toMatchObject({ systemKey: null, permissions: ['casos.ver', 'casos.cerrar'] });
  });

  await test.step('otro con el mismo nombre no se puede', async () => {
    await panel.getByRole('button', { name: 'Nuevo rol' }).click();
    const form = panel.getByRole('form', { name: 'Nuevo rol' });
    await form.getByLabel('Nombre del rol').fill('SUPERVISION');
    await chooseOption(form.getByRole('combobox', { name: 'Copiar los permisos de otro rol (opcional)' }), 'Agente');
    await form.getByRole('button', { name: 'Crear rol' }).click();
    await expect(toast(page, 'Ya existe un rol con ese nombre')).toBeVisible();
    await form.getByRole('button', { name: 'Cancelar' }).click();
    await expect(form).toHaveCount(0);
  });

  await test.step('se lo da a alguien en Usuarios, y mientras lo tenga no se elimina', async () => {
    await openTab(page, 'Usuarios');
    await chooseOption(roleOf(page, person.name), 'Supervisión');
    await expect(toast(page, `Rol de ${person.name}: Supervisión`)).toBeVisible();
    expect((await space.api.users()).find((user) => user.id === person.id)).toMatchObject({ role: null, spaceRole: { name: 'Supervisión', systemKey: null } });
    await openTab(page, 'Roles');
    // It says why when it is pressed, and takes the focus: Playwright would wait for it to be enabled to press it with the mouse.
    await panel.getByRole('button', { name: 'Eliminar Supervisión' }).press('Enter');
    await expect(toast(page, '1 usuario tiene el rol «Supervisión». Dale otro rol antes de eliminarlo.')).toBeVisible();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
  });

  await test.step('lo cambia', async () => {
    await panel.getByRole('button', { name: 'Editar Supervisión' }).click();
    const form = panel.getByRole('form', { name: 'Editar el rol Supervisión' });
    await expect(form).toContainText('Un usuario tiene este rol: lo que cambies vale para él al momento.');
    await form.getByLabel('Nombre del rol').fill('Consulta');
    await form.getByRole('checkbox', { name: 'Resolver y reabrir casos' }).uncheck();
    // Nothing needs it any more: it can be taken out, and stays until it is.
    await expect(form.getByRole('checkbox', { name: 'Ver los casos' })).toBeEnabled();
    await form.getByRole('checkbox', { name: 'Ver el dashboard' }).check();
    await form.getByRole('button', { name: 'Guardar cambios' }).click();
    await expect(toast(page, 'Rol actualizado')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Editar Consulta' })).toBeFocused();
    expect((await stored('Consulta'))?.permissions).toEqual(['casos.ver', 'dashboard.ver']);
  });

  await test.step('lo elimina cuando nadie lo tiene', async () => {
    await space.api.send('PATCH', `/api/users/${person.id}`, { roleId: await space.api.roleId('AGENT') });
    await panel.getByRole('button', { name: 'Eliminar Consulta' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Eliminar' }).click();
    await expect(toast(page, 'Rol eliminado')).toBeVisible();
    await expect(panel.getByText('Consulta', { exact: true })).toHaveCount(0);
    expect((await space.api.roles()).map((role) => role.name)).toEqual(['Administrador', 'Agente']);
  });
});

test('con un rol que solo ve los casos, ninguna pantalla ofrece cambiarlos y el API responde 403', async ({ uid, newSpace, newUser, pageAs }) => {
  const space = await newSpace();
  const { ticket, attachment } = await caseIn(space, uid);
  const reader = await newUser(await space.api.createRole('Solo consulta', ['casos.ver']), space);
  const page = await pageAs(reader);

  const panel = await openCase(page, ticket.code);
  await expect(screens(page)).toHaveText(['Casos', 'Tablero', 'Configuración']);
  await expect(page.getByRole('button', { name: /^(Nuevo caso|Importar|Exportar)$|IA$/ })).toHaveCount(0);
  // The case, whole and to read: its fields are text, and its only buttons are to look at it.
  await expect(panel.getByRole('region', { name: 'Datos del caso' })).toContainText(`El lector no lee ${uid}`);
  await expect(panel.getByText(`Se pidió una foto ${uid}`)).toBeVisible();
  await expect(panel.getByRole('img', { name: PNG.name })).toBeVisible();
  for (const role of ['textbox', 'combobox', 'checkbox', 'switch'] as const) await expect(panel.getByRole(role)).toHaveCount(0);
  await expect(panel.getByRole('button', { name: /Actualizar|Archivar|Eliminar|Quitar|Agregar|Iniciar|Adjuntar|Generar/ })).toHaveCount(0);

  await page.goto('/tablero');
  await expect(page.getByText('Abre una tarjeta para ver todo el caso.')).toBeVisible();
  await page.goto('/dashboard');
  await expect(page).toHaveURL(`/o/${space.slug}/casos`);
  await page.goto('/configuracion');
  await expect(tabs(page)).toHaveText(['Mi cuenta']);

  const asReader = await Api.loggedIn(reader);
  try {
    expect((await asReader.attempt('GET', `/api/tickets/${ticket.id}`)).status).toBe(200);
    expect((await asReader.attempt('GET', `/api/attachments/${attachment}`)).status).toBe(200);
    const refused: [method: 'POST' | 'PATCH' | 'DELETE' | 'GET', path: string, data?: unknown][] = [
      ['POST', '/api/tickets', { companyId: ticket.companyId, description: 'Otro' }],
      ['PATCH', `/api/tickets/${ticket.id}`, { description: 'Otro texto' }],
      ['PATCH', `/api/tickets/${ticket.id}`, { status: 'RESOLVED' }],
      ['PATCH', `/api/tickets/${ticket.id}`, { archived: true }],
      ['DELETE', `/api/tickets/${ticket.id}`],
      ['POST', `/api/tickets/${ticket.id}/notes`, { text: 'Otra' }],
      ['POST', `/api/tickets/${ticket.id}/timer/start`],
      ['DELETE', `/api/attachments/${attachment}`],
      ['POST', '/api/companies', { name: `Otra ${uid}` }],
      ['GET', '/api/export/xlsx'],
      ['GET', '/api/dashboard'],
    ];
    for (const [method, path, data] of refused) expect(await asReader.attempt(method, path, data), `${method} ${path} ${JSON.stringify(data) ?? ''}`).toEqual(NO_PERMISSION);
  } finally {
    await asReader.dispose();
  }
  expect(await space.api.ticket(ticket.id)).toMatchObject({ description: `El lector no lee ${uid}`, status: 'PENDING', archivedAt: null });
});

test('con un rol que solo cierra, se resuelve un caso con su respuesta y lo demás se lee', async ({ uid, newSpace, newUser, pageAs }) => {
  const space = await newSpace();
  const { ticket, attachment } = await caseIn(space, uid);
  const closer = await newUser(await space.api.createRole('Cierre', ['casos.ver', 'casos.cerrar']), space);
  const page = await pageAs(closer);

  const panel = await openCase(page, ticket.code);
  const status = panel.getByRole('combobox', { name: 'Estado', exact: true });
  await expect(panel.getByRole('region', { name: 'Datos del caso' })).toContainText(`El lector no lee ${uid}`);
  await expect(panel.getByRole('combobox')).toHaveCount(1);
  for (const role of ['textbox', 'checkbox', 'switch'] as const) await expect(panel.getByRole(role)).toHaveCount(0);
  await expect(panel.getByRole('button', { name: /Archivar|Eliminar|Quitar|Agregar|Iniciar|Adjuntar/ })).toHaveCount(0);

  const reply = `Ya quedó listo ${uid}`;
  await chooseOption(status, 'Resuelto');
  await panel.getByRole('textbox', { name: 'Respuesta para el cliente' }).fill(reply);
  await panel.getByRole('button', { name: 'Actualizar' }).click();
  await expect(toast(page, 'Caso actualizado')).toBeVisible();
  await expect(panel.getByText(reply)).toBeVisible();
  await expect(panel.getByRole('textbox')).toHaveCount(0);
  expect(await space.api.ticket(ticket.id)).toMatchObject({ status: 'RESOLVED', customerReply: reply, description: ticket.description });

  const asCloser = await Api.loggedIn(closer);
  try {
    const refused: [method: 'POST' | 'PATCH' | 'DELETE', path: string, data?: unknown][] = [
      ['PATCH', `/api/tickets/${ticket.id}`, { description: 'Otro texto' }],
      // Nor along with what they may do.
      ['PATCH', `/api/tickets/${ticket.id}`, { status: 'PENDING', priority: 'LOW' }],
      ['PATCH', `/api/tickets/${ticket.id}`, { archived: true }],
      ['POST', `/api/tickets/${ticket.id}/notes`, { text: 'Otra' }],
      ['DELETE', `/api/attachments/${attachment}`],
    ];
    for (const [method, path, data] of refused) expect(await asCloser.attempt(method, path, data), `${method} ${path} ${JSON.stringify(data) ?? ''}`).toEqual(NO_PERMISSION);
  } finally {
    await asCloser.dispose();
  }
  expect(await space.api.ticket(ticket.id)).toMatchObject({ status: 'RESOLVED', priority: 'HIGH' });
});

test('con un rol que no ve los casos, ninguna ruta ni el flujo en vivo trae algo de ellos', async ({ uid, newSpace, newUser, pageAs }) => {
  const space = await newSpace();
  const { ticket, attachment } = await caseIn(space, uid);
  const counter = await newUser(await space.api.createRole('Solo cifras', ['dashboard.ver', 'exportar']), space);
  const { token } = await login(counter.username, counter.password);
  const asCounter = await Api.as(token);
  const asPlanner = await Api.loggedIn(await newUser(await space.api.createRole('Solo plazos', ['config.sla']), space), space.slug);
  const live = await openLive(token);
  try {
    expect(live.status).toBe(200);
    const paths = [
      '/api/tickets',
      `/api/tickets?q=${uid}`,
      '/api/tickets/reminders',
      `/api/tickets/${ticket.id}`,
      `/api/tickets/by-code/${ticket.code}`,
      `/api/attachments/${attachment}`,
      '/api/export/xlsx',
      '/api/export/pdf',
      // Each case is a row of it.
      '/api/dashboard/export/xlsx',
    ];
    for (const path of paths) expect(await asCounter.attempt('GET', path), path).toEqual(NO_PERMISSION);
    expect((await asCounter.attempt('GET', '/api/dashboard')).status).toBe(200);
    expect((await asCounter.attempt('GET', '/api/dashboard/export/pdf')).status).toBe(200);
    // Every role reads the catalogs. How many cases each entry has, only one that sees the cases or their figures.
    const company = { id: ticket.companyId, name: ticket.company, active: true };
    expect(await asCounter.get('/api/companies')).toEqual([{ ...company, tickets: 1 }]);
    expect(await asPlanner.get('/api/companies')).toEqual([company]);

    // The company comes after the case: once its change is here, the one of the case would be too.
    await space.api.updateTicket(ticket.id, { priority: 'LOW' });
    await space.api.createCompany(`Librería Demo ${uid}`);
    await expect.poll(() => live.messages.length).toBeGreaterThan(0);
    expect(live.messages.map(({ type, data }) => [type, (JSON.parse(data) as { scope: string }).scope])).toEqual([['change', 'catalogs']]);
  } finally {
    live.close();
    await asCounter.dispose();
    await asPlanner.dispose();
  }

  const page = await pageAs(counter);
  await page.goto('/');
  await expect(page).toHaveURL(`/o/${space.slug}/dashboard`);
  await expect(screens(page)).toHaveText(['Dashboard', 'Configuración']);
  await expect(page.getByRole('button', { name: /^Avisos: / })).toHaveCount(0);
  // A link to a case says why it opened something else.
  await page.goto(`/o/${space.slug}/casos?caso=${ticket.code}`);
  await expect(page).toHaveURL(`/o/${space.slug}/dashboard`);
  await expect(toast(page, 'No tienes permiso para ver los casos de este enlace.')).toBeVisible();
  await expect(casePanel(page)).toHaveCount(0);
});

test('otro rol, o un cambio en el que se tiene, vale en las sesiones abiertas sin volver a ingresar', async ({ uid, newSpace, newUser, pageAs }) => {
  const space = await newSpace();
  const { ticket } = await caseIn(space, uid);
  const person = await newUser('AGENT', space);
  const { token } = await login(person.username, person.password);
  const asPerson = await Api.as(token);
  const page = await pageAs(person);
  const start = page.getByRole('button', { name: 'Nuevo caso' });
  await page.goto('/casos');
  await expect(start).toBeVisible();
  await expect(page.getByText('En vivo', { exact: true })).toBeVisible();

  try {
    // Another role.
    const role = await space.api.createRole('Solo consulta', ['casos.ver', 'dashboard.ver']);
    await space.api.send('PATCH', `/api/users/${person.id}`, { roleId: role.id });
    await expect(start).toHaveCount(0);
    expect(await asPerson.attempt('PATCH', `/api/tickets/${ticket.id}`, { description: 'Otro texto' })).toEqual(NO_PERMISSION);

    // The same one, which lets do something more.
    await space.api.send('PATCH', `/api/roles/${role.id}`, { permissions: ['casos.ver', 'casos.editar', 'dashboard.ver'] });
    await expect(start).toBeVisible();
    expect((await asPerson.attempt('PATCH', `/api/tickets/${ticket.id}`, { description: `Otro texto ${uid}` })).status).toBe(200);

    // And without the screen they are on.
    await space.api.send('PATCH', `/api/roles/${role.id}`, { permissions: ['dashboard.ver'] });
    await expect(toast(page, 'Tu rol cambió: ya no puedes ver esa pantalla.')).toBeVisible();
    await expect(page).toHaveURL(`/o/${space.slug}/dashboard`);
    await expect(screens(page)).toHaveText(['Dashboard', 'Configuración']);
    expect(await asPerson.attempt('GET', `/api/tickets/${ticket.id}`)).toEqual(NO_PERMISSION);
  } finally {
    await asPerson.dispose();
  }
});

test('quien gestiona los usuarios con un rol del equipo no da permisos que no tiene, ni a sí mismo ni a otro', async ({ uid, newSpace, newUser, pageAs }) => {
  const space = await newSpace();
  const own = ['casos.ver', 'usuarios.gestionar'];
  const [managing, reading] = [await space.api.createRole('Recursos humanos', own), await space.api.createRole('Solo consulta', ['casos.ver'])];
  const beyond = await space.api.createRole('Supervisión', ['casos.ver', 'casos.cerrar']);
  const [manager, admin, reader] = [await newUser(managing, space), await newUser('ADMIN', space), await newUser(reading, space)];

  const asManager = await Api.loggedIn(manager);
  try {
    const give = { status: 403, message: 'No puedes dar a alguien un rol con permisos que tú no tienes.' };
    const user = { status: 403, message: 'No puedes cambiar a alguien cuyo rol tiene permisos que tú no tienes.' };
    const role = { status: 403, message: 'No puedes crear, cambiar ni eliminar un rol con permisos que tú no tienes.' };
    const [administrator, agent] = [await space.api.roleId('ADMIN'), await space.api.roleId('AGENT')];
    for (const roleId of [administrator, agent, beyond.id]) {
      expect(await asManager.attempt('POST', '/api/users', { username: `otro.${uid}`, name: 'Otro', password: `clave-${uid}`, roleId })).toEqual(give);
      expect(await asManager.attempt('PATCH', `/api/users/${reader.id}`, { roleId })).toEqual(give);
    }
    for (const data of [{ password: `otra-clave-${uid}` }, { active: false }, { roleId: reading.id }]) expect(await asManager.attempt('PATCH', `/api/users/${admin.id}`, data)).toEqual(user);
    expect(await asManager.attempt('DELETE', `/api/users/${admin.id}/membership`)).toEqual(user);
    expect(await asManager.attempt('POST', '/api/roles', { name: 'Todo', permissions: [...own, 'exportar'] })).toEqual(role);
    expect(await asManager.attempt('PATCH', `/api/roles/${managing.id}`, { permissions: [...own, 'config.ia'] })).toEqual(role);
    expect(await asManager.attempt('DELETE', `/api/roles/${beyond.id}`)).toEqual(role);
    // What is theirs to give, they give.
    expect((await asManager.attempt('POST', '/api/roles', { name: 'Igual', permissions: own })).status).toBe(201);
    expect((await asManager.attempt('PATCH', `/api/users/${reader.id}`, { roleId: managing.id })).status).toBe(200);
  } finally {
    await asManager.dispose();
  }

  const page = await pageAs(manager);
  await page.goto('/configuracion');
  await expect(tabs(page)).toHaveText(['Usuarios', 'Roles', 'Mi cuenta']);
  // The row of the administrator is only to read, and the one of somebody they reach offers the roles they may give.
  const row = page.getByRole('row').filter({ hasText: admin.username });
  await expect(row.getByRole('cell', { name: 'Administrador', exact: true })).toBeVisible();
  await expect(row.getByRole('button')).toHaveCount(0);
  await selectBox(roleOf(page, reader.name)).locator('.ng-select-container').click();
  await expect(page.getByRole('option')).toHaveText(['Igual', 'Recursos humanos', 'Solo consulta']);
  await page.keyboard.press('Escape');

  await openTab(page, 'Roles');
  const panel = page.getByRole('tabpanel');
  await expect(panel.getByText('Supervisión', { exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: /^Editar / })).toHaveText(['Editar', 'Editar', 'Editar']);
  await expect(panel.getByRole('button', { name: 'Editar Supervisión' })).toHaveCount(0);
  await panel.getByRole('button', { name: 'Nuevo rol' }).click();
  await expect(panel.getByRole('checkbox')).toHaveCount(own.length);
  await expect(panel.getByText('Aquí están solo los permisos que tú tienes: nadie puede dar uno que no tiene.')).toBeVisible();
});

test('a quien se quita del espacio deja de entrar a él, y lo que registró conserva su nombre', async ({ api, uid, newSpace, newUser, pageAs }) => {
  const space = await newSpace();
  const [admin, person] = [await newUser('ADMIN', space), await newUser()];
  await api.addMember(space, person);
  const company = await space.api.createCompany(`Ferretería Demo ${uid}`);
  const asPerson = await Api.loggedIn(person, space.slug);
  const inTheFirst = await Api.loggedIn(person, FIRST_SPACE.slug);
  try {
    const ticket = await asPerson.createTicket({ companyId: company.id, description: `Lo registró quien ya no está ${uid}` });

    const page = await pageAs(admin);
    await page.goto('/configuracion');
    // Their name and their password are the ones of the first space too: only their role and their state here are changed here.
    const row = page.getByRole('row').filter({ hasText: person.username });
    await expect(row.getByRole('button')).toHaveText(['Desactivar', 'Quitar del espacio']);
    await expect(row).toContainText(person.name);
    await expect(page.getByLabel(`Nombre de ${person.username}`)).toHaveCount(0);
    await expect(selectBox(roleOf(page, person.name))).toBeVisible();
    await page.getByRole('button', { name: `Quitar del espacio a ${person.name}` }).click();
    const question = page.getByRole('alertdialog', { name: `¿Quitar a ${person.name} de este espacio?` });
    await question.getByRole('button', { name: 'Quitar', exact: true }).click();
    await expect(toast(page, `${person.name} ya no está en este espacio`)).toBeVisible();
    await expect(page.getByRole('row').filter({ hasText: person.username })).toHaveCount(0);

    expect((await space.api.users()).map((user) => user.username)).toEqual([admin.username]);
    // Out of this one at once, with the token they had, and of no other.
    expect((await asPerson.attempt('GET', '/api/tickets')).status).toBe(404);
    expect((await inTheFirst.attempt('GET', '/api/tickets')).status).toBe(200);
    const panel = await openCase(page, ticket.code);
    await expect(panel).toContainText(person.name);
  } finally {
    await asPerson.dispose();
    await inTheFirst.dispose();
  }
});
