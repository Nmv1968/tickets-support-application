import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, computed, inject, linkedSignal, signal, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AdminApi, letsIn } from '../../core/admin-api';
import type { AdminMembership, AdminUser } from '../../core/admin-api';
import { Auth } from '../../core/auth';
import { Confirm } from '../../core/confirm';
import { Icon } from '../../core/icon';
import { liveResource } from '../../core/loading';
import { SoftDisabled } from '../../core/soft-disabled';
import { Status } from '../../core/status';
import { errorMessage } from '../../core/ui';
import { ListState } from './list-state';
import { MembershipsDialog } from './memberships-dialog';
import { NewUserDialog } from './new-user-dialog';
import { ResetPasswordDialog } from './reset-password-dialog';
import { consoleWrites, countOf, keepFocus, renameField } from './writes';

const PAGE_SIZE = 50;
const NAME_MAX = 80;
const SEARCH_DELAY_MS = 300;

/** What `user` loses with the superadmin, said of them or, when it is them who asks, to them. */
function revokeText({ memberships }: AdminUser, mine: boolean): string {
  const total = memberships.length;
  const open = memberships.filter(letsIn).length;
  const lost = mine ? 'Dejarás de usar esta consola, y tu sesión se cierra ahora.' : 'Dejará de usar esta consola, y se cierran sus sesiones abiertas.';
  const can = mine ? 'podrás' : 'podrá';
  const spaces = `${mine ? 'tu' : 'su'}${total === 1 ? ' espacio' : `s ${total} espacios`}`;
  if (open > 0) return `${lost} Solo ${can} entrar a ${open < total ? `${open} de ` : ''}${spaces}.`;
  const why = total
    ? `${mine ? 'te' : 'lo'} desactivaron en ${spaces}, o ${total === 1 ? 'está suspendido' : 'están suspendidos'}`
    : `no ${mine ? 'eres' : 'es'} miembro de ningún espacio`;
  return `${lost} No ${can} ingresar: ${why}.`;
}

/** Every user of the installation: making them, what spaces they are in, their password, who is a superadmin and who may come in. */
@Component({
  selector: 'app-console-users',
  imports: [FormsModule, Icon, ListState, MembershipsDialog, NewUserDialog, ResetPasswordDialog, SoftDisabled, Status],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="mx-auto flex max-w-4xl flex-col gap-4 p-3 md:p-5">
      <div class="flex flex-wrap items-center gap-2">
        <h1 #title tabindex="-1" class="mr-auto text-lg font-semibold outline-none">Usuarios</h1>
        <button type="button" class="btn btn-primary" (click)="creating.set(true)"><app-icon name="plus" class="text-base" /> Nuevo usuario</button>
      </div>

      <div class="relative">
        <app-icon name="magnify" class="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-base text-muted" />
        <input class="input pl-8" type="search" placeholder="Buscar por nombre o usuario" aria-label="Buscar usuarios" [ngModel]="searchText()" (ngModelChange)="onSearch($event)" />
      </div>

      <app-list-state [ready]="!!list.value()" [loading]="list.loading()" [asked]="list.asked()" [error]="error()" (retry)="list.refresh()" />

      @if (list.value(); as answer) {
        <ul class="card divide-y divide-line" aria-label="Usuarios" [attr.aria-busy]="list.loading()">
          @for (user of answer.items; track user.id) {
            @let mine = user.id === auth.user()?.id;
            <li class="space-y-1.5 px-3 py-2.5" [attr.data-user]="user.username">
              <div class="flex flex-wrap items-center gap-2">
                <div class="min-w-40 flex-1">
                  <input
                    class="cell-control cursor-text font-medium"
                    [class.text-muted]="!user.active"
                    [attr.maxlength]="nameMax"
                    [value]="user.name"
                    [attr.aria-label]="'Nombre de ' + user.username"
                    (change)="rename(user, $event)"
                  />
                  <div class="px-1.5 pt-0.5 text-xs text-muted">{{ user.username }}</div>
                </div>
                @if (user.assistant) {
                  <span class="badge bg-elevated text-muted"><app-icon name="connection" /> Asistente MCP</span>
                }
                @if (!user.active) {
                  <span class="badge bg-elevated text-muted">Inactivo</span>
                } @else if (!user.canLogin) {
                  <span class="badge st-PENDING">Sin contraseña</span>
                } @else if (user.mustChangePassword) {
                  <span class="badge st-PENDING">Debe cambiar su contraseña</span>
                }
                @if (!user.assistant) {
                  <!-- It changes once the API says so, and not as it is pressed: it asks first. -->
                  <label class="flex cursor-pointer items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      role="switch"
                      class="sr-only"
                      [checked]="user.superadmin"
                      [attr.aria-label]="'Superadmin: ' + user.name"
                      (click)="$event.preventDefault(); toggleSuperadmin(user)"
                    />
                    <span class="toggle" aria-hidden="true"></span>
                    <span aria-hidden="true">Superadmin</span>
                  </label>
                }
              </div>
              <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <p class="min-w-40 flex-1 px-1.5 text-xs text-muted" data-spaces>
                  @for (membership of user.memberships; track membership.space.id) {
                    <span class="text-ink">{{ membership.space.name }}</span> ({{ roleOf(membership) }}){{ $last ? '' : ', ' }}
                  } @empty {
                    {{ user.superadmin ? 'Entra a todos los espacios, sin ser miembro de ninguno' : user.assistant ? 'Ya no es el asistente de ningún espacio' : 'En ningún espacio' }}
                  }
                </p>
                <div class="flex flex-wrap items-center gap-1">
                  @if (inAssistants(user)) {
                    <span class="px-2 py-1 text-xs text-muted">Se maneja en Asistentes</span>
                  } @else {
                    @if (!user.assistant) {
                      <button type="button" class="btn btn-soft px-2 py-1 text-xs" [attr.aria-label]="'Espacios de ' + user.name" (click)="open({ dialog: 'spaces', user })">
                        <app-icon name="domain" /> Espacios
                      </button>
                    }
                    @if (mine) {
                      <!-- The API refuses both: written here, the password would end this very session. -->
                      <span class="px-2 py-1 text-xs text-muted">Tu contraseña, en Configuración &gt; Mi cuenta</span>
                    } @else {
                      @if (!user.assistant) {
                        <button type="button" class="btn btn-soft px-2 py-1 text-xs" [attr.aria-label]="'Restablecer contraseña de ' + user.name" (click)="open({ dialog: 'password', user })">
                          <app-icon name="key-outline" /> Restablecer contraseña
                        </button>
                      }
                      <button type="button" class="btn btn-soft px-2 py-1 text-xs" [appSoftDisabled]="writes.busy()" [attr.aria-label]="(user.active ? 'Desactivar a ' : 'Activar a ') + user.name" (click)="toggleActive(user)">
                        {{ user.active ? 'Desactivar' : 'Activar' }}
                      </button>
                    }
                  }
                </div>
              </div>
            </li>
          } @empty {
            <li class="p-6 text-center text-muted">Ningún usuario coincide con «{{ q() }}».</li>
          }
        </ul>

        <div class="flex items-center gap-3 text-xs text-muted">
          <app-status>{{ countOf(answer.total, 'usuario', 'usuarios') }}</app-status>
          @if (pageCount() > 1) {
            <div class="ml-auto flex items-center gap-1">
              <button type="button" class="btn btn-soft btn-icon px-2 py-1" [appSoftDisabled]="page() <= 1" (click)="page.set(page() - 1)" aria-label="Página anterior">
                <app-icon name="chevron-left" />
              </button>
              <span>Página {{ page() }} de {{ pageCount() }}</span>
              <button type="button" class="btn btn-soft btn-icon px-2 py-1" [appSoftDisabled]="page() >= pageCount()" (click)="page.set(page() + 1)" aria-label="Página siguiente">
                <app-icon name="chevron-right" />
              </button>
            </div>
          }
        </div>
        <p class="text-xs text-muted">
          Cada usuario es uno solo en toda la instalación, con un rol en cada espacio. Un superadmin entra a todos y usa esta consola. Uno inactivo no puede
          ingresar a ninguno, y lo que registró se conserva con su nombre.
        </p>
      }
    </div>

    @if (creating()) {
      <app-new-user-dialog (closed)="creating.set(false)" (created)="onCreated()" />
    }
    @if (opened(); as o) {
      @if (o.dialog === 'spaces') {
        <app-memberships-dialog [user]="o.user" (closed)="opened.set(null)" (changed)="list.reread()" />
      } @else {
        <app-reset-password-dialog [user]="o.user" (closed)="opened.set(null)" (done)="onPasswordReset()" />
      }
    }
  `,
})
export class ConsoleUsersPage {
  private readonly api = inject(AdminApi);
  private readonly confirm = inject(Confirm);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly title = viewChild.required<ElementRef<HTMLElement>>('title');
  protected readonly auth = inject(Auth);

  protected readonly searchText = signal('');
  protected readonly q = signal('');
  private searchTimer: ReturnType<typeof setTimeout> | undefined;
  /** Back to the first page whenever the search changes. */
  protected readonly page = linkedSignal({ source: this.q, computation: () => 1 });

  protected readonly error = signal('');
  protected readonly list = liveResource({
    params: () => ({ q: this.q(), page: this.page(), pageSize: PAGE_SIZE }),
    load: async (query, abort, current) => {
      const answer = await this.api.users(query, abort);
      this.error.set('');
      // To the dialog of the spaces of a user, which is over the page, when what leaves is in it.
      keepFocus(this.injector, () => this.host.querySelector('[role=dialog] h2'), () => this.title().nativeElement);
      // Past the end: somebody else changed what the search finds. The last page there is.
      const last = Math.max(1, Math.ceil(answer.total / PAGE_SIZE));
      if (current() && query.page > last) this.page.set(last);
      return answer;
    },
    failed: (error) => this.error.set(`No se pudieron cargar los usuarios: ${errorMessage(error)}`),
  });
  protected readonly pageCount = computed(() => Math.ceil((this.list.value()?.total ?? 0) / PAGE_SIZE));
  protected readonly writes = consoleWrites(() => this.list.reread());

  protected readonly creating = signal(false);
  /** The dialog open about a user, as the list last had them: their spaces change while it is open. */
  protected readonly opened = linkedSignal<AdminUser[] | undefined, { dialog: 'spaces' | 'password'; user: AdminUser } | null>({
    source: () => this.list.value()?.items,
    computation: (items, previous) => {
      const before = previous?.value ?? null;
      return before && { ...before, user: items?.find(({ id }) => id === before.user.id) ?? before.user };
    },
  });

  protected readonly nameMax = NAME_MAX;
  protected readonly countOf = countOf;

  constructor() {
    this.destroyRef.onDestroy(() => clearTimeout(this.searchTimer));
  }

  protected onSearch(text: string): void {
    this.searchText.set(text);
    clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => this.q.set(text.trim()), SEARCH_DELAY_MS);
  }

  protected open(dialog: { dialog: 'spaces' | 'password'; user: AdminUser }): void {
    this.opened.set(dialog);
  }

  /** "Administrador", "Agente, desactivado ahí": what the user is in a space. */
  protected roleOf({ role, active, space }: AdminMembership): string {
    return [role.name, ...(active ? [] : ['desactivado ahí']), ...(space.status === 'SUSPENDED' ? ['espacio suspendido'] : [])].join(', ');
  }

  /** Whether Asistentes has them, as the assistant of a space that may log in. Of the others, the one thing left to do is to close their account, here. */
  protected inAssistants({ assistant, active, memberships }: AdminUser): boolean {
    return assistant && active && memberships.some((membership) => membership.active);
  }

  protected rename(user: AdminUser, event: Event): Promise<void> {
    return renameField(event, user.name, async (name) => {
      const renamed = await this.writes.run(() => this.api.updateUser(user.id, { name }), 'Nombre actualizado');
      // The person themselves: their name is in the menu. Only here: the next screen of a space reads them again.
      if (renamed && user.id === this.auth.user()?.id) this.auth.user.update((me) => me && { ...me, name });
      return renamed;
    });
  }

  protected async toggleSuperadmin(user: AdminUser): Promise<void> {
    if (this.writes.busy()) return;
    const { name, superadmin } = user;
    const mine = user.id === this.auth.user()?.id;
    const question = superadmin
      ? {
          title: mine ? '¿Dejar de ser superadmin?' : `¿Quitar el superadmin a ${name}?`,
          message: revokeText(user, mine),
          confirmLabel: 'Quitar superadmin',
          danger: true,
        }
      : {
          title: `¿Hacer superadmin a ${name}?`,
          message: 'Podrá entrar a todos los espacios con todos los permisos, y usar esta consola: crear y eliminar espacios, y manejar a todos los usuarios.',
          confirmLabel: 'Hacer superadmin',
        };
    if (!(await this.confirm.ask(question, this.destroyRef))) return;
    await this.writes.run(() => this.api.updateUser(user.id, { superadmin: !superadmin }), superadmin ? `${name} ya no es superadmin` : `${name} ahora es superadmin`);
  }

  protected async toggleActive(user: AdminUser): Promise<void> {
    if (user.active) {
      const spaces = user.memberships.length;
      const own = spaces > 1 ? `ninguno de sus ${spaces} espacios` : spaces ? `su espacio, ${user.memberships[0].space.name},` : 'ningún espacio';
      const where = user.superadmin ? 'ningún espacio ni a esta consola' : own;
      const message = `No podrá ingresar a ${where} hasta que lo actives de nuevo, y se cierran sus sesiones abiertas. Lo que registró se conserva con su nombre.`;
      if (!(await this.confirm.ask({ title: `¿Desactivar a ${user.name}?`, message, confirmLabel: 'Desactivar', danger: true }, this.destroyRef))) return;
    }
    await this.writes.run(() => this.api.updateUser(user.id, { active: !user.active }), user.active ? 'Usuario desactivado' : 'Usuario activado');
  }

  protected onCreated(): void {
    this.creating.set(false);
    this.list.reread();
  }

  protected onPasswordReset(): void {
    this.opened.set(null);
    this.list.reread();
  }
}
