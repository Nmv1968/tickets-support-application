import type { HttpTestingController } from '@angular/common/http/testing';
import { TestBed, discardPeriodicTasks, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import type { AdminAssistant } from '../../core/admin-api';
import { Confirm } from '../../core/confirm';
import { assistantEntry } from '../../testing/admin';
import { httpTestBed } from '../../testing/http';
import { screenOf, toasts } from '../../testing/screen';
import { textOf } from '../../testing/text';
import { ConsoleAssistantsPage } from './assistants-page';

const DOWN = { status: 503, statusText: 'Service Unavailable' };

describe('ConsoleAssistantsPage', () => {
  let http: HttpTestingController;
  let ask: jasmine.Spy<Confirm['ask']>;
  let fixture: ComponentFixture<ConsoleAssistantsPage>;
  let el: HTMLElement;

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

  const { find, button, click } = screenOf(() => el, render);
  const listRead = () => http.expectOne({ method: 'GET', url: '/api/admin/assistants' });
  const listed = (...entries: AdminAssistant[]): void => {
    listRead().flush(entries);
    render();
  };
  function start(): void {
    fixture = TestBed.createComponent(ConsoleAssistantsPage);
    el = fixture.nativeElement as HTMLElement;
    render();
  }
  function open(...entries: AdminAssistant[]): void {
    start();
    listed(...entries);
  }
  const rest = (): void => {
    tick(60_000);
    discardPeriodicTasks();
  };

  const fromEnv = assistantEntry('norte', { fromEnv: true, assistant: { id: 3, username: 'asistente', name: 'Asistente' } });
  const none = assistantEntry('sur');
  const made = assistantEntry('sur', { assistant: { id: 9, username: 'asistente-sur', name: 'Asistente de Equipo Sur' } });
  const credentials = { username: 'asistente-sur', password: 'una-clave-que-hizo-el-api', space: 'sur' };
  const row = (slug: string): HTMLElement => find(`[data-space="${slug}"]`);
  const dialog = (): HTMLElement | null => el.querySelector('[role=dialog]');

  it('has a row for each space, with its assistant or without one', fakeAsync(() => {
    open(assistantEntry('norte'), made);
    expect(textOf(row('norte'))).toContain('Sin asistente');
    expect(Array.from(row('norte').querySelectorAll('button'), textOf)).toEqual(['Crear asistente']);
    expect(textOf(row('sur'))).toContain('Usuario asistente-sur');
    expect(Array.from(row('sur').querySelectorAll('button'), (found) => found.getAttribute('aria-label'))).toEqual(['Nueva contraseña del asistente de Equipo Sur', 'Quitar el asistente de Equipo Sur']);
  }));

  // It is the .env that has its password: what the console changed, the next start would undo.
  it('explains the one of the .env, and offers nothing about it', fakeAsync(() => {
    open(fromEnv, none);
    expect(textOf(row('norte'))).toContain('Usuario asistente');
    expect(textOf(row('norte'))).toContain('Es el del archivo .env de la instalación (MCP_USERNAME y MCP_PASSWORD)');
    expect(textOf(row('norte'))).toContain('cambia MCP_PASSWORD ahí y reinicia');
    expect(row('norte').querySelector('button')).toBeNull();

    fixture.destroy();
    open({ ...fromEnv, assistant: null });
    expect(textOf(row('norte'))).toContain('Todavía no está preparado, o se desactivó');
    expect(row('norte').querySelector('button')).toBeNull();
  }));

  it('says that there is no space yet, or that they cannot be read', fakeAsync(() => {
    open();
    expect(textOf(find('ul'))).toBe('Todavía no hay espacios: crea el primero en Espacios.');

    fixture.destroy();
    start();
    listRead().flush(null, DOWN);
    render();
    expect(textOf(find('.alert-error'))).toContain('No se pudieron cargar los asistentes:');
    click(button('Reintentar'));
    listed(none);
    expect(row('sur')).toBeTruthy();
    rest();
  }));

  it('makes one, shows what it logs in with, and forgets it once that is closed', fakeAsync(() => {
    open(fromEnv, none);
    const create = button('Crear asistente');
    create.focus();
    click(create);
    expect(find<HTMLInputElement>('#assistant-username').value).toBe('asistente-sur');
    click(find('[role=dialog] button[type=submit]'));
    http.expectOne({ method: 'POST', url: '/api/admin/spaces/12/assistant' }).flush({ assistant: made, credentials });
    render();
    listed(fromEnv, made);

    expect(el.querySelectorAll('[role=dialog]').length).toBe(1);
    expect(textOf(dialog())).toContain('Contraseña del asistente');
    expect(textOf(find('[data-password]'))).toBe(credentials.password);

    // Closed without keeping it: the question is answered with a yes here.
    click(button('Cerrar'));
    expect(dialog()).toBeNull();
    expect(el.textContent).not.toContain(credentials.password);
    // "Crear asistente" is gone: the space has one now.
    expect(document.activeElement).toBe(find('h1'));
    rest();
  }));

  it('asks before it gives one another password, and shows it', fakeAsync(() => {
    open(made);
    const renew = button('Nueva contraseña');
    renew.focus();
    ask.and.resolveTo(false);
    click(renew);
    expect(ask.calls.mostRecent().args[0].title).toBe('¿Cambiar la contraseña del asistente de Equipo Sur?');
    expect(ask.calls.mostRecent().args[0].message).toContain('La de ahora deja de servir al momento');

    ask.and.resolveTo(true);
    click(renew);
    http.expectOne({ method: 'POST', url: '/api/admin/spaces/12/assistant/password' }).flush({ assistant: made, credentials });
    render();
    listed(made);
    expect(textOf(find('[data-password]'))).toBe(credentials.password);
    expect(toasts()).toEqual(['Contraseña cambiada']);
    click(button('Cerrar'));
    expect(document.activeElement).toBe(renew);
    rest();
  }));

  it('asks before it takes one away, and the space may have another', fakeAsync(() => {
    open(made);
    const remove = find('button[aria-label="Quitar el asistente de Equipo Sur"]');
    remove.focus();
    click(remove);
    const [question] = ask.calls.mostRecent().args;
    expect(question.title).toBe('¿Quitar el asistente de Equipo Sur?');
    expect(question.message).toContain('su usuario, asistente-sur, se desactiva. Los casos que registró se conservan.');
    expect(question.danger).toBeTrue();
    http.expectOne({ method: 'DELETE', url: '/api/admin/spaces/12/assistant' }).flush(none);
    render();
    listed(none);
    expect(toasts()).toEqual(['Asistente quitado']);
    expect(button('Crear asistente')).toBeTruthy();
    expect(document.activeElement).toBe(find('h1'));
    rest();
  }));
});
