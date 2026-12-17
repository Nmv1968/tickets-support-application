import type { HttpTestingController } from '@angular/common/http/testing';
import { TestBed, discardPeriodicTasks, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { AdminSpace } from '../../core/admin-api';
import { Auth } from '../../core/auth';
import { Confirm } from '../../core/confirm';
import { OPEN_URL } from '../../core/space';
import { adminSpace } from '../../testing/admin';
import { httpTestBed } from '../../testing/http';
import { heardOnFocus, isDisabled, screenOf, toasts } from '../../testing/screen';
import { CONFLICT, GONE, NOT_FOUND } from '../../testing/spaces';
import { textOf } from '../../testing/text';
import { memberOf, withoutSpace } from '../../testing/users';
import { ConsoleSpacesPage, DELETING_POLL_MS } from './spaces-page';

const DOWN = { status: 503, statusText: 'Service Unavailable' };

describe('ConsoleSpacesPage', () => {
  let http: HttpTestingController;
  let opened: jasmine.Spy<(url: string) => void>;
  let ask: jasmine.Spy<Confirm['ask']>;
  let fixture: ComponentFixture<ConsoleSpacesPage>;
  let el: HTMLElement;

  beforeEach(() => {
    opened = jasmine.createSpy('openUrl');
    http = httpTestBed(provideRouter([]), { provide: OPEN_URL, useValue: opened });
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
  const listRead = () => http.expectOne({ method: 'GET', url: '/api/admin/spaces' });
  /** Answers the list, which every change has read again. */
  function listed(...spaces: AdminSpace[]): void {
    listRead().flush(spaces);
    render();
  }

  function start(): void {
    fixture = TestBed.createComponent(ConsoleSpacesPage);
    el = fixture.nativeElement as HTMLElement;
    render();
  }
  function open(...spaces: AdminSpace[]): void {
    start();
    listed(...spaces);
  }
  /** Until every timer of the page is done: the toasts and the messages of the Announcer. */
  const rest = (): void => {
    tick(60_000);
    discardPeriodicTasks();
  };

  const row = (slug: string): HTMLElement => find(`[data-space="${slug}"]`);
  /** A button of a row, by how its name starts. */
  const action = (slug: string, verb: string): HTMLButtonElement => {
    const found = Array.from(row(slug).querySelectorAll('button')).find((candidate) => candidate.getAttribute('aria-label')?.startsWith(verb));
    if (!found) throw new Error(`${slug} has no "${verb}"`);
    return found;
  };
  const norte = adminSpace('norte');
  const sur = adminSpace('sur', { members: 1, cases: 0 });

  it('lists every space, with what each one has and how it is', fakeAsync(() => {
    open(norte, sur, adminSpace('sur', { id: 13, slug: 'taller', name: 'Taller', status: 'SUSPENDED', suspendedAt: '2026-11-04T15:00:00.000Z' }));

    expect(Array.from(el.querySelectorAll<HTMLInputElement>('li input'), (field) => field.value)).toEqual(['Equipo Norte', 'Equipo Sur', 'Taller']);
    expect(textOf(row('norte'))).toContain('norte · 3 miembros · 42 casos · creado el 03/11/2026');
    expect(textOf(row('sur'))).toContain('sur · 1 miembro · 0 casos');
    expect(Array.from(el.querySelectorAll('li .badge'), textOf)).toEqual(['Predeterminado', 'Suspendido']);
    expect(textOf(action('taller', 'Reactivar'))).toBe('Reactivar');
  }));

  // Nobody is in it yet, and the API refuses any change of it.
  it('shows the space an import is filling with nothing to do in it but to see how it goes, and reads the list again until it is done', fakeAsync(() => {
    const filling = adminSpace('sur', { status: 'IMPORTING', members: 0, cases: 0 });
    open(norte, filling);
    expect(textOf(row('sur'))).toContain('Importando…');
    expect(row('sur').querySelector('button, input')).toBeNull();
    expect(row('sur').querySelector('a')?.getAttribute('href')).toBe('/consola/espacios/importar');

    tick(DELETING_POLL_MS);
    render();
    listed(norte, sur);
    expect(textOf(action('sur', 'Entrar'))).toBe('Entrar');
    tick(DELETING_POLL_MS);
    http.expectNone('/api/admin/spaces');
    rest();
  }));

  it('opens the exports of a space, also of a suspended one, and says where another installation is imported', fakeAsync(() => {
    open(norte, adminSpace('sur', { status: 'SUSPENDED' }));
    expect(find<HTMLAnchorElement>('form a').getAttribute('href')).toBe('/consola/espacios/importar');
    click(action('sur', 'Exportar'));
    http.expectOne('/api/admin/exports').flush([]);
    render();
    expect(textOf(find('[role=dialog] h2'))).toBe('Exportar «Equipo Sur»');
    click(button('Cancelar'));
    expect(el.querySelector('[role=dialog]')).toBeNull();
    rest();
  }));

  it('says that there is none yet', fakeAsync(() => {
    open();
    expect(textOf(find('ul'))).toBe('Todavía no hay espacios. Crea arriba el primero.');
  }));

  it('says when they cannot be read, and tries again', fakeAsync(() => {
    start();
    listRead().flush(null, DOWN);
    render();
    expect(textOf(find('.alert-error'))).toBe('No se pudieron cargar los espacios: El servidor no está disponible. Intenta de nuevo en un momento.');
    expect(el.querySelector('ul')).toBeNull();

    click(button('Reintentar'));
    listed(norte);
    expect(el.querySelector('.alert-error')).toBeNull();
    expect(el.querySelectorAll('li').length).toBe(1);
    rest();
  }));

  describe('"Crear"', () => {
    const name = (): HTMLInputElement => find('#space-name');
    const slug = (): HTMLInputElement => find('#space-slug');
    const address = (): string => textOf(find('[data-address]'));

    it('proposes the identifier from the name, until the person writes theirs, and shows the address it gives', fakeAsync(() => {
      open(norte);
      type(name(), 'Equipo Ñandú');
      expect(slug().value).toBe('equipo-nandu');
      expect(address()).toBe('/o/equipo-nandu');

      type(slug(), 'Nandu');
      expect(address()).toBe('/o/nandu');
      type(name(), 'Equipo Ñandú (Este)');
      expect(slug().value).toBe('nandu');
    }));

    it('makes the space once, empties the form, and lists it', fakeAsync(() => {
      open(norte);
      type(name(), ' Equipo Sur ');
      type(slug(), 'sur');
      const create = button('Crear');
      create.focus();
      click(create);
      expect(isDisabled(create)).toBeTrue();
      click(create);

      const sent = http.expectOne({ method: 'POST', url: '/api/admin/spaces' });
      expect(sent.request.body).toEqual({ slug: 'sur', name: 'Equipo Sur' });
      sent.flush(sur);
      render();
      listed(norte, sur);

      expect(toasts()).toEqual(['Espacio «Equipo Sur» creado']);
      expect([name().value, slug().value]).toEqual(['', '']);
      expect(el.querySelector('[aria-invalid=true]')).toBeNull();
      expect(document.activeElement).toBe(create);
      expect(row('sur')).toBeTruthy();
      rest();
    }));

    it('says which field is wrong, goes to it, and sends nothing', fakeAsync(() => {
      open(norte);
      const heard = heardOnFocus(name());
      click(button('Crear'));
      expect(heard).toEqual(['Escribe el nombre del espacio.']);

      type(name(), 'equipo  NORTE');
      expect(textOf(find('#space-name-error'))).toBe('Ya existe un espacio con ese nombre.');
      type(name(), 'Equipo Sur');
      expect(el.querySelector('#space-name-error')).toBeNull();
      type(slug(), 'equipo sur');
      click(button('Crear'));
      expect(document.activeElement).toBe(slug());
      expect(textOf(find('#space-slug-error'))).toBe('De 2 a 40 caracteres: letras minúsculas sin tildes, números y guiones entre ellos.');

      type(slug(), 'norte');
      expect(textOf(find('#space-slug-error'))).toBe('Ya existe un espacio con ese identificador.');
      type(slug(), 'norte-2');
      expect(el.querySelector('#space-slug-error')).toBeNull();
      rest();
    }));

    it('keeps what was written when the API says no', fakeAsync(() => {
      open(norte);
      type(name(), 'Equipo Sur');
      click(button('Crear'));
      http.expectOne({ method: 'POST', url: '/api/admin/spaces' }).flush({ message: 'Ya existe un espacio con ese identificador' }, CONFLICT);
      render();
      listed(norte);
      expect(toasts()).toEqual(['Ya existe un espacio con ese identificador']);
      expect(name().value).toBe('Equipo Sur');
      expect(isDisabled(button('Crear'))).toBeFalse();
      rest();
    }));

    // The addresses of the team change with it: the one time there is something to know beforehand.
    it('says what the second space changes, and only that one', fakeAsync(() => {
      open(norte);
      expect(el.textContent).toContain('Desde el segundo espacio, la dirección de cada pantalla dice en cuál estás.');
      type(name(), 'Equipo Sur');
      click(button('Crear'));
      http.expectOne({ method: 'POST', url: '/api/admin/spaces' }).flush(sur);
      render();
      listed(norte, sur);
      expect(el.textContent).not.toContain('Desde el segundo espacio');
      rest();
    }));
  });

  it('renames a space in its row', fakeAsync(() => {
    open(norte);
    type(row('norte').querySelector('input')!, 'Equipo del Norte', 'change');
    const sent = http.expectOne({ method: 'PATCH', url: '/api/admin/spaces/11' });
    expect(sent.request.body).toEqual({ name: 'Equipo del Norte' });
    sent.flush({ ...norte, name: 'Equipo del Norte' });
    render();
    listed({ ...norte, name: 'Equipo del Norte' });
    expect(toasts()).toEqual(['Nombre actualizado']);
    expect(row('norte').querySelector('input')!.value).toBe('Equipo del Norte');
    rest();
  }));

  it('makes another one the default, and does not lose the focus with its button', fakeAsync(() => {
    open(norte, sur);
    expect(() => action('norte', 'Hacer predeterminado')).toThrow();
    const make = action('sur', 'Hacer predeterminado');
    make.focus();
    click(make);
    const sent = http.expectOne({ method: 'PUT', url: '/api/admin/default-space' });
    expect(sent.request.body).toEqual({ spaceId: 12 });
    sent.flush({ ...sur, isDefault: true });
    render();
    listed({ ...norte, isDefault: false }, { ...sur, isDefault: true });

    expect(ask).not.toHaveBeenCalled();
    expect(textOf(row('sur'))).toContain('Predeterminado');
    expect(document.activeElement).toBe(find('h1'));
    rest();
  }));

  it('neither suspends nor deletes the default one, and says what to do first', fakeAsync(() => {
    open(norte, sur);
    const why = 'Es el espacio predeterminado: antes haz predeterminado a otro.';
    for (const verb of ['Suspender', 'Eliminar']) {
      const refused = action('norte', verb);
      expect(isDisabled(refused)).withContext(verb).toBeTrue();
      expect(textOf(document.getElementById(refused.getAttribute('aria-describedby')!))).toBe(why);
      click(refused);
      expect(toasts()).withContext(verb).toContain(why);
    }
    expect(el.querySelector('[role=dialog]')).toBeNull();
    expect(ask).not.toHaveBeenCalled();
    rest();
  }));

  describe('"Suspender"', () => {
    it('asks, with how many people are left out, and "Reactivar" does not', fakeAsync(() => {
      open(norte, { ...sur, members: 5 });
      click(action('sur', 'Suspender'));
      const [question] = ask.calls.mostRecent().args;
      expect(question.title).toBe('¿Suspender el espacio «Equipo Sur»?');
      expect(question.message).toBe('5 miembros no podrán entrar hasta que lo reactives, incluido su asistente si tiene uno. No se borra nada.');

      const sent = http.expectOne({ method: 'PATCH', url: '/api/admin/spaces/12' });
      expect(sent.request.body).toEqual({ status: 'SUSPENDED' });
      sent.flush(sur);
      render();
      listed(norte, { ...sur, status: 'SUSPENDED' });
      expect(toasts()).toEqual(['Espacio suspendido']);

      // Nobody loses anything with it.
      ask.calls.reset();
      click(action('sur', 'Reactivar'));
      expect(ask).not.toHaveBeenCalled();
      const back = http.expectOne({ method: 'PATCH', url: '/api/admin/spaces/12' });
      expect(back.request.body).toEqual({ status: 'ACTIVE' });
      back.flush(sur);
      render();
      listed(norte, sur);
      rest();
    }));

    it('does nothing with a no', fakeAsync(() => {
      // Nobody is in it, its assistant neither.
      open(norte, { ...sur, members: 0 });
      ask.and.resolveTo(false);
      click(action('sur', 'Suspender'));
      expect(ask.calls.mostRecent().args[0].message).toBe('Nadie podrá entrar hasta que lo reactives. No se borra nada.');
      http.expectNone({ method: 'PATCH' });
    }));
  });

  describe('"Eliminar"', () => {
    it('has the name typed in a dialog that counts what is lost now, and lists the space on its way out until it is gone', fakeAsync(() => {
      open(norte, sur);
      click(action('sur', 'Eliminar'));
      // The counts of now, and not the ones of when the page was opened.
      listed(norte, { ...sur, cases: 8 });
      expect(textOf(find('[role=dialog]'))).toContain('8 casos, con sus observaciones');

      type(find('#delete-space-name'), 'Equipo Sur');
      click(button('Eliminar espacio', find('[role=dialog]')));
      http.expectOne({ method: 'DELETE', url: '/api/admin/spaces/12' }).flush({ ...sur, deleting: true }, { status: 202, statusText: 'Accepted' });
      render();

      expect(el.querySelector('[role=dialog]')).toBeNull();
      expect(toasts()).toEqual(['El espacio «Equipo Sur» se está eliminando']);
      expect(textOf(row('sur'))).toContain('Eliminando…');
      expect(row('sur').querySelector('button, input')).toBeNull();
      expect(document.activeElement).toBe(find('h1'));

      tick(DELETING_POLL_MS);
      listed(norte, { ...sur, deleting: true });
      tick(DELETING_POLL_MS);
      listed(norte);
      expect(el.querySelector('[data-space="sur"]')).toBeNull();
      expect(toasts()).toContain('Se eliminó el espacio «Equipo Sur»');
      // And no more questions after that.
      tick(DELETING_POLL_MS * 3);
      http.expectNone('/api/admin/spaces');
      rest();
    }));

    it('goes on asking when a read fails on the way, and stops when the page is left', fakeAsync(() => {
      open(norte, { ...sur, deleting: true });
      tick(DELETING_POLL_MS);
      listRead().flush(null, DOWN);
      render();
      tick(DELETING_POLL_MS);
      listed(norte, { ...sur, deleting: true });

      fixture.destroy();
      tick(DELETING_POLL_MS * 2);
      http.expectNone('/api/admin/spaces');
      rest();
    }));
  });

  it('enters a space as the selector does, in a document of its own', fakeAsync(() => {
    open(norte, sur);
    const enter = action('sur', 'Entrar');
    click(enter);
    expect(textOf(enter)).toBe('Entrando…');
    const sent = http.expectOne({ method: 'POST', url: '/api/auth/space' });
    expect(sent.request.body).toEqual({ slug: 'sur' });
    sent.flush(memberOf('sur', { superadmin: true }));
    render();
    expect(opened).toHaveBeenCalledOnceWith('/o/sur/casos');
    // While the new document comes nothing can be pressed again.
    expect(isDisabled(enter)).toBeTrue();
  }));

  it('says why it could not enter', fakeAsync(() => {
    open(norte, sur);
    click(action('sur', 'Entrar'));
    http.expectOne('/api/auth/space').flush(GONE, NOT_FOUND);
    render();
    listed(norte);
    expect(toasts()).toEqual([GONE.message]);
    expect(isDisabled(action('norte', 'Entrar'))).toBeFalse();
    rest();
  }));
});
