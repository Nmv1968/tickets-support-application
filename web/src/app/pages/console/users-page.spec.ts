import type { HttpTestingController } from '@angular/common/http/testing';
import { TestBed, discardPeriodicTasks, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { AdminUser } from '../../core/admin-api';
import { Auth } from '../../core/auth';
import { Confirm } from '../../core/confirm';
import { STATUS_DELAY_MS } from '../../core/status';
import { adminSpace, adminUser, membership, usersPage } from '../../testing/admin';
import { httpTestBed } from '../../testing/http';
import { isDisabled, screenOf, toasts } from '../../testing/screen';
import { CONFLICT } from '../../testing/spaces';
import { textOf } from '../../testing/text';
import { SPACE_ROLES, withoutSpace } from '../../testing/users';
import { ConsoleUsersPage } from './users-page';

const DOWN = { status: 503, statusText: 'Service Unavailable' };

describe('ConsoleUsersPage', () => {
  let http: HttpTestingController;
  let ask: jasmine.Spy<Confirm['ask']>;
  let fixture: ComponentFixture<ConsoleUsersPage>;
  let el: HTMLElement;

  beforeEach(() => {
    http = httpTestBed(provideRouter([]));
    TestBed.inject(Auth).user.set(withoutSpace({ superadmin: true }));
    ask = spyOn(TestBed.inject(Confirm), 'ask').and.resolveTo(true);
  });

  afterEach(() => {
    http.verify();
    localStorage.removeItem('st.user');
  });

  function render(): void {
    fixture.detectChanges();
    flushMicrotasks();
    tick();
    fixture.detectChanges();
  }

  const { find, button, click, type, pressEscape } = screenOf(() => el, render);
  const listRead = () => http.expectOne((request) => request.method === 'GET' && request.url === '/api/admin/users');
  const listed = (...items: AdminUser[]): void => {
    listRead().flush(usersPage(items));
    render();
  };

  function start(): void {
    fixture = TestBed.createComponent(ConsoleUsersPage);
    el = fixture.nativeElement as HTMLElement;
    render();
  }
  function open(...items: AdminUser[]): void {
    start();
    listed(...items);
  }
  const rest = (): void => {
    tick(60_000);
    discardPeriodicTasks();
  };

  /** Ana, who is using the console. */
  const me = adminUser({ id: 1, username: 'ana', name: 'Ana', superadmin: true, memberships: [] });
  const luis = adminUser();

  const row = (username: string): HTMLElement => find(`li[data-user="${username}"]`);
  const badges = (username: string): string[] => Array.from(row(username).querySelectorAll('.badge'), textOf);
  const actions = (username: string): string[] => Array.from(row(username).querySelectorAll('button'), textOf);
  const superadmin = (username: string): HTMLInputElement | null => row(username).querySelector('input[role=switch]');
  /** The change of a user on its way. */
  const patched = (id: number) => http.expectOne({ method: 'PATCH', url: `/api/admin/users/${id}` });
  const question = () => ask.calls.mostRecent().args[0];

  it('lists every user, with the spaces they are in and what they are in each one', fakeAsync(() => {
    open(
      me,
      adminUser({
        memberships: [membership('norte', 'ADMIN'), membership('sur', 'AGENT', { active: false, space: { id: 12, slug: 'sur', name: 'Equipo Sur', status: 'SUSPENDED' } })],
      }),
      adminUser({ id: 8, username: 'nadie', name: 'Nadie', memberships: [] }),
    );

    expect(Array.from(el.querySelectorAll<HTMLInputElement>('li .cell-control'), (field) => field.value)).toEqual(['Ana', 'Luis Mora', 'Nadie']);
    expect(textOf(row('ana').querySelector('[data-spaces]'))).toBe('Entra a todos los espacios, sin ser miembro de ninguno');
    expect(textOf(row('luis').querySelector('[data-spaces]'))).toBe('Equipo Norte (Administrador), Equipo Sur (Agente, desactivado ahí, espacio suspendido)');
    expect(textOf(row('nadie').querySelector('[data-spaces]'))).toBe('En ningún espacio');
    expect([superadmin('ana')?.checked, superadmin('luis')?.checked]).toEqual([true, false]);
    tick(STATUS_DELAY_MS);
    render();
    expect(Array.from(el.querySelectorAll('[role=status]'), textOf)).toContain('3 usuarios');
  }));

  it('says who cannot log in, and why', fakeAsync(() => {
    open(
      adminUser({ username: 'a', active: false, canLogin: false }),
      adminUser({ id: 8, username: 'b', canLogin: false }),
      adminUser({ id: 9, username: 'c', mustChangePassword: true }),
      adminUser({ id: 10, username: 'd' }),
    );
    expect(['a', 'b', 'c', 'd'].map(badges)).toEqual([['Inactivo'], ['Sin contraseña'], ['Debe cambiar su contraseña'], []]);
  }));

  // The API refuses them: the password of this session is changed with the old one, and an assistant is of its space.
  it('offers nothing to the person about themselves, nor about an assistant, that the API refuses', fakeAsync(() => {
    open(me, adminUser({ id: 3, username: 'asistente', name: 'Asistente', assistant: true }));
    expect(actions('ana')).toEqual(['Espacios']);
    expect(textOf(row('ana'))).toContain('Tu contraseña, en Configuración > Mi cuenta');
    expect(actions('asistente')).toEqual([]);
    expect(superadmin('asistente')).toBeNull();
    expect(badges('asistente')).toEqual(['Asistente MCP']);
    expect(textOf(row('asistente'))).toContain('Se maneja en Asistentes');
  }));

  // Taken out, or with their space deleted: Asistentes has only the one each space works with.
  it('closes the account of an assistant that Asistentes does not have, and opens it again', fakeAsync(() => {
    const former = adminUser({ id: 3, username: 'asistente-norte', name: 'Asistente', assistant: true, memberships: [] });
    const off = membership('sur', 'AGENT', { active: false });
    open(former, adminUser({ id: 4, username: 'asistente-sur', name: 'Otro asistente', assistant: true, memberships: [off] }));
    expect(textOf(row('asistente-norte').querySelector('[data-spaces]'))).toBe('Ya no es el asistente de ningún espacio');
    expect(textOf(row('asistente-sur').querySelector('[data-spaces]'))).toBe('Equipo Sur (Agente, desactivado ahí)');
    for (const username of ['asistente-norte', 'asistente-sur']) {
      expect(actions(username)).toEqual(['Desactivar']);
      expect(textOf(row(username))).not.toContain('Se maneja en Asistentes');
    }

    click(button('Desactivar', row('asistente-norte')));
    expect(question().message).toContain('No podrá ingresar a ningún espacio hasta que lo actives de nuevo');
    const sent = patched(3);
    expect(sent.request.body).toEqual({ active: false });
    sent.flush(former);
    render();
    listed({ ...former, active: false });
    expect([badges('asistente-norte'), actions('asistente-norte')]).toEqual([['Asistente MCP', 'Inactivo'], ['Activar']]);
    rest();
  }));

  describe('the search', () => {
    it('asks the server once the person stops typing, from the first page', fakeAsync(() => {
      start();
      listRead().flush(usersPage([luis], { total: 120 }));
      render();
      click(find('button[aria-label="Página siguiente"]'));
      expect(listRead().request.params.get('page')).toBe('2');
      fixture.detectChanges();

      type(find('input[type=search]'), 'lu');
      type(find('input[type=search]'), ' luís ');
      tick(300);
      render();
      const asked = listRead();
      expect([asked.request.params.get('q'), asked.request.params.get('page'), asked.request.params.get('pageSize')]).toEqual(['luís', '1', '50']);
      asked.flush(usersPage([]));
      render();
      expect(textOf(find('ul[aria-label=Usuarios]'))).toBe('Ningún usuario coincide con «luís».');
      rest();
    }));

    it('asks for nothing once the page is left', fakeAsync(() => {
      open(luis);
      type(find('input[type=search]'), 'lu');
      fixture.destroy();
      tick(300);
    }));
  });

  it('goes through the pages, and back to the last one there is when there are fewer', fakeAsync(() => {
    start();
    listRead().flush(usersPage([luis], { total: 101 }));
    render();
    const [back, next] = [find('button[aria-label="Página anterior"]'), find('button[aria-label="Página siguiente"]')];
    expect(el.textContent).toContain('Página 1 de 3');
    expect(isDisabled(back)).toBeTrue();

    click(next);
    listRead().flush(usersPage([luis], { total: 101, page: 2 }));
    render();
    click(next);
    expect(listRead().request.params.get('page')).toBe('3');
    render();
  }));

  it('reads the last page when the one asked for is past the end', fakeAsync(() => {
    start();
    listRead().flush(usersPage([luis], { total: 60 }));
    render();
    click(find('button[aria-label="Página siguiente"]'));
    listRead().flush(usersPage([], { total: 50, page: 2 }));
    render();
    const again = listRead();
    expect(again.request.params.get('page')).toBe('1');
    again.flush(usersPage([luis], { total: 50 }));
    render();
    expect(row('luis')).toBeTruthy();
    expect(el.querySelector('button[aria-label="Página siguiente"]')).toBeNull();
  }));

  it('says when they cannot be read, and tries again', fakeAsync(() => {
    start();
    listRead().flush(null, DOWN);
    render();
    expect(textOf(find('.alert-error'))).toBe('No se pudieron cargar los usuarios: El servidor no está disponible. Intenta de nuevo en un momento.');
    click(button('Reintentar'));
    listed(luis);
    expect(el.querySelector('.alert-error')).toBeNull();
    rest();
  }));

  it('renames a user in their row, and the person in the menu too when it is them', fakeAsync(() => {
    open(me, luis);
    type(row('luis').querySelector('.cell-control')!, 'Luis Mora Paz', 'change');
    const sent = patched(7);
    expect(sent.request.body).toEqual({ name: 'Luis Mora Paz' });
    sent.flush(luis);
    render();
    listed(me, luis);
    expect(TestBed.inject(Auth).user()?.name).toBe('Ana');

    type(row('ana').querySelector('.cell-control')!, 'Ana Torres', 'change');
    patched(1).flush(me);
    render();
    listed(me, luis);
    expect(TestBed.inject(Auth).user()?.name).toBe('Ana Torres');
    rest();
  }));

  describe('the superadmin switch', () => {
    it('asks before it makes one, and changes once the API says so', fakeAsync(() => {
      open(me, luis);
      click(superadmin('luis')!);
      expect(question().title).toBe('¿Hacer superadmin a Luis Mora?');
      expect(question().message).toContain('Podrá entrar a todos los espacios con todos los permisos');
      expect(superadmin('luis')!.checked).toBeFalse();

      const sent = patched(7);
      expect(sent.request.body).toEqual({ superadmin: true });
      sent.flush(luis);
      render();
      listed(me, { ...luis, superadmin: true });
      expect(superadmin('luis')!.checked).toBeTrue();
      expect(toasts()).toEqual(['Luis Mora ahora es superadmin']);
      rest();
    }));

    it('asks before it takes it away, with what is left to them', fakeAsync(() => {
      open(me, { ...luis, superadmin: true });
      ask.and.resolveTo(false);
      click(superadmin('luis')!);
      expect(question().title).toBe('¿Quitar el superadmin a Luis Mora?');
      expect(question().message).toBe('Dejará de usar esta consola, y se cierran sus sesiones abiertas. Solo podrá entrar a su espacio.');
      expect(question().danger).toBeTrue();
      expect(superadmin('luis')!.checked).toBeTrue();

      click(superadmin('ana')!);
      expect(question().title).toBe('¿Dejar de ser superadmin?');
      expect(question().message).toBe('Dejarás de usar esta consola, y tu sesión se cierra ahora. No podrás ingresar: no eres miembro de ningún espacio.');
      http.expectNone({ method: 'PATCH' });
    }));

    // A membership they are deactivated in, or of a suspended space, lets a superadmin in and nobody else.
    it('counts as left to them only the spaces they may go in to', fakeAsync(() => {
      const [norte, deactivated] = [membership('norte'), membership('sur', 'AGENT', { active: false })];
      const suspended = membership('oeste', 'ADMIN', { space: { id: 13, slug: 'oeste', name: 'Equipo Oeste', status: 'SUSPENDED' } });
      ask.and.resolveTo(false);
      const said = (username: string, memberships: AdminUser['memberships']): string => {
        fixture?.destroy();
        open({ ...me, memberships }, { ...luis, superadmin: true, memberships });
        click(superadmin(username)!);
        return question().message!;
      };

      expect(said('luis', [norte, membership('sur')])).toContain('Solo podrá entrar a sus 2 espacios.');
      expect(said('luis', [norte, deactivated, suspended])).toContain('Solo podrá entrar a 1 de sus 3 espacios.');
      expect(said('ana', [norte, suspended])).toContain('Solo podrás entrar a 1 de tus 2 espacios.');
      expect(said('luis', [deactivated, suspended])).toContain('No podrá ingresar: lo desactivaron en sus 2 espacios, o están suspendidos.');
      expect(said('ana', [suspended])).toContain('No podrás ingresar: te desactivaron en tu espacio, o está suspendido.');
    }));

    it('stays as it was when the API says no: the last one there is', fakeAsync(() => {
      open(me);
      click(superadmin('ana')!);
      patched(1).flush({ message: 'Es el último superadmin' }, CONFLICT);
      render();
      listed(me);
      expect(superadmin('ana')!.checked).toBeTrue();
      expect(toasts()).toEqual(['Es el último superadmin']);
      rest();
    }));
  });

  it('asks before it deactivates a user, with the spaces they are out of, and not to activate them again', fakeAsync(() => {
    const inBoth = adminUser({ memberships: [membership('norte'), membership('sur')] });
    open(me, inBoth);
    click(button('Desactivar', row('luis')));
    expect(question().title).toBe('¿Desactivar a Luis Mora?');
    expect(question().message).toContain('No podrá ingresar a ninguno de sus 2 espacios hasta que lo actives de nuevo, y se cierran sus sesiones abiertas.');
    const off = patched(7);
    expect(off.request.body).toEqual({ active: false });
    off.flush(inBoth);
    render();
    listed(me, { ...inBoth, active: false });

    ask.calls.reset();
    click(button('Activar', row('luis')));
    expect(ask).not.toHaveBeenCalled();
    const on = patched(7);
    expect(on.request.body).toEqual({ active: true });
    on.flush(inBoth);
    render();
    listed(me, inBoth);
    expect(toasts()).toEqual(['Usuario desactivado', 'Usuario activado']);
    rest();
  }));

  it('asks before it deactivates a superadmin, who is out of every space and of the console', fakeAsync(() => {
    ask.and.resolveTo(false);
    open(me, { ...luis, superadmin: true });
    click(button('Desactivar', row('luis')));
    expect(question().message).toBe(
      'No podrá ingresar a ningún espacio ni a esta consola hasta que lo actives de nuevo, y se cierran sus sesiones abiertas. Lo que registró se conserva con su nombre.',
    );
    http.expectNone({ method: 'PATCH' });
  }));

  describe('its dialogs', () => {
    const dialog = (): HTMLElement | null => el.querySelector('[role=dialog]');
    const spacesRead = (): void => {
      http.expectOne('/api/admin/spaces').flush([adminSpace('norte'), adminSpace('sur')]);
      render();
    };

    it('reads the list again once a user is made', fakeAsync(() => {
      open(me);
      const create = button('Nuevo usuario');
      create.focus();
      click(create);
      spacesRead();
      type(find('#new-name'), 'Luis Mora');
      type(find('#new-username'), 'luis');
      type(find('#new-password'), 'clave-temporal');
      click(button('Crear usuario'));
      http.expectOne({ method: 'POST', url: '/api/admin/users' }).flush(luis);
      render();
      listed(me, luis);
      expect(dialog()).toBeNull();
      expect(document.activeElement).toBe(create);
      rest();
    }));

    it('has the spaces of a user as they change, and goes back to their row', fakeAsync(() => {
      open(me, luis);
      const spaces = button('Espacios', row('luis'));
      spaces.focus();
      click(spaces);
      spacesRead();
      http.expectOne('/api/admin/spaces/11/roles').flush(SPACE_ROLES);
      render();
      expect(textOf(dialog())).toContain('Espacios de Luis Mora');

      click(dialog()!.querySelector('button[aria-label="Quitar de Equipo Norte"]')!);
      http.expectOne({ method: 'DELETE', url: '/api/admin/spaces/11/members/7' }).flush(null);
      render();
      listed(me, { ...luis, memberships: [] });
      expect(textOf(dialog())).toContain('No está en ningún espacio: no puede ingresar.');
      // The button that had the focus left with its row: it stays in the dialog.
      expect(dialog()!.contains(document.activeElement)).toBeTrue();

      pressEscape();
      render();
      expect(dialog()).toBeNull();
      expect(document.activeElement).toBe(spaces);
      rest();
    }));

    it('gives a user another password', fakeAsync(() => {
      open(me, luis);
      click(button('Restablecer contraseña', row('luis')));
      type(find('#reset-password'), 'clave-temporal');
      click(button('Restablecer contraseña', dialog()!));
      http.expectOne({ method: 'POST', url: '/api/admin/users/7/password' }).flush(luis);
      render();
      listed(me, { ...luis, mustChangePassword: true });
      expect(dialog()).toBeNull();
      expect(badges('luis')).toEqual(['Debe cambiar su contraseña']);
      rest();
    }));
  });
});
