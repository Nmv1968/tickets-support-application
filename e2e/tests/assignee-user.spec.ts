import type { Locator, Page } from '@playwright/test';
import { Api } from '../support/api';
import type { TestUser, Ticket } from '../support/api';
import { expect, test } from '../support/fixtures';
import { announced, casePanel, caseRow, chooseOption, selectBox, toast } from '../support/ui';

// A responsible linked to a user of the space (Configuración > Responsables, "Usuario del sistema"): that
// person has "Mis casos" in the list, and a notice in the bell when somebody else assigns them a case, which
// leaves the bell while the case is archived and, unread, when the case is taken from them or the responsible
// stops being theirs; read in one tab, it is read in the others too. And "Registrado por", which offers
// everyone who registered a case of the space. Who may be linked, and what each refusal says, is in the
// tests of the API; what each screen shows, in the ones of the web.

const bell = (page: Page, name: string): Locator => page.getByRole('button', { name, exact: true }).filter({ visible: true });
const mine = (page: Page): Locator => page.getByRole('button', { name: 'Mis casos', exact: true });
const linkSwitch = (page: Page, name: string): Locator => page.getByRole('switch', { name: `Usuario del sistema: ${name}`, exact: true });
const userOf = (page: Page, name: string): Locator => page.getByRole('combobox', { name: `Usuario de ${name}`, exact: true });

/** On the list of cases of their space, with the live updates on. */
async function openCases(page: Page): Promise<void> {
  await page.goto('/casos');
  await expect(page.getByText('En vivo', { exact: true })).toBeVisible();
}

/**
 * Waits until the list has the responsibles of the space, which "Mis casos" is drawn from: the filter by
 * responsible offers `name`. Until then the button is missing whoever it belongs to, so a check that it is
 * not there would pass before anything could have shown it. Leaves the filters closed and empty.
 */
async function responsiblesLoaded(page: Page, name: string): Promise<void> {
  const toggle = page.getByRole('button', { name: 'Filtros', exact: true });
  await toggle.click();
  const filters = page.getByRole('group', { name: 'Filtros' });
  await selectBox(filters.getByRole('combobox', { name: 'Responsable', exact: true })).locator('.ng-select-container').click();
  const option = page.getByRole('option', { name, exact: true });
  await expect(option).toBeVisible();
  // Escape closes the list and stops there (core/select.ts); the second press of "Filtros", the panel.
  await page.keyboard.press('Escape');
  await expect(option).toBeHidden();
  await toggle.click();
  await expect(filters).toBeHidden();
}

test('quien administra hace a una persona el usuario de un responsable: ella ve «Mis casos» y un aviso cuando otra persona le asigna un caso', async ({ uid, newSpace, newUser, pageAs }) => {
  const space = await newSpace();
  const [admin, person] = [await newUser('ADMIN', space), await newUser('AGENT', space)];
  const company = await space.api.createCompany(`Ferretería Demo ${uid}`);
  const responsible = await space.api.createAssignee(`Responsable Demo ${uid}`);
  // Assigned before the link, by who made the space: no notice for anybody.
  const [own, other, third] = [
    await space.api.createTicket({ companyId: company.id, description: `Caso de la responsable ${uid}`, assigneeIds: [responsible.id] }),
    await space.api.createTicket({ companyId: company.id, description: `Caso sin responsable ${uid}` }),
    await space.api.createTicket({ companyId: company.id, description: `Otro caso sin responsable ${uid}` }),
  ];

  const ofThePerson = await pageAs(person);
  await openCases(ofThePerson);
  await responsiblesLoaded(ofThePerson, responsible.name);
  await expect(mine(ofThePerson)).toHaveCount(0);
  // The bell says the same before its notices arrive: that `own` gave none, the first notice says below,
  // where the person has exactly one.
  await expect(bell(ofThePerson, 'Avisos: 0 casos')).toBeVisible();

  const ofTheAdmin = await pageAs(admin);
  await test.step('el administrador la elige como el usuario del responsable', async () => {
    await ofTheAdmin.goto('/configuracion');
    await ofTheAdmin.getByRole('tab', { name: 'Responsables', exact: true }).click();
    const on = linkSwitch(ofTheAdmin, responsible.name);
    await expect(on).not.toBeChecked();
    // On, it stores nothing until a user is chosen.
    await on.press('Space');
    await expect(on).toBeChecked();
    const user = userOf(ofTheAdmin, responsible.name);
    await chooseOption(user, person.name);
    await expect(toast(ofTheAdmin, `Usuario de ${responsible.name}: ${person.name}`)).toBeVisible();
    await expect(selectBox(user)).toContainText(person.name);
    expect((await space.api.assignees()).find(({ id }) => id === responsible.id)).toMatchObject({ userId: person.id, userName: person.name });
  });

  await test.step('«Mis casos» le aparece sin recargar, y deja en la lista solo los de su responsable', async () => {
    await expect(mine(ofThePerson)).toHaveAttribute('aria-pressed', 'false');
    await expect(caseRow(ofThePerson, other.code)).toBeVisible();
    await mine(ofThePerson).click();
    await expect(mine(ofThePerson)).toHaveAttribute('aria-pressed', 'true');
    // It is the filter by responsible of the panel, and counts as one.
    await expect(ofThePerson.getByRole('button', { name: 'Filtros: 1 activo', exact: true })).toBeVisible();
    await expect(caseRow(ofThePerson, own.code)).toBeVisible();
    await expect(caseRow(ofThePerson, other.code)).toHaveCount(0);
    await mine(ofThePerson).click();
    await expect(mine(ofThePerson)).toHaveAttribute('aria-pressed', 'false');
    await expect(ofThePerson.getByRole('button', { name: 'Filtros', exact: true })).toBeVisible();
    await expect(caseRow(ofThePerson, other.code)).toBeVisible();
  });

  const asAdmin = await Api.loggedIn(admin);
  const asPerson = await Api.loggedIn(person);
  try {
    await test.step('otra persona le asigna un caso: la campana lo dice, y al abrirlo queda leído', async () => {
      await asAdmin.updateTicket(other.id, { assigneeIds: [responsible.id] });
      await expect(bell(ofThePerson, 'Avisos: 1 asignación nueva')).toBeVisible();
      await bell(ofThePerson, 'Avisos: 1 asignación nueva').click();
      const drawer = ofThePerson.getByRole('dialog', { name: 'Avisos' });
      const notices = drawer.locator('section').filter({ has: ofThePerson.getByRole('heading', { name: 'Asignados a ti (1)', exact: true }) });
      await expect(notices).toContainText('Casos en los que otra persona te puso como responsable.');
      const card = notices.getByRole('button', { name: other.code });
      await expect(card).toContainText(`${admin.name} te asignó`);
      await expect(card).toContainText('Nuevo');
      await card.click();
      await expect(casePanel(ofThePerson)).toHaveAccessibleName(`Caso ${other.code}`);
      await expect(bell(ofThePerson, 'Avisos: 0 casos')).toBeVisible();
      expect(await asPerson.notices()).toMatchObject({ unread: 0, items: [{ actor: admin.name, readAt: expect.any(String), ticket: { id: other.id } }] });
      await casePanel(ofThePerson).getByRole('button', { name: 'Cerrar', exact: true }).click();
      await expect(casePanel(ofThePerson)).toBeHidden();
    });

    await test.step('quien se asigna un caso a sí misma no recibe aviso', async () => {
      // The notice is written with the change: by the time it is answered, there would be one.
      await asPerson.updateTicket(third.id, { assigneeIds: [responsible.id] });
      await asPerson.createTicket({ companyId: company.id, description: `Caso que se asignó ella ${uid}`, assigneeIds: [responsible.id] });
      expect(await asPerson.notices()).toMatchObject({ unread: 0, items: [{ ticket: { id: other.id } }] });
      await expect(bell(ofThePerson, 'Avisos: 0 casos')).toBeVisible();
    });

    await test.step('«Marcar como leídos» deja leídos los avisos', async () => {
      const created = await asAdmin.createTicket({ companyId: company.id, description: `Caso nuevo para la responsable ${uid}`, assigneeIds: [responsible.id] });
      await bell(ofThePerson, 'Avisos: 1 asignación nueva').click();
      const drawer = ofThePerson.getByRole('dialog', { name: 'Avisos' });
      await expect(drawer.getByRole('heading', { name: 'Asignados a ti (1)', exact: true })).toBeVisible();
      await expect(drawer.getByRole('button', { name: created.code })).toContainText('Nuevo');
      // Described by the title of its section: the one of the alerts is named almost the same («Marcar como leídas»).
      await expect(drawer.getByRole('button', { name: 'Marcar como leídos' })).toHaveAccessibleDescription('Asignados a ti (1)');
      await drawer.getByRole('button', { name: 'Marcar como leídos' }).click();
      await expect(announced(ofThePerson)).toContainText('Avisos marcados como leídos');
      await expect(drawer.getByRole('heading', { name: 'Asignados a ti (0)', exact: true })).toBeVisible();
      await expect(drawer.getByRole('button', { name: 'Marcar como leídos' })).toHaveCount(0);
      await drawer.getByRole('button', { name: 'Cerrar' }).click();
      await expect(bell(ofThePerson, 'Avisos: 0 casos')).toBeVisible();
      expect((await asPerson.notices()).unread).toBe(0);
    });

    await test.step('sin usuario, el responsable ya no le da «Mis casos» ni avisos', async () => {
      // The screen of the administrator is still on Configuración > Responsables.
      const on = linkSwitch(ofTheAdmin, responsible.name);
      await expect(selectBox(userOf(ofTheAdmin, responsible.name))).toContainText(person.name);
      await on.press('Space');
      await expect(toast(ofTheAdmin, `${responsible.name} ya no tiene usuario`)).toBeVisible();
      await expect(on).not.toBeChecked();
      await expect(userOf(ofTheAdmin, responsible.name)).toHaveCount(0);
      await expect(mine(ofThePerson)).toHaveCount(0);
      expect((await space.api.assignees()).find(({ id }) => id === responsible.id)).toMatchObject({ userId: null, userName: null });

      await asAdmin.createTicket({ companyId: company.id, description: `Caso después del cambio ${uid}`, assigneeIds: [responsible.id] });
      // The two of before, read.
      const { items, unread } = await asPerson.notices();
      expect({ notices: items.length, unread }).toEqual({ notices: 2, unread: 0 });
    });
  } finally {
    await Promise.all([asAdmin.dispose(), asPerson.dispose()]);
  }
});

test('«Marcar como leídos» en una pestaña deja sin asignaciones nuevas, sin recargar, la campana de otra pestaña de la misma persona', async ({ uid, newSpace, newUser, pageAs }) => {
  const space = await newSpace();
  const person = await newUser('AGENT', space);
  const company = await space.api.createCompany(`Ferretería Demo ${uid}`);
  const responsible = await space.api.createAssignee(`Responsable Demo ${uid}`);
  await space.api.linkAssignee(responsible, person);

  // Two tabs of the person, each with a session of its own, as on two screens; both with the live updates on.
  const [one, another] = [await pageAs(person), await pageAs(person)];
  await openCases(one);
  await openCases(another);
  // Assigned by who made the space, somebody else to the person: a notice each, in both bells.
  const tickets = [
    await space.api.createTicket({ companyId: company.id, description: `Primer caso para la responsable ${uid}`, assigneeIds: [responsible.id] }),
    await space.api.createTicket({ companyId: company.id, description: `Segundo caso para la responsable ${uid}`, assigneeIds: [responsible.id] }),
  ];
  await expect(bell(one, 'Avisos: 2 asignaciones nuevas')).toBeVisible();
  await expect(bell(another, 'Avisos: 2 asignaciones nuevas')).toBeVisible();

  await test.step('en una pestaña marca los avisos como leídos', async () => {
    await bell(one, 'Avisos: 2 asignaciones nuevas').click();
    const drawer = one.getByRole('dialog', { name: 'Avisos' });
    await expect(drawer.getByRole('heading', { name: 'Asignados a ti (2)', exact: true })).toBeVisible();
    await drawer.getByRole('button', { name: 'Marcar como leídos' }).click();
    await expect(announced(one)).toContainText('Avisos marcados como leídos');
    await expect(drawer.getByRole('heading', { name: 'Asignados a ti (0)', exact: true })).toBeVisible();
  });

  await test.step('la campana de la otra pestaña, que nadie tocó, los deja de contar', async () => {
    // Nothing of the cases changed, and the tab did not get the focus: only the stream can have told it.
    await expect(bell(another, 'Avisos: 0 casos')).toBeVisible();
    await bell(another, 'Avisos: 0 casos').click();
    const drawer = another.getByRole('dialog', { name: 'Avisos' });
    const notices = drawer.locator('section').filter({ has: another.getByRole('heading', { name: /^Asignados a ti/ }) });
    await expect(notices.getByRole('heading')).toHaveText('Asignados a ti (0)');
    for (const ticket of tickets) {
      await expect(notices.getByRole('button', { name: ticket.code })).toBeVisible();
      await expect(notices.getByRole('button', { name: ticket.code })).not.toContainText('Nuevo');
    }
    await expect(notices.getByRole('button', { name: 'Marcar como leídos' })).toHaveCount(0);
  });
});

test('la campana deja, sin recargar, el aviso de un caso al que le quitan el responsable y el de un caso archivado, que vuelve al desarchivarlo', async ({ uid, newSpace, newUser, pageAs }) => {
  const space = await newSpace();
  const person = await newUser('AGENT', space);
  const company = await space.api.createCompany(`Ferretería Demo ${uid}`);
  const responsible = await space.api.createAssignee(`Responsable Demo ${uid}`);
  await space.api.linkAssignee(responsible, person);

  const ofThePerson = await pageAs(person);
  await openCases(ofThePerson);
  // Assigned by who made the space, somebody else to the person: a notice each.
  const [taken, archived] = [
    await space.api.createTicket({ companyId: company.id, description: `Caso al que le quitan el responsable ${uid}`, assigneeIds: [responsible.id] }),
    await space.api.createTicket({ companyId: company.id, description: `Caso que se archiva ${uid}`, assigneeIds: [responsible.id] }),
  ];
  await bell(ofThePerson, 'Avisos: 2 asignaciones nuevas').click();
  const drawer = ofThePerson.getByRole('dialog', { name: 'Avisos' });
  const notices = drawer.locator('section').filter({ has: ofThePerson.getByRole('heading', { name: /^Asignados a ti/ }) });
  const card = (ticket: Ticket): Locator => notices.getByRole('button', { name: ticket.code });
  await expect(notices.getByRole('heading')).toHaveText('Asignados a ti (2)');
  await expect(card(taken)).toContainText('Nuevo');
  await expect(card(archived)).toContainText('Nuevo');

  const asPerson = await Api.loggedIn(person);
  try {
    await test.step('le quitan el responsable a un caso: su aviso sin leer sale de la campana', async () => {
      await space.api.updateTicket(taken.id, { assigneeIds: [] });
      await expect(card(taken)).toHaveCount(0);
      await expect(notices.getByRole('heading')).toHaveText('Asignados a ti (1)');
      await expect(card(archived)).toContainText('Nuevo');
      expect(await asPerson.notices()).toMatchObject({ unread: 1, items: [{ readAt: null, ticket: { id: archived.id } }] });
    });

    await test.step('el caso se archiva: su aviso sale de la campana, y con él la sección', async () => {
      await space.api.send('PATCH', `/api/tickets/${archived.id}`, { archived: true });
      await expect(notices).toHaveCount(0);
      await drawer.getByRole('button', { name: 'Cerrar' }).click();
      await expect(drawer).toBeHidden();
      await expect(bell(ofThePerson, 'Avisos: 0 casos')).toBeVisible();
      expect(await asPerson.notices()).toEqual({ unread: 0, items: [] });
    });

    await test.step('al desarchivarlo, el aviso vuelve como estaba', async () => {
      await space.api.send('PATCH', `/api/tickets/${archived.id}`, { archived: false });
      await bell(ofThePerson, 'Avisos: 1 asignación nueva').click();
      await expect(notices.getByRole('heading')).toHaveText('Asignados a ti (1)');
      await expect(card(archived)).toContainText('Nuevo');
      await expect(card(taken)).toHaveCount(0);
    });
  } finally {
    await asPerson.dispose();
  }
});

test('cuando el responsable pasa a otro usuario, quien lo era pierde sin recargar los avisos sin leer de sus casos, también el de uno archivado; los leídos se quedan y el otro usuario no recibe ninguno', async ({ uid, newSpace, newUser, pageAs }) => {
  const space = await newSpace();
  const [admin, previous, next] = [await newUser('ADMIN', space), await newUser('AGENT', space), await newUser('AGENT', space)];
  const company = await space.api.createCompany(`Ferretería Demo ${uid}`);
  const responsible = await space.api.createAssignee(`Responsable Demo ${uid}`);
  await space.api.linkAssignee(responsible, previous);
  // Assigned by who made the space, somebody else to `previous`: a notice each.
  const [read, unread, archived] = [
    await space.api.createTicket({ companyId: company.id, description: `Caso del aviso leído ${uid}`, assigneeIds: [responsible.id] }),
    await space.api.createTicket({ companyId: company.id, description: `Caso del aviso sin leer ${uid}`, assigneeIds: [responsible.id] }),
    await space.api.createTicket({ companyId: company.id, description: `Caso archivado ${uid}`, assigneeIds: [responsible.id] }),
  ];
  await space.api.send('PATCH', `/api/tickets/${archived.id}`, { archived: true });

  const asPrevious = await Api.loggedIn(previous);
  const asNext = await Api.loggedIn(next);
  try {
    // The one of `read`, read as opening its case from the bell does. The archived one is not listed, and is unread.
    const { items } = await asPrevious.notices();
    expect(items).toMatchObject([{ readAt: null, ticket: { id: unread.id } }, { readAt: null, ticket: { id: read.id } }]);
    await asPrevious.send('PUT', `/api/notices/${items[1].id}/read`);

    const ofThePrevious = await pageAs(previous);
    await openCases(ofThePrevious);
    await bell(ofThePrevious, 'Avisos: 1 asignación nueva').click();
    const drawer = ofThePrevious.getByRole('dialog', { name: 'Avisos' });
    const notices = drawer.locator('section').filter({ has: ofThePrevious.getByRole('heading', { name: /^Asignados a ti/ }) });
    const card = (ticket: Ticket): Locator => notices.getByRole('button', { name: ticket.code });
    await expect(notices.getByRole('heading')).toHaveText('Asignados a ti (1)');
    await expect(card(unread)).toContainText('Nuevo');
    await expect(card(read)).toBeVisible();
    await expect(card(read)).not.toContainText('Nuevo');

    await test.step('el administrador cambia el usuario del responsable', async () => {
      const ofTheAdmin = await pageAs(admin);
      await ofTheAdmin.goto('/configuracion');
      await ofTheAdmin.getByRole('tab', { name: 'Responsables', exact: true }).click();
      await expect(linkSwitch(ofTheAdmin, responsible.name)).toBeChecked();
      const user = userOf(ofTheAdmin, responsible.name);
      await expect(selectBox(user)).toContainText(previous.name);
      await chooseOption(user, next.name);
      await expect(toast(ofTheAdmin, `Usuario de ${responsible.name}: ${next.name}`)).toBeVisible();
      await expect(selectBox(user)).toContainText(next.name);
      expect((await space.api.assignees()).find(({ id }) => id === responsible.id)).toMatchObject({ userId: next.id, userName: next.name });
    });

    await test.step('el aviso sin leer sale de la campana abierta de quien lo era, y el leído se queda', async () => {
      await expect(card(unread)).toHaveCount(0);
      await expect(notices.getByRole('heading')).toHaveText('Asignados a ti (0)');
      await expect(card(read)).toBeVisible();
      await expect(notices.getByRole('button', { name: 'Marcar como leídos' })).toHaveCount(0);
      await drawer.getByRole('button', { name: 'Cerrar' }).click();
      await expect(bell(ofThePrevious, 'Avisos: 0 casos')).toBeVisible();
    });

    await test.step('el del caso archivado tampoco vuelve al desarchivarlo, y el otro usuario no recibe los de los casos que el responsable ya tenía', async () => {
      await space.api.send('PATCH', `/api/tickets/${archived.id}`, { archived: false });
      expect(await asPrevious.notices()).toMatchObject({ unread: 0, items: [{ readAt: expect.any(String), ticket: { id: read.id } }] });
      expect(await asNext.notices()).toEqual({ unread: 0, items: [] });
    });
  } finally {
    await Promise.all([asPrevious.dispose(), asNext.dispose()]);
  }
});

test('«Registrado por» ofrece a todos los que registraron un caso del espacio: también a un superadmin que no es miembro y a quien ya salió', async ({ api, uid, newSpace, newUser, newSuperadmin, pageAs }) => {
  const space = await newSpace();
  const [member, gone] = [await newUser('AGENT', space), await newUser('AGENT', space)];
  const root = await newSuperadmin();
  const company = await space.api.createCompany(`Ferretería Demo ${uid}`);
  const written = async (user: TestUser, slug?: string): Promise<Ticket> => {
    const as = await Api.loggedIn(user, slug);
    try {
      return await as.createTicket({ companyId: company.id, description: `Caso de ${user.name}` });
    } finally {
      await as.dispose();
    }
  };
  const [ofTheGone, ofTheRoot] = [await written(gone), await written(root, space.slug)];
  await api.removeMember(space, gone);

  const page = await pageAs(member);
  await page.goto('/casos');
  await page.getByRole('button', { name: 'Filtros', exact: true }).click();
  const createdBy = page.getByRole('group', { name: 'Filtros' }).getByRole('combobox', { name: 'Registrado por', exact: true });
  await selectBox(createdBy).locator('.ng-select-container').click();
  // The members of the space, who may register one, and whoever did, by name.
  await expect(page.getByRole('option')).toHaveText([member.name, gone.name, root.name]);
  await page.getByRole('option', { name: root.name, exact: true }).click();
  await expect(caseRow(page, ofTheRoot.code)).toBeVisible();
  await expect(caseRow(page, ofTheGone.code)).toHaveCount(0);
  await chooseOption(createdBy, gone.name);
  await expect(caseRow(page, ofTheGone.code)).toBeVisible();
  await expect(caseRow(page, ofTheRoot.code)).toHaveCount(0);
});
