import { HttpErrorResponse } from '@angular/common/http';
import { DestroyRef, Injectable, InjectionToken, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { Api } from './api';
import type { AuthUser, Permission, Role, SessionAnswer, SessionUser } from './api';
import { Toast } from './toast';
import { errorMessage } from './ui';

/** Who is logged in. Not the session, which is in a cookie that only the API reads. */
const USER_KEY = 'st.user';
/** How many times this browser has renewed its session: what tells the other tabs that they have a new cookie. */
const RENEWALS_KEY = 'st.session';
/** The token of the version that kept the session in this browser. Changed once for the cookie (see `Auth.opened`). */
const OLD_TOKEN_KEY = 'st.token';

/**
 * What the roles every space has let do, as the API has it (api/src/common/permissions.ts). Only for
 * a session stored before there were permissions (see `readStoredUser`): the API says what any other
 * session may do.
 */
export const ROLE_PERMISSIONS: Readonly<Record<Role, readonly Permission[]>> = {
  ADMIN: [
    'casos.ver',
    'casos.editar',
    'casos.cerrar',
    'casos.archivar',
    'catalogos.editar',
    'usuarios.gestionar',
    'config.sla',
    'config.ia',
    'importar',
    'exportar',
    'dashboard.ver',
  ],
  AGENT: ['casos.ver', 'casos.editar', 'casos.cerrar', 'casos.archivar', 'catalogos.editar', 'importar', 'exportar', 'dashboard.ver'],
};

/** A user as any version of the app has stored them: at first without a role, then with one and without permissions, then with both. */
type StoredUser = Pick<AuthUser, 'id' | 'username' | 'name'> & Partial<SessionUser>;

/**
 * The user of the session this browser has. For one stored before there were permissions, their role
 * says what they may do, and without one they are an agent: the same tabs as before the update, until
 * the server is asked again.
 */
function readStoredUser(): SessionUser | null {
  try {
    const raw = localStorage.getItem(USER_KEY);
    const stored = raw ? (JSON.parse(raw) as StoredUser | null) : null;
    if (!stored) return null;
    return {
      superadmin: false,
      mustChangePassword: false,
      space: null,
      role: null,
      spaceRole: null,
      permissions: [...ROLE_PERMISSIONS[stored.role === 'ADMIN' ? 'ADMIN' : 'AGENT']],
      viaSuperadmin: false,
      multiSpace: false,
      ...stored,
    };
  } catch {
    return null;
  }
}

/**
 * Whether the user has to choose a space before anything else: the server said they are in none, so
 * they may do nothing. One stored before there were spaces names none either, and may do things.
 */
export const needsSpace = (user: SessionUser): boolean => !user.space && user.permissions.length === 0;

/** Where who has to change the password the console gave them does it, and nothing else (see the guards). */
export const CHANGE_PASSWORD_URL = '/cambiar-contrasena';

/** Whether the API refused a request, with a 403, because the person has to change their password first. */
export const passwordPending = (error: unknown): boolean =>
  error instanceof HttpErrorResponse && (error.error as { code?: unknown } | null)?.code === 'PASSWORD_CHANGE_REQUIRED';

/** Where the login, or the change of a password that was due, goes back to, in the state of its navigation: nothing of it shows in the address. */
export interface LoginState {
  returnUrl: string;
  /** Whose screen it was. Null when nobody was logged in: then it is for whoever logs in. */
  userId: number | null;
}

/**
 * Loads the tab again. Asked of the injector so that a spec can put something else in its place:
 * the real one would load again the page the tests run in.
 */
export const RELOAD_TAB = new InjectionToken<() => void>('RELOAD_TAB', { providedIn: 'root', factory: () => () => location.reload() });

/**
 * The session: who is logged in and what they may do. The session itself is a cookie that this page
 * can neither read nor delete; this browser keeps only who it is of. Where they work is in SpaceSession.
 */
@Injectable({ providedIn: 'root' })
export class Auth {
  private readonly api = inject(Api);
  private readonly router = inject(Router);
  private readonly toast = inject(Toast);
  private readonly reloadTab = inject(RELOAD_TAB);

  readonly user = signal<SessionUser | null>(readStoredUser());
  /** Administrator of the space, or superadmin: what the API asks for to change the logo, which no permission gives. */
  readonly isSpaceAdmin = computed(() => {
    const user = this.user();
    return !!user && (user.superadmin || user.role === 'ADMIN');
  });
  /** The change of the old token under way, which every request waits for (see `opened`). */
  private opening: Promise<void> | null = null;
  /** The change of password under way in this tab: a request refused meanwhile waits for it (see `renewed`). */
  private renewal: Promise<unknown> = Promise.resolve();
  private leaving: Promise<void> | null = null;
  /** On the way to the screen that changes the password (see `mustChange`). */
  private toChange = false;

  constructor() {
    // Half of an old session is nobody's, as it always was.
    if (!this.user()) localStorage.removeItem(OLD_TOKEN_KEY);

    // Every tab of this browser has the same cookie. When another tab logs out, or logs in as
    // someone else, this one would go on showing its user while it reads and writes as the other. It
    // starts again instead, as whoever the browser is now. The browser tells of what a tab stores
    // only to the other tabs, and whatever it was: what counts is whose session is there after it.
    // The same person read again stays: only what is known of them, their role among it, is brought
    // up to date. Unless that tab is in another space, where they may be something else.
    const onStorage = (): void => {
      const stored = readStoredUser();
      const user = this.user();
      if (stored?.id !== user?.id) this.reloadTab();
      else if (stored && user && (stored.space?.id === user.space?.id || (!user.space && !needsSpace(user)))) {
        this.user.set(stored);
        if (stored.mustChangePassword) this.mustChange();
      }
    };
    window.addEventListener('storage', onStorage);
    inject(DestroyRef).onDestroy(() => window.removeEventListener('storage', onStorage));
  }

  /**
   * Whether the user may do what `permission` names. The screens hide what a person may not use,
   * not just disable it. The API answers 403 anyway; this only spares them the buttons.
   */
  can(permission: Permission): boolean {
    return this.user()?.permissions.includes(permission) ?? false;
  }

  async login(username: string, password: string): Promise<void> {
    this.begin(await this.api.login(username, password));
  }

  /**
   * A session opened with the version that kept a token in this browser goes on without logging in
   * again: the API changes that token for the cookie, once, and it is forgotten here. Null when there
   * is none, which is always but the first time; otherwise what a request has to wait for. It fails
   * with the API: with a 401 that session was over; after anything else the token stays, for the next
   * request to try again.
   */
  opened(): Promise<void> | null {
    const token = localStorage.getItem(OLD_TOKEN_KEY);
    if (!token) return null;
    return (this.opening ??= this.exchange(token).finally(() => (this.opening = null)));
  }

  private async exchange(token: string): Promise<void> {
    /** Whether another tab did it first. */
    const done = (): boolean => localStorage.getItem(OLD_TOKEN_KEY) !== token;
    try {
      const answer = await this.api.openSession(token);
      if (done()) return;
      localStorage.removeItem(OLD_TOKEN_KEY);
      this.begin(answer);
    } catch (error) {
      if (done()) return;
      if (error instanceof HttpErrorResponse && error.status === 401) this.ended();
      throw error;
    }
  }

  /** A session has just opened in this browser. */
  private begin({ user, multiSpace }: SessionAnswer): void {
    this.renewedHere();
    this.keep({ ...user, multiSpace });
  }

  /** Takes the user as the server has them now, for this tab and for the next load. */
  keep(user: SessionUser): void {
    localStorage.setItem(USER_KEY, JSON.stringify(user));
    this.user.set(user);
  }

  /**
   * Changes the password of the session. The API ends every session the user has, this one too, and
   * renews the cookie: this tab, and the other tabs of this browser, go on with it; a session in
   * another browser or on another device ends. The password is theirs from then on: one the console
   * gave them is no longer due to change.
   */
  async changePassword(current: string, next: string): Promise<void> {
    const change = this.api.changePassword(current, next).then(() => this.renewedHere());
    this.renewal = change.catch(() => undefined);
    await change;
    const user = this.user();
    if (user?.mustChangePassword) this.keep({ ...user, mustChangePassword: false });
  }

  /**
   * The API asks for a new password before anything else, which this screen did not know: to the one
   * that changes it, and then back here. Once: every request on its way is refused for the same.
   */
  mustChange(): void {
    const user = this.user();
    if (!user || this.toChange || this.router.url === CHANGE_PASSWORD_URL) return;
    this.toChange = true;
    const state = this.comeBack(user);
    if (!user.mustChangePassword) this.keep({ ...user, mustChangePassword: true });
    void this.router.navigateByUrl(CHANGE_PASSWORD_URL, { state }).finally(() => (this.toChange = false));
  }

  private renewedHere(): void {
    localStorage.setItem(RENEWALS_KEY, String(this.renewals() + 1));
  }

  /** How many times this browser has renewed its session. What a request takes note of as it leaves (see `renewed`). */
  renewals(): number {
    return Number(localStorage.getItem(RENEWALS_KEY)) || 0;
  }

  /**
   * Whether a request the API refused goes again: the session was renewed after it left, when there
   * had been `before` renewals. A change of password did, in this tab (waited for, if it is still under
   * way) or in another tab of the same user. Otherwise the session is over.
   */
  async renewed(before: number): Promise<boolean> {
    await this.renewal;
    const user = this.user();
    return !!user && this.renewals() !== before && readStoredUser()?.id === user.id;
  }

  /**
   * "Salir". The API takes the cookie away: without its answer the session would still be open in this
   * browser, so the person stays where they are, and is told.
   */
  logout(): Promise<void> {
    return (this.leaving ??= this.leave().finally(() => (this.leaving = null)));
  }

  private async leave(): Promise<void> {
    try {
      // Whatever would put a cookie back is waited for first.
      await this.opened();
      await this.renewal;
      await this.api.logout();
    } catch (error) {
      // The session was over already: that is at the login by now.
      if (this.user()) this.toast.error(`No se pudo cerrar la sesión: ${errorMessage(error)}`);
      return;
    }
    this.forget();
    void this.router.navigateByUrl('/login');
  }

  /**
   * The API no longer takes the session: it expired, or it was ended (a new password, the user
   * deactivated). To the login, which comes back to this screen for the same person. Every request on
   * its way is refused: only the first one gets here with someone.
   */
  ended(): void {
    const user = this.user();
    if (!user) return;
    const state = this.comeBack(user);
    this.forget();
    void this.router.navigateByUrl('/login', { state });
  }

  /** The screen `user` is on, to come back to. On the first load the address is not of a screen yet: it is of where the person is going. */
  private comeBack(user: SessionUser): LoginState {
    const going = this.router.currentNavigation();
    return { returnUrl: going ? this.router.serializeUrl(going.extractedUrl) : this.router.url, userId: user.id };
  }

  private forget(): void {
    localStorage.removeItem(OLD_TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    this.user.set(null);
  }
}
