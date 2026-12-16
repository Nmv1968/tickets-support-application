import { ChangeDetectionStrategy, Component } from '@angular/core';
import type { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import type { SessionUser } from '../core/api';
import { Auth } from '../core/auth';
import { Confirm } from '../core/confirm';
import { Theme } from '../core/theme';
import { httpTestBed } from '../testing/http';
import { nextTask } from '../testing/screen';
import { textOf } from '../testing/text';
import { memberOf, sessionUser, withoutSpace } from '../testing/users';
import { resizeScreen } from '../testing/viewport';
import { ConsoleShell } from './console-shell';

@Component({ changeDetection: ChangeDetectionStrategy.OnPush, template: '<h1>Pantalla</h1>' })
class Screen {}

describe('ConsoleShell', () => {
  let http: HttpTestingController;
  let fixture: ComponentFixture<ConsoleShell>;
  let el: HTMLElement;

  async function open(user: SessionUser): Promise<void> {
    http = httpTestBed(provideRouter([{ path: '**', component: Screen }]));
    TestBed.inject(Auth).user.set(user);
    await TestBed.inject(Router).navigateByUrl('/consola/espacios');
    fixture = TestBed.createComponent(ConsoleShell);
    el = fixture.nativeElement as HTMLElement;
    await show();
  }

  async function show(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  // Nothing of a space is asked for: no catalogs, no bell, no live updates. Only what there is to be warned of in the installation.
  afterEach(() => {
    http.match('/api/admin/alerts');
    http.verify();
  });

  const seen = (element: HTMLElement): boolean => element.getClientRects().length > 0;
  /** What the Tab key stops at, in the order it does, by what each one is called. */
  const stops = (): string[] =>
    Array.from(el.querySelectorAll<HTMLElement>('a[href], button'))
      .filter(seen)
      .map((stop) => stop.getAttribute('aria-label') ?? textOf(stop));
  const superadmin = memberOf('norte', { superadmin: true, role: 'ADMIN' });

  it('has its screens, the way out and who is there, on any screen', async () => {
    await open(superadmin);
    const theme = TestBed.inject(Theme).dark() ? 'Tema claro' : 'Tema oscuro';
    const screens = ['Espacios', 'Usuarios', 'Asistentes', 'Auditoría'];

    resizeScreen(1280, 720);
    expect(stops()).toEqual(['Saltar al contenido', ...screens, 'Elegir un espacio', theme, 'Salir']);
    expect(textOf(el.querySelector('[data-user]'))).toContain('Ana');
    resizeScreen(390, 844);
    expect(stops()).toEqual(['Saltar al contenido', 'Elegir un espacio', theme, 'Salir', ...screens]);
    // Over the screen and not after it, which would be a long way down.
    resizeScreen(740, 360);
    expect(stops()).toEqual(['Saltar al contenido', 'Elegir un espacio', theme, 'Salir', ...screens]);
    const nav = Array.from(el.querySelectorAll<HTMLElement>('nav')).filter(seen);
    expect(nav.length).toBe(1);
    expect(nav[0].getBoundingClientRect().bottom).toBeLessThanOrEqual(el.querySelector('main')!.getBoundingClientRect().top);
  });

  it('marks the screen that is open', async () => {
    await open(superadmin);
    const current = (): string[] => Array.from(el.querySelectorAll('aside [aria-current=page]'), textOf);
    expect(current()).toEqual(['Espacios']);

    el.querySelector<HTMLAnchorElement>('aside a[href="/consola/usuarios"]')!.click();
    await show();
    expect(current()).toEqual(['Usuarios']);
  });

  it('says next to Auditoría how many alerts are new, and nothing while there are none', async () => {
    await open(superadmin);
    /** The link as a screen reader says it. */
    const audit = (menu: string): string => {
      const link = el.querySelector(`${menu} a[href="/consola/auditoria"]`)!.cloneNode(true) as HTMLElement;
      for (const hidden of Array.from(link.querySelectorAll('[aria-hidden=true]'))) hidden.remove();
      return textOf(link);
    };
    expect([audit('aside'), audit('nav.md\\:hidden')]).toEqual(['Auditoría', 'Auditoría']);

    http.expectOne('/api/admin/alerts').flush({ items: [], unread: 2 });
    await nextTask();
    await show();
    expect([audit('aside'), audit('nav.md\\:hidden')]).toEqual(['Auditoría 2 sin leer', 'Auditoría 2 sin leer']);
    expect(textOf(el.querySelector('nav.md\\:hidden [aria-hidden=true].bg-danger-fill'))).toBe('2');
  });

  // Nothing of the console may name the space of the tab.
  it('leaves the space the superadmin was in, and has the way to choose one', async () => {
    await open(superadmin);
    expect(TestBed.inject(Auth).user()?.space).toBeNull();
    expect(el.querySelector('aside a[href="/espacios"]')).not.toBeNull();
  });

  it('goes back to the cases of the only space there is', async () => {
    await open(sessionUser({ superadmin: true, role: 'ADMIN' }));
    expect(TestBed.inject(Auth).user()?.space?.slug).toBe('espacio-1');
    expect(textOf(el.querySelector('aside a[href="/casos"]'))).toBe('Volver a los casos');
    expect(el.querySelector('a[href="/espacios"]')).toBeNull();
  });

  it('starts with the focus on the screen: what had it is gone', async () => {
    await open(withoutSpace({ superadmin: true }));
    expect(document.activeElement).toBe(el.querySelector('main'));
  });

  it('leaves the focus at the top of the page on the first screen of a tab, and not on the ones after', async () => {
    http = httpTestBed(provideRouter([{ path: 'consola', component: ConsoleShell, children: [{ path: 'espacios', component: Screen }] }, { path: '**', component: Screen }]));
    TestBed.inject(Auth).user.set(withoutSpace({ superadmin: true }));
    const harness = await RouterTestingHarness.create('/consola/espacios');
    await harness.fixture.whenStable();
    expect(document.activeElement).toBe(document.body);

    await harness.navigateByUrl('/espacios');
    await harness.navigateByUrl('/consola/espacios');
    await harness.fixture.whenStable();
    expect(document.activeElement).toBe(harness.routeNativeElement!.querySelector('main'));
  });

  it('draws the question a screen asks', async () => {
    await open(superadmin);
    const answer = TestBed.inject(Confirm).ask({ title: '¿Suspender el espacio «Equipo Norte»?', confirmLabel: 'Suspender' });
    await show();
    const question = el.querySelector('[role=alertdialog]')!;
    expect(question.textContent).toContain('¿Suspender el espacio «Equipo Norte»?');
    Array.from(question.querySelectorAll('button')).find((button) => textOf(button) === 'Suspender')!.click();
    expect(await answer).toBeTrue();
  });

  it('fits the smallest screen', async () => {
    await open(withoutSpace({ superadmin: true, name: 'ÑanduríQuíntupleZafiroDeLaSierraYDeLaCosta' }));
    for (const [width, height] of [
      [320, 200],
      [320, 568],
      [768, 600],
    ]) {
      resizeScreen(width, height);
      for (const part of Array.from(el.querySelectorAll<HTMLElement>('header *, nav *, aside *')).filter(seen)) {
        expect(part.getBoundingClientRect().right).withContext(`${width} × ${height}`).toBeLessThanOrEqual(width);
      }
    }
  });
});
