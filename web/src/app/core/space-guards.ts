import { inject } from '@angular/core';
import { RedirectCommand, Router } from '@angular/router';
import type { CanActivateFn, GuardResult } from '@angular/router';
import type { Permission } from './api';
import { Auth, CHANGE_PASSWORD_URL } from './auth';
import type { LoginState } from './auth';
import { SPACES_URL, SpaceSession, withoutSpace } from './space';
import { Toast } from './toast';

// Who may be at an address of the app, and in which space (see SpaceSession).

/** Where the selector of spaces goes on to, in the state of its navigation. */
export interface SpacesState {
  returnUrl: string;
}

type Decision = GuardResult | Promise<GuardResult>;

/** What the guards of this file share. Made as each one starts, where `inject` works. */
function guard() {
  const auth = inject(Auth);
  const space = inject(SpaceSession);
  const router = inject(Router);
  const to = (url: string): GuardResult => router.parseUrl(url);
  /** To `page`, which comes back to `url`. */
  const comingBack = (page: string, url: string): GuardResult => new RedirectCommand(router.parseUrl(page), { state: { returnUrl: url, userId: null } satisfies LoginState });
  /**
   * `decide`, after a session of the version before is changed for the new one (see `Auth.opened`).
   * Also when the server did not answer: the screen opens, as it always did, and says what failed.
   */
  const settled = (decide: () => Decision): Decision => {
    const opening = auth.opened();
    return opening ? opening.catch(() => undefined).then(decide) : decide();
  };
  return {
    auth,
    space,
    to,
    /** To the login, which comes back to `url`. */
    toLogin: (url: string): GuardResult => comingBack('/login', url),
    /** To choose a space, and then on to `url`. */
    toSpaces: (url: string): GuardResult => new RedirectCommand(router.parseUrl(SPACES_URL), { state: { returnUrl: url } satisfies SpacesState }),
    settled,
    /** `decide` on going to `url`, once it is known whose session this is. Who has to change their password goes there first, and then on to `url`. */
    known: (url: string, decide: () => Decision): Decision =>
      settled(() => (auth.user()?.mustChangePassword ? comingBack(CHANGE_PASSWORD_URL, url) : decide())),
  };
}

/**
 * `/o/<slug>/…`: a screen of the space the address names. The person is taken to it if it is not the
 * one they were in. In an installation with a single space its screens have no prefix: an address
 * from elsewhere goes on without it.
 */
export const spaceGuard: CanActivateFn = (route, { url }) => {
  const { auth, space, to, toLogin, toSpaces, known } = guard();
  const toast = inject(Toast);
  const slug = route.paramMap.get('slug') ?? '';
  const enter = (): Decision => (space.slug() ? space.show(url) : to(withoutSpace(url)));

  return known(url, () => {
    if (!auth.user()) return toLogin(url);
    if (space.active()?.slug === slug) return enter();
    return space.visit(slug).then(
      (found) => {
        if (found) return enter();
        toast.error('Ese espacio no existe o no tienes acceso a él.');
        return to(SPACES_URL);
      },
      // The server did not say. The selector asks it again, and says what fails.
      () => (auth.user() ? toSpaces(url) : toLogin(url)),
    );
  });
};

/**
 * `/casos`, `/tablero`…: the addresses of a single space. From the second one on they go to the space
 * the person is in, or was last in with this browser, with the rest of the address as it was: a link
 * saved before goes on working. With none, they choose it first.
 */
export const legacySpaceRedirect: CanActivateFn = (_route, { url }) => {
  const { auth, space, to, toLogin, toSpaces, known } = guard();

  return known(url, () => {
    if (!auth.user()) return toLogin(url);
    if (space.slug()) return to(space.link(url));
    if (!space.needed()) return space.show(url);
    const last = space.lastUsed();
    if (!last) return toSpaces(url);
    return space.visit(last).then(
      (found) => (found ? to(space.link(url)) : toSpaces(url)),
      () => (auth.user() ? toSpaces(url) : toLogin(url)),
    );
  });
};

/** `/`: the list of cases of the space the person is in, or the spaces they may choose from. */
export const homeRedirect: CanActivateFn = (_route, { url }) => {
  const { auth, space, to, toLogin, known } = guard();
  return known(url, () => {
    if (!auth.user()) return toLogin(url);
    if (space.needed()) return to(SPACES_URL);
    // What the address asks of the list of cases goes on to it, and nowhere else.
    return to(space.can('casos.ver') ? space.link(withoutSpace(url)) : space.home());
  });
};

/**
 * A screen that shows what `permission` lets do, inside one of the guards above, which know the person by
 * then. Who lacks it goes to the first screen they may see (`SpaceSession.home`), and no data is asked for. Only
 * a link to a case says why: the person came for something in particular, and lands somewhere else.
 */
export const permissionGuard = (permission: Permission): CanActivateFn => {
  return (route) => {
    const { space, to } = guard();
    if (space.can(permission)) return true;
    if (route.queryParamMap.has('caso')) inject(Toast).error('No tienes permiso para ver los casos de este enlace. Un administrador puede dártelo.');
    return to(space.home());
  };
};

/** `/espacios`: for whoever is logged in, when there is something to choose. */
export const spacesGuard: CanActivateFn = (_route, { url }) => {
  const { auth, space, to, toLogin, known } = guard();
  return known(url, () => {
    if (!auth.user()) return toLogin(url);
    return space.needed() || space.slug() ? true : to(space.home());
  });
};

/** `/consola/…`: for the superadmins, in a space or in none. Anybody else goes to where they work. */
export const superadminGuard: CanActivateFn = (_route, { url }) => {
  const { auth, to, toLogin, known } = guard();
  return known(url, () => {
    const user = auth.user();
    if (!user) return toLogin(url);
    return user.superadmin || to('/');
  });
};

/** `/cambiar-contrasena`: only for who has to change the password the console gave them. Anybody else changes theirs in Configuración. */
export const changePasswordGuard: CanActivateFn = (_route, { url }) => {
  const { auth, to, toLogin, settled } = guard();
  return settled(() => {
    const user = auth.user();
    if (!user) return toLogin(url);
    return user.mustChangePassword || to('/');
  });
};
