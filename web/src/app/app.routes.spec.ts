import type { Route } from '@angular/router';
import { routes } from './app.routes';
import { superadminGuard } from './core/space-guards';
import { unsavedChangesGuard } from './core/unsaved-changes';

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

  // Of no space: the same address in an installation with one and with several.
  it('have the console at one address, with its three screens, all loaded with it and only for superadmins', () => {
    const [found, ...more] = routes.filter((route) => route.path === 'consola');
    expect(more).toEqual([]);
    expect(found.canActivate).toEqual([superadminGuard]);
    expect(found.loadComponent).toBeDefined();
    expect(found.children?.filter((route) => route.loadComponent).map(({ path, title }) => [path, title])).toEqual([
      ['espacios', 'Espacios · Consola · Soporte'],
      ['usuarios', 'Usuarios · Consola · Soporte'],
      ['asistentes', 'Asistentes · Consola · Soporte'],
    ]);
    expect(found.children?.find((route) => route.path === '')?.redirectTo).toBe('espacios');
  });

  // Only the login is for anyone. What each guard does is in space-guards.spec.ts.
  it('let nobody into a screen without its guard', () => {
    const open = routes.filter((route) => !route.canActivate && !route.redirectTo && route.path !== '**').map((route) => route.path);
    expect(open).toEqual(['login']);
  });
});
