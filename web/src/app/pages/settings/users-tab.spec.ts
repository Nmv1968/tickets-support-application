import type { HttpTestingController } from '@angular/common/http/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { TestBed, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { SAID_MS } from '../../core/announcer';
import type { SpaceRole, User } from '../../core/api';
import { Auth } from '../../core/auth';
import { Catalogs } from '../../core/catalogs';
import { Confirm } from '../../core/confirm';
import { Live } from '../../core/live';
import { answerCatalogs } from '../../testing/catalogs';
import { httpTestBed } from '../../testing/http';
import { chooseOption, closeSelect, ngSelect, optionTexts, selectedTexts } from '../../testing/ng-select';
import { buttonIn, heardOnFocus, isDisabled, said, toasts } from '../../testing/screen';
import { TEAM_ROLE, sessionWith } from '../../testing/space';
import { textOf } from '../../testing/text';
import { SPACE_ROLES, listedUser, sessionUser, userRole } from '../../testing/users';
import { UsersTab } from './users-tab';

// A user is someone who can log in, and nothing else. The tab used to say which responsible each
// user "was"; that link is gone, and with it the "Responsable" column and its select.
describe('UsersTab, the users in Configuración', () => {
  let http: HttpTestingController;
  let fixture: ComponentFixture<UsersTab>;
  let el: HTMLElement;

  // Ana is the administrator of the session: only an administrator has this tab.
  const ana = listedUser({ name: 'Ana Torres', role: 'ADMIN' });
  const bot = listedUser({ id: 2, username: 'asistente', name: 'Asistente', canLogin: false });
  const zoe = listedUser({ id: 3, username: 'zoe', name: 'Zoe', active: false });

  beforeEach(() => {
    http = httpTestBed(provideRouter([]));
    TestBed.inject(Auth).user.set(sessionUser({ name: 'Ana Torres', role: 'ADMIN' }));
    const catalogs = TestBed.inject(Catalogs);
    catalogs.users.set([ana, bot, zoe]);
    // A responsible with the name of a user: the tab has nothing to say about it.
    catalogs.assignees.set([{ id: 4, name: 'Ana Torres', active: true, tickets: 2 }]);
  });

  afterEach(() => http.verify());

  /** The tab, with the roles of the space read: null while they are on their way. */
  function open(roles: SpaceRole[] | null = SPACE_ROLES): void {
    fixture = TestBed.createComponent(UsersTab);
    el = fixture.nativeElement as HTMLElement;
    render();
    if (roles) rolesRead(roles);
  }

  function render(): void {
    fixture.detectChanges();
    flushMicrotasks();
  }

  /** Answers the read of the shared catalogs every write ends with. */
  function catalogsRead(users: User[]): void {
    tick();
    answerCatalogs(http, { users });
    tick();
    render();
  }

  function rolesRead(roles: SpaceRole[]): void {
    http.expectOne({ method: 'GET', url: '/api/roles' }).flush(roles);
    tick();
    render();
    // A select takes its first value a moment after it is drawn.
    tick();
    render();
  }

  const rows = (): HTMLElement[] => [...el.querySelectorAll<HTMLElement>('tbody tr')];
  /** What each cell says: the role, chosen in a select or only written. */
  const cells = (row: HTMLElement): string[] => [...row.querySelectorAll('td')].map((cell) => (cell.querySelector('ng-select') ? selectedTexts(cell.querySelector<HTMLElement>('ng-select')!).join() : textOf(cell)));
  const actions = (row: HTMLElement): string[] => [...row.querySelectorAll('button')].map((button) => textOf(button));
  const roleSelect = (user: User): HTMLElement => ngSelect(el, `Rol de ${user.name}`);
  /** The roles a select offers, its list closed again. */
  function offers(select: HTMLElement): string[] {
    const texts = optionTexts(select);
    closeSelect(select);
    render();
    return texts;
  }
  function choose(user: User, role: string): void {
    chooseOption(roleSelect(user), role);
    render();
  }

  function fill(id: string, value: string): void {
    const input = el.querySelector<HTMLInputElement>(`#${id}`)!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    render();
  }

  it('lists each user with their role and their access, and has nothing about responsibles', fakeAsync(() => {
    open();

    expect([...el.querySelectorAll('thead th')].map((header) => header.textContent?.trim())).toEqual(['Nombre y usuario', 'Rol', 'Acceso', 'Acciones']);
    // The name is in a field of its own, the username under it; then role, access and actions.
    expect(rows().map((row) => row.querySelector<HTMLInputElement>('td input')!.value)).toEqual(['Ana Torres', 'Asistente', 'Zoe']);
    expect(rows().map((row) => cells(row).slice(0, 3))).toEqual([
      ['ana', 'Administrador', 'Puede ingresar'],
      ['asistente', 'Agente', 'Sin contraseña'],
      ['zoe', 'Agente', 'Inactivo'],
    ]);
    // All there is to choose in a row is the role. The responsible a user is, if any, is chosen in the Responsables tab.
    expect([...el.querySelectorAll('tbody ng-select input')].map((input) => input.getAttribute('aria-label'))).toEqual(['Rol de Asistente', 'Rol de Zoe']);
    expect(el.textContent).not.toContain('Míos');
    expect(textOf(el)).toContain('Un administrador, además, maneja los usuarios y sus roles, el SLA, los recordatorios, la IA y el logo.');
    expect(el.textContent).toContain('Quienes atienden los casos se administran aparte, en la pestaña Responsables.');
  }));

  // What "Sin contraseña" means, and what to do about it, was only in the title of the badge.
  it('says on screen what "Sin contraseña" means and how to give one', fakeAsync(() => {
    open();

    const badge = [...el.querySelectorAll<HTMLElement>('tbody .badge')].find((element) => textOf(element) === 'Sin contraseña')!;
    expect(badge.title).toBe('Asígnale una contraseña para que pueda ingresar.');
    expect(textOf(el)).toContain('Un usuario inactivo no puede ingresar, ni uno «Sin contraseña» hasta que le asignes una con «Contraseña».');
  }));

  // Nobody locks themselves out by accident, or takes away their own power to undo it. Their own
  // password is changed in Mi cuenta: reset from here, it would end the session that resets it.
  it('lets an administrator change the password, the role and the state of the others, not their own', fakeAsync(() => {
    open();

    expect(rows().map(actions)).toEqual([[], ['Contraseña', 'Desactivar'], ['Contraseña', 'Activar']]);
    expect(rows().map((row) => !!row.querySelector('ng-select'))).toEqual([false, true, true]);
    expect(cells(rows()[0])[3]).toBe('Tu contraseña, en Mi cuenta');
  }));

  // "Desactivar" and "Contraseña" were said the same on every row; an inactive row was
  // drawn at 60 %, under the contrast its text needs.
  it('names the buttons of a row with its user, and draws an inactive one as readable as the others', fakeAsync(() => {
    open();
    const names = [...rows()[2].querySelectorAll('button')].map((button) => button.getAttribute('aria-label'));

    expect(names).toEqual(['Contraseña de Zoe', 'Activar a Zoe']);
    expect(getComputedStyle(rows()[2]).opacity).toBe('1');
    expect(rows()[2].querySelector('input')!.classList).toContain('text-muted');
    expect(rows()[1].querySelector('input')!.classList).not.toContain('text-muted');
  }));

  // Its buttons gave way to the field, or the field to its buttons, and the browser put the focus nowhere.
  it('takes the focus to the field of the new password, and back to "Contraseña" when it is cancelled', fakeAsync(() => {
    open();
    const ask = buttonIn(rows()[1], 'Contraseña');
    ask.focus();
    ask.click();
    render();
    const field = rows()[1].querySelector<HTMLInputElement>('input[type=password]')!;
    expect(document.activeElement).toBe(field);

    buttonIn(rows()[1], 'Cancelar').focus();
    buttonIn(rows()[1], 'Cancelar').click();
    render();
    expect(document.activeElement).toBe(buttonIn(rows()[1], 'Contraseña'));
  }));

  // The API answers 403 to an administrator who changes a superadmin: the row does not offer it.
  describe('the row of a superadmin', () => {
    const root = listedUser({ id: 8, username: 'operador', name: 'Operador', role: 'ADMIN', superadmin: true });

    it('is only read by an administrator who is not one: the name as a text, their role in the space, and nothing to press', fakeAsync(() => {
      TestBed.inject(Catalogs).users.set([ana, root, zoe]);
      open();
      const row = rows()[1];

      expect(cells(row)).toEqual(['Operadoroperador', 'Administrador', 'Puede ingresar', '']);
      expect(row.querySelector('input, button, a[href], [tabindex]')).toBeNull();
      // The others are as they were, theirs included.
      expect(rows()[0].querySelector<HTMLInputElement>('td input')!.value).toBe('Ana Torres');
      expect(rows()[2].querySelector<HTMLInputElement>('td input')!.value).toBe('Zoe');
      expect(actions(rows()[2])).toEqual(['Contraseña', 'Activar']);
    }));

    it('is changed by another superadmin as any other', fakeAsync(() => {
      TestBed.inject(Auth).user.set(sessionUser({ name: 'Ana Torres', role: 'ADMIN', superadmin: true }));
      TestBed.inject(Catalogs).users.set([{ ...ana, superadmin: true }, root]);
      open();

      expect(rows()[1].querySelector<HTMLInputElement>('td input')!.value).toBe('Operador');
      expect(actions(rows()[1])).toEqual(['Contraseña', 'Desactivar']);
      expect(offers(roleSelect(root))).toEqual(['Administrador', 'Agente']);
    }));

    // A session stored before the update does not say yet that it is of a superadmin.
    it('is their own as it always was', fakeAsync(() => {
      TestBed.inject(Catalogs).users.set([{ ...ana, superadmin: true }, zoe]);
      open();

      expect(rows()[0].querySelector<HTMLInputElement>('td input')!.value).toBe('Ana Torres');
      expect(cells(rows()[0])[3]).toBe('Tu contraseña, en Mi cuenta');
    }));
  });

  // The assistant of the MCP server is always an agent: the API answers 409 to any other role.
  it('does not offer another role for the assistant, and the rest of its row is as any other', fakeAsync(() => {
    TestBed.inject(Catalogs).users.set([ana, { ...bot, assistant: true }, zoe]);
    open();

    expect(rows()[1].querySelector<HTMLInputElement>('td input')!.value).toBe('Asistente');
    expect(actions(rows()[1])).toEqual(['Contraseña', 'Desactivar']);
    expect(rows()[1].querySelector('ng-select')).toBeNull();
    expect(cells(rows()[1])[1]).toBe('Agente');
  }));

  // The server tells an agent only the names, and the catalogs are read once for every screen: an
  // agent who logs out leaves them to the administrator who logs in next on the same tab.
  it('reads the users again when the catalogs have only their names', fakeAsync(() => {
    TestBed.inject(Catalogs).users.set([
      { id: 1, name: 'Ana Torres' },
      { id: 2, name: 'Asistente' },
    ]);
    open();
    expect(rows().length).toBe(0);

    catalogsRead([ana, bot]);
    tick();
    render();
    expect(rows().map((row) => cells(row).slice(0, 2))).toEqual([
      ['ana', 'Administrador'],
      ['asistente', 'Agente'],
    ]);
  }));

  // For a computer somebody lost: deactivated and activated again, its session goes on.
  it('says that only a new password ends the sessions of a person', fakeAsync(() => {
    open();

    expect(textOf(el)).toContain(
      'Una contraseña nueva cierra las sesiones que tenga abiertas. Otro rol, o desactivar a alguien, vale al momento, pero no las cierra: si lo vuelves a activar, siguen sirviendo.',
    );
  }));

  const supervisor: SpaceRole = { ...TEAM_ROLE, permissions: ['casos.ver', 'casos.cerrar', 'usuarios.gestionar'] };

  describe('the role of a user', () => {
    it('is stored as it is chosen, among the ones of the space, and the list says the new one', fakeAsync(() => {
      open([...SPACE_ROLES, supervisor]);
      expect(offers(roleSelect(bot))).toEqual(['Administrador', 'Agente', 'Supervisor']);
      choose(bot, 'Supervisor');

      const promoted = { ...bot, role: null, spaceRole: TEAM_ROLE };
      const save = http.expectOne({ method: 'PATCH', url: '/api/users/2' });
      // By the id the role has in this space.
      expect(save.request.body).toEqual({ roleId: 43 });
      expect(cells(rows()[1])[1]).toBe('Supervisor');
      save.flush(promoted);
      catalogsRead([ana, promoted, zoe]);

      expect(cells(rows()[1])[1]).toBe('Supervisor');
      expect(toasts()).toEqual(['Rol de Asistente: Supervisor']);
      // The same one again is no change.
      choose(bot, 'Supervisor');
      tick(3000);
    }));

    // Two in a row: neither of the selects goes back while the other one is stored.
    it('is stored for one while the one of another is on its way', fakeAsync(() => {
      open();
      choose(bot, 'Administrador');
      choose(zoe, 'Administrador');
      const [first, second] = [2, 3].map((id) => http.expectOne({ method: 'PATCH', url: `/api/users/${id}` }));
      expect(rows().map((row) => cells(row)[1])).toEqual(['Administrador', 'Administrador', 'Administrador']);
      const admins = [bot, zoe].map((user) => ({ ...user, role: 'ADMIN' as const, spaceRole: userRole('ADMIN') }));
      first.flush(admins[0]);
      catalogsRead([ana, admins[0], zoe]);
      expect(cells(rows()[2])[1]).toBe('Administrador');
      second.flush(admins[1]);
      catalogsRead([ana, ...admins]);
      expect(rows().map((row) => cells(row)[1])).toEqual(['Administrador', 'Administrador', 'Administrador']);
      tick(3000);
    }));

    it('is said before the roles are read, also when they cannot be', fakeAsync(() => {
      TestBed.inject(Catalogs).users.set([ana, listedUser({ ...bot, role: null, spaceRole: TEAM_ROLE })]);
      open(null);
      render();
      expect(cells(rows()[1])[1]).toBe('Supervisor');

      http.expectOne({ method: 'GET', url: '/api/roles' }).flush(null, { status: 502, statusText: 'Bad Gateway' });
      tick();
      render();
      expect(toasts()).toEqual(['El servidor no está disponible. Intenta de nuevo en un momento.']);
      expect(cells(rows()[1])[1]).toBe('Supervisor');
      tick(6000);
    }));

    it('may be one somebody else has just made', fakeAsync(() => {
      open();
      TestBed.inject(Live).catalogs.update((version) => version + 1);
      render();
      rolesRead([...SPACE_ROLES, supervisor]);
      expect(offers(roleSelect(bot))).toEqual(['Administrador', 'Agente', 'Supervisor']);
      expect(offers(ngSelect(el, 'user-role'))).toEqual(['Administrador', 'Agente', 'Supervisor']);
    }));

    it('stays as it was when the server refuses the change, and the person reads why', fakeAsync(() => {
      open();
      choose(bot, 'Administrador');

      http
        .expectOne({ method: 'PATCH', url: '/api/users/2' })
        .flush({ message: 'Debe quedar al menos un administrador activo. Haz administrador a otra persona antes.' }, { status: 400, statusText: 'Bad Request' });
      tick();
      render();
      tick();
      render();

      expect(cells(rows()[1])[1]).toBe('Agente');
      expect(toasts()).toEqual(['Debe quedar al menos un administrador activo. Haz administrador a otra persona antes.']);
      tick(6000);
    }));
  });

  // The API answers 403 to whoever would give, or take away, more than they have.
  describe('for who manages the users with a role of the team', () => {
    const auditor: SpaceRole = { id: 44, name: 'Auditor', systemKey: null, permissions: ['casos.ver', 'dashboard.ver'] };
    const reader: SpaceRole = { id: 45, name: 'Consulta', systemKey: null, permissions: ['casos.ver'] };
    const luis = listedUser({ id: 4, username: 'luis', name: 'Luis', role: null, spaceRole: { id: 45, name: 'Consulta', systemKey: null } });
    const marta = listedUser({ id: 5, username: 'marta', name: 'Marta', role: null, spaceRole: { id: 44, name: 'Auditor', systemKey: null } });

    beforeEach(() => {
      TestBed.inject(Auth).user.set(sessionWith(supervisor.permissions, { id: 9 }));
      TestBed.inject(Catalogs).users.set([ana, luis, marta, zoe, listedUser({ id: 9, username: 'sara', name: 'Sara', role: null, spaceRole: TEAM_ROLE })]);
    });

    it('only who may do no more than them is changed, and their own name', fakeAsync(() => {
      open([...SPACE_ROLES, supervisor, auditor, reader]);

      expect(rows().map(actions)).toEqual([[], ['Contraseña', 'Desactivar'], [], [], []]);
      expect(rows().map((row) => !!row.querySelector('td input.cell-control'))).toEqual([false, true, false, false, true]);
      expect(rows().map((row) => cells(row)[1])).toEqual(['Administrador', 'Consulta', 'Auditor', 'Agente', 'Supervisor']);
      expect(textOf(el)).toContain('A quien tiene permisos que tú no tienes solo lo cambia un administrador.');
    }));

    it('only the roles that let do no more than theirs are given, and one has to be chosen when Agente is not among them', fakeAsync(() => {
      open([...SPACE_ROLES, supervisor, auditor, reader]);
      expect(offers(roleSelect(luis))).toEqual(['Supervisor', 'Consulta']);
      const role = ngSelect(el, 'user-role');
      expect(selectedTexts(role)).toEqual([]);
      expect(offers(role)).toEqual(['Supervisor', 'Consulta']);

      fill('user-name', 'Pedro');
      fill('user-username', 'pedro');
      fill('user-password', 'secreto-de-pedro');
      buttonIn(el, 'Agregar').click();
      render();
      expect(textOf(el)).toContain('Elige el rol.');
      expect(document.activeElement?.id).toBe('user-role');

      chooseOption(role, 'Consulta');
      render();
      expect(textOf(el)).not.toContain('Elige el rol.');
      buttonIn(el, 'Agregar').click();
      render();
      expect(http.expectOne({ method: 'POST', url: '/api/users' }).request.body).toEqual({ name: 'Pedro', username: 'pedro', password: 'secreto-de-pedro', roleId: 45 });
    }));

    it('nobody else is changed before the roles are read', fakeAsync(() => {
      open(null);
      expect(rows().flatMap(actions)).toEqual([]);
      rolesRead([...SPACE_ROLES, supervisor, auditor, reader]);
      expect(actions(rows()[1])).toEqual(['Contraseña', 'Desactivar']);
    }));
  });

  // Their name and their password are the ones of every space: the API answers 403 to an administrator of one of them.
  describe('the row of somebody who is in another space too', () => {
    const luis = listedUser({ id: 4, username: 'luis', name: 'Luis', accountEditable: false });
    const marta = listedUser({ id: 5, username: 'marta', name: 'Marta', active: false, accountEditable: false });
    const closed = listedUser({ id: 6, username: 'noa', name: 'Noa', active: false, accountActive: false, accountEditable: false });

    it('has their name as a text and no "Contraseña", and their role and their state in this one are changed as any other', fakeAsync(() => {
      TestBed.inject(Auth).user.set(sessionUser({ role: 'ADMIN', multiSpace: true }));
      TestBed.inject(Catalogs).users.set([ana, luis, marta, closed]);
      open();

      expect(rows().map((row) => !!row.querySelector('td input.cell-control'))).toEqual([true, false, false, false]);
      expect(rows().slice(1).map((row) => cells(row)[0])).toEqual(['Luisluis', 'Martamarta', 'Noanoa']);
      // Deactivated by a superadmin in every space: so it is a superadmin who activates them.
      expect(rows().map(actions)).toEqual([[], ['Desactivar', 'Quitar del espacio'], ['Activar', 'Quitar del espacio'], ['Quitar del espacio']]);
      expect(offers(roleSelect(luis))).toEqual(['Administrador', 'Agente']);

      buttonIn(el, 'Desactivar').click();
      http.expectOne({ method: 'PATCH', url: '/api/users/4' }).flush({});
      catalogsRead([ana, { ...luis, active: false }]);
      expect(toasts()).toEqual(['Usuario desactivado']);
      tick(6000);
    }));

    it('is also the one of an administrator themselves: their name, here, is not a field', fakeAsync(() => {
      TestBed.inject(Catalogs).users.set([{ ...ana, accountEditable: false }, zoe]);
      open();

      expect(rows().map((row) => !!row.querySelector('td input.cell-control'))).toEqual([false, true]);
      expect(cells(rows()[0])[3]).toBe('Tu contraseña, en Mi cuenta');
    }));
  });

  // Out of this space, and not only deactivated in it: with a single one there is nowhere else to be.
  describe('"Quitar del espacio"', () => {
    let ask: jasmine.Spy<Confirm['ask']>;
    beforeEach(() => (ask = spyOn(TestBed.inject(Confirm), 'ask').and.resolveTo(true)));

    it('is not there with a single space, and nothing is said about spaces', fakeAsync(() => {
      for (const user of [sessionUser({ role: 'ADMIN' }), sessionUser({ role: 'ADMIN', superadmin: true, viaSuperadmin: true })]) {
        TestBed.inject(Auth).user.set(user);
        open();
        expect(actions(rows()[1])).toEqual(['Contraseña', 'Desactivar']);
        expect(textOf(el)).not.toContain('espacio');
        fixture.destroy();
      }
    }));

    it('asks first, with what it leaves them, and their row goes', fakeAsync(() => {
      TestBed.inject(Auth).user.set(sessionUser({ role: 'ADMIN', multiSpace: true }));
      open();
      // Nobody takes themselves out.
      expect(rows().map(actions)).toEqual([[], ['Contraseña', 'Desactivar', 'Quitar del espacio'], ['Contraseña', 'Activar', 'Quitar del espacio']]);
      expect(textOf(el)).toContain('Si alguien trabaja también en otro espacio, su nombre y su contraseña son los mismos en todos: solo un superadmin los cambia.');

      const quit = el.querySelector<HTMLButtonElement>('button[aria-label="Quitar del espacio a Zoe"]')!;
      ask.and.resolveTo(false);
      quit.click();
      render();
      http.expectNone('/api/users/3/membership');

      ask.and.resolveTo(true);
      quit.click();
      render();
      expect(ask.calls.mostRecent().args[0]).toEqual({
        title: '¿Quitar a Zoe de este espacio?',
        message: 'Deja de ver sus casos y sale de esta lista. Lo que registró se conserva con su nombre. Solo un superadmin puede volver a agregar a esta persona.',
        confirmLabel: 'Quitar',
        danger: true,
      });
      http.expectOne({ method: 'DELETE', url: '/api/users/3/membership' }).flush(null);
      catalogsRead([ana, bot]);
      expect(rows().length).toBe(2);
      expect(toasts()).toEqual(['Zoe ya no está en este espacio']);
      tick(3000);
    }));
  });

  describe('a new user', () => {
    const created = listedUser({ id: 9, username: 'luis', name: 'Luis' });
    const submit = (): HTMLButtonElement => el.querySelector<HTMLButtonElement>('form button[type="submit"]')!;

    /** What a field says under it, and whether it is marked: its error, tied to it. */
    function problemOf(id: string): string | null {
      const field = el.querySelector<HTMLInputElement>(`#${id}`)!;
      if (field.getAttribute('aria-invalid') !== 'true') return null;
      return textOf(el.querySelector(`#${field.getAttribute('aria-describedby')}`));
    }

    // The button was disabled until all three were right, with nothing to say which one was not:
    // it could not even be reached with Tab. The user name never said how long it had to be.
    it('needs a name, a user name of three characters and a password of ten: pressed without them, it says which, by its field', fakeAsync(() => {
      open();
      expect(textOf(el.querySelector('label[for="user-username"]'))).toBe('Usuario (mínimo 3)');
      expect(textOf(el.querySelector('label[for="user-password"]'))).toBe('Contraseña (mínimo 10)');
      expect(isDisabled(submit())).toBeFalse();
      // Nothing is said before it is pressed.
      expect(['user-name', 'user-username', 'user-password'].map(problemOf)).toEqual([null, null, null]);

      fill('user-username', 'lu');
      submit().focus();
      submit().click();
      render();

      expect(problemOf('user-name')).toBe('Escribe el nombre.');
      expect(problemOf('user-username')).toBe('El usuario necesita al menos 3 caracteres.');
      expect(problemOf('user-password')).toBe('La contraseña necesita al menos 10 caracteres.');
      // To the first one, which says what it needs.
      expect(document.activeElement?.id).toBe('user-name');

      fill('user-name', 'Luis');
      fill('user-username', 'luis');
      expect(problemOf('user-name')).toBeNull();
      expect(problemOf('user-username')).toBeNull();
      submit().click();
      render();
      expect(document.activeElement?.id).toBe('user-password');
      // Nothing was sent: http.verify() after each test.
    }));

    // The focus went to the field before its message was drawn; with the focus already there, nothing was said.
    it('gives the focus to the first field with its message already tied to it, and says the message when the focus is there', fakeAsync(() => {
      open();
      const name = el.querySelector<HTMLInputElement>('#user-name')!;
      const heard = heardOnFocus(name);
      submit().focus();
      submit().click();
      render();
      expect(document.activeElement).toBe(name);
      expect(heard).toEqual(['Escribe el nombre.']);
      expect(said()).toEqual([]);

      submit().click();
      render();
      expect(document.activeElement).toBe(name);
      expect(said()).toEqual(['Escribe el nombre.']);
      tick(SAID_MS);
    }));

    // Registering cases, or attending them, is not something a user is created with.
    it('is created with a name, a user name, a password and the role of agent, and the form is left empty', fakeAsync(() => {
      open();
      expect(selectedTexts(ngSelect(el, 'user-role'))).toEqual(['Agente']);
      fill('user-name', ' Luis ');
      fill('user-username', ' luis ');
      fill('user-password', 'secreto-de-luis');
      submit().click();
      render();

      const save = http.expectOne({ method: 'POST', url: '/api/users' });
      expect(save.request.body).toEqual({ name: 'Luis', username: 'luis', password: 'secreto-de-luis', roleId: 42 });
      save.flush(created);
      catalogsRead([ana, bot, zoe, created]);

      expect(rows().length).toBe(4);
      expect(el.querySelector<HTMLInputElement>('#user-name')!.value).toBe('');
      expect(el.querySelector<HTMLInputElement>('#user-username')!.value).toBe('');
      expect(el.querySelector<HTMLInputElement>('#user-password')!.value).toBe('');
      expect(toasts()).toEqual(['Usuario creado']);
      tick(3000);
    }));

    it('can be created as an administrator, and the next one starts as an agent again', fakeAsync(() => {
      open();
      const role = ngSelect(el, 'user-role');
      expect(offers(role)).toEqual(['Administrador', 'Agente']);
      chooseOption(role, 'Administrador');
      render();
      fill('user-name', 'Marta');
      fill('user-username', 'marta');
      fill('user-password', 'secreto-de-luis');
      submit().click();
      render();

      const save = http.expectOne({ method: 'POST', url: '/api/users' });
      expect(save.request.body).toEqual({ name: 'Marta', username: 'marta', password: 'secreto-de-luis', roleId: 41 });
      save.flush(listedUser({ id: 9, username: 'marta', name: 'Marta', role: 'ADMIN' }));
      catalogsRead([ana, bot, zoe]);

      expect(selectedTexts(ngSelect(el, 'user-role'))).toEqual(['Agente']);
      tick(3000);
    }));

    // The server gives the role of an agent to who is created without one.
    it('is created before the roles are read too, as an agent', fakeAsync(() => {
      open(null);
      fill('user-name', 'Luis');
      fill('user-username', 'luis');
      fill('user-password', 'secreto-de-luis');
      submit().click();
      render();
      const { body } = http.expectOne({ method: 'POST', url: '/api/users' }).request;
      expect(JSON.parse(JSON.stringify(body))).toEqual({ name: 'Luis', username: 'luis', password: 'secreto-de-luis' });
      rolesRead(SPACE_ROLES);
    }));

    it('refused by the server, keeps what was typed and says why', fakeAsync(() => {
      open();
      fill('user-name', 'Ana');
      fill('user-username', 'ana');
      fill('user-password', 'secreto-de-luis');
      submit().click();
      render();

      http.expectOne({ method: 'POST', url: '/api/users' }).flush({ message: 'Ya existe un usuario con ese nombre de usuario' }, { status: 409, statusText: 'Conflict' });
      tick();
      render();

      expect(el.querySelector<HTMLInputElement>('#user-username')!.value).toBe('ana');
      expect(toasts()).toEqual(['Ya existe un usuario con ese nombre de usuario']);
      tick(6000);
    }));
  });

  /*
   * The table on the screen of a computer, names and usernames of 24 characters. Its width is the
   * one the tab has on a 1024 px screen: the menu of the shell (14rem) and the margins of the page
   * (1.25rem each side) aside. It used to be wider than that even on a 1440 px screen, and cut
   * "Acciones" at the edge of its card; the field of a name showed only part of it.
   */
  describe('the table, with long names', () => {
    const long: User[] = [
      { ...ana, username: 'administracion.general.1', name: 'Administración General 1' },
      { ...bot, username: 'maria.fernanda.ortiz.paz', name: 'María Fernanda Ortiz Paz' },
      { ...zoe, username: 'sebastian.cardenas.munoz', name: 'Sebastián Cárdenas Muñoz', active: true },
    ];

    /** The tab in a box `width` px wide, with the long users. */
    function openAt(width: number): HTMLElement {
      TestBed.inject(Catalogs).users.set(long);
      TestBed.inject(Auth).user.set(sessionUser({ username: long[0].username, name: long[0].name, role: 'ADMIN' }));
      open();
      el.style.display = 'block';
      el.style.width = `${width}px`;
      return el.querySelector<HTMLElement>('table')!.parentElement!;
    }

    const lines = (element: Element): number => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
    };

    // Also with the 17 px of the scroll bar of a page longer than the screen, on Windows.
    for (const scrollBar of [0, 17]) {
      it(`fits the screen of a 1024 px computer without scrolling sideways, every name and username whole (scroll bar: ${scrollBar} px)`, fakeAsync(() => {
        const card = openAt(1024 - 224 - 40 - scrollBar);

        expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
        for (const row of rows()) {
          const name = row.querySelector<HTMLInputElement>('td input')!;
          expect(name.scrollWidth).withContext(name.value).toBeLessThanOrEqual(name.clientWidth);
          const username = row.querySelector('td div')!;
          expect(lines(username)).withContext(username.textContent!).toBe(1);
        }
        // Its buttons may take two lines; they are all there, on the card.
        const right = card.getBoundingClientRect().right;
        for (const button of el.querySelectorAll('tbody button')) expect(button.getBoundingClientRect().right).toBeLessThanOrEqual(right);
      }));
    }

    it('scrolls sideways inside its card on a phone, and not the page', fakeAsync(() => {
      const card = openAt(375 - 24);

      expect(card.scrollWidth).toBeGreaterThan(card.clientWidth);
      expect(el.scrollWidth).toBeLessThanOrEqual(el.clientWidth);
    }));
  });

  it('renames a user when the field of the name is left with another one', fakeAsync(() => {
    open();
    const name = rows()[1].querySelector<HTMLInputElement>('td input')!;
    name.value = ' Asistente de IA ';
    name.dispatchEvent(new Event('change'));
    render();

    const save = http.expectOne({ method: 'PATCH', url: '/api/users/2' });
    expect(save.request.body).toEqual({ name: 'Asistente de IA' });
    save.flush({ ...bot, name: 'Asistente de IA' });
    catalogsRead([ana, { ...bot, name: 'Asistente de IA' }, zoe]);

    expect(toasts()).toEqual(['Nombre actualizado']);
    tick(3000);
  }));
});
