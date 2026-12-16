import type { HttpTestingController } from '@angular/common/http/testing';
import { TestBed, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import type { AdminUser } from '../../core/admin-api';
import { Confirm } from '../../core/confirm';
import { adminSpace, adminUser, membership } from '../../testing/admin';
import { httpTestBed } from '../../testing/http';
import { screenOf, toasts } from '../../testing/screen';
import { CONFLICT } from '../../testing/spaces';
import { textOf } from '../../testing/text';
import { SPACE_ROLES } from '../../testing/users';
import { MembershipsDialog } from './memberships-dialog';

describe('MembershipsDialog', () => {
  let http: HttpTestingController;
  let ask: jasmine.Spy<Confirm['ask']>;
  let fixture: ComponentFixture<MembershipsDialog>;
  let el: HTMLElement;
  let changed: jasmine.Spy;

  beforeEach(() => {
    http = httpTestBed();
    ask = spyOn(TestBed.inject(Confirm), 'ask').and.resolveTo(true);
  });
  afterEach(() => http.verify());

  function render(): void {
    fixture.detectChanges();
    flushMicrotasks();
    tick();
    fixture.detectChanges();
  }

  /** The user as the list has them after a change. */
  function now(user: AdminUser): void {
    fixture.componentRef.setInput('user', user);
    render();
  }

  function open(user: AdminUser): void {
    fixture = TestBed.createComponent(MembershipsDialog);
    changed = jasmine.createSpy('changed');
    fixture.componentInstance.changed.subscribe(changed);
    el = fixture.nativeElement as HTMLElement;
    now(user);
    http.expectOne('/api/admin/spaces').flush([adminSpace('norte'), adminSpace('sur')]);
    render();
  }

  const { button, click, offers, pick, chosen } = screenOf(() => el, render);
  const rows = (): HTMLElement[] => Array.from(el.querySelectorAll<HTMLElement>('ul[aria-label="Sus espacios"] > li'));
  /** The ids of the roles of the space `spaceId`. */
  function rolesRead(spaceId: number): void {
    http.expectOne(`/api/admin/spaces/${spaceId}/roles`).flush(SPACE_ROLES);
    tick();
  }
  const put = (url: string) => http.expectOne({ method: 'PUT', url });

  it('lists the spaces of the user with their role, and what keeps them out of one', fakeAsync(() => {
    open(
      adminUser({
        memberships: [membership('norte', 'ADMIN'), membership('sur', 'AGENT', { active: false, space: { id: 12, slug: 'sur', name: 'Equipo Sur', status: 'SUSPENDED' } })],
      }),
    );
    expect(rows().length).toBe(2);
    expect([chosen('Rol en Equipo Norte'), chosen('Rol en Equipo Sur')]).toEqual([['Administrador'], ['Agente']]);
    expect(textOf(rows()[0])).not.toContain('desactivó');
    expect(textOf(rows()[1])).toContain('Un administrador de este espacio lo desactivó ahí: se activa desde ese espacio.');
    expect(textOf(rows()[1])).toContain('El espacio está suspendido.');
  }));

  it('says what it is to be in none', fakeAsync(() => {
    open(adminUser({ memberships: [] }));
    expect(el.textContent).toContain('No está en ningún espacio: no puede ingresar.');
    now(adminUser({ memberships: [], superadmin: true }));
    expect(el.textContent).toContain('Es superadmin: entra a todos los espacios');
    expect(el.textContent).toContain('No es miembro de ninguno.');
  }));

  it('stores a role as it is chosen, with the id it has in that space', fakeAsync(() => {
    open(adminUser());
    pick('Rol en Equipo Norte', 'Administrador');
    rolesRead(11);
    const sent = put('/api/admin/spaces/11/members/7');
    expect(sent.request.body).toEqual({ roleId: 41 });
    expect(chosen('Rol en Equipo Norte')).toEqual(['Administrador']);
    sent.flush({});
    render();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(toasts()).toEqual(['Rol en Equipo Norte: Administrador']);
    // Until the list has it, the new one stays.
    expect(chosen('Rol en Equipo Norte')).toEqual(['Administrador']);
    now(adminUser({ memberships: [membership('norte', 'ADMIN')] }));
    expect(chosen('Rol en Equipo Norte')).toEqual(['Administrador']);
    tick(60_000);
  }));

  it('goes back to the role there is when the API says no', fakeAsync(() => {
    open(adminUser());
    pick('Rol en Equipo Norte', 'Administrador');
    rolesRead(11);
    put('/api/admin/spaces/11/members/7').flush({ message: 'No se puede' }, CONFLICT);
    render();
    expect(chosen('Rol en Equipo Norte')).toEqual(['Agente']);
    expect(toasts()).toEqual(['No se puede']);
    tick(60_000);
  }));

  // From phase 4 on a space has roles of its own: theirs is shown, and the two every space has are offered.
  it('shows a role of the space alone', fakeAsync(() => {
    open(adminUser({ memberships: [membership('norte', 'AGENT', { role: { id: 50, name: 'Supervisor', systemKey: null } })] }));
    expect(chosen('Rol en Equipo Norte')).toEqual(['Supervisor']);
    expect(offers('Rol en Equipo Norte')).toEqual(['Agente', 'Administrador', 'Supervisor']);
  }));

  it('adds them to a space they are not in', fakeAsync(() => {
    open(adminUser());
    expect(offers('member-space')).toEqual(['Equipo Sur']);
    click(button('Agregar'));
    expect(el.textContent).toContain('Elige el espacio.');
    expect(document.activeElement?.id).toBe('member-space');

    pick('member-space', 'Equipo Sur');
    expect(el.textContent).not.toContain('Elige el espacio.');
    click(button('Agregar'));
    rolesRead(12);
    const sent = put('/api/admin/spaces/12/members/7');
    expect(sent.request.body).toEqual({ roleId: 42 });
    sent.flush({});
    render();
    expect(toasts()).toEqual(['Luis Mora está ahora en Equipo Sur']);

    now(adminUser({ memberships: [membership('norte'), membership('sur')] }));
    expect(chosen('member-space')).toEqual([]);
    expect(offers('member-space')).toEqual(['Ya está en todos los espacios']);
    tick(60_000);
  }));

  it('asks before it takes them out of one, with what that leaves them', fakeAsync(() => {
    const remove = (name: string): void => click(el.querySelector<HTMLElement>(`button[aria-label="Quitar de ${name}"]`)!);
    const message = (): string | undefined => ask.calls.mostRecent().args[0].message;
    open(adminUser({ memberships: [membership('norte'), membership('sur')] }));
    ask.and.resolveTo(false);
    remove('Equipo Sur');
    expect(ask.calls.mostRecent().args[0].title).toBe('¿Quitar a Luis Mora del espacio «Equipo Sur»?');
    expect(message()).toBe('Deja de ver sus casos. Sigue en los demás. Lo que registró ahí se conserva con su nombre.');

    // Where they are deactivated, or that is suspended, they cannot go in: what is left does not let them log in.
    const deactivated = membership('sur', 'AGENT', { active: false });
    const suspended = membership('oeste', 'AGENT', { space: { id: 13, slug: 'oeste', name: 'Equipo Oeste', status: 'SUSPENDED' } });
    now(adminUser({ memberships: [membership('norte'), deactivated] }));
    remove('Equipo Norte');
    expect(message()).toBe('Deja de ver sus casos. No podrá ingresar: en el otro lo desactivaron, o está suspendido. Lo que registró ahí se conserva con su nombre.');
    now(adminUser({ memberships: [membership('norte'), deactivated, suspended] }));
    remove('Equipo Norte');
    expect(message()).toBe('Deja de ver sus casos. No podrá ingresar: en los demás lo desactivaron, o están suspendidos. Lo que registró ahí se conserva con su nombre.');
    remove('Equipo Sur');
    expect(message()).toContain('Sigue en los demás.');

    now(adminUser({ superadmin: true }));
    remove('Equipo Norte');
    expect(message()).toBe('Deja de ser miembro, pero como superadmin puede seguir entrando. Lo que registró ahí se conserva con su nombre.');

    now(adminUser());
    ask.and.resolveTo(true);
    remove('Equipo Norte');
    expect(message()).toBe('Deja de ver sus casos. Es su único espacio: no podrá ingresar hasta que esté en otro. Lo que registró ahí se conserva con su nombre.');
    http.expectOne({ method: 'DELETE', url: '/api/admin/spaces/11/members/7' }).flush(null);
    render();
    expect(changed).toHaveBeenCalledTimes(1);
    tick(60_000);
  }));
});
