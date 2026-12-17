import type { HttpTestingController } from '@angular/common/http/testing';
import { TestBed, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import type { UserRole } from '../../core/api';
import { adminSpace, adminUser } from '../../testing/admin';
import { httpTestBed } from '../../testing/http';
import { isDisabled, screenOf, toasts } from '../../testing/screen';
import { TEAM_ROLE } from '../../testing/space';
import { CONFLICT } from '../../testing/spaces';
import { textOf } from '../../testing/text';
import { SPACE_ROLES } from '../../testing/users';
import { NewUserDialog, isUsername } from './new-user-dialog';

describe('isUsername', () => {
  it('is what the API takes', () => {
    for (const name of ['ana', 'ana.torres', 'Ana_2', 'a-b', 'a'.repeat(40)]) expect(isUsername(name)).withContext(name).toBeTrue();
    for (const name of ['', 'an', 'ana torres', 'añó', 'a'.repeat(41), 'ana@norte']) expect(isUsername(name)).withContext(name).toBeFalse();
  });
});

describe('NewUserDialog', () => {
  let http: HttpTestingController;
  let fixture: ComponentFixture<NewUserDialog>;
  let el: HTMLElement;
  let created: jasmine.Spy;

  beforeEach(() => (http = httpTestBed()));
  afterEach(() => http.verify());

  function render(): void {
    fixture.detectChanges();
    flushMicrotasks();
    tick();
    fixture.detectChanges();
  }

  function open(): void {
    fixture = TestBed.createComponent(NewUserDialog);
    created = jasmine.createSpy('created');
    fixture.componentInstance.created.subscribe(created);
    el = fixture.nativeElement as HTMLElement;
    render();
    http.expectOne('/api/admin/spaces').flush([adminSpace('norte'), adminSpace('sur'), adminSpace('sur', { id: 13, name: 'Equipo viejo', deleting: true }), adminSpace('sur', { id: 14, name: 'Equipo a medias', status: 'IMPORTING' })]);
    render();
  }

  const { find, button, click, type, offers, pick, chosen } = screenOf(() => el, render);
  const problemOf = (id: string): string | null => {
    const field = find(`#new-${id}`);
    return field.getAttribute('aria-invalid') === 'true' ? textOf(el.querySelector(`#${field.getAttribute('aria-describedby')}`)) : null;
  };
  const sent = () => http.expectOne({ method: 'POST', url: '/api/admin/users' });
  function rolesRead(spaceId: number, roles: UserRole[] = SPACE_ROLES): void {
    http.expectOne(`/api/admin/spaces/${spaceId}/roles`).flush(roles);
    tick();
    render();
  }
  function fill(): void {
    type(find('#new-name'), ' Luis Mora ');
    type(find('#new-username'), ' luis ');
    type(find('#new-password'), 'clave-temporal');
  }

  it('starts on the name, and says that the password is for the first time only', fakeAsync(() => {
    open();
    expect(document.activeElement).toBe(find('#new-name'));
    expect(textOf(find('#new-password-hint'))).toBe('Dásela tú: tendrá que cambiarla la primera vez que ingrese.');
    expect(find<HTMLInputElement>('#new-password').autocomplete).toBe('new-password');
  }));

  it('makes the user in a space, with one of the roles it has', fakeAsync(() => {
    open();
    fill();
    // Nobody is put in a space that is going.
    expect(offers('new-space')).toEqual(['Equipo Norte', 'Equipo Sur']);
    pick('new-space', 'Equipo Norte');
    rolesRead(11);
    expect(offers('new-role')).toEqual(['Administrador', 'Agente']);
    pick('new-space', 'Equipo Sur');
    rolesRead(12, [...SPACE_ROLES, TEAM_ROLE]);
    expect(chosen('new-role')).toEqual(['Agente']);
    pick('new-role', 'Supervisor');

    const create = button('Crear usuario');
    click(create);
    expect(isDisabled(create)).toBeTrue();
    const request = sent();
    expect(request.request.body).toEqual({ name: 'Luis Mora', username: 'luis', password: 'clave-temporal', superadmin: false, membership: { spaceId: 12, roleId: 43 } });
    request.flush(adminUser());
    render();

    expect(created).toHaveBeenCalledTimes(1);
    expect(toasts()).toEqual(['Usuario creado']);
    tick(60_000);
  }));

  it('makes an agent when it is sent before the roles of the space are read, and says why not when they cannot be', fakeAsync(() => {
    open();
    fill();
    pick('new-space', 'Equipo Sur');
    http.expectOne('/api/admin/spaces/12/roles').flush({ message: 'No se puede' }, CONFLICT);
    tick();
    render();
    expect(toasts()).toEqual(['No se puede']);

    click(button('Crear usuario'));
    http.expectOne('/api/admin/spaces/12/roles').flush([]);
    tick();
    render();
    expect(textOf(find('.alert-error'))).toBe('No se encontró el rol Agente en ese espacio. Recarga la página.');

    pick('new-space', 'Equipo Norte');
    click(button('Crear usuario'));
    rolesRead(11);
    expect(sent().request.body).toEqual({ name: 'Luis Mora', username: 'luis', password: 'clave-temporal', superadmin: false, membership: { spaceId: 11, roleId: 42 } });
    tick(60_000);
  }));

  it('makes one in no space, after saying that they cannot log in so, unless they are a superadmin', fakeAsync(() => {
    open();
    const warned = (): boolean => el.textContent.includes('Sin un espacio no podrá ingresar.');
    expect(warned()).toBeTrue();
    const superadmin = find<HTMLInputElement>('input[role=switch]');
    click(superadmin);
    expect(superadmin.checked).toBeTrue();
    expect(warned()).toBeFalse();

    fill();
    click(button('Crear usuario'));
    const request = sent();
    expect(request.request.body).toEqual({ name: 'Luis Mora', username: 'luis', password: 'clave-temporal', superadmin: true });
    request.flush(adminUser());
    render();
    tick(60_000);
  }));

  it('says which field is wrong, goes to the first one, and sends nothing', fakeAsync(() => {
    open();
    type(find('#new-name'), 'Luis Mora');
    type(find('#new-username'), 'luis mora');
    type(find('#new-password'), 'corta');
    expect(problemOf('username')).toBeNull();
    click(button('Crear usuario'));

    expect(['name', 'username', 'password'].map(problemOf)).toEqual([null, 'De 3 a 40 caracteres: letras sin tildes, números, punto y guion.', 'La contraseña necesita al menos 10 caracteres.']);
    expect(document.activeElement).toBe(find('#new-username'));
    type(find('#new-username'), 'luis.mora');
    expect(problemOf('username')).toBeNull();
    tick(60_000);
  }));

  it('says what the API did not take, and keeps what was written', fakeAsync(() => {
    open();
    fill();
    click(button('Crear usuario'));
    sent().flush({ message: 'Ya existe un usuario con ese nombre de usuario' }, CONFLICT);
    render();
    expect(textOf(find('.alert-error'))).toBe('Ya existe un usuario con ese nombre de usuario');
    expect(created).not.toHaveBeenCalled();
    expect(find<HTMLInputElement>('#new-name').value).toBe(' Luis Mora ');
    expect(isDisabled(button('Crear usuario'))).toBeFalse();
    tick(60_000);
  }));
});
