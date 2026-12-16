import type { HttpTestingController } from '@angular/common/http/testing';
import { TestBed, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import type { AssistantCredentials } from '../../core/admin-api';
import { assistantEntry } from '../../testing/admin';
import { httpTestBed } from '../../testing/http';
import { isDisabled, screenOf } from '../../testing/screen';
import { CONFLICT } from '../../testing/spaces';
import { textOf } from '../../testing/text';
import { NewAssistantDialog } from './new-assistant-dialog';

describe('NewAssistantDialog', () => {
  let http: HttpTestingController;
  let fixture: ComponentFixture<NewAssistantDialog>;
  let el: HTMLElement;
  let created: jasmine.Spy<(credentials: AssistantCredentials) => void>;

  beforeEach(() => (http = httpTestBed()));
  afterEach(() => http.verify());

  function render(): void {
    fixture.detectChanges();
    flushMicrotasks();
    tick();
    fixture.detectChanges();
  }

  function open(): void {
    fixture = TestBed.createComponent(NewAssistantDialog);
    fixture.componentRef.setInput('entry', assistantEntry('sur'));
    created = jasmine.createSpy('created');
    fixture.componentInstance.created.subscribe(created);
    el = fixture.nativeElement as HTMLElement;
    render();
  }

  const { find, button, click, type } = screenOf(() => el, render);
  const username = (): HTMLInputElement => find('#assistant-username');
  const sent = () => http.expectOne({ method: 'POST', url: '/api/admin/spaces/12/assistant' });

  it('proposes a username nobody has, and takes another one', fakeAsync(() => {
    open();
    expect(textOf(find('h2'))).toBe('Crear el asistente de Equipo Sur');
    expect(document.activeElement).toBe(username());
    expect(username().value).toBe('asistente-sur');

    type(username(), ' robot-sur ');
    const create = button('Crear asistente');
    click(create);
    expect(isDisabled(create)).toBeTrue();
    click(create);
    const request = sent();
    expect(request.request.body).toEqual({ username: 'robot-sur' });
    const credentials = { username: 'robot-sur', password: 'una-clave-que-hizo-el-api', space: 'sur' };
    request.flush({ assistant: assistantEntry('sur'), credentials });
    render();
    expect(created).toHaveBeenCalledOnceWith(credentials);
  }));

  it('says what a username may be, and sends nothing until it is one', fakeAsync(() => {
    open();
    type(username(), 'asistente sur');
    click(button('Crear asistente'));
    expect(textOf(find('#assistant-error'))).toBe('De 3 a 40 caracteres: letras sin tildes, números, punto y guion.');
    expect(username().getAttribute('aria-invalid')).toBe('true');
    tick(60_000);
  }));

  it('says why not, and stays', fakeAsync(() => {
    open();
    click(button('Crear asistente'));
    sent().flush({ message: 'Ya existe un usuario con ese nombre de usuario' }, CONFLICT);
    render();
    expect(textOf(find('.alert-error'))).toBe('Ya existe un usuario con ese nombre de usuario');
    expect(created).not.toHaveBeenCalled();
    expect(isDisabled(button('Crear asistente'))).toBeFalse();
    tick(60_000);
  }));
});
