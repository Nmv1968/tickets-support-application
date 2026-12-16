import { Location } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { DestroyRef, Injectable, InjectionToken, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { Api } from './api';
import type { Permission, SessionUser, SpaceSummary } from './api';
import { Auth, RELOAD_TAB, needsSpace } from './auth';
import { SCREENS } from './screens';
import { Toast } from './toast';

/**
 * Opens an address of the app as a document of its own. Asked of the injector, as RELOAD_TAB, so
 * that a spec can put something else in its place.
 */
export const OPEN_URL = new InjectionToken<(url: string) => void>('OPEN_URL', { providedIn: 'root', factory: () => (url: string) => location.assign(url) });

/** Where the person chooses a space. */
export const SPACES_URL = '/espacios';
/** Where a superadmin manages the installation: its spaces, its users and its assistants. It is of no space. */
export const CONSOLE_URL = '/consola';

/** What the API says of a space, in the `code` of an error. */
export type SpaceProblem = 'SPACE_REQUIRED' | 'SPACE_NOT_FOUND';

/** What the API says is wrong with the space of a request: it has to name one, or the one it names is not there for this user. Null for any other error. */
export function spaceProblem(error: unknown): SpaceProblem | null {
  const code = error instanceof HttpErrorResponse ? (error.error as { code?: unknown } | null)?.code : null;
  return code === 'SPACE_REQUIRED' || code === 'SPACE_NOT_FOUND' ? code : null;
}

/**
 * An address of the app as it is in a single space: `/o/acme/casos?caso=SOP-00012` is
 * `/casos?caso=SOP-00012`. The home of a space (`/o/acme`, `/`) is its list of cases.
 */
export function withoutSpace(url: string): string {
  const path = url.replace(/^\/o\/[^/?#]+/, '');
  return /^\/[^?#]/.test(path) ? path : `/casos${path.replace('/', '')}`;
}

/** Whether `url` is of a screen of the space `slug`, or of no space in particular. */
function fits(url: string, slug: string): boolean {
  const named = /^\/o\/([^/?#]+)/.exec(url)?.[1];
  return named === undefined || named === slug;
}

/**
 * The space this tab works in, and how its addresses and its requests name it.
 *
 * In an installation with a single space nothing names it: the addresses are `/casos`, `/tablero`…,
 * and the API knows which one it is. From the second space on the addresses start with `/o/<slug>`
 * and every request names the space, so that two tabs can be in two of them. The same for a
 * superadmin who goes into the only space without being a member of it: the API needs it named.
 *
 * The screens, the catalogs and the live updates of this document are of one space. Another space is
 * another document (see OPEN_URL): nothing of the one before can stay on the screen or in memory.
 */
@Injectable({ providedIn: 'root' })
export class SpaceSession {
  private readonly api = inject(Api);
  private readonly auth = inject(Auth);
  private readonly router = inject(Router);
  private readonly toast = inject(Toast);
  private readonly openUrl = inject(OPEN_URL);
  private readonly reloadTab = inject(RELOAD_TAB);

  /** The space of this tab. Null while the person has to choose one, and for a session older than the spaces. */
  readonly active = computed(() => this.auth.user()?.space ?? null);
  /** What names it, in the addresses and in the requests. Null with a single space, which nothing names. */
  readonly slug = computed(() => {
    const user = this.auth.user();
    return user?.space && (user.multiSpace || user.viaSuperadmin) ? user.space.slug : null;
  });
  /** The person has to choose a space before anything else. */
  readonly needed = computed(() => {
    const user = this.auth.user();
    return !!user && needsSpace(user);
  });
  /** A superadmin is in a space that has to be named: the shell says so, whether they are a member of it or not. */
  readonly asSuperadmin = computed(() => !!this.auth.user()?.superadmin && this.slug() !== null);
  /** Their spaces, for a member, once read: with a single one there is nothing to change to. */
  private readonly memberships = signal<readonly SpaceSummary[]>([]);
  /** "Cambiar de espacio" has somewhere to go. */
  readonly canSwitch = computed(() => this.asSuperadmin() || (this.slug() !== null && this.memberships().length > 1));
  /** The screens the person may see in the space. Never none: Configuración has their own account. */
  readonly screens = computed(() => SCREENS.filter(({ needs }) => needs === null || this.can(needs)));
  /** Where the space opens for them: the first of those, at its address in it. */
  readonly home = computed(() => this.link(this.screens()[0].path));

  /** The space whose screens this document has shown. */
  private shown: number | null = null;
  /** This document was left for another one (see `open`). */
  private over = false;
  /** The question of `name` under way, for every request that needs its answer. */
  private naming: Promise<boolean> | null = null;

  constructor() {
    // A load of the console starts as a way into it does, before the logo is asked for.
    if (/^\/consola(?:[/?#]|$)/.test(inject(Location).path())) this.toConsole();
    // The browser may keep a document that was left, and give it back with "Atrás" as it was: waiting
    // for the next one, with nothing to press, and at the login with the password still typed. It
    // loads again instead, as whoever the browser is now.
    const onPageShow = ({ persisted }: PageTransitionEvent): void => {
      if (persisted && this.over) this.reloadTab();
    };
    window.addEventListener('pageshow', onPageShow);
    inject(DestroyRef).onDestroy(() => window.removeEventListener('pageshow', onPageShow));
  }

  /**
   * Whether the person may do what `permission` names in the space of this tab. What they may not is not on
   * their screens. The API answers 403 anyway: this only spares them the buttons.
   */
  can(permission: Permission): boolean {
    return this.auth.can(permission);
  }

  /** Leaves this document for a new one at `url`. */
  private open(url: string): void {
    this.over = true;
    this.openUrl(url);
  }

  /** The address of a screen, given as in a single space (`/casos`, `/casos?caso=SOP-00012`), in the space of this tab. */
  link(url: string): string {
    const slug = this.slug();
    return slug ? `/o/${slug}${url}` : url;
  }

  /** The space the person was last in with this browser, by its slug. */
  lastUsed(): string | null {
    return localStorage.getItem(this.lastUsedKey());
  }

  private lastUsedKey(): string {
    return `st.space.${this.auth.user()?.id}`;
  }

  /**
   * Whether the screens of the space the person is in may be shown in this document: it has shown no
   * other. Otherwise `url` opens in a new one, and the promise is never answered: this one is over.
   */
  show(url: string): true | Promise<never> {
    const space = this.active();
    if (space && this.shown !== null && this.shown !== space.id) {
      this.open(url);
      return new Promise<never>(() => undefined);
    }
    this.shown = space?.id ?? this.shown;
    const slug = this.slug();
    if (slug) localStorage.setItem(this.lastUsedKey(), slug);
    return true;
  }

  /**
   * Takes the person to the space `slug` without choosing it: an address named it, or it is the last
   * one they used. False when it is not there for them. Fails when the server cannot say.
   */
  async visit(slug: string): Promise<boolean> {
    try {
      this.auth.keep(await this.api.me(slug));
      return true;
    } catch (error) {
      if (spaceProblem(error) !== 'SPACE_NOT_FOUND') throw error;
      if (this.lastUsed() === slug) localStorage.removeItem(this.lastUsedKey());
      return false;
    }
  }

  /** The person chose the space `slug`. It opens as a document of its own, on `returnUrl` when they were going to a screen of it. */
  async enter(slug: string, returnUrl: string | null = null): Promise<void> {
    const user = await this.api.enterSpace(slug);
    this.auth.keep(user);
    this.open(returnUrl && fits(returnUrl, slug) ? this.link(withoutSpace(returnUrl)) : this.home());
  }

  /**
   * Reads the user of the session again, as the server has them now: their name or their role may have
   * changed since the login, or there may be a second space. A session that ended meanwhile, or a tab
   * that left the space, is left as it is.
   */
  async refresh(): Promise<void> {
    const before = this.auth.user();
    if (!before) return;
    const stands = (): boolean => this.auth.user()?.id === before.id && this.active()?.id === before.space?.id;
    let user: SessionUser;
    try {
      user = await this.api.me(this.slug() ?? undefined);
      // Nothing named the space, and now there is more than one to choose from: theirs is the one they are in.
      if (!user.space && before.space && stands()) user = await this.api.me(before.space.slug);
    } catch (error) {
      if (before.space && spaceProblem(error) === 'SPACE_NOT_FOUND') this.lost(before.space.slug, error);
      throw error;
    }
    if (!stands()) return;
    this.auth.keep(user);
    if (user.mustChangePassword) return this.auth.mustChange();
    // Their only space is another one now: what is on the screen is of the one before.
    if (user.space && this.shown !== null && this.shown !== user.space.id) return this.open(this.home());
    this.shown = user.space?.id ?? null;
    if (this.slug() && !user.superadmin) {
      // Only for the way to another space: without an answer there is none to offer yet.
      this.api.spaces().then(
        (spaces) => this.memberships.set(spaces),
        () => undefined,
      );
    }
  }

  /** The person leaves the space to choose one. Only in this tab: the next one opens where they were. */
  leave(): void {
    this.auth.user.update((user) => user && { ...user, space: null, role: null, spaceRole: null, permissions: [], viaSuperadmin: false });
  }

  /**
   * The superadmin goes to the console, which is of no space: nothing there may name the one of this tab.
   * With a single space nothing does, and they stay in it, for the way back. Anybody else is not let
   * into it (see superadminGuard), and stays where they are too.
   */
  toConsole(): void {
    if (this.asSuperadmin()) this.leave();
  }

  /**
   * The space `slug` is not there for the person any more: it was suspended or deleted, or they were
   * taken out of it. To choose another one, with what the API said. Once: every request on its way
   * gets the same answer.
   */
  lost(slug: string, error: unknown): void {
    if (this.active()?.slug !== slug) return;
    this.leave();
    // For the next load too. Another tab that is still in it finds out by itself.
    const user = this.auth.user();
    if (user) this.auth.keep(user);
    if (this.lastUsed() === slug) localStorage.removeItem(this.lastUsedKey());
    this.toast.error(error);
    void this.router.navigateByUrl(SPACES_URL);
  }

  /**
   * The API has to be told the space, and the request did not: there is a second one since this
   * document opened. True once the tab names the one it is in, and the request can go again. With none
   * to name, the person goes to choose it.
   */
  name(): Promise<boolean> {
    return (this.naming ??= this.nameIt().finally(() => (this.naming = null)));
  }

  private async nameIt(): Promise<boolean> {
    if (this.slug()) return true;
    const space = this.active();
    if (space && (await this.visit(space.slug).catch(() => true))) return this.slug() !== null;
    if (!this.auth.user()) return false;
    this.leave();
    void this.router.navigateByUrl(SPACES_URL);
    return false;
  }
}
