import { DOCUMENT } from '@angular/common';
import { Injectable, computed, inject, signal } from '@angular/core';
import { Api } from './api';
import { Auth } from './auth';
import { Latest } from './loading';
import { SpaceSession } from './space';

/**
 * The look a space gives itself: the company logo, set in Configuración > Logo. When there is one
 * it takes the place of the default icon in the menu and on the login page, and it is also the
 * icon of the browser tab. Where the address names the space the logo is the one of that space; the
 * login page, before there is one, has what the server gives to anyone.
 */
@Injectable({ providedIn: 'root' })
export class Branding {
  private readonly api = inject(Api);
  private readonly document = inject(DOCUMENT);
  private readonly auth = inject(Auth);
  private readonly space = inject(SpaceSession);
  /** An answer about the space before is not about this one. */
  private readonly loads = new Latest();

  /** The space whose logo is shown: the one the addresses name. None for who has to change their password first, whom the API answers nothing of a space. */
  readonly of = computed(() => (this.auth.user()?.mustChangePassword ? null : this.space.slug()));

  /** Address of the company logo. Null: the default icon is used. */
  readonly logoUrl = signal<string | null>(null);

  /** The tab icon the page came with, to go back to when the logo is removed. */
  private defaultIcon: { href: string; type: string | null } | undefined;

  /** Asks the server which logo there is. Called when the app starts, in another space and when the settings change elsewhere. */
  async load(): Promise<void> {
    const turn = this.loads.next();
    try {
      const { logoVersion } = await (this.of() ? this.api.spaceBranding() : this.api.branding());
      if (turn.current()) this.use(logoVersion);
    } catch {
      // Without an answer the look stays as it is; the next load tries again.
    }
  }

  /** Takes the logo of `version`, as just stored or just read. Null: no logo. */
  use(version: string | null): void {
    // The version is part of the address: the browser keeps each logo for good, and a new one is a new address.
    const url = version ? `/api/branding/logo?v=${encodeURIComponent(version)}` : null;
    this.logoUrl.set(url);
    this.showTabIcon(url);
  }

  private showTabIcon(url: string | null): void {
    const link = this.document.querySelector<HTMLLinkElement>('link[rel~="icon"]');
    if (!link) return;
    this.defaultIcon ??= { href: link.getAttribute('href') ?? '', type: link.getAttribute('type') };
    link.setAttribute('href', url ?? this.defaultIcon.href);
    // The default icon declares its type (.ico); the logo may be PNG, JPG or WebP, and the server says which.
    if (url || !this.defaultIcon.type) link.removeAttribute('type');
    else link.setAttribute('type', this.defaultIcon.type);
  }
}
