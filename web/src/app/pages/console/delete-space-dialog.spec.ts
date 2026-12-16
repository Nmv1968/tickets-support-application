import type { HttpTestingController } from '@angular/common/http/testing';
import { TestBed, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import type { AdminSpace } from '../../core/admin-api';
import { adminSpace } from '../../testing/admin';
import { httpTestBed } from '../../testing/http';
import { isDisabled, screenOf } from '../../testing/screen';
import { CONFLICT } from '../../testing/spaces';
import { textOf } from '../../testing/text';
import { DeleteSpaceDialog } from './delete-space-dialog';

describe('DeleteSpaceDialog', () => {
  let http: HttpTestingController;
  let fixture: ComponentFixture<DeleteSpaceDialog>;
  let el: HTMLElement;
  let closed: jasmine.Spy;
  let deleted: jasmine.Spy<(space: AdminSpace) => void>;

  beforeEach(() => (http = httpTestBed()));
  afterEach(() => http.verify());

  function render(): void {
    fixture.detectChanges();
    flushMicrotasks();
    tick();
    fixture.detectChanges();
  }

  function open(overrides: Partial<AdminSpace> = {}): void {
    fixture = TestBed.createComponent(DeleteSpaceDialog);
    fixture.componentRef.setInput('space', adminSpace('sur', overrides));
    closed = jasmine.createSpy('closed');
    deleted = jasmine.createSpy('deleted');
    fixture.componentInstance.closed.subscribe(closed);
    fixture.componentInstance.deleted.subscribe(deleted);
    el = fixture.nativeElement as HTMLElement;
    render();
  }

  const { find, button, click, type, pressEscape } = screenOf(() => el, render);
  const losses = (): string[] => Array.from(el.querySelectorAll('li'), textOf);
  const name = (): HTMLInputElement => find('#delete-space-name');

  it('says exactly what is lost, and how much of it', fakeAsync(() => {
    open({ cases: 42, members: 3 });
    expect(losses()).toEqual([
      '42 casos, con sus observaciones, su historial y sus archivos adjuntos',
      'Sus empresas, responsables, tipos de soporte y módulos',
      'Su configuración: SLA, recordatorios, IA y logo',
      'El acceso de sus 3 miembros',
    ]);
    expect(el.textContent).toContain('Los usuarios no se borran. Si solo quieres cerrarlo, suspéndelo: así no pierde nada.');

    fixture.componentRef.setInput('space', adminSpace('sur', { cases: 1, members: 1 }));
    render();
    expect(losses()[0]).toBe('1 caso, con sus observaciones, su historial y sus archivos adjuntos');
    expect(losses()[3]).toBe('El acceso de su único miembro');

    fixture.componentRef.setInput('space', adminSpace('sur', { cases: 0, members: 0 }));
    render();
    expect(losses().length).toBe(2);
    expect(el.textContent).not.toContain('Los usuarios no se borran');
  }));

  it('starts on the name to type, which says which space it is and what is lost', fakeAsync(() => {
    open();
    expect(document.activeElement).toBe(name());
    const described = textOf(document.getElementById(name().getAttribute('aria-describedby')!));
    expect(described).toContain('Identificador: sur');
    expect(described).toContain('Se borra para siempre');
  }));

  it('deletes nothing until the name is the one of the space', fakeAsync(() => {
    open();
    for (const typed of ['', 'Equipo', 'equipo sur']) {
      type(name(), typed);
      click(button('Eliminar espacio'));
      expect(textOf(find('#delete-space-error'))).withContext(typed).toBe('No es el nombre del espacio. Escribe «Equipo Sur».');
      expect(name().getAttribute('aria-invalid')).toBe('true');
    }
    tick(60_000);
  }));

  it('deletes it once, with the spaces around the name aside, as the API compares it', fakeAsync(() => {
    open();
    type(name(), '  Equipo  Sur ');
    const go = button('Eliminar espacio');
    click(go);
    expect(isDisabled(go)).toBeTrue();
    click(go);
    const sent = http.expectOne({ method: 'DELETE', url: '/api/admin/spaces/12' });
    expect(sent.request.body).toEqual({ name: 'Equipo Sur' });
    const going = adminSpace('sur', { deleting: true });
    sent.flush(going, { status: 202, statusText: 'Accepted' });
    render();
    expect(deleted).toHaveBeenCalledOnceWith(going);
  }));

  it('says why not, and stays', fakeAsync(() => {
    open();
    type(name(), 'Equipo Sur');
    click(button('Eliminar espacio'));
    http.expectOne('/api/admin/spaces/12').flush({ message: 'Es el espacio predeterminado' }, CONFLICT);
    render();
    expect(textOf(find('.alert-error'))).toBe('Es el espacio predeterminado');
    expect(deleted).not.toHaveBeenCalled();
    expect(isDisabled(button('Eliminar espacio'))).toBeFalse();
    tick(60_000);
  }));

  it('is left with "Cancelar" or Escape, and nothing is deleted', fakeAsync(() => {
    open();
    click(button('Cancelar'));
    pressEscape();
    expect(closed).toHaveBeenCalledTimes(2);
  }));
});
