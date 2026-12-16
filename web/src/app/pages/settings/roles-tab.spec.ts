import type { HttpTestingController, TestRequest } from '@angular/common/http/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { TestBed, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { SAID_MS } from '../../core/announcer';
import { STATUS_DELAY_MS } from '../../core/status';
import type { Permission, SessionUser, SpaceRole, User } from '../../core/api';
import { Auth, ROLE_PERMISSIONS } from '../../core/auth';
import { Catalogs } from '../../core/catalogs';
import { Confirm } from '../../core/confirm';
import { answerCatalogs } from '../../testing/catalogs';
import { httpTestBed } from '../../testing/http';
import { chooseOption, closeSelect, ngSelect, optionTexts } from '../../testing/ng-select';
import { buttonIn, isDisabled, toasts } from '../../testing/screen';
import { TEAM_ROLE, sessionWith } from '../../testing/space';
import { textOf } from '../../testing/text';
import { SPACE_ROLES, listedUser, sessionUser } from '../../testing/users';
import { RolesTab } from './roles-tab';

/** A role of the team, with fewer permissions than an agent and one that an agent does not have. */
const SUPERVISOR: SpaceRole = { ...TEAM_ROLE, permissions: ['casos.ver', 'dashboard.ver', 'usuarios.gestionar'] };
const READER: SpaceRole = { id: 44, name: 'Consulta', systemKey: null, permissions: ['casos.ver'] };
const REFUSED = { status: 400, statusText: 'Bad Request' };

// What each person of the space may do is decided here, so the tests go over what is sent as much as over
// what is on screen: the API checks it again, and the reach of who sends it.
describe('RolesTab, the roles in Configuración', () => {
  let http: HttpTestingController;
  let fixture: ComponentFixture<RolesTab>;
  let el: HTMLElement;
  let users: User[];

  beforeEach(() => {
    http = httpTestBed();
    users = [
      listedUser({ name: 'Ana Torres', role: 'ADMIN' }),
      listedUser({ id: 2, username: 'luis', name: 'Luis' }),
      listedUser({ id: 3, username: 'zoe', name: 'Zoe', active: false }),
      { ...listedUser({ id: 4, username: 'eva', name: 'Eva' }), role: null, spaceRole: TEAM_ROLE },
    ];
  });

  afterEach(() => http.verify());

  function render(): void {
    fixture.detectChanges();
    flushMicrotasks();
    fixture.detectChanges();
  }

  function settle(): void {
    tick();
    render();
  }

  const rolesRead = (): TestRequest => http.expectOne({ method: 'GET', url: '/api/roles' });

  function open(roles: SpaceRole[] = [...SPACE_ROLES, SUPERVISOR, READER], user: SessionUser = sessionUser({ name: 'Ana Torres', role: 'ADMIN' })): void {
    TestBed.inject(Auth).user.set(user);
    TestBed.inject(Catalogs).users.set(users);
    fixture = TestBed.createComponent(RolesTab);
    document.body.append((el = fixture.nativeElement as HTMLElement));
    render();
    rolesRead().flush(roles);
    answerCatalogs(http, { users });
    settle();
  }

  /** What every write ends with: the catalogs and then the roles, read again. */
  function readAgain(roles: SpaceRole[]): void {
    tick();
    answerCatalogs(http, { users });
    tick();
    rolesRead().flush(roles);
    settle();
  }

  /** The rows of the list: the name of each role, what it lets do and how many users have it. */
  const rows = (): string[][] => Array.from(el.querySelectorAll('.divide-y > div'), (row) => Array.from(row.querySelectorAll('span.font-medium, p, span.whitespace-nowrap'), textOf));
  const named = (label: string): HTMLButtonElement => {
    const found = el.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    if (!found) throw new Error(`No "${label}" button on screen`);
    return found;
  };
  const button = (text: string): HTMLButtonElement => buttonIn(el, text);
  /** What is read with a control, besides its name. */
  const described = (control: HTMLElement): string => (control.getAttribute('aria-describedby') ?? '').split(' ').map((id) => textOf(document.getElementById(id))).join(' ');
  const form = (): HTMLFormElement | null => el.querySelector('form');
  const nameBox = (): HTMLInputElement => el.querySelector<HTMLInputElement>('#role-name')!;
  const box = (permission: Permission): HTMLInputElement => el.querySelector<HTMLInputElement>(`[data-permission="${permission}"]`)!;
  const boxes = (): HTMLInputElement[] => Array.from(el.querySelectorAll<HTMLInputElement>('[data-permission]'));
  const marked = (): string[] => boxes().flatMap((item) => (item.checked ? [item.dataset['permission']!] : []));
  /** Why "Ver los casos" is marked, as it is written under it. */
  const why = (): string => Array.from(el.querySelectorAll('#role-help-casos\\.ver app-status'), textOf).join('');

  function press(control: HTMLElement): void {
    control.click();
    render();
  }

  function name(value: string): void {
    nameBox().value = value;
    nameBox().dispatchEvent(new Event('input'));
    render();
  }

  function newRole(): void {
    press(button('Nuevo rol'));
    settle();
  }

  function answer(confirmed: boolean): void {
    TestBed.inject(Confirm).answer(confirmed);
    settle();
  }

  describe('the list', () => {
    it('says what each role lets do and how many users have it, the inactive ones too', fakeAsync(() => {
      open();
      expect(rows()).toEqual([
        ['Administrador', 'Todos los permisos, y además el logo y la auditoría.', '1 usuario'],
        [
          'Agente',
          'Ver los casos · Registrar y editar casos · Resolver y reabrir casos · Archivar y eliminar casos · Ver el dashboard · Importar casos · Exportar · Editar los catálogos.',
          '2 usuarios',
        ],
        ['Supervisor', 'Ver los casos · Ver el dashboard · Gestionar usuarios y roles.', '1 usuario'],
        ['Consulta', 'Ver los casos.', '0 usuarios'],
      ]);
      expect(Array.from(el.querySelectorAll('.divide-y .badge'), textOf)).toEqual(['Del sistema', 'Del sistema']);
    }));

    // The two of the system are the same in every space: the API changes neither.
    it('has nothing to press in the two roles of the system', fakeAsync(() => {
      open(SPACE_ROLES);
      expect(Array.from(el.querySelectorAll('.divide-y button'))).toEqual([]);
    }));

    it('says when it could not be read, and nothing of roles it does not have', fakeAsync(() => {
      TestBed.inject(Auth).user.set(sessionUser({ role: 'ADMIN' }));
      fixture = TestBed.createComponent(RolesTab);
      el = fixture.nativeElement as HTMLElement;
      render();
      rolesRead().flush({ message: 'Error interno' }, { status: 500, statusText: 'Server Error' });
      answerCatalogs(http);
      settle();
      expect(toasts()).toEqual(['Error interno']);
      expect(rows()).toEqual([]);
    }));

    it('makes no more roles than a space may have, and says so', fakeAsync(() => {
      open([...SPACE_ROLES, ...Array.from({ length: 48 }, (_, i) => ({ ...READER, id: 100 + i, name: `Rol ${i}` }))]);
      expect(isDisabled(button('Nuevo rol'))).toBeTrue();
      press(button('Nuevo rol'));
      expect(form()).toBeNull();
      expect(toasts()).toEqual(['Ya hay 50 roles, que es el máximo. Elimina uno que nadie tenga para crear otro.']);
    }));
  });

  describe('a new role', () => {
    it('is made with its name and the permissions marked, and its form gives the focus back', fakeAsync(() => {
      open();
      newRole();
      expect(document.activeElement).toBe(nameBox());
      expect(marked()).toEqual([]);
      name('  Mesa de ayuda ');
      press(box('casos.ver'));
      press(box('exportar'));
      press(button('Crear rol'));

      const post = http.expectOne({ method: 'POST', url: '/api/roles' });
      expect(post.request.body).toEqual({ name: 'Mesa de ayuda', permissions: ['casos.ver', 'exportar'] });
      const made: SpaceRole = { id: 50, name: 'Mesa de ayuda', systemKey: null, permissions: ['casos.ver', 'exportar'] };
      post.flush(made);
      readAgain([...SPACE_ROLES, made]);

      expect(toasts()).toEqual(['Rol creado']);
      expect(form()).toBeNull();
      expect(rows()[2]).toEqual(['Mesa de ayuda', 'Ver los casos · Exportar.', '0 usuarios']);
      expect(document.activeElement).toBe(button('Nuevo rol'));
      tick(3000);
    }));

    // With the words of each: nobody has to guess what a permission opens.
    it('offers every permission with what it lets do, tied to its box', fakeAsync(() => {
      open();
      newRole();
      expect(boxes().length).toBe(ROLE_PERMISSIONS.ADMIN.length);
      expect(Array.from(el.querySelectorAll('fieldset legend'), textOf)).toEqual(['Casos', 'Dashboard y archivos', 'Configuración']);
      for (const item of boxes()) {
        expect(item.labels?.length).withContext(item.dataset['permission']!).toBe(1);
        expect(described(item).length).withContext(item.dataset['permission']!).toBeGreaterThan(20);
      }
    }));

    it('starts with the permissions of another role when one is chosen, to change from there', fakeAsync(() => {
      open();
      newRole();
      const source = ngSelect(el, 'role-source');
      expect(optionTexts(source)).toEqual(['Administrador', 'Agente', 'Supervisor', 'Consulta']);
      chooseOption(source, 'Supervisor');
      render();
      expect(marked()).toEqual(['casos.ver', 'dashboard.ver', 'usuarios.gestionar']);
      press(box('usuarios.gestionar'));
      expect(marked()).toEqual(['casos.ver', 'dashboard.ver']);
      // Only the permissions: the name is of the new one.
      expect(nameBox().value).toBe('');
    }));

    it('marks "Ver los casos" with what needs it, says why, and lets it go with the last of them', fakeAsync(() => {
      open();
      newRole();
      expect(why()).toBe('');
      press(box('casos.cerrar'));
      tick(STATUS_DELAY_MS);
      render();
      expect(marked()).toEqual(['casos.ver', 'casos.cerrar']);
      expect(box('casos.ver').disabled).toBeTrue();
      // In a status: read out as it comes, since what the person pressed was the other box.
      expect(why()).toBe('Está marcado porque «Resolver y reabrir casos» lo necesita: solo se trabaja un caso que se puede ver.');

      press(box('importar'));
      press(box('casos.archivar'));
      expect(why()).toBe('Está marcado porque «Resolver y reabrir casos», «Archivar y eliminar casos» y «Importar casos» lo necesitan: solo se trabaja un caso que se puede ver.');

      for (const permission of ['casos.cerrar', 'importar', 'casos.archivar'] as const) press(box(permission));
      expect(marked()).toEqual([]);
      expect(box('casos.ver').disabled).toBeFalse();
      expect(why()).toBe('');
      tick(SAID_MS);
    }));

    // The person had marked it: it was not there only because of the other.
    it('keeps "Ver los casos" when the person marked it themselves', fakeAsync(() => {
      open();
      newRole();
      press(box('casos.ver'));
      press(box('casos.editar'));
      press(box('casos.editar'));
      expect(marked()).toEqual(['casos.ver']);
      tick(SAID_MS);
    }));

    it('is not sent without a name or without a permission: it says which, and goes there', fakeAsync(() => {
      open();
      newRole();
      press(button('Crear rol'));
      settle();
      expect(textOf(el.querySelector('#role-name-error'))).toBe('Escribe el nombre.');
      expect(textOf(el.querySelector('#role-permissions-error'))).toBe('Elige al menos un permiso.');
      expect(document.activeElement).toBe(nameBox());

      name('Mesa de ayuda');
      press(button('Crear rol'));
      settle();
      expect(el.querySelector('#role-name-error')).toBeNull();
      expect(document.activeElement).toBe(box('casos.ver'));
      expect(described(box('casos.ver'))).toContain('Elige al menos un permiso.');
      tick(SAID_MS);
    }));

    it('stays in its form when the server refuses it, with what was written', fakeAsync(() => {
      open();
      newRole();
      name('Agente');
      press(box('casos.ver'));
      press(button('Crear rol'));
      http.expectOne({ method: 'POST', url: '/api/roles' }).flush({ message: 'Ya hay un rol con ese nombre.' }, REFUSED);
      readAgain(SPACE_ROLES);
      expect(toasts()).toEqual(['Ya hay un rol con ese nombre.']);
      expect(nameBox().value).toBe('Agente');
      expect(marked()).toEqual(['casos.ver']);
    }));

    it('is left with "Cancelar", and nothing is sent', fakeAsync(() => {
      open();
      newRole();
      name('Mesa de ayuda');
      press(button('Cancelar'));
      settle();
      expect(form()).toBeNull();
      expect(document.activeElement).toBe(button('Nuevo rol'));
    }));
  });

  describe('a role of the team', () => {
    it('opens in its own row with what it has, and says how many it changes for', fakeAsync(() => {
      open();
      press(named('Editar Supervisor'));
      settle();
      expect(nameBox().value).toBe('Supervisor');
      expect(marked()).toEqual(['casos.ver', 'dashboard.ver', 'usuarios.gestionar']);
      expect(textOf(form())).toContain('Un usuario tiene este rol: lo que cambies vale para él al momento.');
      // Nothing to copy from: it already has its own.
      expect(el.querySelector('ng-select')).toBeNull();
    }));

    it('sends only what changed, and nothing when nothing did', fakeAsync(() => {
      open();
      press(named('Editar Consulta'));
      settle();
      press(button('Guardar cambios'));
      settle();
      expect(form()).toBeNull();
      expect(document.activeElement).toBe(named('Editar Consulta'));

      press(named('Editar Consulta'));
      settle();
      name('Lectura');
      press(button('Guardar cambios'));
      const renamed = http.expectOne({ method: 'PATCH', url: '/api/roles/44' });
      expect(renamed.request.body).toEqual({ name: 'Lectura' });
      renamed.flush({ ...READER, name: 'Lectura' });
      readAgain([...SPACE_ROLES, SUPERVISOR, { ...READER, name: 'Lectura' }]);
      expect(toasts()).toEqual(['Rol actualizado']);

      press(named('Editar Lectura'));
      settle();
      press(box('casos.cerrar'));
      press(button('Guardar cambios'));
      const changed = http.expectOne({ method: 'PATCH', url: '/api/roles/44' });
      expect(changed.request.body).toEqual({ permissions: ['casos.ver', 'casos.cerrar'] });
      changed.flush({ ...READER, name: 'Lectura', permissions: ['casos.ver', 'casos.cerrar'] });
      readAgain([...SPACE_ROLES, SUPERVISOR, { ...READER, name: 'Lectura', permissions: ['casos.ver', 'casos.cerrar'] }]);
      expect(rows()[3]).toEqual(['Lectura', 'Ver los casos · Resolver y reabrir casos.', '0 usuarios']);
      tick(SAID_MS + 3000);
    }));

    it('is deleted once nobody has it, after a question', fakeAsync(() => {
      open();
      press(named('Eliminar Consulta'));
      expect(TestBed.inject(Confirm).current()?.title).toBe('¿Eliminar el rol «Consulta»?');
      answer(true);
      http.expectOne({ method: 'DELETE', url: '/api/roles/44' }).flush(null);
      readAgain([...SPACE_ROLES, SUPERVISOR]);
      expect(toasts()).toEqual(['Rol eliminado']);
      expect(rows().length).toBe(3);
      expect(document.activeElement).toBe(button('Nuevo rol'));
      tick(3000);
    }));

    it('is not deleted while somebody has it: its trash says what to do first', fakeAsync(() => {
      open();
      const trash = named('Eliminar Supervisor');
      expect(isDisabled(trash)).toBeTrue();
      expect(described(trash)).toBe('1 usuario tiene el rol «Supervisor». Dale otro rol antes de eliminarlo.');
      press(trash);
      expect(TestBed.inject(Confirm).current()).toBeNull();
      expect(toasts()).toEqual(['1 usuario tiene el rol «Supervisor». Dale otro rol antes de eliminarlo.']);
    }));
  });

  // Who manages the users without being an administrator gives no permission they do not have: neither in a new
  // role nor in one that has it, which they cannot change either.
  describe('for who manages the users without being an administrator', () => {
    const manager = sessionWith(['casos.ver', 'usuarios.gestionar', 'dashboard.ver']);

    it('offers their own permissions and nothing else, and says so', fakeAsync(() => {
      open(undefined, manager);
      newRole();
      expect(boxes().map((item) => item.dataset['permission'])).toEqual(['casos.ver', 'dashboard.ver', 'usuarios.gestionar']);
      expect(textOf(form())).toContain('Aquí están solo los permisos que tú tienes: nadie puede dar uno que no tiene.');
      expect(optionTexts(ngSelect(el, 'role-source'))).toEqual(['Supervisor', 'Consulta']);
      closeSelect(ngSelect(el, 'role-source'));
      render();
    }));

    it('has nothing to press in a role that lets do more than theirs', fakeAsync(() => {
      const importer: SpaceRole = { id: 45, name: 'Carga inicial', systemKey: null, permissions: ['casos.ver', 'casos.editar', 'importar'] };
      open([...SPACE_ROLES, SUPERVISOR, importer], manager);
      expect(Array.from(el.querySelectorAll('.divide-y button'), (item) => item.getAttribute('aria-label'))).toEqual(['Editar Supervisor', 'Eliminar Supervisor']);
      expect(textOf(el)).toContain('Un rol con permisos que tú no tienes solo lo cambia un administrador.');
    }));

    // It is their way into this tab.
    it('asks before they take the users out of their own role', fakeAsync(() => {
      open(undefined, manager);
      press(named('Editar Supervisor'));
      settle();
      press(box('usuarios.gestionar'));
      press(button('Guardar cambios'));
      expect(TestBed.inject(Confirm).current()?.title).toBe('¿Quitar de tu propio rol «Gestionar usuarios y roles»?');
      answer(false);
      expect(form()).not.toBeNull();
      http.expectNone((request) => request.method === 'PATCH');

      press(button('Guardar cambios'));
      answer(true);
      const sent = http.expectOne({ method: 'PATCH', url: '/api/roles/43' });
      expect(sent.request.body).toEqual({ permissions: ['casos.ver', 'dashboard.ver'] });
      sent.flush({ ...SUPERVISOR, permissions: ['casos.ver', 'dashboard.ver'] });
      readAgain([...SPACE_ROLES, { ...SUPERVISOR, permissions: ['casos.ver', 'dashboard.ver'] }, READER]);
      tick(3000);
    }));
  });
});
