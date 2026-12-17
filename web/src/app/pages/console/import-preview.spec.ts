import type { HttpTestingController } from '@angular/common/http/testing';
import { TestBed, discardPeriodicTasks, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import type { ImportJob, ImportPreview } from '../../core/space-transfer';
import { adminSpace, adminUser, usersPage } from '../../testing/admin';
import { httpTestBed } from '../../testing/http';
import { isDisabled, screenOf } from '../../testing/screen';
import { CONFLICT } from '../../testing/spaces';
import { textOf } from '../../testing/text';
import { importJob, importPreview, previewUser, takenUser } from '../../testing/transfers';
import { ImportPreviewForm } from './import-preview';

describe('ImportPreviewForm', () => {
  let http: HttpTestingController;
  let fixture: ComponentFixture<ImportPreviewForm>;
  let el: HTMLElement;
  let started: jasmine.Spy<(job: ImportJob) => void>;
  let refused: jasmine.Spy<() => void>;

  beforeEach(() => (http = httpTestBed()));
  afterEach(() => http.verify());

  function render(): void {
    fixture.detectChanges();
    flushMicrotasks();
    tick();
    fixture.detectChanges();
  }
  const { find, button, click, type, pick, chosen, offers } = screenOf(() => el, render);
  const luis = adminUser();
  const sofia = adminUser({ id: 8, username: 'sofia', name: 'Sofía Vega' });
  const bot = adminUser({ id: 9, username: 'asistente-norte', name: 'Asistente', assistant: true });

  function read(spaces = [adminSpace('norte'), adminSpace('sur')]): void {
    http.expectOne('/api/admin/spaces').flush(spaces);
    http.expectOne('/api/admin/users?q=&page=1&pageSize=200').flush(usersPage([luis, sofia, bot]));
    render();
  }
  function open(preview: Partial<ImportPreview> = {}, spaces = [adminSpace('norte'), adminSpace('sur')]): void {
    fixture = TestBed.createComponent(ImportPreviewForm);
    el = fixture.nativeElement as HTMLElement;
    started = jasmine.createSpy('started');
    refused = jasmine.createSpy('refused');
    fixture.componentInstance.started.subscribe(started);
    fixture.componentInstance.refused.subscribe(refused);
    fixture.componentRef.setInput('job', importJob({ state: 'ready', preview: importPreview(preview) }));
    render();
    read(spaces);
  }
  const rest = (): void => {
    tick(60_000);
    discardPeriodicTasks();
  };
  const row = (username: string): HTMLElement => find(`[data-source="${username}"]`);
  const begun = () => http.expectOne({ method: 'POST', url: '/api/admin/imports/import-1/start' });
  const submit = (): void => click(button('Importar espacio'));

  it('says what the file has, and what does not come with it', fakeAsync(() => {
    open({
      attachments: { found: 8, bytes: 5 * 1024 * 1024, missing: 1, damaged: 2 },
      roles: [{ name: 'Solo lectura', permissions: ['casos.ver', 'dashboard.ver'] }],
      aiProviders: ['anthropic', 'gemini'],
    });
    const text = textOf(el);
    expect(text).toContain('centro.zip · Paquete del 16/12/2026 del espacio «Equipo Centro»');
    expect(Array.from(el.querySelectorAll('dl > div'), textOf)).toEqual(['Casos120', 'Observaciones300', 'Adjuntos (5.0 MB)8', 'Usuarios1']);
    expect(text).toContain('También trae 1 empresa, 4 responsables, 3 tipos de soporte, 5 módulos, 900 cambios en el historial y la configuración del equipo. El próximo caso que se registre será SOP-00121.');
    expect(text).toContain('Ver los casos, Ver el dashboard');
    expect(Array.from(el.querySelectorAll('[aria-label="Para tener en cuenta"] li'), textOf)).toEqual([
      'Falta el archivo de 1 adjunto. Los casos quedan, sin ese archivo.',
      '2 adjuntos tienen el archivo incompleto o dañado: no pesa lo que pesaba al subirlo. Se importan como están. Si tienes otra copia, cancela e impórtala en su lugar.',
      'La IA llega apagada y sin su clave (Anthropic y Google Gemini): escríbela otra vez en Configuración > IA del espacio.',
    ]);
    expect(text).toContain('El archivo no trae contraseñas');
    expect(text).not.toContain('Será el segundo espacio');
  }));

  it('says how to bring the files of a backup of the v1 that came alone, and what the second space changes', fakeAsync(() => {
    open({ kind: 'v1', app: '1.0.0', space: null, suggestedName: '', suggestedSlug: '', attachments: { found: 0, bytes: 0, missing: 12, damaged: 0 }, counts: { ...importPreview().counts, companies: 0, history: 0 }, users: [takenUser(1)] }, [adminSpace('norte')]);
    const text = textOf(el);
    expect(text).toContain('Respaldo del 16/12/2026 de una instalación 1.0.0');
    expect(text).toContain('Faltan los archivos de 12 adjuntos. Los casos quedan, sin esos archivos. Para traerlos, sube un .zip con el respaldo y su carpeta adjuntos.');
    expect(text).toContain('Será el segundo espacio de la instalación');
    // Only what there is, and nothing of users with none decided.
    expect(text).toContain('También trae 4 responsables, 3 tipos de soporte, 5 módulos y la configuración del equipo.');
    expect(textOf(find('[data-summary]'))).toMatch(/^Nadie puede entrar al espacio/);

    // It says neither its name nor its identifier.
    submit();
    expect(document.activeElement).toBe(find('#space-name'));
    expect(textOf(find('#space-name-error'))).toBe('Escribe el nombre del espacio.');
    type(find('#space-name'), 'Equipo Centro');
    expect(find<HTMLInputElement>('#space-slug').value).toBe('equipo-centro');
    rest();
  }));

  it('sends what was chosen for each user, once, and says that it began', fakeAsync(() => {
    open({ users: [previewUser(1), takenUser(2), previewUser(3, { username: 'mcp', name: 'Asistente', assistant: true, suggestion: { action: 'create', username: 'asistente-centro' } })] });
    expect(textOf(row('luis'))).toContain('Aquí, luis es Luis Mora.');
    expect(textOf(el)).toContain('Falta 1 por decidir');
    expect(chosen('import-assistant')).toEqual(['Asistente (asistente-centro)']);

    pick('Qué se hace con Luis Mora', 'Vincular a');
    expect(chosen('Cuenta a la que se vincula Luis Mora')).toEqual(['Luis Mora (luis)']);
    // Without the assistant of another space, which nobody can be linked to.
    expect(offers('Cuenta a la que se vincula Luis Mora')).toEqual(['Luis Mora (luis)', 'Sofía Vega (sofia)']);
    pick('Cuenta a la que se vincula Luis Mora', 'Sofía Vega (sofia)');
    type(find('[aria-label="Nombre de usuario de Marta Quiroga"]'), 'marta.q');
    expect(textOf(find('[data-summary]'))).toContain('Al importar, se crean 2 usuarios y se vincula 1 a una cuenta de aquí.');
    expect(textOf(el)).not.toContain('por decidir');

    const send = button('Importar espacio');
    click(send);
    expect(textOf(send)).toBe('Empezando…');
    expect(isDisabled(send)).toBeTrue();
    click(send);
    const made = begun();
    expect(made.request.body).toEqual({
      slug: 'centro',
      name: 'Equipo Centro',
      users: [
        { sourceId: 2, action: 'link', userId: 8 },
        { sourceId: 1, action: 'create', username: 'marta.q' },
        { sourceId: 3, action: 'create', username: 'asistente-centro' },
      ],
      assistantSourceId: 3,
    });
    const job = importJob({ state: 'importing' });
    made.flush(job);
    render();
    expect(started).toHaveBeenCalledOnceWith(job);
    rest();
  }));

  it('goes to the first user that is left to decide, and says it on the row until it is right', fakeAsync(() => {
    open({ users: [previewUser(1), takenUser(2), takenUser(3, { id: 8, username: 'sofia', name: 'Sofía Vega' }, { username: 'sofia', name: 'Sofía Paz' })] });
    submit();
    const box = find('[data-field="user-2-action"] input');
    expect(document.activeElement).toBe(box);
    expect(box.getAttribute('aria-invalid')).toBe('true');
    const described = box.getAttribute('aria-describedby')!.split(' ').map((id) => textOf(el.querySelector(`#${id}`)));
    expect(described).toEqual(['Elige qué hacer.', 'Aquí, luis es Luis Mora.']);
    expect(el.querySelectorAll('.field-error').length).toBe(2);

    click(button('Vincular a todos'));
    expect(el.querySelector('.field-error')).toBeNull();
    pick('Cuenta a la que se vincula Sofía Paz', 'Luis Mora (luis)');
    submit();
    expect(document.activeElement).toBe(find('[data-field="user-3-account"] input'));
    expect(textOf(row('sofia').querySelector('.field-error'))).toBe('Otro usuario del archivo ya está vinculado a esa cuenta.');

    pick('Qué se hace con Sofía Paz', 'Crear');
    type(find('[data-field="user-3-username"]'), 'marta');
    submit();
    expect(document.activeElement).toBe(find('[data-field="user-3-username"]'));
    expect(textOf(row('sofia').querySelector('.field-error'))).toBe('Otro usuario del archivo ya se llama así.');
    rest();
  }));

  it('keeps what was chosen when the API says no, or when the page reads the import again', fakeAsync(() => {
    open({ users: [takenUser(2)] });
    pick('Qué se hace con Luis Mora', 'Vincular a');
    type(find('#space-name'), 'Equipo Oeste');
    submit();
    begun().flush({ message: 'Ya existe un espacio con ese identificador' }, CONFLICT);
    render();
    expect(refused).toHaveBeenCalledTimes(1);
    expect(textOf(find('.alert-error'))).toBe('Ya existe un espacio con ese identificador');
    // What it was refused for may have changed since they were read.
    read();
    fixture.componentRef.setInput('job', importJob({ state: 'ready', preview: importPreview({ users: [takenUser(2)] }) }));
    render();
    expect(chosen('Qué se hace con Luis Mora')).toEqual(['Vincular a']);
    expect(find<HTMLInputElement>('#space-name').value).toBe('Equipo Oeste');
    expect(isDisabled(button('Importar espacio'))).toBeFalse();
    rest();
  }));

  it('reads the accounts by pages, and says when it cannot', fakeAsync(() => {
    fixture = TestBed.createComponent(ImportPreviewForm);
    el = fixture.nativeElement as HTMLElement;
    fixture.componentRef.setInput('job', importJob({ state: 'ready', preview: importPreview({ users: [takenUser(2)] }) }));
    render();
    http.expectOne('/api/admin/spaces').flush([]);
    http.expectOne('/api/admin/users?q=&page=1&pageSize=200').flush(usersPage([luis], { total: 2 }));
    render();
    http.expectOne('/api/admin/users?q=&page=2&pageSize=200').flush(null, { status: 503, statusText: 'Service Unavailable' });
    render();
    expect(textOf(find('.alert-error'))).toContain('No se pudieron cargar las cuentas de esta instalación');

    click(button('Reintentar'));
    http.expectOne('/api/admin/users?q=&page=1&pageSize=200').flush(usersPage([luis], { total: 2 }));
    render();
    http.expectOne('/api/admin/users?q=&page=2&pageSize=200').flush(usersPage([sofia], { total: 2 }));
    render();
    expect(el.querySelector('.alert-error')).toBeNull();
    pick('Qué se hace con Luis Mora', 'Vincular a');
    expect(offers('Cuenta a la que se vincula Luis Mora')).toEqual(['Luis Mora (luis)', 'Sofía Vega (sofia)']);
    rest();
  }));
});
