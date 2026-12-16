import type { HttpTestingController } from '@angular/common/http/testing';
import { TestBed, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { Auth, RELOAD_TAB } from '../core/auth';
import { httpTestBed } from '../testing/http';
import { heardOnFocus, isDisabled, said, screenOf } from '../testing/screen';
import { textOf } from '../testing/text';
import { memberOf } from '../testing/users';
import { ChangePasswordPage } from './change-password';

const BAD_REQUEST = { status: 400, statusText: 'Bad Request' };

describe('ChangePasswordPage', () => {
  let http: HttpTestingController;
  let navigate: jasmine.Spy;
  let fixture: ComponentFixture<ChangePasswordPage>;
  let el: HTMLElement;

  beforeEach(() => {
    http = httpTestBed(provideRouter([]), { provide: RELOAD_TAB, useValue: () => undefined });
    navigate = spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);
    TestBed.inject(Auth).user.set(memberOf('norte', { mustChangePassword: true }));
  });

  afterEach(() => {
    http.verify();
    for (const key of ['st.user', 'st.session']) localStorage.removeItem(key);
  });

  function render(): void {
    fixture.detectChanges();
    flushMicrotasks();
    fixture.detectChanges();
  }

  function open(returnUrl?: string): void {
    // The navigation that brought the person here.
    if (returnUrl) Object.assign(TestBed.inject(Router), { currentNavigation: () => ({ extras: { state: { returnUrl, userId: null } } }) });
    fixture = TestBed.createComponent(ChangePasswordPage);
    el = fixture.nativeElement as HTMLElement;
    render();
    tick();
    render();
  }

  const { find, button, click, type } = screenOf(() => el, render);
  const current = (): HTMLInputElement => find('#change-current');
  const next = (): HTMLInputElement => find('#change-next');
  const again = (): HTMLInputElement => find('#change-again');
  const problemOf = (field: HTMLInputElement): string | null =>
    field.getAttribute('aria-invalid') === 'true' ? textOf(el.querySelector(`#${field.getAttribute('aria-describedby')}`)) : null;
  function fill(given: string, chosen: string, repeated = chosen): void {
    type(current(), given);
    type(next(), chosen);
    type(again(), repeated);
  }

  it('says who they are and why they are here, and starts on the first field', fakeAsync(() => {
    open();
    expect(textOf(find('main h1'))).toBe('Cambia tu contraseña');
    expect(el.textContent).toContain('Entraste como Ana');
    expect(document.activeElement).toBe(current());
    // What a screen reader hears there, with the field.
    expect(textOf(el.querySelector(`#${current().getAttribute('aria-describedby')}`))).toContain('te la dio otra persona');
    expect([current(), next(), again()].map((field) => [field.type, field.autocomplete])).toEqual([
      ['password', 'current-password'],
      ['password', 'new-password'],
      ['password', 'new-password'],
    ]);
  }));

  it('changes it, once, and goes on to the screen they were going to', fakeAsync(() => {
    open('/o/norte/casos?caso=SOP-00012');
    expect(navigate).not.toHaveBeenCalled();
    fill('clave-dada-1', 'mi-propia-clave');
    const save = button('Cambiar contraseña');
    save.focus();
    click(save);
    expect(textOf(save)).toBe('Guardando…');
    expect(isDisabled(save)).toBeTrue();
    expect(document.activeElement).toBe(save);
    find<HTMLFormElement>('form').dispatchEvent(new Event('submit'));
    render();

    const sent = http.expectOne({ method: 'POST', url: '/api/auth/password' });
    expect(sent.request.body).toEqual({ current: 'clave-dada-1', next: 'mi-propia-clave' });
    sent.flush({});
    tick();
    render();
    expect(navigate).toHaveBeenCalledOnceWith('/o/norte/casos?caso=SOP-00012');
    expect(TestBed.inject(Auth).user()?.mustChangePassword).toBeFalse();
  }));

  it('goes on to the start without one, also when another tab changed it', fakeAsync(() => {
    open();
    TestBed.inject(Auth).user.set(memberOf('norte'));
    render();
    expect(navigate).toHaveBeenCalledOnceWith('/');
  }));

  it('says which field is wrong, goes to the first one, and sends nothing', fakeAsync(() => {
    open();
    const heard = heardOnFocus(next());
    click(button('Cambiar contraseña'));
    expect([current(), next(), again()].map(problemOf)).toEqual(['Escribe la contraseña con la que entraste.', 'La contraseña necesita al menos 10 caracteres.', null]);
    expect(document.activeElement).toBe(current());

    fill('clave-dada-1', 'corta', 'otra');
    click(button('Cambiar contraseña'));
    expect([current(), next(), again()].map(problemOf)).toEqual([null, 'La contraseña necesita al menos 10 caracteres.', 'No es igual a la contraseña nueva.']);
    expect(heard).toEqual(['La contraseña necesita al menos 10 caracteres.']);

    fill('clave-dada-1', 'mi-propia-clave', 'mi-propia-clabe');
    click(button('Cambiar contraseña'));
    expect(document.activeElement).toBe(again());
  }));

  it('says what the API did not take, and stays', fakeAsync(() => {
    open();
    fill('no-es-esta', 'mi-propia-clave');
    click(button('Cambiar contraseña'));
    http.expectOne('/api/auth/password').flush({ message: 'La contraseña actual no es correcta' }, BAD_REQUEST);
    tick();
    render();

    expect(textOf(find('.alert-error'))).toBe('La contraseña actual no es correcta');
    expect(said()).toContain('La contraseña actual no es correcta');
    expect(isDisabled(button('Cambiar contraseña'))).toBeFalse();
    expect(navigate).not.toHaveBeenCalled();
  }));

  it('lets them log out instead', fakeAsync(() => {
    open();
    click(button('Salir'));
    tick();
    http.expectOne({ method: 'POST', url: '/api/auth/logout' }).flush(null);
    tick();
    expect(TestBed.inject(Auth).user()).toBeNull();
  }));
});
