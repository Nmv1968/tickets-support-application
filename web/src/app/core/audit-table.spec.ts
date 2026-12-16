import type { HttpTestingController, TestRequest } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { httpTestBed } from '../testing/http';
import { isDisabled, nextTask, screenOf, toasts } from '../testing/screen';
import { textOf } from '../testing/text';
import { sessionUser } from '../testing/users';
import { resizeScreen } from '../testing/viewport';
import type { AuditPage, AuditRow, AuditScope } from './audit';
import { startOfDay } from './audit';
import { AuditTable } from './audit-table';
import { Auth } from './auth';
import { STATUS_DELAY_MS } from './status';

function row(id: number, more: Partial<AuditRow> = {}): AuditRow {
  return {
    id: String(id),
    createdAt: '2026-12-16T15:00:00.000Z',
    action: 'ticket.deleted',
    actor: { id: 1, username: 'ana', asSuperadmin: false },
    target: { type: 'ticket', id: String(id), name: null },
    details: { code: `SOP-${id}` },
    ip: '10.0.0.7',
    userAgent: 'Navegador/1.0',
    ...more,
  };
}

describe('AuditTable', () => {
  let http: HttpTestingController;
  let fixture: ComponentFixture<AuditTable>;
  let el: HTMLElement;

  async function render(): Promise<void> {
    fixture.detectChanges();
    await nextTask();
    fixture.detectChanges();
  }
  const { button, click, type, pick, offers, select } = screenOf(
    () => el,
    () => fixture.detectChanges(),
  );

  async function open(scope: AuditScope, answer: AuditPage | null, actors: unknown[] = []): Promise<void> {
    http = httpTestBed();
    fixture = TestBed.createComponent(AuditTable);
    fixture.componentRef.setInput('scope', scope);
    el = fixture.nativeElement as HTMLElement;
    await render();
    if (answer) asked().flush(answer);
    askedWho().flush(actors);
    await render();
  }

  /** The read of the list on its way. */
  const asked = (): TestRequest => http.expectOne(({ url }) => url.endsWith('/audit'));
  /** The read of who has rows on its way. */
  const askedWho = (): TestRequest => http.expectOne(({ url }) => url.endsWith('/audit/actors'));
  const params = ({ request }: TestRequest): Record<string, string | null> => Object.fromEntries(request.params.keys().map((key) => [key, request.params.get(key)]));
  const lines = (): string[] => Array.from(el.querySelectorAll('[data-audit] summary > span > span:first-child'), textOf);

  afterEach(() => http.verify());

  it('says who did what and when, with the rest behind each line', async () => {
    await open('space', {
      items: [
        row(9),
        row(8, { action: 'config.sla.updated', actor: { id: 2, username: 'raiz', asSuperadmin: true }, details: { before: { HIGH: 8 }, after: { HIGH: 4 } } }),
        row(7, { action: 'auth.login_failed', actor: { id: null, username: 'anonymous', asSuperadmin: false }, details: { usernameLength: 9, reason: 'unknown_user' } }),
      ],
      next: null,
    });

    expect(lines()).toEqual(['Eliminó para siempre el caso SOP-9', 'Cambió el plazo de Alta de 8 h a 4 h', 'Ingreso fallido con un usuario que no existe, de 9 caracteres']);
    const [first, second, third] = Array.from(el.querySelectorAll<HTMLDetailsElement>('[data-audit] details'));
    expect(textOf(first.querySelector('summary'))).toContain('ana');
    expect(textOf(second.querySelector('summary'))).toMatch(/raiz ?como superadmin/);
    expect(textOf(third.querySelector('summary'))).toContain('Alguien sin ingresar');
    expect(first.querySelector('time')!.dateTime).toBe('2026-12-16T15:00:00.000Z');
    expect(first.open).toBeFalse();
    click(first.querySelector('summary')!);
    expect(first.open).toBeTrue();
    expect(Array.from(first.querySelectorAll('dt, dd'), textOf)).toEqual(['Dirección IP', '10.0.0.7', 'Navegador', 'Navegador/1.0', 'Evento', 'ticket.deleted, n.º 9']);
    // It only reads: nothing in it changes or deletes a row.
    expect(Array.from(el.querySelectorAll('button'), textOf)).toEqual(['Limpiar filtros', 'Actualizar']);
    expect(el.querySelector('[data-space], [data-table-size], #audit-space')).toBeNull();
  });

  // A day of who looks, whole: the API knows only moments.
  it('asks for the days chosen from the first moment of one to the last of the other, in the time zone of the browser', async () => {
    await open('space', { items: [row(9)], next: null });
    type(el.querySelector<HTMLInputElement>('#audit-from')!, '2026-12-01');
    await render();
    const from = new Date(2026, 11, 1).toISOString();
    expect(params(asked())).toEqual({ from });

    type(el.querySelector<HTMLInputElement>('#audit-to')!, '2026-12-31');
    await render();
    const both = asked();
    expect(params(both)).toEqual({ from, to: new Date(2027, 0, 1).toISOString() });
    both.flush({ items: [], next: null });
    await render();
    expect(textOf(el.querySelector('ul'))).toBe('Ningún evento coincide con los filtros.');

    click(button('Limpiar filtros'));
    await render();
    const all = asked();
    expect(params(all)).toEqual({});
    all.flush({ items: [], next: null });
    await render();
    expect(textOf(el.querySelector('ul'))).toBe('Todavía no hay ningún evento.');
    expect(isDisabled(button('Limpiar filtros'))).toBeTrue();
  });

  it('offers who has rows, the users first, and what they did, by groups', async () => {
    await open('space', { items: [], next: null }, [
      { id: 1, username: 'ana' },
      { id: null, username: 'anonymous' },
      { id: 2, username: 'luis' },
      { id: null, username: 'system' },
    ]);
    expect(offers('audit-actor')).toEqual(['ana', 'luis', 'Alguien sin ingresar', 'El servidor']);
    pick('audit-actor', 'El servidor');
    await render();
    expect(params(asked())).toEqual({ actor: 'system' });
    pick('audit-actor', 'luis');
    await render();
    expect(params(asked())).toEqual({ actor: '2' });

    const offered = offers('audit-action');
    expect(offered).toContain('Roles: todo');
    expect(offered).not.toContain('Superadmin nuevo');
    pick('audit-action', 'Roles: todo');
    await render();
    expect(params(asked())).toEqual({ actor: '2', action: 'roles.created,roles.updated,roles.deleted' });
    pick('audit-action', 'Caso eliminado');
    await render();
    const last = asked();
    expect(params(last)).toEqual({ actor: '2', action: 'ticket.deleted' });
    last.flush({ items: [], next: null });
  });

  it('offers what is done to a space only where there are several, and reads nothing again for a session that says the same', async () => {
    await open('space', { items: [row(9)], next: null });
    expect(offers('audit-action').filter((label) => /espacio/i.test(label))).toEqual([]);

    const { user } = TestBed.inject(Auth);
    user.set(sessionUser({ role: 'ADMIN', multiSpace: true }));
    await render();
    asked().flush({ items: [row(9)], next: null });
    await render();
    expect(offers('audit-action')).toContain('Espacio suspendido');

    user.set(sessionUser({ role: 'ADMIN', multiSpace: true }));
    await render();
    http.expectNone(({ url }) => url.endsWith('/audit'));
  });

  it('reads again the list and who has rows in it', async () => {
    await open('space', { items: [], next: null }, [{ id: 1, username: 'ana' }]);
    click(button('Actualizar'));
    await render();
    asked().flush({ items: [row(9, { actor: { id: 2, username: 'luis', asSuperadmin: false } })], next: null });
    askedWho().flush([{ id: 1, username: 'ana' }, { id: 2, username: 'luis' }]);
    await render();
    expect(lines().length).toBe(1);
    expect(offers('audit-actor')).toEqual(['ana', 'luis']);
  });

  it('brings the rows after the last one, and leaves the focus on the first of them when there are no more', async () => {
    await open('space', { items: [row(9), row(8)], next: '8' });
    // A status comes empty (see Status).
    await new Promise((resolve) => setTimeout(resolve, STATUS_DELAY_MS + 20));
    fixture.detectChanges();
    expect(textOf(el)).toContain('Los 2 eventos más recientes.');
    const more = button('Cargar más');
    more.focus();
    click(more);
    const second = asked();
    expect(params(second)).toEqual({ before: '8' });
    // One press is one page.
    click(button('Cargando…'));
    second.flush({ items: [row(7)], next: '7' });
    await render();
    expect(lines().length).toBe(3);
    expect(document.activeElement).toBe(button('Cargar más'));

    click(button('Cargar más'));
    const third = asked();
    expect(params(third)).toEqual({ before: '7' });
    third.flush({ items: [row(6), row(5)], next: null });
    await render();
    expect(lines().length).toBe(5);
    expect(() => button('Cargar más')).toThrowError();
    expect(document.activeElement).toBe(el.querySelectorAll('summary')[3]);
    expect(textOf(el)).toContain('5 eventos.');
  });

  it('forgets the rows it was bringing once the list is another one', async () => {
    await open('space', { items: [row(9)], next: '9' });
    click(button('Cargar más'));
    const older = asked();
    type(el.querySelector<HTMLInputElement>('#audit-from')!, '2026-12-01');
    await render();
    expect(older.cancelled).toBeTrue();
    const [filtered] = http.match(({ params: sent }) => sent.has('from'));
    filtered.flush({ items: [row(4)], next: '4' });
    await render();

    expect(lines()).toEqual(['Eliminó para siempre el caso SOP-4']);
    expect(isDisabled(button('Cargar más'))).toBeFalse();
  });

  it('says what failed with a button to try again, and keeps the rows it had', async () => {
    await open('space', null);
    asked().flush({ message: 'El servidor está ocupado' }, { status: 503, statusText: 'Service Unavailable' });
    await render();
    expect(textOf(el.querySelector('.alert-error'))).toBe('No se pudo cargar la auditoría: El servidor está ocupado');
    click(button('Reintentar'));
    await render();
    asked().flush({ items: [row(9)], next: '9' });
    askedWho().flush([]);
    await render();
    expect(el.querySelector('.alert-error')).toBeNull();

    click(button('Cargar más'));
    asked().flush({ message: 'El servidor está ocupado' }, { status: 503, statusText: 'Service Unavailable' });
    await render();
    expect(toasts()).toEqual(['El servidor está ocupado']);
    expect(lines().length).toBe(1);
    expect(isDisabled(button('Cargar más'))).toBeFalse();
  });

  it('in the console says the space of each row, has them all to choose from, and what the table takes', async () => {
    await open('console', {
      items: [row(9, { space: { id: 11, slug: 'norte', name: 'Equipo Norte' } }), row(8, { action: 'superadmin.granted', details: { username: 'luis' }, space: null })],
      next: null,
      tableBytes: 5 * 1024 * 1024,
    });
    fixture.componentRef.setInput('spaces', [{ id: 11, name: 'Equipo Norte' }]);
    await render();

    expect(Array.from(el.querySelectorAll('[data-space]'), textOf)).toEqual(['Equipo Norte', 'Toda la instalación']);
    expect(textOf(el.querySelector('[data-table-size]'))).toBe('La tabla de auditoría ocupa 5.0 MB en la base de datos.');
    expect(offers('audit-action')).toContain('Superadmin nuevo');
    expect(offers('audit-space')).toEqual(['Toda la instalación (sin espacio)', 'Equipo Norte']);
    pick('audit-space', 'Equipo Norte');
    await render();
    const one = asked();
    expect(one.request.url).toBe('/api/admin/audit');
    expect(params(one)).toEqual({ space: '11' });
    pick('audit-space', 'Toda la instalación (sin espacio)');
    await render();
    const none = asked();
    expect(params(none)).toEqual({ space: 'none' });
    none.flush({ items: [], next: null, tableBytes: 8192 });
    await render();
    expect(select('audit-space')).toBeTruthy();
  });

  it('fits the smallest screen, with words that do not break by themselves', async () => {
    const name = 'ÑanduríQuíntupleZafiroDeLaSierraYDeLaCosta'.repeat(3);
    await open('console', { items: [row(9, { action: 'catalog.company.created', details: { name, active: true }, actor: { id: 1, username: name, asSuperadmin: true }, userAgent: name, space: { id: 1, slug: 'norte', name } })], next: '9', tableBytes: 8192 });
    document.body.append(el);
    el.querySelector('details')!.open = true;
    for (const width of [320, 1280]) {
      resizeScreen(width, 600);
      for (const part of Array.from(el.querySelectorAll<HTMLElement>('summary *, dl *, .label, .input, button'))) {
        expect(part.getBoundingClientRect().right).withContext(`${width}: ${part.tagName}`).toBeLessThanOrEqual(width + 1);
      }
    }
  });
});

describe('startOfDay', () => {
  it('goes over the end of a month and of a year', () => {
    expect(startOfDay('2026-02-28', 1)).toBe(new Date(2026, 2, 1).toISOString());
    expect(startOfDay('2026-12-31', 1)).toBe(new Date(2027, 0, 1).toISOString());
    // The day while its year is being typed.
    expect(startOfDay('0002-12-31').startsWith('0002') || startOfDay('0002-12-31').startsWith('0003')).toBeTrue();
  });
});
