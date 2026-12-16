import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, computed, inject, signal } from '@angular/core';
import { Api } from '../../core/api';
import type { SpaceRole } from '../../core/api';
import { Auth } from '../../core/auth';
import { Catalogs } from '../../core/catalogs';
import { Confirm } from '../../core/confirm';
import { focusAfterRender } from '../../core/focus';
import { Icon } from '../../core/icon';
import { rolesResource, withinReach } from '../../core/roles';
import { SoftDisabled } from '../../core/soft-disabled';
import { Status } from '../../core/status';
import { Toast } from '../../core/toast';
import { PERMISSION_GROUPS, PERMISSION_LABEL } from '../../core/ui';
import { catalogTab } from './catalog-tab';
import { RoleForm } from './role-form';
import type { RoleInput } from './role-form';

/** The most roles a space has, the two system ones among them. */
const MAX_ROLES = 50;
const FULL = `Ya hay ${MAX_ROLES} roles, que es el máximo. Elimina uno que nadie tenga para crear otro.`;

const PERMISSIONS = PERMISSION_GROUPS.flatMap((group) => group.permissions);

/** What a role lets do, in a line of the list. */
function summary({ systemKey, permissions }: SpaceRole): string {
  if (systemKey === 'ADMIN') return 'Todos los permisos, y además el logo y la auditoría.';
  if (permissions.length === PERMISSIONS.length) return 'Todos los permisos.';
  return `${PERMISSIONS.filter((permission) => permissions.includes(permission))
    .map((permission) => PERMISSION_LABEL[permission])
    .join(' · ')}.`;
}

const countOf = (people: number): string => (people === 1 ? '1 usuario' : `${people} usuarios`);

/**
 * The roles of the space: what each one lets do and how many users have it. The two system ones are the same
 * everywhere and nobody changes them; the rest are the team's, made here. Only whoever manages the users
 * has this tab (see SettingsPage), and reaches the roles that let do no more than theirs (see `withinReach`).
 */
@Component({
  selector: 'app-roles-tab',
  imports: [Icon, RoleForm, SoftDisabled, Status],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <p class="min-w-60 flex-1 text-muted">Un rol dice qué ve y qué hace cada usuario. Se le da a alguien en la pestaña Usuarios.</p>
        @if (editing() !== 'new') {
          <button type="button" class="btn btn-primary" data-new-role [appSoftDisabled]="full()" (click)="editing.set('new')" (refused)="toast.error(fullText)"><app-icon name="plus" /> Nuevo rol</button>
        }
      </div>

      @if (editing() === 'new') {
        <section class="card" aria-labelledby="new-role-title">
          <h2 class="px-4 pt-4 font-semibold" id="new-role-title">Nuevo rol</h2>
          <app-role-form [sources]="sources()" [busy]="tab.busy()" (saved)="create($event)" (closed)="close('new')" />
        </section>
      }

      <div>
        <app-status class="block">
          @if (!roles.value() && roles.loading()) {
            <p class="p-6 text-center text-muted">Cargando…</p>
          }
        </app-status>
        @if (roles.value(); as list) {
          <div class="card divide-y divide-line">
            @for (role of list; track role.id) {
              @if (editing() === role.id) {
                <section [attr.aria-labelledby]="'role-title-' + role.id">
                  <h2 class="px-4 pt-4 font-semibold wrap-anywhere" [id]="'role-title-' + role.id">Editar «{{ role.name }}»</h2>
                  <app-role-form [role]="role" [people]="people(role)" [busy]="tab.busy()" (saved)="update(role, $event)" (closed)="close(role.id)" />
                </section>
              } @else {
                @let used = people(role);
                <div class="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5">
                  <div class="min-w-56 flex-1">
                    <div class="flex flex-wrap items-center gap-2">
                      <span class="font-medium wrap-anywhere">{{ role.name }}</span>
                      @if (role.systemKey) {
                        <span class="badge bg-elevated text-muted">Del sistema</span>
                      }
                    </div>
                    <p class="text-xs text-muted">{{ summary(role) }}</p>
                  </div>
                  <div class="ml-auto flex items-center gap-2">
                    <span class="text-xs whitespace-nowrap text-muted">{{ countOf(used) }}</span>
                    @if (canEdit(role)) {
                      <button type="button" class="btn btn-soft px-2 py-1 text-xs" [attr.data-edit-role]="role.id" [attr.aria-label]="'Editar ' + role.name" (click)="editing.set(role.id)">Editar</button>
                      <button
                        type="button"
                        class="btn btn-ghost btn-icon px-2 py-1 text-danger aria-disabled:text-muted"
                        [appSoftDisabled]="tab.busy() || used > 0"
                        [title]="used ? inUse(role) : 'Eliminar'"
                        [attr.aria-label]="'Eliminar ' + role.name"
                        [attr.aria-describedby]="used ? 'role-in-use-' + role.id : null"
                        (click)="remove(role)"
                        (refused)="sayInUse(role)"
                      >
                        <app-icon name="trash-can-outline" class="text-base leading-none" />
                      </button>
                      @if (used) {
                        <span hidden [id]="'role-in-use-' + role.id">{{ inUse(role) }}</span>
                      }
                    }
                  </div>
                </div>
              }
            }
          </div>
        }
      </div>
      <p class="text-xs text-muted">
        Administrador y Agente son los roles del sistema: no se cambian ni se eliminan. Para uno parecido, crea un rol y copia sus permisos. Lo que cambies en un rol vale al momento para
        quienes lo tienen, sin que vuelvan a ingresar. Solo se puede eliminar un rol que nadie tiene; un usuario inactivo también cuenta.
        @if (!auth.isSpaceAdmin()) {
          Un rol con permisos que tú no tienes solo lo cambia un administrador.
        }
      </p>
    </div>
  `,
})
export class RolesTab {
  private readonly api = inject(Api);
  private readonly catalogs = inject(Catalogs);
  private readonly confirm = inject(Confirm);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  protected readonly auth = inject(Auth);
  protected readonly toast = inject(Toast);

  protected readonly tab = catalogTab();
  protected readonly roles = rolesResource();
  /** The form open: the one of a new role, or of the role with that id. */
  protected readonly editing = signal<'new' | SpaceRole['id'] | null>(null);
  protected readonly sources = computed(() => (this.roles.value() ?? []).filter((role) => withinReach(this.auth, role)));
  protected readonly full = computed(() => (this.roles.value()?.length ?? 0) >= MAX_ROLES);
  protected readonly fullText = FULL;

  protected readonly summary = summary;
  protected readonly countOf = countOf;
  /** How many users have each role, the deactivated ones too. */
  private readonly counts = computed(() => {
    const counts = new Map<number, number>();
    for (const user of this.catalogs.users()) if ('spaceRole' in user) counts.set(user.spaceRole.id, (counts.get(user.spaceRole.id) ?? 0) + 1);
    return counts;
  });

  protected people(role: SpaceRole): number {
    return this.counts().get(role.id) ?? 0;
  }

  protected canEdit(role: SpaceRole): boolean {
    return role.systemKey === null && withinReach(this.auth, role);
  }

  protected inUse(role: SpaceRole): string {
    const people = this.people(role);
    return people === 1 ? `1 usuario tiene el rol «${role.name}». Dale otro rol antes de eliminarlo.` : `${people} usuarios tienen el rol «${role.name}». Dales otro rol antes de eliminarlo.`;
  }

  /** The trash of a role somebody has was pressed: why it cannot be deleted, and what to do instead. Not while a write is on its way. */
  protected sayInUse(role: SpaceRole): void {
    if (this.people(role) > 0 && !this.tab.busy()) this.toast.error(this.inUse(role));
  }

  /** The form goes, and the focus back to the button that opened it. */
  protected close(which: 'new' | SpaceRole['id']): void {
    this.editing.set(null);
    focusAfterRender(this.injector, () => this.host.querySelector(which === 'new' ? '[data-new-role]' : `[data-edit-role="${which}"]`), this.newButton);
  }

  private readonly newButton = (): Element | null => this.host.querySelector('[data-new-role]');

  /** A write, and the list read again whatever came of it: what is on screen may be what was out of date. */
  private async run(action: () => Promise<unknown>, done: string): Promise<boolean> {
    const stored = await this.tab.run(action, done);
    this.roles.reread();
    return stored;
  }

  protected async create(role: RoleInput): Promise<void> {
    if (await this.run(() => this.api.createRole(role), 'Rol creado')) this.close('new');
  }

  protected async update(role: SpaceRole, { name, permissions }: RoleInput): Promise<void> {
    const same = permissions.length === role.permissions.length && permissions.every((permission) => role.permissions.includes(permission));
    const change = { ...(name !== role.name && { name }), ...(!same && { permissions }) };
    if (Object.keys(change).length > 0) {
      if (!same && !permissions.includes('usuarios.gestionar') && role.id === this.auth.user()?.spaceRole?.id && !(await this.askLeaving())) return;
      const store = async (): Promise<void> => {
        const stored = await this.api.updateRole(role.id, change);
        this.roles.value.update((roles) => roles?.map((other) => (other.id === stored.id ? stored : other)));
      };
      if (!(await this.run(store, 'Rol actualizado'))) return;
    }
    this.close(role.id);
  }

  /** Their own role is about to lose what gives them this tab. Nobody else asks them. */
  private askLeaving(): Promise<boolean> {
    return this.confirm.ask(
      {
        title: `¿Quitar de tu propio rol «${PERMISSION_LABEL['usuarios.gestionar']}»?`,
        message: 'Al guardar dejas de ver Usuarios y Roles, y solo otra persona que los gestione puede devolvértelo.',
        confirmLabel: 'Quitar',
        danger: true,
      },
      this.destroyRef,
    );
  }

  protected async remove(role: SpaceRole): Promise<void> {
    const question = { title: `¿Eliminar el rol «${role.name}»?`, message: 'Nadie lo tiene. No se puede deshacer.', confirmLabel: 'Eliminar', danger: true };
    if (!(await this.confirm.ask(question, this.destroyRef))) return;
    if (!(await this.run(() => this.api.deleteRole(role.id), 'Rol eliminado'))) return;
    // Its row leaves the screen with the button that had the focus.
    this.roles.value.update((roles) => roles?.filter((other) => other.id !== role.id));
    focusAfterRender(this.injector, this.newButton);
  }
}
