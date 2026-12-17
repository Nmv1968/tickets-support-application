import { TestBed } from '@angular/core/testing';
import { ActivatedRouteSnapshot, convertToParamMap, provideRouter } from '@angular/router';
import type { CanActivateFn, Route, RouterStateSnapshot } from '@angular/router';
import { routes } from './app.routes';
import type { Permission } from './core/api';
import { Auth, ROLE_PERMISSIONS } from './core/auth';
import { SCREENS } from './core/screens';
import { superadminGuard } from './core/space-guards';
import { unsavedChangesGuard } from './core/unsaved-changes';
import { httpTestBed } from './testing/http';
import { sessionWith } from './testing/space';

// The case form opens on two screens. The Back button of the browser does not close the form:
// it takes away the screen the form is on, and only the guard of that route asks first. What
// the guard does is in unsaved-changes.spec.ts; this is that the routes of the app have it.
describe('The routes of the app', () => {
  /** The screens under an address: without a space, and in one. */
  const screensOf = (parent: string): Route[] => routes.filter((route) => route.path === parent).flatMap((route) => route.children ?? []);

  for (const parent of ['', 'o/:slug']) {
    for (const path of ['casos', 'tablero']) {
      it(`ask about the unsaved changes of the case form before "${parent}/${path}" is left`, () => {
        expect(screensOf(parent).find((route) => route.path === path)?.canDeactivate).toContain(unsavedChangesGuard);
      });
    }
  }

  it('have the same screens with the space in the address and without it', () => {
    const paths = (parent: string): (string | undefined)[] =>
      screensOf(parent)
        .filter((route) => route.loadComponent)
        .map((route) => route.path);
    expect(paths('')).toEqual(['casos', 'tablero', 'dashboard', 'configuracion']);
    expect(paths('o/:slug')).toEqual(paths(''));
  });

  // The menu has no link to a screen the role of the person does not open, and its address takes them to
  // another one. What the guard does is in space-guards.spec.ts; this is that each screen asks for what SCREENS says.
  it('ask, before each screen, for the permission the menu goes by', () => {
    httpTestBed(provideRouter([]));
    const auth = TestBed.inject(Auth);
    const snapshot = { queryParamMap: convertToParamMap({}) } as ActivatedRouteSnapshot;
    const enters = (route: Route, permissions: readonly Permission[]): boolean => {
      auth.user.set(sessionWith(permissions));
      return (route.canActivate ?? []).every((guard) => TestBed.runInInjectionContext(() => (guard as CanActivateFn)(snapshot, {} as RouterStateSnapshot)) === true);
    };
    for (const parent of ['', 'o/:slug']) {
      for (const { path, needs } of SCREENS) {
        const route = screensOf(parent).find((screen) => `/${screen.path}` === path)!;
        const without = ROLE_PERMISSIONS.ADMIN.filter((permission) => permission !== needs);
        expect(enters(route, without)).withContext(path).toBe(needs === null);
        expect(enters(route, needs ? [needs] : [])).withContext(path).toBeTrue();
      }
    }
  });

  // Of no space: the same address in an installation with one and with several.
  it('have the console at one address, with its four screens and the one that imports a space, all loaded with it and only for superadmins', () => {
    const [found, ...more] = routes.filter((route) => route.path === 'consola');
    expect(more).toEqual([]);
    expect(found.canActivate).toEqual([superadminGuard]);
    expect(found.loadComponent).toBeDefined();
    expect(found.children?.filter((route) => route.loadComponent).map(({ path, title }) => [path, title])).toEqual([
      ['espacios', 'Espacios · Consola · Soporte'],
      ['espacios/importar', 'Importar instalación · Consola · Soporte'],
      ['usuarios', 'Usuarios · Consola · Soporte'],
      ['asistentes', 'Asistentes · Consola · Soporte'],
      ['auditoria', 'Auditoría · Consola · Soporte'],
    ]);
    expect(found.children?.find((route) => route.path === '')?.redirectTo).toBe('espacios');
  });

  // Only the login is for anyone. What each guard does is in space-guards.spec.ts.
  it('let nobody into a screen without its guard', () => {
    const open = routes.filter((route) => !route.canActivate && !route.redirectTo && route.path !== '**').map((route) => route.path);
    expect(open).toEqual(['login']);
  });
});
