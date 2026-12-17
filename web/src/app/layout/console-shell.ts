import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, computed, inject, viewChild } from '@angular/core';
import { Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { ConsoleAlerts } from '../core/alerts';
import { AppLogo } from '../core/app-logo';
import { Auth } from '../core/auth';
import { ConfirmDialog } from '../core/confirm';
import { focusAfterRender } from '../core/focus';
import { Icon } from '../core/icon';
import type { IconName } from '../core/icons';
import { SkipLink } from '../core/skip-link';
import { CONSOLE_URL, SPACES_URL, SpaceSession } from '../core/space';
import { Theme } from '../core/theme';

/** Where the alerts are: its link says how many are new. */
const AUDIT_URL = `${CONSOLE_URL}/auditoria`;

const SCREENS: readonly { path: string; label: string; icon: IconName }[] = [
  { path: `${CONSOLE_URL}/espacios`, label: 'Espacios', icon: 'domain' },
  { path: `${CONSOLE_URL}/usuarios`, label: 'Usuarios', icon: 'account-multiple-outline' },
  { path: `${CONSOLE_URL}/asistentes`, label: 'Asistentes', icon: 'connection' },
  { path: AUDIT_URL, label: 'Auditoría', icon: 'clipboard-text-clock-outline' },
];

/**
 * The frame of the console, where a superadmin manages the installation: laid out as the one of a
 * space (see Shell), without what is of one: the bell, the live updates, the catalogs. The console is
 * of no space (see `SpaceSession.toConsole`).
 */
@Component({
  selector: 'app-console-shell',
  imports: [NgTemplateOutlet, RouterOutlet, RouterLink, RouterLinkActive, AppLogo, ConfirmDialog, Icon, SkipLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-skip-link [to]="main" />
    <!-- As the frame of a space: as high as the screen, and on a short one the page scrolls, bars and all. -->
    <div class="flex h-dvh short:h-auto short:min-h-dvh">
      <aside class="hidden w-56 shrink-0 flex-col border-r border-line bg-surface md:flex">
        <div class="flex items-center gap-2.5 px-4 py-4">
          <app-logo />
          <div>
            <div class="leading-tight font-semibold">Soporte</div>
            <div class="text-xs text-muted">Consola de superadmin</div>
          </div>
        </div>

        <nav class="flex-1 space-y-1 px-2" aria-label="Consola">
          @for (link of links; track link.path) {
            <a class="nav-link" [routerLink]="link.path" routerLinkActive="active" ariaCurrentWhenActive="page">
              <app-icon [name]="link.icon" class="text-lg leading-none" />
              {{ link.label }}
              @if (link.path === auditUrl && alerts.unread()) {
                <span class="badge ml-auto bg-danger-fill text-white">{{ alerts.unread() }}<span class="sr-only"> sin leer</span></span>
              }
            </a>
          }
        </nav>

        <div class="border-t border-line p-2">
          <div class="px-3 py-1.5 text-xs text-muted" data-user>
            <div class="wrap-anywhere">{{ auth.user()?.name }}</div>
            <div class="text-2xs wrap-anywhere">{{ auth.user()?.username }}</div>
          </div>
          <a class="nav-link" [routerLink]="back().url">
            <app-icon [name]="back().icon" class="text-lg leading-none" />
            {{ back().label }}
          </a>
          <button type="button" class="nav-link w-full" (click)="theme.toggle()">
            <app-icon [name]="theme.dark() ? 'white-balance-sunny' : 'weather-night'" class="text-lg leading-none" />
            {{ theme.dark() ? 'Tema claro' : 'Tema oscuro' }}
          </button>
          <button type="button" class="nav-link w-full" (click)="auth.logout()">
            <app-icon name="logout" class="text-lg leading-none" />
            Salir
          </button>
        </div>
      </aside>

      <div class="flex min-w-0 flex-1 flex-col">
        <header class="flex items-center gap-2 border-b border-line bg-surface px-3 py-2 md:hidden">
          <app-logo size="sm" />
          <span class="flex-1 font-semibold">Consola</span>
          <a class="btn btn-ghost btn-icon px-2" [routerLink]="back().url" [attr.aria-label]="back().label">
            <app-icon [name]="back().icon" class="text-lg" />
          </a>
          <button type="button" class="btn btn-ghost btn-icon px-2" (click)="theme.toggle()" [attr.aria-label]="theme.dark() ? 'Tema claro' : 'Tema oscuro'">
            <app-icon [name]="theme.dark() ? 'white-balance-sunny' : 'weather-night'" class="text-lg" />
          </button>
          <button type="button" class="btn btn-ghost btn-icon px-2" (click)="auth.logout()" aria-label="Salir">
            <app-icon name="logout" class="text-lg" />
          </button>
        </header>

        <!-- On a short screen a bar of tabs under the content would be after everything: the screens go over it. -->
        <nav class="hidden border-b border-line bg-surface max-md:short:flex" aria-label="Consola">
          <ng-container [ngTemplateOutlet]="tabs" />
        </nav>

        <main #main id="contenido" tabindex="-1" class="min-h-0 flex-1 overflow-auto outline-none short:flex-auto short:overflow-visible">
          <router-outlet />
        </main>

        <nav class="flex border-t border-line bg-surface md:hidden short:hidden" aria-label="Consola">
          <ng-container [ngTemplateOutlet]="tabs" />
        </nav>
      </div>
    </div>

    <ng-template #tabs>
      @for (link of links; track link.path) {
        <a class="tab-link" [routerLink]="link.path" routerLinkActive="active" ariaCurrentWhenActive="page">
          <span class="relative">
            <app-icon [name]="link.icon" class="text-xl leading-none" />
            @if (link.path === auditUrl && alerts.unread()) {
              <span class="absolute -top-1 left-3 min-w-4 rounded-full bg-danger-fill px-1 text-center text-[10px] leading-4 font-semibold whitespace-nowrap text-white" aria-hidden="true">{{ alerts.unread() }}</span>
            }
          </span>
          <span class="relative">
            {{ link.label }}
            @if (link.path === auditUrl && alerts.unread()) {
              <span class="sr-only">{{ alerts.unread() }} sin leer</span>
            }
          </span>
        </a>
      }
    </ng-template>

    <!-- After everything else: the question it asks goes over the dialog that asked. -->
    <app-confirm />
  `,
})
export class ConsoleShell {
  protected readonly auth = inject(Auth);
  protected readonly theme = inject(Theme);
  private readonly space = inject(SpaceSession);
  private readonly main = viewChild.required<ElementRef<HTMLElement>>('main');

  protected readonly alerts = inject(ConsoleAlerts);
  protected readonly auditUrl = AUDIT_URL;
  protected readonly links = SCREENS;
  /** The way out: to the cases, of the only space there is, or to choose one. */
  protected readonly back = computed((): { url: string; label: string; icon: IconName } =>
    this.space.active()
      ? { url: '/casos', label: 'Volver a los casos', icon: 'format-list-bulleted' }
      : { url: SPACES_URL, label: 'Elegir un espacio', icon: 'swap-horizontal' },
  );

  constructor() {
    this.space.toConsole();
    this.alerts.start();
    inject(DestroyRef).onDestroy(() => this.alerts.stop());
    // What had the focus, the link of the menu or the button of the selector, is gone. Not on the first screen
    // of a tab, a reload among them: there the first Tab goes to "Saltar al contenido", as everywhere.
    if (inject(Router).navigated) focusAfterRender(inject(Injector), () => this.main().nativeElement);
  }
}
