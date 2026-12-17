import { ChangeDetectionStrategy, Component, DestroyRef, Injector, afterNextRender, computed, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Api } from '../../core/api';
import type { User, UserName } from '../../core/api';
import { Catalogs, NAME_MAX } from '../../core/catalogs';
import { Icon } from '../../core/icon';
import { SELECT } from '../../core/select';
import { SoftDisabled } from '../../core/soft-disabled';
import { CatalogEntryActions, catalogTab } from './catalog-tab';

/** An entry of a catalog that is a list of names. */
export interface NamedEntry {
  id: number;
  name: string;
  active: boolean;
  /** Cases that have it. With any, it cannot be deleted. */
  tickets?: number;
  /** The user of the space it is linked to, in a catalog whose entries may be (see `NamedCatalog.linksUsers`). */
  userId?: number | null;
  /** The name of that user, also once they are no longer in the space. */
  userName?: string | null;
}

/** A catalog that is a list of names, each with its cases: what its tab lists, sends and says. */
export interface NamedCatalog {
  readonly list: (catalogs: Catalogs) => readonly NamedEntry[];
  readonly create: (api: Api, name: string) => Promise<unknown>;
  /** `userId` only in a catalog whose entries may be linked to a user: null unlinks the entry. */
  readonly update: (api: Api, id: number, change: { name?: string; active?: boolean; userId?: number | null }) => Promise<unknown>;
  readonly remove: (api: Api, id: number) => Promise<unknown>;
  /** The id of the field of a new name, which its label points at. */
  readonly fieldId: string;
  /** "Nombre de la empresa": the label of that field. Followed by the name, it names the field of each row. */
  readonly nameLabel: string;
  readonly placeholder: string;
  /** The longest name the server stores. */
  readonly maxLength: number;
  /** The badge of an inactive entry. */
  readonly inactive: string;
  /** The title of the trash of an entry with cases. */
  readonly inUse: string;
  /** The accessible name of the trash of an entry. */
  readonly removeLabel: (name: string) => string;
  /** What is asked before deleting an entry. */
  readonly removeQuestion: (name: string) => string;
  /** What the list says while it has nothing. */
  readonly empty: string;
  /** Under the list: what renaming, deactivating and deleting do. */
  readonly help: string;
  readonly toasts: { readonly added: string; readonly activated: string; readonly deactivated: string; readonly removed: string };
  /**
   * Each entry may be linked to one user of the space, a different one each (the responsibles):
   * its row has the switch "Usuario del sistema" and, on, the select of that user.
   */
  readonly linksUsers?: boolean;
}

/** The client companies that report cases. A list of names: every case is of one of them. */
export const COMPANIES: NamedCatalog = {
  list: (catalogs) => catalogs.companies(),
  create: (api, name) => api.createCompany(name),
  update: (api, id, change) => api.updateCompany(id, change),
  remove: (api, id) => api.deleteCompany(id),
  fieldId: 'company-name',
  nameLabel: 'Nombre de la empresa',
  placeholder: 'Acme S.A.',
  maxLength: NAME_MAX.company,
  inactive: 'Inactiva',
  inUse: 'Tiene casos: desactívala o cambia la empresa de sus casos',
  removeLabel: (name) => `Eliminar ${name}`,
  removeQuestion: (name) => `¿Eliminar la empresa «${name}»?`,
  empty: 'No hay empresas. Agrega arriba las que reportan casos.',
  help: 'Al cambiar el nombre de una empresa, sus casos pasan a mostrar el nuevo. Una empresa inactiva ya no aparece al registrar casos, pero conserva los que tiene. Solo se puede eliminar una empresa sin casos.',
  toasts: { added: 'Empresa agregada', activated: 'Empresa activada', deactivated: 'Empresa desactivada', removed: 'Empresa eliminada' },
};

/**
 * The people a case can be assigned to. A list of names of its own: whoever attends cases goes
 * here, whether they log in or not. One who does may be linked to their user, which gives that
 * user "Mis casos" in the list and a notice in the bell when somebody else assigns them a case. The
 * link gives the responsible no login: the user is the one who logs in.
 */
export const ASSIGNEES: NamedCatalog = {
  list: (catalogs) => catalogs.assignees(),
  create: (api, name) => api.createAssignee(name),
  update: (api, id, change) => api.updateAssignee(id, change),
  remove: (api, id) => api.deleteAssignee(id),
  fieldId: 'assignee-name',
  nameLabel: 'Nombre del responsable',
  placeholder: 'Ana Torres',
  maxLength: NAME_MAX.assignee,
  inactive: 'Inactivo',
  inUse: 'Tiene casos asignados: desactívalo o reasigna sus casos',
  removeLabel: (name) => `Eliminar a ${name}`,
  removeQuestion: (name) => `¿Eliminar al responsable «${name}»?`,
  empty: 'No hay responsables. Agrega arriba a quienes atienden los casos.',
  help: 'Un responsable inactivo ya no aparece al registrar o reasignar casos, pero conserva los que tiene. Solo se puede eliminar a quien no tiene casos. Si el responsable es una persona que entra al sistema, activa «Usuario del sistema» y elige su usuario: verá «Mis casos» y un aviso en la campana cuando otra persona le asigne un caso. Cada usuario puede ser el de un solo responsable.',
  toasts: { added: 'Responsable agregado', activated: 'Responsable activado', deactivated: 'Responsable desactivado', removed: 'Responsable eliminado' },
  linksUsers: true,
};

/**
 * What the select of the user of an entry offers: the users of the space, but for the ones linked
 * to another entry, and for the MCP assistant and the inactive ones when the list says who they are
 * (it says it only to whoever manages the users). The user the entry has is always there; one who is
 * no longer in the space, as the entry names them, saying so.
 */
function linkOptions(entry: NamedEntry, entries: readonly NamedEntry[], users: readonly (User | UserName)[]): UserName[] {
  const own = entry.userId ?? null;
  const taken = new Set(entries.filter((other) => other.id !== entry.id).map((other) => other.userId));
  const linkable = (user: User | UserName): boolean => !taken.has(user.id) && !('assistant' in user && user.assistant) && !('active' in user && !user.active);
  const options = users.filter((user) => user.id === own || linkable(user)).map(({ id, name }) => ({ id, name }));
  if (own !== null && !options.some((user) => user.id === own)) options.push({ id: own, name: `${entry.userName ?? `Usuario n.º ${own}`} (ya no está en el espacio)` });
  return options;
}

/**
 * The tab of a catalog that is a list of names (`COMPANIES`, `ASSIGNEES`): a field to add one,
 * and each entry with its name to edit in place, its cases, and the buttons to deactivate and
 * delete it. `<app-named-catalog-tab [catalog]="companies" />`.
 */
@Component({
  selector: 'app-named-catalog-tab',
  imports: [FormsModule, ...SELECT, CatalogEntryActions, Icon, SoftDisabled],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @let c = catalog();
    <div class="space-y-4">
      <form class="card grid gap-3 p-4 sm:grid-cols-[1fr_auto] sm:items-end" (ngSubmit)="create()">
        <div>
          <label class="label" [for]="c.fieldId">{{ c.nameLabel }}</label>
          <input [id]="c.fieldId" class="input" name="name" [placeholder]="c.placeholder" [maxlength]="c.maxLength" autocomplete="off" [(ngModel)]="name" />
        </div>
        <!-- Keeps the focus once the entry is added and the field is empty again. -->
        <button type="submit" class="btn btn-primary" [appSoftDisabled]="!name().trim() || tab.busy()"><app-icon name="plus" /> Agregar</button>
      </form>

      <div class="card divide-y divide-line">
        @for (entry of entries(); track entry.id) {
          <!-- An inactive entry says so in its badge, and its name is in the softer colour: still readable, as the rest of the row. -->
          <div class="flex flex-wrap items-center gap-2 px-3 py-1.5">
            <input
              class="cell-control min-w-40 flex-1 cursor-text font-medium"
              [class.text-muted]="!entry.active"
              [attr.maxlength]="c.maxLength"
              [value]="entry.name"
              [attr.aria-label]="c.nameLabel + ' ' + entry.name"
              (change)="rename(entry, $event)"
            />
            @if (c.linksUsers) {
              @let linked = linkShown(entry);
              <!--
                It changes once the API says so, and not as it is pressed: on, it stores nothing until a user is chosen.
                While a write is on its way it does nothing and keeps the focus (aria-disabled), as the buttons of the row.
              -->
              <label class="flex cursor-pointer items-center gap-2 text-xs has-aria-disabled:cursor-not-allowed">
                <input
                  type="checkbox"
                  role="switch"
                  class="sr-only"
                  [checked]="linked"
                  [attr.aria-label]="'Usuario del sistema: ' + entry.name"
                  [attr.aria-disabled]="tab.busy() || null"
                  (click)="$event.preventDefault(); switchLink(entry)"
                />
                <span class="toggle" aria-hidden="true"></span>
                <span aria-hidden="true">Usuario del sistema</span>
              </label>
              @if (linked) {
                <!-- Stored as it is chosen. Refused, it goes back to the one the entry has. Not while a write is on its way: a second one would not leave. -->
                <ng-select
                  class="w-44"
                  bindValue="id"
                  bindLabel="name"
                  placeholder="Elige el usuario"
                  appendTo="body"
                  [ariaLabel]="'Usuario de ' + entry.name"
                  [items]="userOptions().get(entry.id) ?? []"
                  [clearable]="false"
                  [readonly]="tab.busy()"
                  [ngModel]="userShown(entry)"
                  (ngModelChange)="link(entry, $event)"
                />
              }
            }
            <app-catalog-entry-actions
              [entry]="entry"
              [name]="entry.name"
              [busy]="tab.busy()"
              [inactiveLabel]="c.inactive"
              [inUse]="c.inUse"
              [removeLabel]="c.removeLabel(entry.name)"
              (toggled)="toggle(entry)"
              (removed)="remove(entry)"
            />
          </div>
        } @empty {
          <p class="p-6 text-center text-muted">{{ c.empty }}</p>
        }
      </div>
      <p class="text-xs text-muted">{{ c.help }}</p>
    </div>
  `,
})
export class NamedCatalogTab {
  private readonly api = inject(Api);
  private readonly catalogs = inject(Catalogs);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);

  readonly catalog = input.required<NamedCatalog>();

  protected readonly tab = catalogTab();
  protected readonly entries = computed(() => this.catalog().list(this.catalogs));
  protected readonly name = signal('');
  /** The entries whose "Usuario del sistema" was turned on, while their user is being chosen: nothing is stored before. */
  private readonly picking = signal<ReadonlySet<number>>(new Set());
  /** The links being stored, by the id of their entry: the user chosen, or null for none. Each row shows its own until the list has it. */
  private readonly changing = signal<ReadonlyMap<number, number | null>>(new Map());
  /**
   * What the select of each row offers, by the id of its entry. Made again only when the users or
   * the entries change: a select given a new list of options while it is open would lose its place.
   */
  protected readonly userOptions = computed(() => {
    if (!this.catalog().linksUsers) return new Map<number, UserName[]>();
    const entries = this.entries();
    const users = this.catalogs.users();
    return new Map(entries.map((entry) => [entry.id, linkOptions(entry, entries, users)]));
  });

  /** The user a row shows: the one being stored, or the one the entry has. */
  protected userShown(entry: NamedEntry): number | null {
    const changing = this.changing();
    return changing.has(entry.id) ? (changing.get(entry.id) ?? null) : (entry.userId ?? null);
  }

  /** Whether "Usuario del sistema" is on in a row: it has a user, or one is being chosen. */
  protected linkShown(entry: NamedEntry): boolean {
    return this.userShown(entry) !== null || (!this.changing().has(entry.id) && this.picking().has(entry.id));
  }

  /**
   * "Usuario del sistema" pressed. On, it only shows the select: the link is stored once a user is
   * chosen. Off, it unlinks the entry at once; a user that was not chosen yet leaves nothing to send.
   */
  protected switchLink(entry: NamedEntry): void {
    // As every button of the row: a write is on its way, and a second one would not leave.
    if (this.tab.busy()) return;
    if (!this.linkShown(entry)) {
      this.picking.update((ids) => new Set(ids).add(entry.id));
      return;
    }
    this.picking.update((ids) => new Set([...ids].filter((id) => id !== entry.id)));
    if (entry.userId != null) void this.link(entry, null);
  }

  /** A user chosen in the select of a row, or none for the switch turned off. */
  protected async link(entry: NamedEntry, userId: number | null): Promise<void> {
    // Against what the row shows, which is what the person changed, and not the user the entry has: until
    // the row catches up with the list after a write the two differ, and going back to the entry's is a change.
    if (userId === this.userShown(entry)) return;
    const user = this.userOptions().get(entry.id)?.find((option) => option.id === userId);
    const done = userId === null ? `${entry.name} ya no tiene usuario` : `Usuario de ${entry.name}: ${user?.name ?? ''}`;
    this.changing.update((changing) => new Map(changing).set(entry.id, userId));
    if (await this.tab.run(() => this.catalog().update(this.api, entry.id, { userId }), done)) {
      this.picking.update((ids) => new Set([...ids].filter((id) => id !== entry.id)));
    }
    // From then on the row shows what the list has. Only after the screen showed the choice: a write
    // that could not leave (another one was on its way) ends before that, and the select would go on
    // showing the user chosen, given the same value as before. Nothing once the tab was left meanwhile:
    // there is no screen of it to draw.
    if (this.destroyRef.destroyed) return;
    afterNextRender(() => this.changing.update((changing) => new Map([...changing].filter(([id]) => id !== entry.id))), { injector: this.injector });
  }

  protected async create(): Promise<void> {
    const name = this.name().trim();
    if (!name) return;
    const catalog = this.catalog();
    if (await this.tab.run(() => catalog.create(this.api, name), catalog.toasts.added)) this.name.set('');
  }

  protected rename(entry: NamedEntry, event: Event): Promise<void> {
    return this.tab.rename(event, entry.name, (name) => this.catalog().update(this.api, entry.id, { name }));
  }

  protected toggle(entry: NamedEntry): void {
    const { update, toasts } = this.catalog();
    void this.tab.run(() => update(this.api, entry.id, { active: !entry.active }), entry.active ? toasts.deactivated : toasts.activated);
  }

  protected remove(entry: NamedEntry): Promise<void> {
    const catalog = this.catalog();
    return this.tab.remove(catalog.removeQuestion(entry.name), () => catalog.remove(this.api, entry.id), catalog.toasts.removed);
  }
}
