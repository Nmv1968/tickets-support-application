import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, computed, inject, input, linkedSignal, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AdminApi, letsIn } from '../../core/admin-api';
import type { AdminMembership, AdminUser } from '../../core/admin-api';
import type { UserRole } from '../../core/api';
import { Confirm } from '../../core/confirm';
import { focusProblem } from '../../core/focus';
import { Icon } from '../../core/icon';
import { liveResource } from '../../core/loading';
import { SELECT } from '../../core/select';
import { SoftDisabled } from '../../core/soft-disabled';
import { Toast } from '../../core/toast';
import { ConsoleDialog } from './console-dialog';
import { spaceRoles } from './space-roles';
import { consoleWrites } from './writes';

/** What somebody who is not a superadmin has left once they are out of a space, with the memberships `others`. */
function leftText(others: AdminMembership[]): string {
  if (others.length === 0) return 'Es su único espacio: no podrá ingresar hasta que esté en otro.';
  if (others.some(letsIn)) return 'Sigue en los demás.';
  return `No podrá ingresar: ${others.length === 1 ? 'en el otro lo desactivaron, o está suspendido' : 'en los demás lo desactivaron, o están suspendidos'}.`;
}

/** The spaces a user is in, with their role in each one: each change is stored as it is made. */
@Component({
  selector: 'app-memberships-dialog',
  imports: [FormsModule, ...SELECT, ConsoleDialog, Icon, SoftDisabled],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-console-dialog [title]="'Espacios de ' + user().name" icon="domain" (closed)="closed.emit()">
      <div class="overlay-body space-y-4 p-4">
        @if (user().superadmin) {
          <p class="text-muted">Es superadmin: entra a todos los espacios con todos los permisos, aunque no sea miembro.</p>
        }
        @if (user().memberships.length) {
          <ul class="divide-y divide-line rounded-control border border-line" aria-label="Sus espacios">
            @for (membership of user().memberships; track membership.space.id) {
              @let space = membership.space;
              <li class="flex flex-wrap items-center gap-2 px-3 py-2">
                <div class="min-w-40 flex-1">
                  <div class="font-medium">{{ space.name }}</div>
                  @if (!membership.active) {
                    <div class="text-xs text-muted">Un administrador de este espacio lo desactivó ahí: se activa desde ese espacio.</div>
                  }
                  @if (space.status === 'SUSPENDED') {
                    <div class="text-xs text-muted">El espacio está suspendido.</div>
                  }
                </div>
                <div class="flex items-center gap-1">
                  <ng-select
                    class="w-40"
                    bindValue="id"
                    bindLabel="name"
                    appendTo="body"
                    [ariaLabel]="'Rol en ' + space.name"
                    [items]="roles.of(space.id) ?? [membership.role]"
                    [clearable]="false"
                    [searchable]="false"
                    [disabled]="writes.busy()"
                    [ngModel]="chosen()?.spaceId === space.id ? chosen()!.roleId : membership.role.id"
                    (ngModelChange)="changeRole(membership, $event)"
                  />
                  <button type="button" class="btn btn-ghost btn-icon px-2 py-1 text-danger" title="Quitar del espacio" [appSoftDisabled]="writes.busy()" [attr.aria-label]="'Quitar de ' + space.name" (click)="remove(membership)">
                    <app-icon name="trash-can-outline" class="text-base leading-none" />
                  </button>
                </div>
              </li>
            }
          </ul>
        } @else {
          <p class="rounded-control bg-elevated px-3 py-4 text-center text-muted">{{ user().superadmin ? 'No es miembro de ninguno.' : 'No está en ningún espacio: no puede ingresar.' }}</p>
        }

        <form class="grid gap-3 xs:items-start" [class]="spaceId() === null ? 'xs:grid-cols-[1fr_auto]' : 'xs:grid-cols-[1fr_10rem_auto]'" (ngSubmit)="add()">
          <div>
            <label class="label" for="member-space">Agregar a un espacio</label>
            <ng-select
              labelForId="member-space"
              name="space"
              bindValue="id"
              bindLabel="name"
              appendTo="body"
              placeholder="Elige un espacio"
              [notFoundText]="left().length ? 'Sin resultados' : 'Ya está en todos los espacios'"
              [items]="left()"
              [loading]="spaces.loading()"
              [(ngModel)]="spaceId"
            />
            @if (tried() && spaceId() === null) {
              <p class="field-error"><app-icon name="alert-circle-outline" class="text-danger" /> Elige el espacio.</p>
            }
          </div>
          <!-- Each space has roles of its own: the ones of the chosen one. -->
          @if (spaceId() !== null) {
            <div>
              <label class="label" for="member-role">Rol</label>
              <ng-select
                labelForId="member-role"
                name="role"
                bindValue="id"
                bindLabel="name"
                appendTo="body"
                [items]="roles.of(spaceId()) ?? []"
                [loading]="!roles.of(spaceId())"
                [clearable]="false"
                [searchable]="false"
                [(ngModel)]="role"
              />
            </div>
          }
          <button type="submit" class="btn btn-primary xs:mt-5" [appSoftDisabled]="writes.busy()"><app-icon name="plus" /> Agregar</button>
        </form>
      </div>
      <footer class="flex items-center justify-end gap-2 border-t border-line px-4 py-3">
        <button type="button" class="btn btn-soft" (click)="closed.emit()">Listo</button>
      </footer>
    </app-console-dialog>
  `,
})
export class MembershipsDialog {
  private readonly api = inject(AdminApi);
  private readonly toast = inject(Toast);
  private readonly confirm = inject(Confirm);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  /** As the list last had them: `changed` has it read again. */
  readonly user = input.required<AdminUser>();
  readonly closed = output<void>();
  readonly changed = output<void>();

  protected readonly writes = consoleWrites(() => this.changed.emit());
  protected readonly spaces = liveResource({
    load: async (_, abort) => (await this.api.spaces(abort)).filter((space) => !space.deleting),
    failed: (error) => this.toast.error(error),
  });
  /** The spaces they are not in. */
  protected readonly left = computed(() => (this.spaces.value() ?? []).filter((space) => !this.user().memberships.some((membership) => membership.space.id === space.id)));
  protected readonly spaceId = signal<number | null>(null);
  protected readonly roles = spaceRoles(() => [...this.user().memberships.map(({ space }) => space.id), ...(this.spaceId() === null ? [] : [this.spaceId()!])]);
  /** The role they are added with: Agente until another one is chosen. */
  protected readonly role = linkedSignal(() => this.roles.agent(this.spaceId()));
  /** "Agregar" was pressed without a space. */
  protected readonly tried = signal(false);
  /** The role just chosen in a row, until the list has it. Refused, its select goes back to the one there is. */
  protected readonly chosen = linkedSignal<AdminUser, { spaceId: number; roleId: number } | null>({ source: this.user, computation: () => null });

  protected async changeRole({ space, role }: AdminMembership, roleId: UserRole['id']): Promise<void> {
    const next = this.roles.of(space.id)?.find(({ id }) => id === roleId);
    if (!next || roleId === role.id) return;
    this.chosen.set({ spaceId: space.id, roleId });
    const stored = await this.writes.run(() => this.api.putMember(space.id, this.user().id, roleId), `Rol en ${space.name}: ${next.name}`);
    if (!stored) this.chosen.set(null);
  }

  protected async add(): Promise<void> {
    if (this.writes.busy()) return;
    const space = this.left().find(({ id }) => id === this.spaceId());
    this.tried.set(!space);
    if (!space) return focusProblem(this.injector, () => this.host.querySelector('#member-space'), 'Elige el espacio.');
    const added = await this.writes.run(
      async () => this.api.putMember(space.id, this.user().id, this.role() ?? (await this.roles.readAgent(space.id))),
      `${this.user().name} está ahora en ${space.name}`,
    );
    if (added) this.spaceId.set(null);
  }

  protected async remove({ space }: AdminMembership): Promise<void> {
    const { id, name, superadmin, memberships } = this.user();
    const out = superadmin
      ? 'Deja de ser miembro, pero como superadmin puede seguir entrando.'
      : `Deja de ver sus casos. ${leftText(memberships.filter((membership) => membership.space.id !== space.id))}`;
    const message = `${out} Lo que registró ahí se conserva con su nombre.`;
    if (!(await this.confirm.ask({ title: `¿Quitar a ${name} del espacio «${space.name}»?`, message, confirmLabel: 'Quitar', danger: true }, this.destroyRef))) return;
    await this.writes.run(() => this.api.removeMember(space.id, id), `${name} ya no está en ${space.name}`);
  }
}
