import type { HttpTestingController } from '@angular/common/http/testing';
import { TestBed, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { adminUser } from '../../testing/admin';
import { httpTestBed } from '../../testing/http';
import { isDisabled, screenOf, toasts } from '../../testing/screen';
import { textOf } from '../../testing/text';
import { ResetPasswordDialog } from './reset-password-dialog';

describe('ResetPasswordDialog', () => {
  let http: HttpTestingController;
  let fixture: ComponentFixture<ResetPasswordDialog>;
  let el: HTMLElement;
  let done: jasmine.Spy;

  beforeEach(() => (http = httpTestBed()));
  afterEach(() => http.verify());

  function render(): void {
    fixture.detectChanges();
    flushMicrotasks();
    tick();
    fixture.detectChanges();
  }

  function open(): void {
    fixture = TestBed.createComponent(ResetPasswordDialog);
    fixture.componentRef.setInput('user', adminUser());
    done = jasmine.createSpy('done');
    fixture.componentInstance.done.subscribe(done);
    el = fixture.nativeElement as HTMLElement;
    render();
  }

  const { find, button, click, type } = screenOf(() => el, render);
  const box = (): HTMLInputElement => find('#reset-password');
  const go = (): HTMLButtonElement => find('button[type=submit]');

  it('says whose it is, and that they will have to change it', fakeAsync(() => {
    open();
    expect(textOf(find('h2'))).toBe('Restablecer la contraseña de Luis Mora');
    expect(document.activeElement).toBe(box());
    const what = textOf(document.getElementById(box().getAttribute('aria-describedby')!));
    expect(what).toContain('Se cierran las sesiones que tenga abiertas.');
    expect(what).toContain('al ingresar con ella tendrá que cambiarla por una suya');
  }));

  it('asks for one that is long enough', fakeAsync(() => {
    open();
    type(box(), 'corta');
    click(go());
    expect(textOf(find('#reset-error'))).toBe('La contraseña necesita al menos 10 caracteres.');
    expect(box().getAttribute('aria-invalid')).toBe('true');
    tick(60_000);
  }));

  it('sets it once', fakeAsync(() => {
    open();
    type(box(), 'clave-temporal');
    click(go());
    expect(isDisabled(go())).toBeTrue();
    click(go());
    const sent = http.expectOne({ method: 'POST', url: '/api/admin/users/7/password' });
    expect(sent.request.body).toEqual({ password: 'clave-temporal' });
    sent.flush(adminUser({ mustChangePassword: true }));
    render();
    expect(done).toHaveBeenCalledTimes(1);
    expect(toasts()).toEqual(['Contraseña de Luis Mora restablecida']);
    tick(60_000);
  }));

  it('says why not, and stays', fakeAsync(() => {
    open();
    type(box(), 'clave-temporal');
    click(go());
    http.expectOne('/api/admin/users/7/password').flush({ message: 'Demasiadas contraseñas en un minuto' }, { status: 429, statusText: 'Too Many Requests' });
    render();
    expect(textOf(find('.alert-error'))).toBe('Demasiadas contraseñas en un minuto');
    expect(done).not.toHaveBeenCalled();
    expect(isDisabled(button('Restablecer contraseña'))).toBeFalse();
    tick(60_000);
  }));
});
