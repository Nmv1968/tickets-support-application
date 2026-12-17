import type { HttpTestingController, TestRequest } from '@angular/common/http/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { TestBed, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { Assignee, UserName } from '../../core/api';
import { Confirm } from '../../core/confirm';
import { TOAST_MS, Toast } from '../../core/toast';
import { answerCatalogs } from '../../testing/catalogs';
import type { CatalogsAnswer } from '../../testing/catalogs';
import { httpTestBed } from '../../testing/http';
import { buttonIn, isDisabled, screenOf, toasts } from '../../testing/screen';
import { textOf } from '../../testing/text';
import { listedUser } from '../../testing/users';
import { ASSIGNEES, COMPANIES, NamedCatalogTab } from './named-catalog-tab';
import type { NamedCatalog, NamedEntry } from './named-catalog-tab';

const REFUSED = { status: 409, statusText: 'Conflict' };

/**
 * One catalog of names as the tab shows it: what the server has and answers, what the person
 * types, and what the tab says, in its words. The same tests go through each one.
 */
interface Case {
  title: string;
  catalog: NamedCatalog;
  url: string;
  fieldId: string;
  /** The label of the field of a new name. Followed by the name, it names the field of each row. */
  nameLabel: string;
  maxLength: number;
  /** Three entries: the first with cases, the second without, the third inactive and with one. */
  entries: [NamedEntry, NamedEntry, NamedEntry];
  /** The read of the shared catalogs with these entries in their place. */
  answer: (entries: NamedEntry[]) => CatalogsAnswer;
  inactive: string;
  /** What a row says between its name and its cases: the switch of the user, where the entries may have one. */
  beforeCases: string[];
  empty: string;
  help: string;
  /** A new name as typed, and as it is sent. */
  typed: string;
  sent: string;
  /** The name of the first entry written in other capitals, which the server refuses as taken. */
  taken: string;
  takenMessage: string;
  /** The second entry renamed, as typed and as sent. */
  renameTyped: string;
  renamed: string;
  toasts: { added: string; deactivated: string; activated: string; removed: string };
  inUse: string;
  /** The accessible name of the trash of the second entry, and the question it asks. */
  removeLabel: string;
  question: string;
  /** What the server says when it refuses to delete the second entry, which got a case meanwhile. */
  removeRefused: string;
}

// A user with the name of a responsible, and no link between them: a name alike links nothing.
const userAna = listedUser();

const CASES: Case[] = [
  {
    title: 'the client companies (Empresas)',
    catalog: COMPANIES,
    url: '/api/companies',
    fieldId: 'company-name',
    nameLabel: 'Nombre de la empresa',
    // The server stores up to 200 characters.
    maxLength: 200,
    entries: [
      { id: 1, name: 'Acme', active: true, tickets: 3 },
      { id: 2, name: 'Bodega Sur', active: true, tickets: 0 },
      { id: 3, name: 'Zeta', active: false, tickets: 1 },
    ],
    answer: (companies) => ({ companies }),
    inactive: 'Inactiva',
    // A company is not a person: none is the user of anybody.
    beforeCases: [],
    empty: 'No hay empresas. Agrega arriba las que reportan casos.',
    help: 'Al cambiar el nombre de una empresa, sus casos pasan a mostrar el nuevo. Una empresa inactiva ya no aparece al registrar casos, pero conserva los que tiene. Solo se puede eliminar una empresa sin casos.',
    typed: '  Ferretería El Tornillo ',
    sent: 'Ferretería El Tornillo',
    taken: 'acme',
    takenMessage: 'Ya existe una empresa con ese nombre',
    // The cases of the company show the new name from then on: that is the server's doing.
    renameTyped: ' Bodega del Sur ',
    renamed: 'Bodega del Sur',
    toasts: { added: 'Empresa agregada', deactivated: 'Empresa desactivada', activated: 'Empresa activada', removed: 'Empresa eliminada' },
    // Its cases would be left without a company: the way out is to deactivate it.
    inUse: 'Tiene casos: desactívala o cambia la empresa de sus casos',
    removeLabel: 'Eliminar Bodega Sur',
    question: '¿Eliminar la empresa «Bodega Sur»?',
    removeRefused: 'Bodega Sur tiene 1 caso. Desactívala para que no aparezca en los casos nuevos, o cambia la empresa de sus casos antes de eliminarla.',
  },
  {
    title: 'the responsibles (Responsables)',
    catalog: ASSIGNEES,
    url: '/api/assignees',
    fieldId: 'assignee-name',
    nameLabel: 'Nombre del responsable',
    maxLength: 80,
    entries: [
      { id: 1, name: 'Ana', active: true, tickets: 3 },
      { id: 2, name: 'José Pérez', active: true, tickets: 0 },
      { id: 3, name: 'Zoe', active: false, tickets: 1 },
    ],
    answer: (assignees) => ({ users: [userAna], assignees }),
    inactive: 'Inactivo',
    beforeCases: ['Usuario del sistema'],
    empty: 'No hay responsables. Agrega arriba a quienes atienden los casos.',
    // What the user of a responsible gets is said too. Nothing about "Cliente": that used to be an
    // option of every case, and now a team that wants it adds it here.
    help: 'Un responsable inactivo ya no aparece al registrar o reasignar casos, pero conserva los que tiene. Solo se puede eliminar a quien no tiene casos. Si el responsable es una persona que entra al sistema, activa «Usuario del sistema» y elige su usuario: verá «Mis casos» y un aviso en la campana cuando otra persona le asigne un caso. Cada usuario puede ser el de un solo responsable.',
    typed: '  Luis Ñáñez ',
    sent: 'Luis Ñáñez',
    taken: 'ana',
    takenMessage: 'Ya existe un responsable con ese nombre',
    renameTyped: ' José P. ',
    renamed: 'José P.',
    toasts: { added: 'Responsable agregado', deactivated: 'Responsable desactivado', activated: 'Responsable activado', removed: 'Responsable eliminado' },
    // Their cases would be left without a responsible: the way out is to deactivate them.
    inUse: 'Tiene casos asignados: desactívalo o reasigna sus casos',
    removeLabel: 'Eliminar a José Pérez',
    question: '¿Eliminar al responsable «José Pérez»?',
    removeRefused: 'José Pérez tiene 1 caso asignado. Desactívalo para que no aparezca en los casos nuevos, o reasigna sus casos antes de eliminarlo.',
  },
];

// The tab with the real Api and the real shared catalogs: the tests act on its controls and look
// at the requests that leave and at what the list shows.
for (const c of CASES) {
  describe(`NamedCatalogTab, ${c.title} in Configuración`, () => {
    let http: HttpTestingController;
    let fixture: ComponentFixture<NamedCatalogTab>;
    let el: HTMLElement;
    const [first, second, third] = c.entries;

    beforeEach(() => {
      http = httpTestBed(provideRouter([]));
    });

    // Also catches a write nobody expected: any request left unanswered fails the test.
    afterEach(() => http.verify());

    function render(): void {
      fixture.detectChanges();
      flushMicrotasks();
    }

    function settle(): void {
      tick();
      render();
    }

    /** Answers the read of the shared catalogs, which every arrival and every write ends with. */
    function catalogs(entries: NamedEntry[]): void {
      answerCatalogs(http, c.answer(entries));
      settle();
    }

    function open(entries: NamedEntry[] = c.entries): void {
      fixture = TestBed.createComponent(NamedCatalogTab);
      fixture.componentRef.setInput('catalog', c.catalog);
      el = fixture.nativeElement as HTMLElement;
      render();
      catalogs(entries);
    }

    const { click, type, button } = screenOf(() => el, render);
    const rows = (): HTMLElement[] => [...el.querySelectorAll<HTMLElement>('.card.divide-y > div')];
    const nameOf = (row: HTMLElement): HTMLInputElement => row.querySelector('input')!;
    const trash = (row: HTMLElement): HTMLButtonElement => row.querySelector<HTMLButtonElement>('button[aria-label^="Eliminar"]')!;
    const newName = (): HTMLInputElement => el.querySelector<HTMLInputElement>(`#${c.fieldId}`)!;
    const add = (): HTMLButtonElement => el.querySelector<HTMLButtonElement>('form button[type="submit"]')!;
    const write = (method: string, url: string): TestRequest => http.expectOne({ method, url });

    /** The question on screen, which the shell draws as a dialog. */
    const asked = (): unknown => TestBed.inject(Confirm).current();

    /** The person answers it. */
    function answer(confirmed: boolean): void {
      TestBed.inject(Confirm).answer(confirmed);
      render();
    }

    it('lists each entry with the cases it has, and says which are inactive', fakeAsync(() => {
      open();

      expect(rows().map((row) => nameOf(row).value)).toEqual(c.entries.map((entry) => entry.name));
      // What each row says after the name: cases, state and what can be done.
      const said = (row: HTMLElement): string[] => [...row.querySelectorAll('span:not([hidden]), button')].map((item) => textOf(item)).filter(Boolean);
      expect(rows().map(said)).toEqual([
        [...c.beforeCases, '3 casos', 'Desactivar'],
        [...c.beforeCases, '0 casos', 'Desactivar'],
        [...c.beforeCases, '1 caso', c.inactive, 'Activar'],
      ]);
      expect(el.querySelector(`label[for=${c.fieldId}]`)!.textContent!.trim()).toBe(c.nameLabel);
      expect(nameOf(rows()[0]).getAttribute('aria-label')).toBe(`${c.nameLabel} ${first.name}`);
    }));

    // Read for a role that may not know it, before another one came to the session.
    it('says no number where the catalogs have none, until it is read', fakeAsync(() => {
      open(c.entries.map(({ id, name, active }) => ({ id, name, active })));

      expect(el.textContent).not.toContain('undefined');
      expect([...el.querySelectorAll('.card.divide-y span.text-xs')]).toEqual([]);
      expect(rows().map((row) => isDisabled(trash(row)))).toEqual([false, false, false]);
    }));

    // An inactive row was drawn at 60 % opacity: its badge, its count and its enabled "Activar" fell
    // under the contrast text needs. It says so in its badge, with its name in the softer colour.
    it('draws an inactive entry as readable as the others, and names each button with its entry', fakeAsync(() => {
      open();
      const inactive = rows()[2];

      expect(getComputedStyle(inactive).opacity).toBe('1');
      expect(nameOf(inactive).classList).toContain('text-muted');
      expect(nameOf(rows()[0]).classList).not.toContain('text-muted');
      const toggles = rows().map((row) => buttonIn(row, row === inactive ? 'Activar' : 'Desactivar').getAttribute('aria-label'));
      expect(toggles).toEqual(c.entries.map((entry) => `${entry.active ? 'Desactivar' : 'Activar'} ${entry.name}`));
    }));

    it('explains what renaming, deactivating and deleting do', fakeAsync(() => {
      open();

      const help = el.querySelector('p.text-xs')!.textContent!.replace(/\s+/g, ' ').trim();
      expect(help).toBe(c.help);
    }));

    it('invites to add the first one when there is none', fakeAsync(() => {
      open([]);

      expect(el.textContent).toContain(c.empty);
    }));

    describe('Agregar', () => {
      it('needs a name', fakeAsync(() => {
        open();

        expect(isDisabled(add())).toBeTrue();
        type(newName(), '   ');
        expect(isDisabled(add())).toBeTrue();
        type(newName(), c.sent);
        expect(isDisabled(add())).toBeFalse();
      }));

      it('takes names as long as the server stores', fakeAsync(() => {
        open();

        expect(newName().maxLength).toBe(c.maxLength);
        expect(nameOf(rows()[0]).maxLength).toBe(c.maxLength);
      }));

      it('sends the name alone, shows the new entry and leaves the field ready for the next one', fakeAsync(() => {
        open();
        type(newName(), c.typed);
        click(add());

        const save = write('POST', c.url);
        expect(save.request.body).toEqual({ name: c.sent });
        const added: NamedEntry = { id: 9, name: c.sent, active: true, tickets: 0 };
        save.flush(added);
        settle();
        catalogs([first, second, added, third]);

        expect(rows().map((row) => nameOf(row).value)).toEqual([first.name, second.name, c.sent, third.name]);
        expect(newName().value).toBe('');
        expect(toasts()).toEqual([c.toasts.added]);
        tick(3000);
      }));

      it('keeps the name typed when the server refuses it, and says why', fakeAsync(() => {
        open();
        type(newName(), c.taken);
        click(add());

        write('POST', c.url).flush({ message: c.takenMessage }, REFUSED);
        settle();
        catalogs(c.entries);

        expect(newName().value).toBe(c.taken);
        expect(toasts()).toEqual([c.takenMessage]);
        tick(6000);
      }));

      it('does not send the same name twice while the first one is on its way', fakeAsync(() => {
        open();
        type(newName(), c.sent);
        click(add());

        expect(isDisabled(add())).toBeTrue();
        newName().form!.dispatchEvent(new Event('submit'));
        render();

        // Exactly one POST: `expectOne` fails on two.
        write('POST', c.url).flush({ id: 9, name: c.sent, active: true, tickets: 0 });
        settle();
        catalogs(c.entries);
        tick(3000);
      }));
    });

    describe('a name edited in the list', () => {
      it('is saved when the field is left', fakeAsync(() => {
        open();
        type(nameOf(rows()[1]), c.renameTyped, 'change');

        const save = write('PATCH', `${c.url}/2`);
        expect(save.request.body).toEqual({ name: c.renamed });
        save.flush({ ...second, name: c.renamed });
        settle();
        catalogs([first, { ...second, name: c.renamed }, third]);

        expect(nameOf(rows()[1]).value).toBe(c.renamed);
        expect(toasts()).toEqual(['Nombre actualizado']);
        tick(3000);
      }));

      it('goes back to the name the entry has when the server refuses it', fakeAsync(() => {
        open();
        type(nameOf(rows()[1]), first.name, 'change');

        write('PATCH', `${c.url}/2`).flush({ message: c.takenMessage }, REFUSED);
        settle();
        catalogs(c.entries);

        expect(nameOf(rows()[1]).value).toBe(second.name);
        expect(toasts()).toEqual([c.takenMessage]);
        tick(6000);
      }));

      it('left empty or unchanged sends nothing, and the name stays', fakeAsync(() => {
        open();

        type(nameOf(rows()[1]), '   ', 'change');
        settle();
        expect(nameOf(rows()[1]).value).toBe(second.name);

        type(nameOf(rows()[1]), ` ${second.name} `, 'change');
        settle();
        expect(nameOf(rows()[1]).value).toBe(second.name);
      }));
    });

    describe('Desactivar and Activar', () => {
      it('take an entry out of the lists for new cases and put it back', fakeAsync(() => {
        open();

        click(button('Desactivar', rows()[0]));
        const off = write('PATCH', `${c.url}/1`);
        expect(off.request.body).toEqual({ active: false });
        off.flush({ ...first, active: false });
        settle();
        catalogs([second, { ...first, active: false }, third]);
        expect(toasts()).toEqual([c.toasts.deactivated]);

        click(button('Activar', rows()[2]));
        const on = write('PATCH', `${c.url}/3`);
        expect(on.request.body).toEqual({ active: true });
        on.flush({ ...third, active: true });
        settle();
        catalogs([second, third, { ...first, active: false }]);
        expect(toasts()).toEqual([c.toasts.deactivated, c.toasts.activated]);
        tick(3000);
      }));
    });

    describe('Eliminar', () => {
      it('is not offered for an entry with cases, and says what to do instead', fakeAsync(() => {
        open();

        expect(isDisabled(trash(rows()[0]))).toBeTrue();
        expect(trash(rows()[0]).title).toBe(c.inUse);
        expect(isDisabled(trash(rows()[2]))).toBeTrue();
        expect(isDisabled(trash(rows()[1]))).toBeFalse();
        expect(trash(rows()[1]).getAttribute('aria-label')).toBe(c.removeLabel);
      }));

      // The reason was only the tooltip of a disabled button, which neither a keyboard nor a finger reaches.
      it('stays within reach of the keyboard where it cannot be used, and says why to who hears it', fakeAsync(() => {
        open();
        const inUse = trash(rows()[0]);

        expect(inUse.disabled).toBeFalse();
        expect(textOf(el.querySelector(`#${inUse.getAttribute('aria-describedby')}`))).toBe(c.inUse);
        expect(trash(rows()[1]).getAttribute('aria-describedby')).toBeNull();
        // Pressed all the same, it asks nothing and sends nothing (http.verify after each test).
        inUse.click();
        render();
        expect(document.querySelector('[role=alertdialog]')).toBeNull();
        tick(TOAST_MS.error);
      }));

      // Pressed, it did nothing: why was only in its title, under a mouse that stays on it, and in its description, for who hears it.
      it('says why in a toast when it is pressed where it cannot be used, as the API would refuse it', fakeAsync(() => {
        open();
        trash(rows()[0]).click();
        render();
        expect(toasts()).toEqual([c.inUse]);
        expect(TestBed.inject(Toast).items()[0].kind).toBe('error');

        // An entry without cases asks first, and says nothing of the kind.
        click(trash(rows()[1]));
        expect(asked()).toBeTruthy();
        answer(false);
        expect(toasts()).toEqual([c.inUse]);
        tick(TOAST_MS.error);
      }));

      // The trash is next to "Desactivar", and what it does cannot be undone.
      it('asks first, naming the entry, and sends nothing until the person says yes', fakeAsync(() => {
        open();
        click(trash(rows()[1]));

        expect(asked()).toEqual(jasmine.objectContaining({ title: c.question, confirmLabel: 'Eliminar', danger: true }));
        http.expectNone({ method: 'DELETE', url: `${c.url}/2` });
        answer(false);
      }));

      it('confirmed, removes an entry without cases from the list', fakeAsync(() => {
        open();
        click(trash(rows()[1]));
        answer(true);

        write('DELETE', `${c.url}/2`).flush(null);
        settle();
        catalogs([first, third]);

        expect(rows().map((row) => nameOf(row).value)).toEqual([first.name, third.name]);
        expect(toasts()).toEqual([c.toasts.removed]);
        tick(3000);
      }));

      // No DELETE leaves: `http.verify` fails on a request nobody answered.
      it('cancelled, deletes nothing and says nothing', fakeAsync(() => {
        open();
        click(trash(rows()[1]));
        answer(false);

        expect(asked()).toBeNull();
        expect(rows().map((row) => nameOf(row).value)).toEqual(c.entries.map((entry) => entry.name));
        expect(toasts()).toEqual([]);
      }));

      // It got a case from another screen after this list was read.
      it('refused by the server, shows its reason and the list as it is now', fakeAsync(() => {
        open();
        click(trash(rows()[1]));
        answer(true);

        write('DELETE', `${c.url}/2`).flush({ message: c.removeRefused }, REFUSED);
        settle();
        catalogs([first, { ...second, tickets: 1 }, third]);

        expect(toasts()).toEqual([c.removeRefused]);
        expect(isDisabled(trash(rows()[1]))).toBeTrue();
        tick(6000);
      }));
    });
  });
}

// The person who logs in as the user of a responsible has "Mis casos" in the list of cases, and a
// notice in the bell when somebody else assigns them a case. Each user is the user of one responsible.
describe('NamedCatalogTab, the user of each responsible (Configuración > Responsables)', () => {
  let http: HttpTestingController;
  let fixture: ComponentFixture<NamedCatalogTab>;
  let el: HTMLElement;

  // The users of the space as whoever manages them reads them: who is the assistant, who is inactive.
  const ana = listedUser({ id: 1, name: 'Ana' });
  const luis = listedUser({ id: 2, username: 'luis', name: 'Luis' });
  const marta = listedUser({ id: 3, username: 'marta', name: 'Marta' });
  const assistant = listedUser({ id: 4, username: 'asistente', name: 'Asistente', assistant: true, canLogin: false });
  const zoe = listedUser({ id: 5, username: 'zoe', name: 'Zoe', active: false });
  const USERS = [ana, luis, marta, assistant, zoe];

  // Ana Torres is Ana, José Pérez nobody yet, and Pilar, inactive, is Marta.
  const anaTorres: Assignee = { id: 1, name: 'Ana Torres', userId: 1, userName: 'Ana', active: true, tickets: 3 };
  const jose: Assignee = { id: 2, name: 'José Pérez', userId: null, userName: null, active: true, tickets: 0 };
  const pilar: Assignee = { id: 3, name: 'Pilar', userId: 3, userName: 'Marta', active: false, tickets: 1 };
  const ENTRIES = [anaTorres, jose, pilar];

  beforeEach(() => {
    http = httpTestBed(provideRouter([]));
  });

  // Also catches a write nobody expected: any request left unanswered fails the test.
  afterEach(() => http.verify());

  /** A screen update. ngModel writes a changed value into its select right after Angular goes through the page. */
  function render(): void {
    fixture.detectChanges();
    flushMicrotasks();
    fixture.detectChanges();
  }

  function settle(): void {
    tick();
    render();
  }

  /** Answers the read of the shared catalogs, which every arrival and every write ends with. */
  function catalogs(assignees: Assignee[], users: UserName[] = USERS): void {
    answerCatalogs(http, { users, assignees });
    settle();
    // What the row shows once the write is over comes a screen update later (see NamedCatalogTab.link).
    render();
  }

  function open(assignees: Assignee[] = ENTRIES, users: UserName[] = USERS): void {
    fixture = TestBed.createComponent(NamedCatalogTab);
    fixture.componentRef.setInput('catalog', ASSIGNEES);
    el = fixture.nativeElement as HTMLElement;
    render();
    catalogs(assignees, users);
  }

  const { click, chosen, offers, pick, select } = screenOf(() => el, render);
  /** The switch "Usuario del sistema" of a responsible. */
  const switchOf = (name: string): HTMLInputElement => {
    const found = [...el.querySelectorAll<HTMLInputElement>('input[role=switch]')].find((item) => item.getAttribute('aria-label') === `Usuario del sistema: ${name}`);
    if (!found) throw new Error(`No switch for ${name}`);
    return found;
  };
  const hasSelect = (name: string): boolean => [...el.querySelectorAll('ng-select input')].some((input) => input.getAttribute('aria-label') === `Usuario de ${name}`);
  const write = (url: string): TestRequest => http.expectOne({ method: 'PATCH', url });

  it('says in each row whether the responsible has a user, and which one', fakeAsync(() => {
    open();

    expect(ENTRIES.map((entry) => switchOf(entry.name).checked)).toEqual([true, false, true]);
    expect(switchOf('Ana Torres').type).toBe('checkbox');
    // What is read on screen is how its name starts (WCAG 2.5.3).
    expect(textOf(switchOf('Ana Torres').closest('label'))).toBe('Usuario del sistema');
    expect(chosen('Usuario de Ana Torres')).toEqual(['Ana']);
    expect(chosen('Usuario de Pilar')).toEqual(['Marta']);
    // Nothing to choose until the switch is on.
    expect(hasSelect('José Pérez')).toBeFalse();
  }));

  it('offers the users of the space, but the assistant, the inactive ones and the users of other responsibles', fakeAsync(() => {
    open();
    click(switchOf('José Pérez'));

    // Ana and Marta are already the users of Ana Torres and Pilar.
    expect(offers('Usuario de José Pérez')).toEqual(['Luis']);
    // The user a responsible has is offered to them, and only to them.
    expect(offers('Usuario de Ana Torres')).toEqual(['Ana', 'Luis']);
    expect(offers('Usuario de Pilar')).toEqual(['Luis', 'Marta']);
  }));

  // Whoever does not manage the users reads only their names: the server refuses the assistant and the inactive ones.
  it('offers every user of the list when it has only their names', fakeAsync(() => {
    open(ENTRIES, USERS.map(({ id, name }) => ({ id, name })));
    click(switchOf('José Pérez'));

    expect(offers('Usuario de José Pérez')).toEqual(['Luis', 'Asistente', 'Zoe']);
  }));

  // The link stays when the person leaves the space: their name comes with the responsible.
  it('names the user of a responsible who is no longer in the space, and says so', fakeAsync(() => {
    open([{ ...anaTorres, userId: 9, userName: 'Rosa Díaz' }, jose]);

    expect(chosen('Usuario de Ana Torres')).toEqual(['Rosa Díaz (ya no está en el espacio)']);
    expect(offers('Usuario de Ana Torres')).toEqual(['Ana', 'Luis', 'Marta', 'Rosa Díaz (ya no está en el espacio)']);
    click(switchOf('José Pérez'));
    expect(offers('Usuario de José Pérez')).toEqual(['Ana', 'Luis', 'Marta']);
  }));

  it('turned on, stores nothing until a user is chosen, and then links that one', fakeAsync(() => {
    open();
    click(switchOf('José Pérez'));

    expect(switchOf('José Pérez').checked).toBeTrue();
    expect(chosen('Usuario de José Pérez')).toEqual([]);
    http.expectNone({ method: 'PATCH' });

    pick('Usuario de José Pérez', 'Luis');
    const save = write('/api/assignees/2');
    expect(save.request.body).toEqual({ userId: 2 });
    save.flush({ ...jose, userId: 2, userName: 'Luis' });
    settle();
    catalogs([anaTorres, { ...jose, userId: 2, userName: 'Luis' }, pilar]);

    expect(toasts()).toEqual(['Usuario de José Pérez: Luis']);
    expect(switchOf('José Pérez').checked).toBeTrue();
    expect(chosen('Usuario de José Pérez')).toEqual(['Luis']);
    tick(3000);
  }));

  it('turned off before a user is chosen, sends nothing', fakeAsync(() => {
    open();
    click(switchOf('José Pérez'));
    click(switchOf('José Pérez'));

    expect(switchOf('José Pérez').checked).toBeFalse();
    expect(hasSelect('José Pérez')).toBeFalse();
    // No PATCH: `http.verify` fails on a request nobody answered.
  }));

  it('turned off, takes the user away at once', fakeAsync(() => {
    open();
    click(switchOf('Ana Torres'));

    const save = write('/api/assignees/1');
    expect(save.request.body).toEqual({ userId: null });
    // Off while it is stored.
    expect(switchOf('Ana Torres').checked).toBeFalse();
    save.flush({ ...anaTorres, userId: null, userName: null });
    settle();
    catalogs([{ ...anaTorres, userId: null, userName: null }, jose, pilar]);

    expect(switchOf('Ana Torres').checked).toBeFalse();
    expect(hasSelect('Ana Torres')).toBeFalse();
    expect(toasts()).toEqual(['Ana Torres ya no tiene usuario']);
    tick(3000);
  }));

  it('changes the user of a responsible for another one', fakeAsync(() => {
    open();
    pick('Usuario de Ana Torres', 'Luis');

    const save = write('/api/assignees/1');
    expect(save.request.body).toEqual({ userId: 2 });
    save.flush({ ...anaTorres, userId: 2, userName: 'Luis' });
    settle();
    catalogs([{ ...anaTorres, userId: 2, userName: 'Luis' }, jose, pilar]);

    expect(chosen('Usuario de Ana Torres')).toEqual(['Luis']);
    expect(toasts()).toEqual(['Usuario de Ana Torres: Luis']);
    tick(3000);
  }));

  // Another tab linked Luis to somebody else meanwhile.
  it('refused, goes back to the user the responsible has, and says why', fakeAsync(() => {
    open();
    pick('Usuario de Ana Torres', 'Luis');

    write('/api/assignees/1').flush({ message: 'Ese usuario ya es el responsable «Luis Mora».' }, REFUSED);
    settle();
    catalogs(ENTRIES);

    expect(chosen('Usuario de Ana Torres')).toEqual(['Ana']);
    expect(toasts()).toEqual(['Ese usuario ya es el responsable «Luis Mora».']);
    tick(6000);
  }));

  it('refused for a responsible that had none, leaves the switch on with no user chosen', fakeAsync(() => {
    open();
    click(switchOf('José Pérez'));
    pick('Usuario de José Pérez', 'Luis');

    write('/api/assignees/2').flush({ message: 'Ese usuario no puede ser responsable: no es un miembro activo de este espacio.' }, { status: 400, statusText: 'Bad Request' });
    settle();
    catalogs(ENTRIES);

    expect(switchOf('José Pérez').checked).toBeTrue();
    expect(chosen('Usuario de José Pérez')).toEqual([]);
    expect(toasts()).toEqual(['Ese usuario no puede ser responsable: no es un miembro activo de este espacio.']);
    tick(6000);
  }));

  it('turned off and refused, is on again with the user the responsible has', fakeAsync(() => {
    open();
    click(switchOf('Ana Torres'));

    write('/api/assignees/1').flush({ message: 'No hay conexión con el servidor' }, { status: 503, statusText: 'Service Unavailable' });
    settle();
    catalogs(ENTRIES);

    expect(switchOf('Ana Torres').checked).toBeTrue();
    expect(chosen('Usuario de Ana Torres')).toEqual(['Ana']);
    expect(toasts()).toEqual(['No hay conexión con el servidor']);
    tick(6000);
  }));

  // As every write of the tab: one at a time. Meanwhile the switch and the select of every row cannot be
  // used, as its buttons cannot: a second write would not leave, and its row would go back without a word.
  it('stores one link at a time: meanwhile no switch and no select of a row can be used', fakeAsync(() => {
    open();
    pick('Usuario de Ana Torres', 'Luis');
    const first = write('/api/assignees/1');

    for (const name of ['Ana Torres', 'José Pérez', 'Pilar']) expect(isDisabled(switchOf(name))).withContext(name).toBeTrue();
    // The switch keeps the focus, as a button of the row does.
    const pilarSwitch = switchOf('Pilar');
    pilarSwitch.focus();
    click(pilarSwitch);
    expect(document.activeElement).toBe(pilarSwitch);
    click(switchOf('José Pérez'));
    // A select that cannot be used does not open.
    expect(select('Usuario de Pilar').classList).toContain('ng-select-disabled');
    expect(offers('Usuario de Pilar')).toEqual([]);
    expect(offers('Usuario de Ana Torres')).toEqual([]);

    http.expectNone({ method: 'PATCH', url: '/api/assignees/2' });
    http.expectNone({ method: 'PATCH', url: '/api/assignees/3' });
    expect(switchOf('Pilar').checked).toBeTrue();
    expect(chosen('Usuario de Pilar')).toEqual(['Marta']);
    expect(switchOf('José Pérez').checked).toBeFalse();
    expect(hasSelect('José Pérez')).toBeFalse();

    first.flush({ ...anaTorres, userId: 2, userName: 'Luis' });
    settle();
    catalogs([{ ...anaTorres, userId: 2, userName: 'Luis' }, jose, pilar]);
    expect(toasts()).toEqual(['Usuario de Ana Torres: Luis']);
    expect(chosen('Usuario de Ana Torres')).toEqual(['Luis']);

    // Usable again once it is over.
    for (const name of ['Ana Torres', 'José Pérez', 'Pilar']) expect(isDisabled(switchOf(name))).withContext(name).toBeFalse();
    expect(select('Usuario de Pilar').classList).not.toContain('ng-select-disabled');
    click(switchOf('José Pérez'));
    // Luis is now the user of Ana Torres, and Ana is nobody's.
    expect(offers('Usuario de José Pérez')).toEqual(['Ana']);
    tick(3000);
  }));

  // The tab was left, or Configuración, while the link was on its way: it is stored all the same, and nothing breaks.
  it('stores a link when the tab is left before it is answered, without an error', fakeAsync(() => {
    open();
    pick('Usuario de Ana Torres', 'Luis');
    const save = write('/api/assignees/1');
    fixture.destroy();

    save.flush({ ...anaTorres, userId: 2, userName: 'Luis' });
    tick();
    answerCatalogs(http, { users: USERS, assignees: [{ ...anaTorres, userId: 2, userName: 'Luis' }, jose, pilar] });
    tick();

    expect(toasts()).toEqual(['Usuario de Ana Torres: Luis']);
    tick(3000);
  }));

  // Empresas, the other catalog of names, has none of it.
  it('is only for the responsibles', fakeAsync(() => {
    fixture = TestBed.createComponent(NamedCatalogTab);
    fixture.componentRef.setInput('catalog', COMPANIES);
    el = fixture.nativeElement as HTMLElement;
    render();
    answerCatalogs(http, { users: USERS, companies: [{ id: 1, name: 'Acme', active: true, tickets: 0 }] });
    settle();

    expect(el.querySelector('input[role=switch], ng-select')).toBeNull();
    expect(el.textContent).not.toContain('Usuario');
  }));
});
