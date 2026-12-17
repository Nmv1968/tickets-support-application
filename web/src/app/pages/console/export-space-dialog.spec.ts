import type { HttpTestingController } from '@angular/common/http/testing';
import { TestBed, discardPeriodicTasks, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import type { ExportJob } from '../../core/space-transfer';
import { adminSpace } from '../../testing/admin';
import { httpTestBed } from '../../testing/http';
import { isDisabled, screenOf } from '../../testing/screen';
import { CONFLICT } from '../../testing/spaces';
import { textOf } from '../../testing/text';
import { exportJob, readyExport } from '../../testing/transfers';
import { EXPORT_POLL_MS, ExportSpaceDialog } from './export-space-dialog';

describe('ExportSpaceDialog', () => {
  let http: HttpTestingController;
  let fixture: ComponentFixture<ExportSpaceDialog>;
  let el: HTMLElement;
  let closed: jasmine.Spy<() => void>;

  beforeEach(() => (http = httpTestBed()));
  afterEach(() => http.verify());

  function render(): void {
    fixture.detectChanges();
    flushMicrotasks();
    tick();
    fixture.detectChanges();
  }
  const { find, button, click, type } = screenOf(() => el, render);
  function read(...jobs: ExportJob[]): void {
    http.expectOne({ method: 'GET', url: '/api/admin/exports' }).flush(jobs);
    render();
  }
  function poll(...jobs: ExportJob[]): void {
    tick(EXPORT_POLL_MS);
    render();
    read(...jobs);
  }
  function open(...jobs: ExportJob[]): void {
    fixture = TestBed.createComponent(ExportSpaceDialog);
    el = fixture.nativeElement as HTMLElement;
    closed = jasmine.createSpy('closed');
    fixture.componentInstance.closed.subscribe(closed);
    fixture.componentRef.setInput('space', adminSpace('norte'));
    render();
    read(...jobs);
  }
  /** Until every timer is done, without the dialog: it would ask for the exports again. */
  const rest = (): void => {
    fixture.destroy();
    tick(60_000);
    discardPeriodicTasks();
  };
  const toggle = (name: string): HTMLInputElement => find(`input[name=${name}]`);
  const phrase = 'cuatro palabras al azar';
  const sent = () => http.expectOne({ method: 'POST', url: '/api/admin/exports' });

  it('encrypts the file unless it is told not to, and goes from the form to the download', fakeAsync(() => {
    open();
    expect(toggle('encrypted').checked).toBeTrue();
    type(find('#export-passphrase'), phrase);
    type(find('#export-repeat'), phrase);
    click(toggle('passwords'));
    const prepare = button('Preparar el archivo');
    prepare.focus();
    click(prepare);
    expect(isDisabled(prepare)).toBeTrue();
    click(prepare);
    const made = sent();
    expect(made.request.body).toEqual({ spaceId: 11, passphrase: phrase, passwords: true });
    made.flush(exportJob('norte', { passwords: true }));
    render();
    expect(textOf(find('[data-stage]'))).toBe('Preparando el archivo…');
    expect(document.activeElement).toBe(find('[data-stage]'));

    poll(exportJob('norte', { progress: { step: 'files', done: 3, total: 7 } }));
    expect(find('[role=progressbar]').getAttribute('aria-valuetext')).toBe('3 de 7');
    poll(readyExport('norte', { passwords: true }));
    expect(textOf(find('[data-stage]'))).toBe('El archivo está listo');
    expect(textOf(el)).toContain('soporte-norte-2026-12-16.zip.cifrado3.0 MB · 42 casos · 7 adjuntos · con las contraseñas');
    const link = find<HTMLAnchorElement>('a[download]');
    expect([textOf(link), link.getAttribute('href')]).toEqual(['Descargar', '/api/admin/exports/export-norte/file']);
    tick(EXPORT_POLL_MS);
    http.expectNone('/api/admin/exports');
    rest();
  }));

  it('says what is wrong with the passphrase, and sends nothing', fakeAsync(() => {
    open();
    type(find('#export-passphrase'), '  corta   ');
    click(button('Preparar el archivo'));
    expect(document.activeElement).toBe(find('#export-passphrase'));
    expect(textOf(find('#export-passphrase-error'))).toBe('La frase de paso necesita al menos 10 caracteres.');
    type(find('#export-passphrase'), phrase);
    click(button('Preparar el archivo'));
    expect(document.activeElement).toBe(find('#export-repeat'));
    expect(textOf(find('#export-repeat-error'))).toBe('No es igual a la frase de paso.');

    type(find('#export-repeat'), phrase);
    click(button('Preparar el archivo'));
    sent().flush({ message: 'Esa frase de paso es de las más usadas' }, { status: 400, statusText: 'Bad Request' });
    render();
    read();
    expect(textOf(find('.alert-error'))).toBe('Esa frase de paso es de las más usadas');
    expect(find<HTMLInputElement>('#export-passphrase').value).toBe(phrase);
    rest();
  }));

  // The API refuses them in a file anybody can open.
  it('offers the passwords only in an encrypted file, and says what one that is not means', fakeAsync(() => {
    open();
    click(toggle('passwords'));
    click(toggle('encrypted'));
    expect(el.querySelector('[name=passwords], [type=password]')).toBeNull();
    expect(textOf(find('#export-encrypted-hint'))).toContain('cualquiera que tenga el archivo');
    click(button('Preparar el archivo'));
    const made = sent();
    expect(made.request.body).toEqual({ spaceId: 11 });
    made.flush(exportJob('norte', { encrypted: false }));
    render();
    poll(readyExport('norte', { encrypted: false, file: { name: 'soporte-norte.zip', bytes: 900, cases: 1, attachments: 0, missingFiles: 2 } }));
    expect(textOf(el)).toContain('900 B · 1 caso · 0 adjuntos');
    expect(textOf(el)).toContain('2 adjuntos ya no tenían su archivo en el servidor, y van sin él.');
    expect(textOf(el)).toContain('No está cifrado: guárdalo como un respaldo');
    rest();
  }));

  it('waits for the export of another space, which is one at a time', fakeAsync(() => {
    open(exportJob('sur'));
    expect(textOf(el)).toContain('Es «Equipo Sur», y se exporta uno a la vez.');
    poll(readyExport('sur'));
    expect(button('Preparar el archivo')).toBeTruthy();
    rest();
  }));

  it('cancels the one it prepares, and deletes the one that is ready', fakeAsync(() => {
    open(exportJob('norte'));
    click(button('Cancelar la exportación'));
    expect(isDisabled(button('Cancelando…'))).toBeTrue();
    http.expectOne({ method: 'DELETE', url: '/api/admin/exports/export-norte' }).flush(null);
    render();
    read();
    expect(button('Preparar el archivo')).toBeTruthy();
    rest();
  }));

  it('says why one could not be deleted, or prepared, and lets the person try again', fakeAsync(() => {
    open(readyExport('norte'));
    click(button('Borrar del servidor'));
    http.expectOne({ method: 'DELETE', url: '/api/admin/exports/export-norte' }).flush({ message: 'No se pudo' }, CONFLICT);
    render();
    read(exportJob('norte', { state: 'failed', error: 'No queda espacio en el disco' }));
    expect(textOf(find('.alert-error'))).toBe('No se pudo');
    click(toggle('encrypted'));
    click(button('Preparar el archivo'));
    expect(textOf(find('.alert-error'))).toBe('No queda espacio en el disco');
    sent().flush(exportJob('norte', { id: 'another' }));
    render();
    expect(el.querySelector('.alert-error')).toBeNull();
    click(button('Cerrar'));
    expect(closed).toHaveBeenCalledTimes(1);
    rest();
  }));

  it('says when it cannot be read, and tries again', fakeAsync(() => {
    fixture = TestBed.createComponent(ExportSpaceDialog);
    el = fixture.nativeElement as HTMLElement;
    fixture.componentRef.setInput('space', adminSpace('norte'));
    render();
    http.expectOne('/api/admin/exports').flush(null, { status: 503, statusText: 'Service Unavailable' });
    render();
    expect(textOf(find('.alert-error'))).toContain('No se pudo saber si hay una exportación');
    click(button('Reintentar'));
    read();
    expect(button('Preparar el archivo')).toBeTruthy();
    rest();
  }));
});
