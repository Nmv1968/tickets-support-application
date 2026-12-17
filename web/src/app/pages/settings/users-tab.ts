import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, computed, inject, linkedSignal, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Api } from '../../core/api';
import type { User } from '../../core/api';
import { Auth } from '../../core/auth';
import { Catalogs } from '../../core/catalogs';
import { Confirm } from '../../core/confirm';
import { focusAfterRender, focusProblem } from '../../core/focus';
import { Icon } from '../../core/icon';
import { PasswordReveal } from '../../core/password-reveal';
import { rolesResource, withinReach } from '../../core/roles';
import { SELECT } from '../../core/select';
import { SoftDisabled } from '../../core/soft-disabled';
import { Toast } from '../../core/toast';
import { PASSWORD_MIN } from '../../core/ui';

/** The shortest username a new user can have: what the API asks for. */
const USERNAME_MIN = 3;

/** The users of the space and their role in it. Only whoever manages the users has this tab (see SettingsPage). */
@Component({
  selector: 'app-users-tab',
  imports: [FormsModule, ...SELECT, Icon, PasswordReveal, SoftDisabled],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-4">
      <!-- Aligned at the top: the message under a field must not move the others. -->
      <form class="card grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_1fr_10rem_auto] lg:items-start" (ngSubmit)="create()">
        <div>
          <label class="label" for="user-name">Nombre</label>
          <input
            id="user-name"
            class="input aria-[invalid=true]:border-danger"
            name="name"
            placeholder="Ana Torres"
            required
            [(ngModel)]="name"
            [attr.aria-invalid]="problems().name ? 'true' : null"
            [attr.aria-describedby]="problems().name ? 'user-name-error' : null"
          />
          @if (problems().name; as problem) {
            <p class="field-error" id="user-name-error"><app-icon name="alert-circle-outline" class="text-danger" /> {{ problem }}</p>
          }
        </div>
        <div>
          <label class="label" for="user-username">Usuario (mínimo {{ usernameMin }})</label>
          <input
            id="user-username"
            class="input aria-[invalid=true]:border-danger"
            name="username"
            placeholder="ana.torres"
            autocomplete="off"
            required
            [(ngModel)]="username"
            [attr.aria-invalid]="problems().username ? 'true' : null"
            [attr.aria-describedby]="problems().username ? 'user-username-error' : null"
          />
          @if (problems().username; as problem) {
            <p class="field-error" id="user-username-error"><app-icon name="alert-circle-outline" class="text-danger" /> {{ problem }}</p>
          }
        </div>
        <div>
          <label class="label" for="user-password">Contraseña (mínimo {{ passwordMin }})</label>
          <app-password-reveal>
            <input
              id="user-password"
              class="input aria-[invalid=true]:border-danger"
              name="password"
              type="password"
              autocomplete="new-password"
              required
              [(ngModel)]="password"
              [attr.aria-invalid]="problems().password ? 'true' : null"
              [attr.aria-describedby]="problems().password ? 'user-password-error' : null"
            />
          </app-password-reveal>
          @if (problems().password; as problem) {
            <p class="field-error" id="user-password-error"><app-icon name="alert-circle-outline" class="text-danger" /> {{ problem }}</p>
          }
        </div>
        <div>
          <label class="label" for="user-role">Rol</label>
          <ng-select
            labelForId="user-role"
            name="role"
            placeholder="Elige uno"
            bindValue="id"
            bindLabel="name"
            [items]="offered()"
            [loading]="!roles.value() && roles.loading()"
            [clearable]="false"
            [searchable]="false"
            [(ngModel)]="role"
          />
          @if (problems().role; as problem) {
            <p class="field-error"><app-icon name="alert-circle-outline" class="text-danger" /> {{ problem }}</p>
          }
        </div>
        <!-- Never disabled for a field left short: pressed, it says which one. While it waits it keeps the focus. -->
        <button type="submit" class="btn btn-primary lg:mt-5" [appSoftDisabled]="creating()">
          <app-icon name="plus" /> Agregar
        </button>
      </form>

      <div class="card @container overflow-auto">
        <table class="w-full text-left">
          <thead class="bg-elevated text-xs text-muted">
            <tr>
              <th class="px-3 py-2 font-medium">Nombre y usuario</th>
              <th class="px-3 py-2 font-medium">Rol</th>
              <th class="px-3 py-2 font-medium">Acceso</th>
              <th class="px-3 py-2 text-right font-medium">Acciones</th>
            </tr>
          </thead>
          <tbody>
            @for (user of users(); track user.id) {
              @let editable = canEdit(user);
              <!-- An inactive user says so in its badge, and its name is in the softer colour: still readable, as the rest of the row. -->
              <tr class="border-t border-line">
                <td class="px-1.5 py-1">
                  <!--
                    Room for a name of some 24 characters, and the username under it rather than in a column of its own: the
                    row fits the card of a 1024 px screen, its buttons in two lines (see below). A phone scrolls the table sideways.
                  -->
                  @if (editable && user.accountEditable) {
                    <input class="cell-control min-w-[25ch] cursor-text font-medium" [class.text-muted]="!user.active" [value]="user.name" [attr.aria-label]="'Nombre de ' + user.username" (change)="rename(user, $event)" />
                  } @else {
                    <!-- In the place the field would give it. -->
                    <div class="min-w-[25ch] border border-transparent px-1.5 py-1 text-sm font-medium wrap-anywhere" [class.text-muted]="!user.active">{{ user.name }}</div>
                  }
                  <div class="px-1.5 pb-0.5 text-xs wrap-anywhere text-muted">{{ user.username }}</div>
                </td>
                @if (editable && user.id !== auth.user()?.id && !user.assistant) {
                  <td class="px-3 py-1.5">
                    <!-- Stored as it is chosen. Refused, it goes back to the one they have. -->
                    <ng-select
                      class="w-44"
                      bindValue="id"
                      bindLabel="name"
                      appendTo="body"
                      [ariaLabel]="'Rol de ' + user.name"
                      [items]="roles.value() ? offered() : [user.spaceRole]"
                      [clearable]="false"
                      [searchable]="false"
                      [ngModel]="changing().get(user.id) ?? user.spaceRole.id"
                      (ngModelChange)="changeRole(user, $event)"
                    />
                  </td>
                } @else {
                  <!-- As wide as the select of the others: a long name takes no room from the buttons. -->
                  <td class="px-3 py-2"><div class="w-44 wrap-anywhere">{{ user.spaceRole.name }}</div></td>
                }
                <td class="px-3 py-2">
                  @if (!user.active) {
                    <span class="badge bg-elevated text-muted">Inactivo</span>
                  } @else if (user.canLogin) {
                    <span class="badge st-RESOLVED">Puede ingresar</span>
                  } @else {
                    <span class="badge st-PENDING" title="Asígnale una contraseña para que pueda ingresar.">Sin contraseña</span>
                  }
                </td>
                <td class="px-3 py-1.5">
                  <!-- In two lines where that is what the table needs to fit its card; in one, scrolled to, where nothing would make it fit. -->
                  <div class="flex justify-end gap-1 @min-[44rem]:flex-wrap">
                    @if (!editable) {
                      <!-- Nothing: the API would refuse every one of them (see canEdit). -->
                    } @else if (passwordFor() === user.id) {
                      <app-password-reveal class="w-40">
                        <input
                          class="input px-2 py-1"
                          type="password"
                          placeholder="Nueva contraseña"
                          autocomplete="new-password"
                          data-new-password
                          [attr.aria-label]="'Nueva contraseña de ' + user.username"
                          [(ngModel)]="newPassword"
                          (keydown.enter)="setPassword(user)"
                        />
                      </app-password-reveal>
                      <button type="button" class="btn btn-primary px-2 py-1" [appSoftDisabled]="newPassword().length < passwordMin" (click)="setPassword(user)">Guardar</button>
                      <button type="button" class="btn btn-ghost px-2 py-1" (click)="closePassword(user)">Cancelar</button>
                    } @else if (user.id === auth.user()?.id) {
                      <!-- Nobody changes their own role or locks themselves out: another administrator does it. Their own
                           password is changed in Mi cuenta, with the current one: reset here, it would end this very session. -->
                      <span class="px-2 py-1 text-xs whitespace-nowrap text-muted">Tu contraseña, en Mi cuenta</span>
                    } @else {
                      <!-- The account of somebody who is in other spaces too is a superadmin's to change: the API would refuse the
                           password, and "Activar" where the account itself is deactivated. Their role and their state here stay. -->
                      @if (user.accountEditable) {
                        <button type="button" class="btn btn-soft px-2 py-1 text-xs" [attr.data-password-of]="user.id" [attr.aria-label]="'Contraseña de ' + user.name" (click)="askPassword(user)">
                          <app-icon name="key-outline" /> Contraseña
                        </button>
                      }
                      @if (user.accountEditable || user.accountActive) {
                        <button type="button" class="btn btn-soft px-2 py-1 text-xs" [attr.aria-label]="(user.active ? 'Desactivar a ' : 'Activar a ') + user.name" (click)="toggle(user)">
                          {{ user.active ? 'Desactivar' : 'Activar' }}
                        </button>
                      }
                      @if (manySpaces()) {
                        <button type="button" class="btn btn-ghost px-2 py-1 text-xs whitespace-nowrap text-danger" [attr.aria-label]="'Quitar del espacio a ' + user.name" (click)="remove(user)">
                          Quitar del espacio
                        </button>
                      }
                    }
                  </div>
                </td>
              </tr>
            }
          </tbody>
        </table>
      </div>
      <p class="text-xs text-muted">
        Un agente trabaja los casos y agrega responsables, empresas, tipos de soporte y módulos. Un administrador, además, maneja los usuarios y sus roles, el SLA,
        los recordatorios, la IA y el logo. Lo que hace cada uno de los demás roles está en la pestaña Roles. Un usuario inactivo no puede ingresar, ni uno «Sin
        contraseña» hasta que le asignes una con «Contraseña». Una contraseña nueva cierra las sesiones que tenga abiertas. Otro rol, o desactivar a alguien, vale
        al momento, pero no las cierra: si lo vuelves a activar, siguen sirviendo. Quienes atienden los casos se administran aparte, en la pestaña Responsables.
        @if (manySpaces() && !auth.user()?.superadmin) {
          Si alguien trabaja también en otro espacio, su nombre y su contraseña son los mismos en todos: solo un superadmin los cambia.
        }
        @if (!auth.isSpaceAdmin()) {
          A quien tiene permisos que tú no tienes solo lo cambia un administrador.
        }
      </p>
    </div>
  `,
})
export class UsersTab {
  private readonly api = inject(Api);
  private readonly toast = inject(Toast);
  protected readonly auth = inject(Auth);
  private readonly catalogs = inject(Catalogs);
  private readonly confirm = inject(Confirm);
  private readonly destroyRef = inject(DestroyRef);

  /** The users, whole: the catalogs have only their names when they were read for someone who does not manage them. */
  protected readonly users = computed(() => this.catalogs.users().filter((user): user is User => 'username' in user));
  protected readonly roles = rolesResource();
  /** The ones that whoever manages the users may give. */
  protected readonly offered = computed(() => (this.roles.value() ?? []).filter((role) => withinReach(this.auth, role)));
  /** A person may be in one space and not in another: only then is there one to be taken out of. With a single one, they are deactivated. */
  protected readonly manySpaces = computed(() => !!this.auth.user()?.multiSpace);
  protected readonly name = signal('');
  protected readonly username = signal('');
  protected readonly password = signal('');
  /** Agente until another one is chosen. Nothing for who may not give it: they choose. */
  protected readonly role = linkedSignal(() => this.offered().find((role) => role.systemKey === 'AGENT')?.id ?? null);
  /** The roles being stored, by the id of their user: each select shows the one chosen until the list has it. */
  protected readonly changing = signal<ReadonlyMap<number, number>>(new Map());
  protected readonly passwordFor = signal<number | null>(null);
  protected readonly newPassword = signal('');
  protected readonly usernameMin = USERNAME_MIN;
  protected readonly passwordMin = PASSWORD_MIN;
  protected readonly creating = signal(false);
  /** "Agregar" was pressed with a field missing or short: from then on each one says so, until it is right. */
  private readonly tried = signal(false);
  protected readonly problems = computed((): { name?: string; username?: string; password?: string; role?: string } => {
    if (!this.tried()) return {};
    return {
      name: this.name().trim() ? undefined : 'Escribe el nombre.',
      username: this.username().trim().length >= USERNAME_MIN ? undefined : `El usuario necesita al menos ${USERNAME_MIN} caracteres.`,
      password: this.password().length >= PASSWORD_MIN ? undefined : `La contraseña necesita al menos ${PASSWORD_MIN} caracteres.`,
      // Before the roles arrive there is nothing to choose: sent without one, the user is an agent.
      role: this.role() !== null || !this.roles.value() ? undefined : 'Elige el rol.',
    };
  });

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);

  constructor() {
    // The session may have changed since the catalogs were read: an agent left and an administrator
    // came in on the same tab, or the same person came back as one.
    if (this.users().length < this.catalogs.users().length) this.catalogs.reload().catch((error: unknown) => this.toast.error(error));
  }

  /**
   * Whether the session may change `user`, as the API answers: only a superadmin changes a superadmin, and
   * who manages the users with a role of the team changes only who may do no more than them (see
   * `withinReach`). Their own row says it of a superadmin whose session was stored before the update,
   * and does not say it yet.
   */
  protected canEdit(user: User): boolean {
    const me = this.auth.user();
    if (user.id === me?.id) return true;
    if (user.superadmin && !me?.superadmin) return false;
    return this.auth.isSpaceAdmin() || this.offered().some((role) => role.id === user.spaceRole.id);
  }

  private async run(action: () => Promise<unknown>, done: string): Promise<void> {
    try {
      await action();
      await this.catalogs.reload();
      this.toast.ok(done);
    } catch (error) {
      this.toast.error(error);
    }
  }

  protected async create(): Promise<void> {
    if (this.creating()) return;
    this.tried.set(true);
    const problems = this.problems();
    // To the first field that is missing or short, which says what it needs (see focusProblem).
    const wrong = (['name', 'username', 'password', 'role'] as const).find((field) => problems[field]);
    if (wrong) return focusProblem(this.injector, () => this.host.querySelector(`#user-${wrong}`), problems[wrong] ?? '');
    this.creating.set(true);
    try {
      await this.run(async () => {
        await this.api.createUser({ name: this.name().trim(), username: this.username().trim(), password: this.password(), roleId: this.role() ?? undefined });
        this.name.set('');
        this.username.set('');
        this.password.set('');
        this.role.set(this.offered().find((role) => role.systemKey === 'AGENT')?.id ?? null);
        // Empty again, and not yet missing: nothing was pressed for the next user.
        this.tried.set(false);
      }, 'Usuario creado');
    } finally {
      this.creating.set(false);
    }
  }

  protected async changeRole(user: User, roleId: number): Promise<void> {
    const role = this.offered().find(({ id }) => id === roleId);
    if (!role || roleId === user.spaceRole.id) return;
    this.changing.update((changing) => new Map(changing).set(user.id, roleId));
    await this.run(() => this.api.updateUser(user.id, { roleId }), `Rol de ${user.name}: ${role.name}`);
    this.changing.update((changing) => new Map([...changing].filter(([id]) => id !== user.id)));
  }

  /** Out of the space, and not only deactivated in it: they leave its list of users. */
  protected async remove(user: User): Promise<void> {
    const question = {
      title: `¿Quitar a ${user.name} de este espacio?`,
      message: 'Deja de ver sus casos y sale de esta lista. Lo que registró se conserva con su nombre. Solo un superadmin puede volver a agregar a esta persona.',
      confirmLabel: 'Quitar',
      danger: true,
    };
    if (!(await this.confirm.ask(question, this.destroyRef))) return;
    await this.run(() => this.api.removeMembership(user.id), `${user.name} ya no está en este espacio`);
    // Its row leaves the screen with the button that had the focus: to the tab (see SettingsPage).
    focusAfterRender(this.injector, () => this.host.closest('[role=tabpanel]'));
  }

  protected rename(user: User, event: Event): void {
    const name = (event.target as HTMLInputElement).value.trim();
    if (name && name !== user.name) void this.run(() => this.api.updateUser(user.id, { name }), 'Nombre actualizado');
  }

  protected toggle(user: User): void {
    void this.run(() => this.api.updateUser(user.id, { active: !user.active }), user.active ? 'Usuario desactivado' : 'Usuario activado');
  }

  /** "Contraseña": its buttons give way to the field of the new one, which takes the focus. */
  protected askPassword(user: User): void {
    this.newPassword.set('');
    this.passwordFor.set(user.id);
    focusAfterRender(this.injector, () => this.host.querySelector('[data-new-password]'));
  }

  /** The field goes, and the focus back to the "Contraseña" of the same user. */
  protected closePassword(user: User): void {
    this.passwordFor.set(null);
    focusAfterRender(this.injector, () => this.host.querySelector(`[data-password-of="${user.id}"]`));
  }

  protected async setPassword(user: User): Promise<void> {
    if (this.newPassword().length < PASSWORD_MIN) return;
    await this.run(() => this.api.updateUser(user.id, { password: this.newPassword() }), `Contraseña de ${user.name} actualizada`);
    this.closePassword(user);
  }
}
