import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { Permission } from '../../core/api';
import { Auth } from '../../core/auth';
import { Icon } from '../../core/icon';
import { PasswordReveal } from '../../core/password-reveal';
import type { IconName } from '../../core/icons';
import { SoftDisabled } from '../../core/soft-disabled';
import { SpaceSession } from '../../core/space';
import { Toast } from '../../core/toast';
import { PASSWORD_MIN } from '../../core/ui';
import { AiTab } from './ai-tab';
import { AuditTab } from './audit-tab';
import { BrandingTab } from './branding-tab';
import { ModulesTab } from './modules-tab';
import { ASSIGNEES, COMPANIES, NamedCatalogTab } from './named-catalog-tab';
import { RemindersTab } from './reminders-tab';
import { RolesTab } from './roles-tab';
import { SlaTab } from './sla-tab';
import { SupportTypesTab } from './support-types-tab';
import { UsersTab } from './users-tab';

type TabId = 'users' | 'roles' | 'assignees' | 'companies' | 'supportTypes' | 'modules' | 'sla' | 'reminders' | 'ai' | 'branding' | 'audit' | 'account';

@Component({
  selector: 'app-settings',
  imports: [FormsModule, UsersTab, RolesTab, NamedCatalogTab, SupportTypesTab, ModulesTab, SlaTab, RemindersTab, AiTab, BrandingTab, AuditTab, Icon, PasswordReveal, SoftDisabled],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="mx-auto max-w-4xl space-y-4 p-3 md:p-5">
      <h1 class="text-lg font-semibold">Configuración</h1>

      <!-- Where they land when there is nothing else for them: why, and what to do about it. -->
      @if (nothingElse()) {
        <p class="card p-4">Tu rol{{ role() ? ', «' + role() + '»,' : '' }} no da acceso a los casos ni a otra parte de Soporte. Si lo necesitas para tu trabajo, pídeselo a un administrador.</p>
      }

      <!--
        More tabs than fit in a line: a phone scrolls them sideways, a wider screen puts them in two lines.
        Tabs as the keyboard expects them: one stop of the Tab key, the one chosen; the arrows, Home
        and End move between them and choose. The chosen one has a line under it, besides its colours.
      -->
      <div class="flex gap-1 overflow-x-auto rounded-control bg-elevated p-1 md:flex-wrap" role="tablist" aria-label="Secciones de configuración">
        @for (item of tabs(); track item.id) {
          <button
            type="button"
            role="tab"
            class="flex items-center gap-1.5 rounded-lg border-b-2 border-transparent px-3 py-1.5 text-sm font-medium whitespace-nowrap text-muted aria-selected:border-primary aria-selected:bg-surface aria-selected:text-ink"
            [id]="'settings-tab-' + item.id"
            aria-controls="settings-panel"
            [attr.aria-selected]="shown() === item.id"
            [attr.tabindex]="shown() === item.id ? 0 : -1"
            (click)="tab.set(item.id)"
            (keydown)="onTabKey($event)"
          >
            <app-icon [name]="item.icon" class="text-base leading-none" />
            {{ item.label }}
          </button>
        }
      </div>

      <div id="settings-panel" role="tabpanel" tabindex="0" class="rounded-card focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary" [attr.aria-labelledby]="'settings-tab-' + shown()">
      @switch (shown()) {
        @case ('users') {
          <app-users-tab />
        }
        @case ('roles') {
          <app-roles-tab />
        }
        @case ('assignees') {
          <app-named-catalog-tab [catalog]="assignees" />
        }
        @case ('companies') {
          <app-named-catalog-tab [catalog]="companies" />
        }
        @case ('supportTypes') {
          <app-support-types-tab />
        }
        @case ('modules') {
          <app-modules-tab />
        }
        @case ('sla') {
          <app-sla-tab />
        }
        @case ('reminders') {
          <app-reminders-tab />
        }
        @case ('ai') {
          <app-ai-tab />
        }
        @case ('branding') {
          <app-branding-tab />
        }
        @case ('audit') {
          <app-audit-tab />
        }
        @case ('account') {
          <form class="card max-w-md space-y-3 p-4" (ngSubmit)="changePassword()">
            <h2 class="font-semibold">Cambiar mi contraseña</h2>
            <div>
              <label class="label" for="pw-current">Contraseña actual</label>
              <app-password-reveal><input id="pw-current" class="input" type="password" name="current" autocomplete="current-password" [(ngModel)]="current" /></app-password-reveal>
            </div>
            <div>
              <label class="label" for="pw-next">Contraseña nueva (mínimo {{ passwordMin }} caracteres)</label>
              <app-password-reveal><input id="pw-next" class="input" type="password" name="next" autocomplete="new-password" [(ngModel)]="next" /></app-password-reveal>
            </div>
            <!-- Keeps the focus once the password is changed and the fields are empty again. -->
            <button type="submit" class="btn btn-primary" [appSoftDisabled]="!current() || next().length < passwordMin">Cambiar contraseña</button>
          </form>
        }
      }
      </div>
    </div>
  `,
})
export class SettingsPage {
  private readonly toast = inject(Toast);
  private readonly auth = inject(Auth);
  private readonly space = inject(SpaceSession);

  /**
   * `needs`: what it takes to see the tab, the same the API asks of what is done in it: a permission
   * or, for the logo and the audit, to be an administrator of the space: no role of the team has those. Everyone has
   * their own account. An agent has the catalogs besides.
   */
  private readonly allTabs: { id: TabId; label: string; icon: IconName; needs: Permission | 'space-admin' | null }[] = [
    { id: 'users', label: 'Usuarios', icon: 'account-multiple-outline', needs: 'usuarios.gestionar' },
    { id: 'roles', label: 'Roles', icon: 'shield-account-outline', needs: 'usuarios.gestionar' },
    { id: 'assignees', label: 'Responsables', icon: 'account-hard-hat-outline', needs: 'catalogos.editar' },
    { id: 'companies', label: 'Empresas', icon: 'domain', needs: 'catalogos.editar' },
    { id: 'supportTypes', label: 'Tipos de soporte', icon: 'tag-multiple-outline', needs: 'catalogos.editar' },
    { id: 'modules', label: 'Módulos', icon: 'view-grid-outline', needs: 'catalogos.editar' },
    { id: 'sla', label: 'SLA', icon: 'timer-cog-outline', needs: 'config.sla' },
    { id: 'reminders', label: 'Recordatorios', icon: 'bell-cog-outline', needs: 'config.sla' },
    { id: 'ai', label: 'IA', icon: 'creation-outline', needs: 'config.ia' },
    // "Logo" and not "Empresa": the companies of the catalog are the clients, and have their own tab.
    { id: 'branding', label: 'Logo', icon: 'image-outline', needs: 'space-admin' },
    { id: 'audit', label: 'Auditoría', icon: 'clipboard-text-clock-outline', needs: 'space-admin' },
    { id: 'account', label: 'Mi cuenta', icon: 'account-key-outline', needs: null },
  ];
  protected readonly tabs = computed(() =>
    this.allTabs.filter(({ needs }) => needs === null || (needs === 'space-admin' ? this.auth.isSpaceAdmin() : this.space.can(needs))),
  );
  /** No screen of the space and no other tab: they only have their account. */
  protected readonly nothingElse = computed(() => this.tabs().length === 1 && this.space.screens().length === 1);
  protected readonly role = computed(() => this.auth.user()?.spaceRole?.name);
  /** The tab chosen. */
  protected readonly tab = signal<TabId>('users');
  /** The tab on screen: the one chosen while this user has it, the first one they have otherwise. */
  protected readonly shown = computed(() => (this.tabs().some((item) => item.id === this.tab()) ? this.tab() : this.tabs()[0].id));
  protected readonly assignees = ASSIGNEES;
  protected readonly companies = COMPANIES;
  protected readonly current = signal('');
  protected readonly next = signal('');
  protected readonly passwordMin = PASSWORD_MIN;
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  /**
   * The arrows, Home and End on a tab: the focus goes to the tab before or after it (round the
   * row), the first or the last, and that one is chosen. Brought into view: on a phone the row
   * scrolls sideways.
   */
  protected onTabKey(event: KeyboardEvent): void {
    const tabs = this.tabs();
    const at = tabs.findIndex((item) => item.id === this.shown());
    const moves: Partial<Record<string, number>> = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: tabs.length - 1 };
    const to = moves[event.key];
    if (to === undefined) return;
    event.preventDefault();
    const next = tabs[(to + tabs.length) % tabs.length];
    this.tab.set(next.id);
    const button = this.host.querySelector<HTMLElement>(`#settings-tab-${next.id}`);
    button?.focus();
    button?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  protected async changePassword(): Promise<void> {
    try {
      await this.auth.changePassword(this.current(), this.next());
      this.current.set('');
      this.next.set('');
      this.toast.ok('Contraseña cambiada. Si tenías la sesión abierta en otro navegador o equipo, allí se cerró.');
    } catch (error) {
      this.toast.error(error);
    }
  }
}
