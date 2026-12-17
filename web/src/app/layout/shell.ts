import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { Alerts } from '../core/alerts';
import { AppLogo } from '../core/app-logo';
import { Auth } from '../core/auth';
import { Branding } from '../core/branding';
import { Catalogs } from '../core/catalogs';
import { ConfirmDialog } from '../core/confirm';
import { Hint } from '../core/hint';
import { Icon } from '../core/icon';
import { SkipLink } from '../core/skip-link';
import { Live } from '../core/live';
import { Notices } from '../core/notices';
import { Reminders } from '../core/reminders';
import { SCREENS } from '../core/screens';
import { RemindersPanel } from './reminders-panel';
import { CONSOLE_URL, SPACES_URL, SpaceSession } from '../core/space';
import { Theme } from '../core/theme';
import { Toast } from '../core/toast';

@Component({
  selector: 'app-shell',
  imports: [RouterOutlet, RouterLink, RouterLinkActive, RemindersPanel, AppLogo, ConfirmDialog, Hint, Icon, SkipLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-skip-link [to]="main" />
    <!--
      As high as the screen, with the bars of a phone above and below the content, which scrolls
      between them. On a short screen they would leave it a strip: the page scrolls, bars and all.
    -->
    <div class="flex h-dvh short:h-auto short:min-h-dvh">
      <aside class="hidden w-56 shrink-0 flex-col border-r border-line bg-surface md:flex">
        <div class="flex items-center gap-2.5 px-4 py-4">
          <app-logo />
          <div>
            <div class="leading-tight font-semibold">Soporte</div>
            <!-- Whose cases they are, where there is more than one space. -->
            <div class="text-xs text-muted" data-space>{{ space.slug() ? space.active()?.name : 'Casos técnicos' }}</div>
          </div>
        </div>

        <!-- The link of the screen on says so to who hears the menu (aria-current), not only in its colours. -->
        <nav class="flex-1 space-y-1 px-2" aria-label="Principal">
          @for (link of links(); track link.label) {
            <a class="nav-link" [routerLink]="link.path" routerLinkActive="active" ariaCurrentWhenActive="page">
              <app-icon [name]="link.icon" class="text-lg leading-none" />
              {{ link.label }}
            </a>
          }
          <!-- The bell is of cases: there is none for who may not see them. -->
          @if (withReminders()) {
            <button type="button" class="nav-link w-full" (click)="remindersOpen.set(true)" [attr.aria-label]="bell().label">
              <app-icon [name]="bell().count ? 'bell-ring-outline' : 'bell-outline'" class="text-lg leading-none" />
              Avisos
              @if (bell().count) {
                <span class="badge ml-auto bg-danger-fill text-white">{{ bell().count }}</span>
              }
            </button>
          }
        </nav>

        <div class="border-t border-line p-2">
          <!-- Whole, on more lines where it does not fit in one, and the username under it: cut, the rest of a long name was nowhere, and the username only in a title. -->
          <div class="px-3 pt-1.5 text-xs text-muted" data-user>
            <div class="wrap-anywhere">{{ auth.user()?.name }}</div>
            <div class="text-2xs wrap-anywhere">{{ auth.user()?.username }}</div>
          </div>
          <div class="flex items-center gap-2 px-3 py-1.5 text-xs text-muted">
            <!-- What it means, and what to do while it reconnects, behind its "?" (see Hint). -->
            <span class="inline-flex items-center gap-1" [title]="liveHint()">
              <span class="size-2 rounded-full" [class]="live.connected() ? 'bg-success' : 'bg-warning'" aria-hidden="true"></span>
              {{ live.connected() ? 'En vivo' : 'Reconectando' }}
            </span>
            <app-hint class="-ml-1" textId="shell-live-hint" [about]="live.connected() ? 'En vivo' : 'Reconectando'" [text]="liveHint()" />
          </div>
          @if (space.canSwitch()) {
            <a class="nav-link" [routerLink]="spacesUrl">
              <app-icon name="swap-horizontal" class="text-lg leading-none" />
              Cambiar de espacio
            </a>
          }
          @if (auth.user()?.superadmin) {
            <a class="nav-link" [routerLink]="consoleUrl">
              <app-icon name="shield-account-outline" class="text-lg leading-none" />
              Consola
            </a>
          }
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
        <!--
          Closer together on a short screen, with the button of the menu too: at 320 px "Soporte" was left two
          lines. And for a superadmin, with the one of the console, which a short screen has in the menu and who is
          told their space (under this) has there.
        -->
        @let withConsole = auth.user()?.superadmin && !space.asSuperadmin();
        <header class="flex items-center border-b border-line bg-surface px-3 py-2 short:gap-1 md:hidden" [class]="withConsole ? 'gap-1' : 'gap-2'">
          <app-logo size="sm" />
          <span class="flex-1 font-semibold">Soporte</span>
          @if (withConsole) {
            <a class="btn btn-ghost btn-icon px-2 short:hidden" [routerLink]="consoleUrl" aria-label="Consola">
              <app-icon name="shield-account-outline" class="text-lg" />
            </a>
          }
          @if (withReminders()) {
            <button type="button" class="btn btn-ghost btn-icon relative px-2" (click)="remindersOpen.set(true)" [attr.aria-label]="bell().label">
              <app-icon [name]="bell().count ? 'bell-ring-outline' : 'bell-outline'" class="text-lg" />
              @if (bell().count) {
                <span class="absolute -top-0.5 -right-0.5 min-w-4 rounded-full bg-danger-fill px-1 text-center text-[10px] leading-4 font-semibold text-white">{{ bell().count }}</span>
              }
            </button>
          }
          <!-- Named by what it does, as the one of the menu: "Cambiar tema" did not say which one is on. -->
          <button type="button" class="btn btn-ghost btn-icon px-2" (click)="theme.toggle()" [attr.aria-label]="theme.dark() ? 'Tema claro' : 'Tema oscuro'">
            <app-icon [name]="theme.dark() ? 'white-balance-sunny' : 'weather-night'" class="text-lg" />
          </button>
          <button type="button" class="btn btn-ghost btn-icon px-2" (click)="auth.logout()" aria-label="Salir">
            <app-icon name="logout" class="text-lg" />
          </button>
          <!--
            On a short screen (a phone on its side, a page zoomed to 400 %) the bar of tabs would be
            after the content, thousands of pixels down: the four screens are behind this button,
            under the header. A disclosure: Escape closes it and leaves the focus here. Last in the
            header, so that the next Tab goes into the menu it opened.
          -->
          <button
            #menuButton
            type="button"
            class="btn btn-ghost btn-icon hidden px-2 short:inline-flex"
            aria-label="Menú"
            aria-controls="short-menu"
            [attr.aria-expanded]="menuOpen()"
            (click)="menuOpen.set(!menuOpen())"
            (keydown.escape)="closeMenu($event)"
          >
            <app-icon [name]="menuOpen() ? 'close' : 'menu'" class="text-lg" />
          </button>
        </header>

        <!-- In the page only on a short screen, as its button, where it stands for the bar of tabs. -->
        <nav
          id="short-menu"
          class="hidden border-b border-line bg-surface max-md:short:flex"
          [hidden]="!menuOpen()"
          aria-label="Principal"
        >
          @for (link of links(); track link.label) {
            <a
              class="tab-link"
              [routerLink]="link.path"
              routerLinkActive="active"
              ariaCurrentWhenActive="page"
              (click)="closeMenu()"
              (keydown.escape)="closeMenu($event)"
            >
              <app-icon [name]="link.icon" class="text-xl leading-none" />
              {{ link.label }}
            </a>
          }
          @if (withConsole) {
            <a class="tab-link" [routerLink]="consoleUrl" (keydown.escape)="closeMenu($event)">
              <app-icon name="shield-account-outline" class="text-xl leading-none" />
              Consola
            </a>
          }
        </nav>

        <!--
          Whose cases these are, where there is more than one space. A superadmin has it on every
          screen: they may be working in a space that is not theirs. A member, only where there is no
          menu at the side to say it. On a short screen it goes with the header.
        -->
        @if (space.asSuperadmin()) {
          <!-- The tint goes over the surface, as in the panels: over the grey of the page it was brown. -->
          <section class="border-b border-line bg-surface" aria-label="Espacio">
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5 bg-warning/10 px-4 py-1.5">
              <p class="flex min-w-0 items-center gap-2">
                <app-icon name="shield-account-outline" class="text-lg leading-none text-warning" />
                <span>Estás en <strong class="font-semibold">{{ space.active()?.name }}</strong> como superadmin</span>
              </p>
              <div class="ml-auto flex flex-wrap gap-2">
                <a class="btn btn-soft py-1.5" [routerLink]="consoleUrl">Ir a la consola</a>
                <a class="btn btn-soft py-1.5" [routerLink]="spacesUrl">Salir del espacio</a>
              </div>
            </div>
          </section>
        } @else if (space.slug()) {
          <section class="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line bg-surface px-3 py-1.5 md:hidden" aria-label="Espacio">
            <p class="flex min-w-0 items-center gap-2 text-muted">
              <app-icon name="domain" class="text-lg leading-none" />
              <span>{{ space.active()?.name }}</span>
            </p>
            @if (space.canSwitch()) {
              <a class="btn btn-soft ml-auto py-1.5" [routerLink]="spacesUrl">
                <app-icon name="swap-horizontal" />
                Cambiar de espacio
              </a>
            }
          </section>
        }

        <main #main id="contenido" tabindex="-1" class="min-h-0 flex-1 overflow-auto outline-none short:flex-auto short:overflow-visible">
          <router-outlet />
        </main>

        <!-- Not on a short screen, where it would be after everything else: the menu of the header stands for it. -->
        <nav class="flex border-t border-line bg-surface md:hidden short:hidden" aria-label="Principal">
          @for (link of links(); track link.label) {
            <a class="tab-link" [routerLink]="link.path" routerLinkActive="active" ariaCurrentWhenActive="page">
              <app-icon [name]="link.icon" class="text-xl leading-none" />
              {{ link.label }}
            </a>
          }
        </nav>
      </div>
    </div>

    @if (remindersOpen() && withReminders()) {
      <app-reminders-panel (closed)="remindersOpen.set(false)" />
    }
    <!-- After everything else: the question it asks goes over the panel or the dialog that asked. -->
    <app-confirm />
  `,
})
export class Shell {
  protected readonly auth = inject(Auth);
  protected readonly space = inject(SpaceSession);
  protected readonly theme = inject(Theme);
  protected readonly reminders = inject(Reminders);
  private readonly alerts = inject(Alerts);
  private readonly notices = inject(Notices);
  protected readonly live = inject(Live);
  protected readonly remindersOpen = signal(false);
  protected readonly liveHint = computed(() =>
    this.live.connected() ? 'Los cambios de otras personas y del asistente aparecen solos' : 'Sin conexión en vivo. Reintentando; mientras tanto recarga para ver cambios',
  );
  private readonly catalogs = inject(Catalogs);
  private readonly toast = inject(Toast);
  private readonly branding = inject(Branding);
  private readonly router = inject(Router);
  private readonly menuButton = viewChild.required<ElementRef<HTMLButtonElement>>('menuButton');
  /** The four screens, behind the button of the header on a short screen. */
  protected readonly menuOpen = signal(false);

  /** The screens the person may see, at their addresses in the space of this tab. */
  protected readonly links = computed(() => this.space.screens().map((screen) => ({ ...screen, path: this.space.link(screen.path) })));
  /**
   * The cases to attend to, the cases somebody else assigned to the person that they have not read and,
   * for who administers the space, the alerts they have not read. Its name starts as what is on screen,
   * "Avisos" and the number of all: who speaks to the computer says what they see.
   */
  protected readonly bell = computed(() => {
    const cases = this.reminders.count();
    const notices = this.notices.unread();
    const alerts = this.alerts.unread();
    if (!notices && !alerts) return { count: cases, label: `Avisos: ${cases} casos` };
    const parts = [
      cases && `${cases} casos`,
      notices && (notices === 1 ? '1 asignación nueva' : `${notices} asignaciones nuevas`),
      alerts && (alerts === 1 ? '1 alerta nueva' : `${alerts} alertas nuevas`),
    ].filter((part) => typeof part === 'string');
    const count = cases + notices + alerts;
    if (parts.length === 1) return { count, label: `Avisos: ${parts[0]}` };
    return { count, label: `Avisos: ${count} (${parts.slice(0, -1).join(', ')} y ${parts.at(-1)})` };
  });
  protected readonly withReminders = computed(() => this.space.can('casos.ver'));
  protected readonly spacesUrl = SPACES_URL;
  protected readonly consoleUrl = CONSOLE_URL;

  constructor() {
    void this.readUser();
    this.catalogs.ensure().catch((error: unknown) => this.toast.error(error));
    this.reminders.start();
    this.alerts.start();
    this.notices.start();
    this.live.start();
    inject(DestroyRef).onDestroy(() => {
      this.reminders.stop();
      this.alerts.stop();
      this.notices.stop();
      this.live.stop();
    });

    // Changes made elsewhere (another person, another tab, an assistant through MCP).
    // Changes to cases reach the bell on their own (see Reminders.start).
    effect(() => {
      if (!this.live.settings()) return;
      untracked(() => {
        this.reminders.refreshSoon();
        // The company logo is a setting too: someone else may have just changed it.
        void this.branding.load();
      });
    });
    effect(() => {
      if (this.live.catalogs()) untracked(() => this.catalogs.reload().catch(() => undefined));
    });
    // What the person may do here changed while they are on a screen (see Live), and it is no longer one of
    // theirs: to the first of the ones they have. The guards only see to the way into one.
    effect(() => {
      const screens = this.space.screens();
      untracked(() => {
        if (!this.auth.user() || this.space.needed()) return;
        const here = this.router.url.replace(/^\/o\/[^/?#]+/, '').split(/[?#]/)[0];
        if (!SCREENS.some(({ path }) => path === here) || screens.some(({ path }) => path === here)) return;
        this.toast.error('Tu rol cambió: ya no puedes ver esa pantalla.');
        void this.router.navigateByUrl(this.space.home());
      });
    });
    // With the cases comes their bell, and without them it goes. As the shell opens, `start` asks for it.
    let before = this.withReminders();
    effect(() => {
      const now = this.withReminders();
      if (now !== before) untracked(() => void this.reminders.refresh());
      before = now;
    });
  }

  /**
   * A session may be older than the last change to its user (or than the roles themselves), and than
   * the second space of the installation: the address then goes on as the ones of a space do.
   */
  private async readUser(): Promise<void> {
    try {
      await this.space.refresh();
    } catch {
      // A rejected session already goes back to the login on its own (authInterceptor).
      return;
    }
    const url = this.router.url;
    if (this.space.slug() && SCREENS.some(({ path }) => url.startsWith(path))) await this.router.navigateByUrl(this.space.link(url), { replaceUrl: true });
  }

  /**
   * Closes the menu of a short screen, and stops the Escape that closed it: the screen under it
   * would hear it too. The focus is left on its button, where it was opened, when it was in the
   * menu: a link pressed there leaves the screen with the menu.
   */
  protected closeMenu(event?: Event): void {
    if (!this.menuOpen()) return;
    event?.stopPropagation();
    event?.preventDefault();
    const button = this.menuButton().nativeElement;
    const within = document.activeElement instanceof Node && (button === document.activeElement || document.getElementById('short-menu')?.contains(document.activeElement));
    this.menuOpen.set(false);
    if (within) button.focus();
  }
}
