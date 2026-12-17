import type { HttpTestingController, TestRequest } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed, discardPeriodicTasks, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Auth } from '../../core/auth';
import { Confirm } from '../../core/confirm';
import { OPEN_URL } from '../../core/space';
import type { ImportJob, ServerFile } from '../../core/space-transfer';
import { httpTestBed } from '../../testing/http';
import { isDisabled, screenOf, toasts } from '../../testing/screen';
import { CONFLICT, NOT_FOUND } from '../../testing/spaces';
import { textOf } from '../../testing/text';
import { importJob, importPreview } from '../../testing/transfers';
import { withoutSpace } from '../../testing/users';
import { ConsoleImportPage, IMPORT_POLL_MS } from './import-page';
import { ImportUploads } from './import-uploads';
import type { UploadState } from './import-uploads';

const NO_CONTENT = { status: 204, statusText: 'No Content' };
const FILE: ServerFile = { name: 'soporte-2026-12-01.dump', kind: 'file', bytes: 2048, modifiedAt: '2026-12-01T15:00:00.000Z' };
const FOLDER: ServerFile = { name: 'respaldos', kind: 'folder', bytes: null, modifiedAt: '2026-12-01T15:00:00.000Z' };

describe('ConsoleImportPage', () => {
  let http: HttpTestingController;
  let fixture: ComponentFixture<ConsoleImportPage>;
  let el: HTMLElement;
  let ask: jasmine.Spy<Confirm['ask']>;
  let opened: jasmine.Spy<(url: string) => void>;
  // What the upload does is in import-uploads.spec.ts.
  const upload = signal<UploadState | null>(null);
  const uploaded = signal(0);
  const uploads = { state: upload, opened: uploaded, recall: jasmine.createSpy(), send: jasmine.createSpy(), resume: jasmine.createSpy(), discard: jasmine.createSpy() };

  beforeEach(() => {
    upload.set(null);
    for (const spy of [uploads.recall, uploads.send, uploads.resume, uploads.discard]) spy.calls.reset();
    uploads.recall.and.resolveTo();
    uploads.send.and.returnValue(true);
    uploads.discard.and.callFake(() => Promise.resolve(upload.set(null)));
    opened = jasmine.createSpy('openUrl');
    http = httpTestBed(provideRouter([]), { provide: OPEN_URL, useValue: opened }, { provide: ImportUploads, useValue: uploads });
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
  const { find, button, click, type } = screenOf(() => el, render);
  const current = (): TestRequest => http.expectOne({ method: 'GET', url: '/api/admin/imports' });
  function read(job: ImportJob | null): void {
    current().flush(job);
    render();
  }
  function open(job: ImportJob | null): void {
    fixture = TestBed.createComponent(ConsoleImportPage);
    el = fixture.nativeElement as HTMLElement;
    render();
    read(job);
  }
  function files(...found: ServerFile[]): void {
    http.expectOne('/api/admin/imports/files').flush(found);
    render();
  }
  function poll(job: ImportJob | null): void {
    tick(IMPORT_POLL_MS);
    render();
    read(job);
  }
  /** What the bar on screen is of, and how far it is. */
  const progress = (): (string | null)[] => ['aria-label', 'aria-valuetext'].map((name) => find('[role=progressbar]').getAttribute(name));
  const stage = (): string => textOf(find('[data-stage]'));
  /** Until every timer is done, without the page: it would ask for the import again. */
  const rest = (): void => {
    fixture.destroy();
    tick(60_000);
    discardPeriodicTasks();
  };

  describe('with no import', () => {
    it('offers to upload a file, or to choose one of the server', fakeAsync(() => {
      open(null);
      files(FOLDER, FILE);
      const [folder, dump] = Array.from(el.querySelectorAll('[aria-label="Archivos del servidor"] li'), textOf);
      expect(folder).toMatch(/^respaldosCarpeta · /);
      expect(dump).toMatch(/^soporte-2026-12-01\.dump2 KB · /);

      click(find('[aria-label="Revisar soporte-2026-12-01.dump"]'));
      const asked = http.expectOne({ method: 'POST', url: '/api/admin/imports' });
      expect(asked.request.body).toEqual({ file: 'soporte-2026-12-01.dump' });
      expect(isDisabled(find('[aria-label="Revisar respaldos"]'))).toBeTrue();
      asked.flush(importJob());
      render();
      read(importJob());
      expect(stage()).toBe('Revisando el archivo…');
      rest();
    }));

    it('gives the chosen file to the upload', fakeAsync(() => {
      open(null);
      files();
      expect(textOf(find('[aria-label="Archivos del servidor"]'))).toBe('No hay ningún archivo en esa carpeta.');
      const box = find<HTMLInputElement>('input[type=file]');
      const data = new DataTransfer();
      const file = new File(['PK'], 'centro.zip');
      data.items.add(file);
      box.files = data.files;
      box.dispatchEvent(new Event('change'));
      expect(uploads.send).toHaveBeenCalledOnceWith(file);
      // Ready for the same one again.
      expect(box.files.length).toBe(0);
    }));

    it('says why one of the server cannot be read, and reads the folder again', fakeAsync(() => {
      open(null);
      files(FILE);
      click(find('[aria-label="Revisar soporte-2026-12-01.dump"]'));
      http.expectOne({ method: 'POST', url: '/api/admin/imports' }).flush({ message: 'Ya hay una importación en curso' }, CONFLICT);
      render();
      files();
      expect(toasts()).toEqual(['Ya hay una importación en curso']);
      rest();
    }));
  });

  describe('while a file is uploaded', () => {
    const state: UploadState = { name: 'centro.zip', size: 4 * 1024 * 1024, sent: 1024 * 1024, step: 'sending', error: '' };

    it('says how far it is instead of offering another, and shows the import once it is whole', fakeAsync(() => {
      upload.set(state);
      open(null);
      expect(uploads.recall).toHaveBeenCalledTimes(1);
      expect([stage(), ...progress()]).toEqual(['Subiendo el archivo…', 'Subido', '1.0 MB de 4.0 MB · 25 %']);
      expect(el.querySelector('app-import-source')).toBeNull();

      upload.set(null);
      uploaded.update((count) => count + 1);
      render();
      http.expectOne('/api/admin/imports/files').flush([]);
      read(importJob());
      expect(stage()).toBe('Revisando el archivo…');
      rest();
    }));

    it('goes on with one that stopped, or leaves it, with the focus on what comes', fakeAsync(() => {
      upload.set({ ...state, step: 'stopped', error: 'No queda espacio' });
      open(null);
      expect([stage(), textOf(find('.alert-error'))]).toEqual(['La subida se detuvo', 'No queda espacio']);
      const resume = button('Seguir subiendo');
      resume.focus();
      uploads.resume.and.callFake(() => upload.set(state));
      click(resume);
      expect(document.activeElement).toBe(find('[data-stage]'));

      const leave = button('Cancelar la subida');
      leave.focus();
      click(leave);
      files();
      expect(document.activeElement).toBe(find('h1'));
      rest();
    }));

    it('asks for the file of one that was left halfway, and takes no other', fakeAsync(() => {
      upload.set({ ...state, step: 'waiting' });
      open(null);
      expect(stage()).toBe('Quedó una subida a medias');
      uploads.send.and.returnValue(false);
      const box = find<HTMLInputElement>('input[type=file]');
      const data = new DataTransfer();
      data.items.add(new File(['PK'], 'otro.zip'));
      box.files = data.files;
      box.dispatchEvent(new Event('change'));
      render();
      expect(textOf(find('.alert-error'))).toContain('«otro.zip» no es el archivo que se estaba subiendo');
      rest();
    }));

    it('offers only another file when that one is none to import', fakeAsync(() => {
      upload.set({ ...state, step: 'refused', error: 'No es un paquete' });
      open(null);
      expect(Array.from(el.querySelectorAll('button'), textOf)).toEqual(['Elegir otro archivo']);
      expect(el.querySelector('app-progress')).toBeNull();
      rest();
    }));
  });

  it('follows an import from the reading of its file to its space', fakeAsync(() => {
    open(importJob({ progress: { step: 'rows', done: 1800, total: null } }));
    expect(progress()).toEqual(['Casos y demás datos', '1800']);
    poll(importJob({ progress: { step: 'files', done: 2, total: 8 } }));
    expect(progress()).toEqual(['Adjuntos', '2 de 8']);

    poll(importJob({ state: 'importing', progress: { step: 'notes', done: 30, total: 300 } }));
    expect(Array.from(el.querySelectorAll('ol li'), textOf)).toEqual(['El espacio y sus usuarios, listo', 'Casos, listo', 'Observaciones30 de 300', 'Adjuntos', 'Historial', 'Últimos pasos']);
    expect(textOf(find('[aria-current=step]'))).toContain('Observaciones');

    const result = {
      space: { id: 13, slug: 'centro', name: 'Equipo Centro' },
      cases: 120,
      attachments: 8,
      missingFiles: 1,
      damagedFiles: 1,
      users: { created: 2, createdInactive: 1, linked: 1, withoutPassword: ['marta', 'asistente-centro'] },
      assistant: { id: 40, username: 'asistente-centro' },
      nextCode: 'SOP-00121',
    };
    poll(importJob({ state: 'done', preview: importPreview({ aiProviders: ['openai'] }), result }));
    expect(stage()).toBe('«Equipo Centro» ya está aquí');
    expect(Array.from(el.querySelectorAll('section ul li'), textOf)).toEqual([
      '120 casos y 8 adjuntos',
      '2 usuarios creados, 1 vinculado a una cuenta que ya había, 1 sin acceso',
      'El próximo caso será SOP-00121',
      'Ponerle una contraseña temporal a marta. Ir a Usuarios',
      'Sacar la contraseña del asistente, asistente-centro, y ponerla en su servidor MCP. Ir a Asistentes',
      'Escribir otra vez la clave de la IA, en Configuración > IA del espacio.',
      '1 adjunto quedó sin su archivo: no venía con lo importado.',
      '1 adjunto llegó con el archivo incompleto o dañado: no pesa lo que pesaba al subirlo. Si tienes otra copia, súbela a su caso.',
    ]);
    expect(Array.from(el.querySelectorAll('section a'), (link) => link.getAttribute('href'))).toEqual(['/consola/usuarios', '/consola/asistentes']);
    // It is over: nothing else is asked for.
    tick(IMPORT_POLL_MS);
    http.expectNone('/api/admin/imports');

    click(button('Importar otra'));
    http.expectOne({ method: 'DELETE', url: '/api/admin/imports/import-1' }).flush(null, NO_CONTENT);
    render();
    read(null);
    files();
    expect(el.querySelector('app-import-source')).not.toBeNull();
    expect(el.querySelector('.alert-error')).toBeNull();
    rest();
  }));

  it('asks again while the server does not answer, with what it had on screen', fakeAsync(() => {
    open(importJob());
    tick(IMPORT_POLL_MS);
    render();
    current().flush(null, { status: 502, statusText: 'Bad Gateway' });
    render();
    expect(textOf(find('.alert-error'))).toContain('No se pudo saber si hay una importación');
    expect(stage()).toBe('Revisando el archivo…');
    poll(importJob());
    expect(el.querySelector('.alert-error')).toBeNull();

    // The API started again, and forgot it.
    poll(null);
    files();
    expect(textOf(find('.alert-error'))).toContain('La importación ya no está: alguien la canceló, o el servidor se reinició.');
    rest();
  }));

  it('asks for the passphrase of an encrypted package until it is the right one', fakeAsync(() => {
    const locked = (code: 'PASSPHRASE_REQUIRED' | 'PASSPHRASE_WRONG', message: string): ImportJob => importJob({ state: 'locked', error: { code, message } });
    open(locked('PASSPHRASE_REQUIRED', 'El paquete está cifrado: escribe su frase de paso.'));
    expect(stage()).toBe('El paquete está cifrado');
    const box = (): HTMLInputElement => find('#import-passphrase');
    expect(box().type).toBe('password');
    click(button('Abrir'));
    expect(document.activeElement).toBe(box());
    expect(textOf(find('#import-passphrase-error'))).toBe('Escribe la frase de paso.');

    type(box(), 'cuatro palabras al azar');
    click(button('Abrir'));
    const sent = http.expectOne({ method: 'POST', url: '/api/admin/imports/import-1/passphrase' });
    expect(sent.request.body).toEqual({ passphrase: 'cuatro palabras al azar' });
    sent.flush(importJob());
    render();
    expect(stage()).toBe('Revisando el archivo…');
    expect(document.activeElement).toBe(find('[data-stage]'));

    poll(locked('PASSPHRASE_WRONG', 'La frase de paso no es esa.'));
    expect(document.activeElement).toBe(box());
    expect([box().value, textOf(find('#import-passphrase-error'))]).toEqual(['', 'La frase de paso no es esa.']);
    type(box(), 'otra');
    expect(el.querySelector('#import-passphrase-error')).toBeNull();
    rest();
  }));

  it('cancels one that is filling its space once the person is sure, and waits until it is undone', fakeAsync(() => {
    open(importJob({ state: 'importing' }));
    ask.and.resolveTo(false);
    click(button('Cancelar la importación'));
    expect(ask.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({ title: '¿Cancelar la importación?', danger: true }));
    ask.and.resolveTo(true);
    click(button('Cancelar la importación'));
    http.expectOne({ method: 'DELETE', url: '/api/admin/imports/import-1' }).flush(null, NO_CONTENT);
    render();
    read(importJob({ state: 'importing' }));
    expect(isDisabled(button('Cancelando…'))).toBeTrue();
    // Also once it is read again.
    poll(importJob({ state: 'importing' }));
    expect(isDisabled(button('Cancelando…'))).toBeTrue();

    poll(importJob({ state: 'failed', error: { message: 'Se canceló la importación.', code: null } }));
    expect([stage(), textOf(find('.alert-error'))]).toEqual(['No se importó', 'Se canceló la importación.']);
    expect(isDisabled(button('Empezar de nuevo'))).toBeFalse();
    rest();
  }));

  it('discards a preview once the person is sure: the file that was uploaded goes with it', fakeAsync(() => {
    open(importJob({ state: 'ready', preview: importPreview() }));
    http.expectOne('/api/admin/spaces').flush([]);
    http.expectOne('/api/admin/users?q=&page=1&pageSize=200').flush({ items: [], total: 0, page: 1, pageSize: 200 });
    render();
    expect(stage()).toBe('Lo que trae el archivo');
    click(button('Descartar'));
    expect(ask.calls.mostRecent().args[0].message).toContain('Se borra el archivo que subiste');
    http.expectOne({ method: 'DELETE', url: '/api/admin/imports/import-1' }).flush({ message: 'Esa importación ya no está' }, NOT_FOUND);
    render();
    read(null);
    files();
    expect(toasts()).toEqual(['Esa importación ya no está']);
    rest();
  }));

  it('goes into the space that was made', fakeAsync(() => {
    const result = { space: { id: 13, slug: 'centro', name: 'Equipo Centro' }, cases: 1, attachments: 0, missingFiles: 0, damagedFiles: 0, users: { created: 0, createdInactive: 0, linked: 1, withoutPassword: [] }, assistant: null, nextCode: 'SOP-00002' };
    open(importJob({ state: 'done', preview: importPreview(), result }));
    expect(textOf(el)).not.toContain('Lo que falta');
    click(button('Entrar al espacio'));
    const entering = http.expectOne((request) => request.url.startsWith('/api/auth/'));
    entering.flush({ message: 'No se puede' }, CONFLICT);
    render();
    expect(toasts()).toEqual(['No se puede']);
    expect(isDisabled(button('Entrar al espacio'))).toBeFalse();
    rest();
  }));
});
