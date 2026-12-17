import { ChangeDetectionStrategy, Component, computed, inject, input, model, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { Priority, TicketFilters, TicketStatus } from '../../core/api';
import { AssigneeSelect, CompanySelect, ModuleSelect, PrioritySelect, StatusSelect, SupportTypeSelect } from '../../core/case-selects';
import { Catalogs } from '../../core/catalogs';
import { Hint } from '../../core/hint';
import { Icon } from '../../core/icon';
import { SELECT } from '../../core/select';
import { SoftDisabled } from '../../core/soft-disabled';
import { SpaceSession } from '../../core/space';

/** Delivery promise filter: any promise, or the open cases whose promise stands at that point. */
export type PromiseFilter = 'any' | 'due' | 'overdue' | 'today' | 'soon';
/** Which cases are listed as to being archived: the ones that are not, only the ones that are, or all. */
export type ArchivedFilter = 'active' | 'only' | 'all';

/** The filters of the case list, each as its control holds it. Null, empty or false: that filter is off. */
export interface ListFilters {
  status: TicketStatus | null;
  /** A responsible, or `none` for the cases nobody has. */
  assignee: number | 'none' | null;
  companyId: number | null;
  moduleId: number | null;
  priority: Priority | null;
  supportType: number | null;
  /** The user who registered the case. */
  createdBy: number | null;
  /** Range of the case date, `YYYY-MM-DD`. */
  from: string;
  to: string;
  promise: PromiseFilter | null;
  overdue: boolean;
  /** Forgotten cases: open and without activity for the time set in Configuración. */
  stale: boolean;
  archived: ArchivedFilter;
}

/** The list as it opens: every case that is not archived. */
export const NO_FILTERS: ListFilters = {
  status: null,
  assignee: null,
  companyId: null,
  moduleId: null,
  priority: null,
  supportType: null,
  createdBy: null,
  from: '',
  to: '',
  promise: null,
  overdue: false,
  stale: false,
  archived: 'active',
};

export const PROMISE_OPTIONS: readonly { id: PromiseFilter; label: string }[] = [
  { id: 'any', label: 'Con promesa de entrega' },
  { id: 'due', label: 'Por atender (vencidas, hoy y próximas)' },
  { id: 'overdue', label: 'Vencida' },
  { id: 'today', label: 'Para hoy' },
  { id: 'soon', label: 'Próxima' },
];

const ARCHIVED_OPTIONS: readonly { id: ArchivedFilter; label: string }[] = [
  { id: 'active', label: 'Activos' },
  { id: 'only', label: 'Archivados' },
  { id: 'all', label: 'Todos' },
];

/** The filters as the API takes them. One that is off is not sent. */
export function filterQuery(filters: ListFilters): TicketFilters {
  return {
    status: filters.status ?? undefined,
    assignee: filters.assignee,
    companyId: filters.companyId,
    moduleId: filters.moduleId,
    priority: filters.priority,
    supportType: filters.supportType,
    createdBy: filters.createdBy,
    from: filters.from || undefined,
    to: filters.to || undefined,
    promise: filters.promise ?? undefined,
    overdue: filters.overdue ? '1' : undefined,
    stale: filters.stale ? '1' : undefined,
    // Without the parameter the API lists the cases that are not archived.
    archived: filters.archived === 'active' ? undefined : filters.archived,
  };
}

/** How many filters are on. The two ends of the date range are one filter. */
export function activeFilters(filters: ListFilters): number {
  const on = [
    filters.status,
    filters.assignee,
    filters.companyId,
    filters.moduleId,
    filters.priority,
    filters.supportType,
    filters.createdBy,
    filters.from || filters.to,
    filters.promise,
    filters.overdue,
    filters.stale,
    filters.archived !== 'active',
  ];
  return on.filter(Boolean).length;
}

/**
 * The filters of the case list, shown and hidden with its "Filtros" button. Each control changes
 * the list at once. The search box is not here: it is always in view.
 */
@Component({
  selector: 'app-ticket-filters',
  imports: [FormsModule, ...SELECT, CompanySelect, StatusSelect, AssigneeSelect, PrioritySelect, ModuleSelect, SupportTypeSelect, Hint, Icon, SoftDisabled],
  changeDetection: ChangeDetectionStrategy.OnPush,
  // Aligned at the bottom: a label that takes two lines on a narrow screen does not push its control out of the row.
  // One column below `xs`, where half of the screen cuts the name chosen in a select (see styles.css).
  host: { id: 'ticket-filters', role: 'group', 'aria-label': 'Filtros', class: 'grid grid-cols-1 items-end gap-x-3 gap-y-2 xs:grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6' },
  template: `
    @let f = filters();
    <!--
      Every entry of each catalog, active or not: the cases of an inactive one are still listed.
      Every list of options hangs from the body: inside the page it would be cut where the page scrolls.
    -->
    <div>
      <label class="label" for="tf-status">Estado</label>
      <app-status-select inputId="tf-status" placeholder="Todos" clearable [value]="f.status" (valueChange)="set('status', $event)" />
    </div>
    <div>
      <label class="label" for="tf-assignee">Responsable</label>
      <app-assignee-select inputId="tf-assignee" placeholder="Todos" [items]="catalogs.assigneeFilterOptions()" [value]="f.assignee" (valueChange)="set('assignee', $event)" />
    </div>
    <div>
      <label class="label" for="tf-company">Empresa</label>
      <app-company-select inputId="tf-company" placeholder="Todas" [items]="catalogs.companies()" [value]="f.companyId" (valueChange)="set('companyId', $event)" />
    </div>
    <div>
      <label class="label" for="tf-module">Módulo</label>
      <app-module-select inputId="tf-module" placeholder="Todos" [items]="catalogs.modules()" [value]="f.moduleId" (valueChange)="set('moduleId', $event)" />
    </div>
    <div>
      <label class="label" for="tf-priority">Prioridad</label>
      <app-priority-select inputId="tf-priority" placeholder="Todas" [value]="f.priority" (valueChange)="set('priority', $event)" />
    </div>
    <div>
      <label class="label" for="tf-type">Tipo de soporte</label>
      <app-support-type-select inputId="tf-type" placeholder="Todos" [items]="catalogs.supportTypes()" [value]="f.supportType" (valueChange)="set('supportType', $event)" />
    </div>
    <div>
      <!--
        The hint of a label is behind its "?", and is the description of its field too (see Hint).
        Every user who registered a case, also one who is not a member of the space (see Catalogs.creatorFilterOptions).
      -->
      <div class="label flex items-center gap-1">
        <label for="tf-created-by" title="El usuario que registró el caso">Registrado por</label>
        <app-hint textId="tf-created-by-hint" about="Registrado por" text="El usuario que registró el caso" />
      </div>
      <ng-select
        labelForId="tf-created-by"
        [inputAttrs]="{ 'aria-describedby': 'tf-created-by-hint' }"
        bindValue="id"
        bindLabel="name"
        placeholder="Todos"
        clearAllText="Quitar usuario"
        appendTo="body"
        [items]="catalogs.creatorFilterOptions()"
        [ngModel]="f.createdBy"
        (ngModelChange)="set('createdBy', $event)"
      />
    </div>
    <div>
      <div class="label flex items-center gap-1">
        <label for="tf-from" title="Fecha del caso desde">Desde</label>
        <app-hint textId="tf-from-hint" about="Desde" text="Fecha del caso desde" />
      </div>
      <input id="tf-from" class="input" type="date" aria-describedby="tf-from-hint" [ngModel]="f.from" (ngModelChange)="set('from', $event)" />
    </div>
    <div>
      <div class="label flex items-center gap-1">
        <label for="tf-to" title="Fecha del caso hasta">Hasta</label>
        <app-hint textId="tf-to-hint" about="Hasta" text="Fecha del caso hasta" />
      </div>
      <input id="tf-to" class="input" type="date" aria-describedby="tf-to-hint" [ngModel]="f.to" (ngModelChange)="set('to', $event)" />
    </div>
    <div>
      <div class="label flex items-center gap-1">
        <label for="tf-promise" title="Promesa de entrega al cliente">Promesa de entrega</label>
        <app-hint textId="tf-promise-hint" about="Promesa de entrega" text="Promesa de entrega al cliente" />
      </div>
      <ng-select
        labelForId="tf-promise"
        [inputAttrs]="{ 'aria-describedby': 'tf-promise-hint' }"
        bindValue="id"
        bindLabel="label"
        placeholder="Todas"
        clearAllText="Quitar promesa de entrega"
        appendTo="body"
        [items]="promiseOptions"
        [searchable]="false"
        [ngModel]="f.promise"
        (ngModelChange)="set('promise', $event)"
      />
    </div>
    <div>
      <label class="label" for="tf-archived">Archivados</label>
      <!-- Always one of the three: the list starts on the cases that are not archived. -->
      <ng-select
        labelForId="tf-archived"
        bindValue="id"
        bindLabel="label"
        appendTo="body"
        [items]="archivedOptions"
        [clearable]="false"
        [searchable]="false"
        [ngModel]="f.archived"
        (ngModelChange)="set('archived', $event)"
      />
    </div>
    <div class="col-span-full flex flex-wrap items-center gap-x-4 gap-y-1">
      <span class="flex items-center gap-0.5">
        <label class="flex cursor-pointer items-center gap-1.5 py-1 text-xs" title="Abiertos y con la fecha límite de su prioridad ya pasada">
          <input type="checkbox" class="accent-danger" aria-describedby="tf-overdue-hint" [ngModel]="f.overdue" (ngModelChange)="set('overdue', $event)" />
          Vencidos
        </label>
        <app-hint class="text-xs text-muted" textId="tf-overdue-hint" about="Vencidos" text="Abiertos y con la fecha límite de su prioridad ya pasada" />
      </span>
      <span class="flex items-center gap-0.5">
        <label class="flex cursor-pointer items-center gap-1.5 py-1 text-xs" [title]="staleHint()">
          <input type="checkbox" class="accent-warning" aria-describedby="tf-stale-hint" [ngModel]="f.stale" (ngModelChange)="set('stale', $event)" />
          Olvidados
        </label>
        <app-hint class="text-xs text-muted" textId="tf-stale-hint" about="Olvidados" [text]="staleHint()" />
      </span>
      <!-- Keeps the focus once there is nothing left to clear. -->
      <button type="button" class="btn btn-ghost ml-auto px-2 py-1 text-xs" [appSoftDisabled]="!canClear()" (click)="cleared.emit()">
        <app-icon name="filter-off-outline" />
        Limpiar filtros
      </button>
    </div>
  `,
})
export class TicketFiltersPanel {
  protected readonly catalogs = inject(Catalogs);
  private readonly space = inject(SpaceSession);

  readonly filters = model.required<ListFilters>();
  /** There is something to clear: a filter of the panel, or a text in the search box, which "Limpiar filtros" empties too. */
  readonly canClear = input(false);
  /** "Limpiar filtros" was pressed. The list clears them: the search box is its own. */
  readonly cleared = output<void>();

  protected readonly promiseOptions = PROMISE_OPTIONS;
  protected readonly archivedOptions = ARCHIVED_OPTIONS;
  /** What "Olvidados" means. An agent does not have the tab where its time is set, Configuración > Recordatorios. */
  protected readonly staleHint = computed(() =>
    this.space.can('config.sla')
      ? 'Abiertos y sin movimiento desde hace más del tiempo configurado en Configuración > Recordatorios'
      : 'Abiertos y sin movimiento desde hace más del tiempo que un administrador fija en Configuración > Recordatorios',
  );

  constructor() {
    // Each time "Filtros" shows the panel, also as the list opens with it kept open: whoever registered
    // their first case since the catalogs were read joins "Registrado por". The panel does not wait for it.
    void this.catalogs.refreshCreators();
  }

  protected set<K extends keyof ListFilters>(field: K, value: ListFilters[K]): void {
    this.filters.update((filters) => ({ ...filters, [field]: value }));
  }
}
