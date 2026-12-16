import { inject } from '@angular/core';
import { RedirectCommand, Router } from '@angular/router';
import type { CanActivateFn, GuardResult } from '@angular/router';
import { Auth } from './auth';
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
  return {
    auth,
    space,
    to,
    /** To the login, which comes back to `url`. */
    toLogin: (url: string): GuardResult => new RedirectCommand(router.parseUrl('/login'), { state: { returnUrl: url, userId: null } satisfies LoginState }),
    /** To choose a space, and then on to `url`. */
    toSpaces: (url: string): GuardResult => new RedirectCommand(router.parseUrl(SPACES_URL), { state: { returnUrl: url } satisfies SpacesState }),
    /**
     * `decide`, after a session of the version before is changed for the new one (see `Auth.opened`).
     * Also when the server did not answer: the screen opens, as it always did, and says what failed.
     */
    known(decide: () => Decision): Decision {
      const opening = auth.opened();
      return opening ? opening.catch(() => undefined).then(decide) : decide();
    },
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

  return known(() => {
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

  return known(() => {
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
  return known(() => {
    if (!auth.user()) return toLogin(url);
    return to(space.needed() ? SPACES_URL : space.link(withoutSpace(url)));
  });
};

/** `/espacios`: for whoever is logged in, when there is something to choose. */
export const spacesGuard: CanActivateFn = (_route, { url }) => {
  const { auth, space, to, toLogin, known } = guard();
  return known(() => {
    if (!auth.user()) return toLogin(url);
    return space.needed() || space.slug() ? true : to('/casos');
  });
};
