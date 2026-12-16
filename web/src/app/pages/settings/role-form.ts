import { ChangeDetectionStrategy, Component, ElementRef, Injector, afterNextRender, computed, inject, input, linkedSignal, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { Permission, SpaceRole } from '../../core/api';
import { focusProblem } from '../../core/focus';
import { Icon } from '../../core/icon';
import { NEED_TO_SEE_CASES, withNeeded } from '../../core/roles';
import { SELECT } from '../../core/select';
import { SoftDisabled } from '../../core/soft-disabled';
import { SpaceSession } from '../../core/space';
import { Status } from '../../core/status';
import { PERMISSION_GROUPS, PERMISSION_HELP, PERMISSION_LABEL } from '../../core/ui';

/** The longest name of a role the server stores. */
const ROLE_NAME_MAX = 60;

export type RoleInput = Pick<SpaceRole, 'name' | 'permissions'>;

/** "«A» y «B»", "«A», «B» y «C»". */
function listed(permissions: readonly Permission[]): string {
  const names = permissions.map((permission) => `«${PERMISSION_LABEL[permission]}»`);
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} y ${names.at(-1)}`;
}

/**
 * The form of a role: a new one, or one to change. It offers only the permissions of whoever fills it in:
 * the API refuses a role with any other.
 *
 * A permission to do something with the cases comes with the one to see them: it is marked at once, with
 * the reason under it, and cannot be taken out while they are. This one is disabled, and not hidden: what
 * it says is why it is there.
 */
@Component({
  selector: 'app-role-form',
  imports: [FormsModule, ...SELECT, Icon, SoftDisabled, Status],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <form class="space-y-4 p-4" [attr.aria-label]="role() ? 'Editar el rol ' + role()!.name : 'Nuevo rol'" (ngSubmit)="submit()">
      <!-- Aligned at the top: the message under the name must not move the other field. -->
      <div class="grid gap-3 sm:grid-cols-2 sm:items-start">
        <div>
          <label class="label" for="role-name">Nombre del rol</label>
          <input
            id="role-name"
            class="input aria-[invalid=true]:border-danger"
            name="name"
            placeholder="Supervisor"
            autocomplete="off"
            required
            [maxlength]="nameMax"
            [(ngModel)]="name"
            [attr.aria-invalid]="problems().name ? 'true' : null"
            [attr.aria-describedby]="problems().name ? 'role-name-error' : null"
          />
          @if (problems().name; as problem) {
            <p class="field-error" id="role-name-error"><app-icon name="alert-circle-outline" class="text-danger" /> {{ problem }}</p>
          }
        </div>
        @if (!role()) {
          <div>
            <label class="label" for="role-source">Copiar los permisos de otro rol (opcional)</label>
            <ng-select
              labelForId="role-source"
              name="source"
              placeholder="Elige uno para empezar"
              bindValue="id"
              bindLabel="name"
              [items]="sources()"
              [clearable]="false"
              [searchable]="false"
              [(ngModel)]="sourceId"
              (ngModelChange)="copy($event)"
            />
          </div>
        }
      </div>

      @for (group of groups(); track group.label) {
        <fieldset>
          <legend class="section-title">{{ group.label }}</legend>
          <div class="mt-2 grid gap-x-6 gap-y-3 sm:grid-cols-2">
            @for (permission of group.permissions; track permission) {
              @let needed = permission === 'casos.ver' && needing().length > 0;
              @let problem = problems().permissions && permission === first();
              <div>
                <label class="flex min-h-6 items-center gap-2 font-medium" [class.cursor-pointer]="!needed">
                  <input
                    type="checkbox"
                    class="accent-primary"
                    [attr.data-permission]="permission"
                    [attr.aria-describedby]="'role-help-' + permission + (problem ? ' role-permissions-error' : '')"
                    [checked]="marked().includes(permission)"
                    [disabled]="needed"
                    (change)="toggle(permission)"
                  />
                  {{ label[permission] }}
                </label>
                <div class="pl-[1.3rem] text-xs text-muted" [id]="'role-help-' + permission">
                  <p>{{ help[permission] }}</p>
                  @if (permission === 'casos.ver') {
                    <!-- Said as it comes: what was pressed was another one. -->
                    <app-status class="block">
                      @if (needing().length) {
                        <span class="mt-0.5 block text-ink">{{ why() }}</span>
                      }
                    </app-status>
                  }
                </div>
              </div>
            }
          </div>
        </fieldset>
      }
      @if (limited()) {
        <p class="text-xs text-muted">Aquí están solo los permisos que tú tienes: nadie puede dar uno que no tiene.</p>
      }
      @if (problems().permissions; as problem) {
        <p class="field-error" id="role-permissions-error"><app-icon name="alert-circle-outline" class="text-danger" /> {{ problem }}</p>
      }

      <div class="flex flex-wrap items-center justify-end gap-2">
        @if (people() > 0) {
          <p class="mr-auto text-xs text-muted">{{ people() === 1 ? 'Un usuario tiene este rol: lo que cambies vale para él al momento.' : people() + ' usuarios tienen este rol: lo que cambies vale para ellos al momento.' }}</p>
        }
        <button type="button" class="btn btn-ghost" (click)="closed.emit()">Cancelar</button>
        <button type="submit" class="btn btn-primary" [appSoftDisabled]="busy()">{{ role() ? 'Guardar cambios' : 'Crear rol' }}</button>
      </div>
    </form>
  `,
})
export class RoleForm {
  private readonly space = inject(SpaceSession);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  /** The one to change. Null for a new one. */
  readonly role = input<SpaceRole | null>(null);
  /** The roles whose permissions a new one may start with. */
  readonly sources = input<readonly SpaceRole[]>([]);
  /** How many users have it. */
  readonly people = input(0);
  readonly busy = input(false);
  /** What the form says, whole: the permissions with the ones they need. */
  readonly saved = output<RoleInput>();
  readonly closed = output<void>();

  protected readonly nameMax = ROLE_NAME_MAX;
  protected readonly label = PERMISSION_LABEL;
  protected readonly help = PERMISSION_HELP;

  // As the role has them when the form opens. Read again with the list, the same role leaves what the person wrote.
  private readonly roleId = computed(() => this.role()?.id);
  protected readonly name = linkedSignal({ source: this.roleId, computation: () => untracked(this.role)?.name ?? '' });
  /** The permissions the person marked, without the one that comes with them. */
  private readonly chosen = linkedSignal<number | undefined, readonly Permission[]>({ source: this.roleId, computation: () => untracked(this.role)?.permissions ?? [] });
  protected readonly sourceId = signal<number | null>(null);

  protected readonly groups = computed(() =>
    PERMISSION_GROUPS.map((group) => ({ ...group, permissions: group.permissions.filter((permission) => this.space.can(permission)) })).filter((group) => group.permissions.length > 0),
  );
  /** Where the focus goes when none is marked. */
  protected readonly first = computed(() => this.groups()[0]?.permissions[0]);
  protected readonly limited = computed(() => PERMISSION_GROUPS.some((group) => group.permissions.some((permission) => !this.space.can(permission))));
  protected readonly marked = computed(() => withNeeded(this.chosen()));
  /** The ones marked that need the cases to be seen. */
  protected readonly needing = computed(() => this.marked().filter((permission) => NEED_TO_SEE_CASES.includes(permission)));
  protected readonly why = computed(() => `Está marcado porque ${listed(this.needing())} lo ${this.needing().length === 1 ? 'necesita' : 'necesitan'}: solo se trabaja un caso que se puede ver.`);

  /** The form was sent with something missing: from then on it says what, until it is right. */
  private readonly tried = signal(false);
  protected readonly problems = computed((): { name?: string; permissions?: string } => {
    if (!this.tried()) return {};
    return {
      name: this.name().trim() ? undefined : 'Escribe el nombre.',
      permissions: this.marked().length ? undefined : 'Elige al menos un permiso.',
    };
  });

  constructor() {
    afterNextRender(() => this.host.querySelector<HTMLElement>('#role-name')?.focus());
  }

  protected toggle(permission: Permission): void {
    this.chosen.update((chosen) => (chosen.includes(permission) ? chosen.filter((other) => other !== permission) : [...chosen, permission]));
  }

  protected copy(id: number): void {
    const source = this.sources().find((role) => role.id === id);
    if (source) this.chosen.set(source.permissions);
  }

  protected submit(): void {
    if (this.busy()) return;
    this.tried.set(true);
    const { name, permissions } = this.problems();
    if (name) return focusProblem(this.injector, () => this.host.querySelector('#role-name'), name);
    if (permissions) return focusProblem(this.injector, () => this.host.querySelector('[data-permission]'), permissions);
    this.saved.emit({ name: this.name().trim(), permissions: this.marked() });
  }
}
