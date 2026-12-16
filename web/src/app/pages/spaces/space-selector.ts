import { ChangeDetectionStrategy, Component, ElementRef, Injector, inject, signal, viewChild } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { Say } from '../../core/announcer';
import { Api } from '../../core/api';
import type { SpaceSummary } from '../../core/api';
import { AppLogo } from '../../core/app-logo';
import { Auth } from '../../core/auth';
import { focusAfterRender } from '../../core/focus';
import { Icon } from '../../core/icon';
import { liveResource } from '../../core/loading';
import { SoftDisabled } from '../../core/soft-disabled';
import { CONSOLE_URL, SpaceSession } from '../../core/space';
import type { SpacesState } from '../../core/space-guards';
import { Status } from '../../core/status';
import { errorMessage } from '../../core/ui';

/**
 * Where the person chooses the space to work in: after the login, with "Cambiar de espacio", and
 * when the one they were in is not there for them any more. Each space opens as a document of its
 * own (see SpaceSession). With a single space nobody gets here (see spacesGuard).
 */
@Component({
  selector: 'app-space-selector',
  imports: [RouterLink, AppLogo, Icon, Say, SoftDisabled, Status],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <main class="grid min-h-dvh place-items-center p-4">
      <div class="card w-full max-w-md space-y-4 p-6 max-xs:p-4">
        <div class="flex items-center gap-3">
          <app-logo size="lg" />
          <div class="min-w-0">
            <!-- It takes the focus as the page comes: what had it, the form of the login or the menu, is gone. -->
            <h1 #title tabindex="-1" class="text-lg leading-tight font-semibold outline-none">Elige un espacio</h1>
            <p class="text-xs text-muted">Entraste como {{ auth.user()?.name }}</p>
          </div>
        </div>

        <app-status class="sr-only">{{ entering() ? 'Entrando…' : loading() ? 'Cargando los espacios…' : '' }}</app-status>

        @if (error()) {
          <p class="alert-error" [appSay]="error()" sayAs="assertive">{{ error() }}</p>
        }

        @if (spaces(); as list) {
          @if (list.length) {
            <ul class="space-y-2" aria-label="Espacios">
              @for (space of list; track space.id) {
                <li>
                  @if (space.enter) {
                    <button type="button" class="card flex w-full items-center gap-3 p-3 text-left hover:bg-elevated aria-disabled:cursor-not-allowed" [appSoftDisabled]="entering() !== null" (click)="enter(space)">
                      <app-icon name="domain" class="text-xl leading-none text-primary" />
                      <span class="min-w-0 flex-1">
                        <span class="block font-medium">{{ space.name }}</span>
                        <span class="block text-xs text-muted">{{ space.role ?? 'Como superadmin' }}</span>
                        @if (space.status === 'SUSPENDED') {
                          <span class="badge mt-1 bg-warning/10 text-warning">Suspendido</span>
                        }
                      </span>
                      <app-icon [name]="entering() === space.id ? 'loading' : 'chevron-right'" [spin]="entering() === space.id" class="text-lg leading-none text-muted" />
                    </button>
                  } @else {
                    <div class="flex items-center gap-3 rounded-card border border-line bg-elevated p-3">
                      <app-icon name="domain" class="text-xl leading-none text-muted" />
                      <div class="min-w-0 flex-1">
                        <div class="font-medium">{{ space.name }}</div>
                        <div class="text-xs text-muted">{{ space.role }}</div>
                        <span class="badge mt-1 bg-warning/10 text-warning">Suspendido</span>
                        <p class="mt-1 text-xs text-muted">No puedes entrar mientras esté suspendido.</p>
                      </div>
                    </div>
                  }
                </li>
              }
            </ul>
          } @else {
            <p class="rounded-control bg-elevated px-3 py-4 text-center text-muted">
              {{ auth.user()?.superadmin ? 'Todavía no hay espacios. Crea el primero en la consola.' : 'Tu usuario no pertenece a ningún espacio. Pide a un administrador que te agregue a uno.' }}
            </p>
          }
        } @else if (failed()) {
          <button type="button" class="btn btn-soft w-full" [appSoftDisabled]="loading()" (click)="retry()"><app-icon name="refresh" [spin]="loading()" /> Reintentar</button>
        } @else {
          <p class="py-4 text-center text-muted" aria-hidden="true">Cargando…</p>
        }

        @if (auth.user()?.superadmin) {
          <a class="btn w-full" [class]="spaces()?.length === 0 ? 'btn-primary' : 'btn-soft'" [routerLink]="consoleUrl"><app-icon name="shield-account-outline" /> Consola de superadmin</a>
        }
        <button type="button" class="btn btn-ghost w-full" (click)="auth.logout()"><app-icon name="logout" /> Salir</button>
      </div>
    </main>
  `,
})
export class SpaceSelectorPage {
  private readonly api = inject(Api);
  protected readonly auth = inject(Auth);
  protected readonly consoleUrl = CONSOLE_URL;
  private readonly space = inject(SpaceSession);
  private readonly injector = inject(Injector);
  private readonly title = viewChild.required<ElementRef<HTMLElement>>('title');
  /** The screen the person was going to, when an address named no space or the server could not say. */
  private readonly returnUrl = (inject(Router).currentNavigation()?.extras.state as Partial<SpacesState> | undefined)?.returnUrl ?? null;

  protected readonly error = signal('');
  /** The list could not be read, at least once: "Reintentar" stays until it is, with the focus of who presses it. */
  protected readonly failed = signal(false);
  /** The space being entered, by its id. It stays so while its document opens. */
  protected readonly entering = signal<number | null>(null);

  private readonly list = liveResource({
    load: async (_, abort) => {
      const spaces = await this.api.spaces(abort);
      this.failed.set(false);
      // "Reintentar", or a space that is gone, leaves the screen with the focus.
      this.toTitle();
      return spaces;
    },
    failed: (error) => {
      this.failed.set(true);
      this.error.set(`No se pudieron cargar tus espacios: ${errorMessage(error)}`);
    },
  });
  protected readonly spaces = this.list.value;
  protected readonly loading = this.list.loading;

  constructor() {
    // Nothing here is of the space the person was in, in this tab. The next one still opens there.
    this.space.leave();
    this.toTitle();
  }

  protected async enter(space: SpaceSummary): Promise<void> {
    this.error.set('');
    this.entering.set(space.id);
    try {
      await this.space.enter(space.slug, this.returnUrl);
    } catch (error) {
      this.entering.set(null);
      this.error.set(errorMessage(error));
      // It may have been suspended or deleted since the list was read.
      this.list.reread();
    }
  }

  protected retry(): void {
    this.error.set('');
    this.list.refresh();
  }

  private toTitle(): void {
    focusAfterRender(this.injector, () => this.title().nativeElement);
  }
}
