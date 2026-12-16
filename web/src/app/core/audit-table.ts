import { ChangeDetectionStrategy, Component, ElementRef, Injector, computed, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Say } from './announcer';
import { AuditApi, NO_AUDIT_FILTERS, startOfDay } from './audit';
import type { AuditFilters, AuditQuery, AuditRow, AuditScope } from './audit';
import { auditActionOptions, auditActorName, auditFacts, auditSentence } from './audit-sentences';
import { Auth } from './auth';
import { focusAfterRender } from './focus';
import { Icon } from './icon';
import { latest, liveResource } from './loading';
import { SELECT } from './select';
import { SoftDisabled } from './soft-disabled';
import { Status } from './status';
import { Toast } from './toast';
import { errorMessage, formatBytes, formatDateTime } from './ui';

/** What the list says of a row. */
interface Line {
  id: string;
  action: string;
  createdAt: string;
  sentence: string;
  actor: string;
  asSuperadmin: boolean;
  /** Where it happened, in the console. */
  place: string | null;
  facts: ReturnType<typeof auditFacts>;
}

function lineOf(row: AuditRow): Line {
  const { id, action, createdAt, actor, space } = row;
  return {
    id,
    action,
    createdAt,
    sentence: auditSentence(row),
    actor: auditActorName(actor),
    asSuperadmin: actor.asSuperadmin,
    place: space === undefined ? null : (space?.name ?? 'Toda la instalación'),
    facts: auditFacts(row),
  };
}

/**
 * The audit: who did what and when, the newest first, with its filters. It only reads: there is nothing
 * here, nor in the API, to change a row or delete it. The same one for the administrators of a space
 * (Configuración > Auditoría) and for the superadmins, who see every space and the installation (the console).
 */
@Component({
  selector: 'app-audit-table',
  imports: [FormsModule, ...SELECT, Icon, Say, SoftDisabled, Status],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex flex-col gap-4' },
  template: `
    @let f = filters();
    <div class="card p-3" role="group" aria-label="Filtros">
      <div class="grid grid-cols-1 items-end gap-x-3 gap-y-2 xs:grid-cols-2" [class]="inConsole() ? 'lg:grid-cols-5' : 'lg:grid-cols-4'">
        <div>
          <label class="label" for="audit-from">Desde</label>
          <input id="audit-from" class="input" type="date" [ngModel]="f.from" (ngModelChange)="set('from', $event)" />
        </div>
        <div>
          <label class="label" for="audit-to">Hasta</label>
          <input id="audit-to" class="input" type="date" [ngModel]="f.to" (ngModelChange)="set('to', $event)" />
        </div>
        <div>
          <label class="label" for="audit-actor">Quién</label>
          <ng-select
            labelForId="audit-actor"
            bindValue="id"
            bindLabel="label"
            placeholder="Todos"
            clearAllText="Quitar quién"
            appendTo="body"
            [items]="actorOptions()"
            [ngModel]="f.actor"
            (ngModelChange)="set('actor', $event)"
          />
        </div>
        <div>
          <label class="label" for="audit-action">Qué hizo</label>
          <ng-select
            labelForId="audit-action"
            bindValue="id"
            bindLabel="label"
            groupBy="group"
            placeholder="Todo"
            clearAllText="Quitar qué hizo"
            appendTo="body"
            [items]="actionOptions()"
            [ngModel]="f.action"
            (ngModelChange)="set('action', $event)"
          />
        </div>
        @if (inConsole()) {
          <div>
            <label class="label" for="audit-space">Espacio</label>
            <ng-select
              labelForId="audit-space"
              bindValue="id"
              bindLabel="name"
              placeholder="Todos"
              clearAllText="Quitar espacio"
              appendTo="body"
              [items]="spaceOptions()"
              [ngModel]="f.space"
              (ngModelChange)="set('space', $event)"
            />
          </div>
        }
      </div>
      <div class="mt-2 flex flex-wrap items-center justify-end gap-2">
        <!-- Keeps the focus once there is nothing left to clear. -->
        <button type="button" class="btn btn-ghost px-2 py-1 text-xs" [appSoftDisabled]="!filtered()" (click)="filters.set(none)"><app-icon name="filter-off-outline" /> Limpiar filtros</button>
        <button type="button" class="btn btn-soft px-2 py-1 text-xs" (click)="refresh()"><app-icon name="refresh" [spin]="list.loading()" /> Actualizar</button>
      </div>
    </div>

    @if (error()) {
      <!-- On a card: the text of an error does not have the contrast it needs on the grey of the page. -->
      <div class="card flex flex-wrap items-center gap-2 p-3">
        <p class="alert-error min-w-56 flex-1" [appSay]="error()" sayAs="assertive">{{ error() }}</p>
        <button type="button" class="btn btn-soft" [appSoftDisabled]="list.loading()" (click)="refresh()"><app-icon name="refresh" [spin]="list.loading()" /> Reintentar</button>
      </div>
    }

    @if (list.value(); as page) {
      <ul class="card divide-y divide-line" aria-label="Eventos de auditoría" [attr.aria-busy]="list.loading()">
        @for (line of lines(); track line.id) {
          <li [attr.data-audit]="line.action">
            <details class="group rounded-card has-[summary:hover]:bg-elevated">
              <!-- The whole line opens it, with an arrow of the app and not the mark of the browser. -->
              <summary class="flex cursor-pointer list-none items-start gap-2 rounded-card px-3 py-2.5">
                <app-icon name="chevron-right" class="text-base leading-5 text-muted transition-transform group-open:rotate-90" />
                <span class="min-w-0 flex-1">
                  <span class="block">{{ line.sentence }}</span>
                  <span class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted">
                    <time [attr.datetime]="line.createdAt">{{ formatDateTime(line.createdAt) }}</time>
                    <span class="inline-flex items-center gap-1 text-ink"><app-icon name="account-outline" class="text-muted" /> {{ line.actor }}</span>
                    @if (line.asSuperadmin) {
                      <span>como superadmin</span>
                    }
                    @if (line.place) {
                      <span class="inline-flex items-center gap-1" data-space><app-icon name="domain" /> {{ line.place }}</span>
                    }
                  </span>
                </span>
              </summary>
              <dl class="grid gap-x-4 gap-y-1 px-3 pb-3 pl-9 text-xs sm:grid-cols-[minmax(8rem,auto)_minmax(0,1fr)]">
                @for (fact of line.facts; track $index) {
                  <dt class="text-muted max-sm:not-first:mt-1">{{ fact.label }}</dt>
                  <dd>{{ fact.value }}</dd>
                }
              </dl>
            </details>
          </li>
        } @empty {
          <li class="p-6 text-center text-muted">{{ filtered() ? 'Ningún evento coincide con los filtros.' : 'Todavía no hay ningún evento.' }}</li>
        }
      </ul>

      @if (page.next) {
        <button type="button" class="btn btn-soft self-center" [appSoftDisabled]="loadingMore() || list.loading()" (click)="loadMore()">
          <app-icon name="arrow-down" /> {{ loadingMore() ? 'Cargando…' : 'Cargar más' }}
        </button>
      }
    } @else if (!error()) {
      <p class="card p-6 text-center text-muted" aria-hidden="true">Cargando…</p>
    }

    <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
      <app-status>
        {{ countText() }}
        @if (list.asked()) {
          <span class="sr-only"> Cargando…</span>
        }
      </app-status>
      @if (list.value()?.tableBytes; as bytes) {
        <span data-table-size>La tabla de auditoría ocupa {{ formatBytes(bytes) }} en la base de datos.</span>
      }
    </div>
  `,
})
export class AuditTable {
  private readonly api = inject(AuditApi);
  private readonly auth = inject(Auth);
  private readonly injector = inject(Injector);
  private readonly toast = inject(Toast);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  readonly scope = input.required<AuditScope>();
  /** The spaces to choose from, in the console. */
  readonly spaces = input<readonly { id: number; name: string }[]>([]);
  protected readonly inConsole = computed(() => this.scope() === 'console');

  protected readonly none = NO_AUDIT_FILTERS;
  protected readonly filters = signal(NO_AUDIT_FILTERS);
  protected readonly filtered = computed(() => Object.values(this.filters()).some((value) => value !== null && value !== ''));
  /** Apart from the options: the session is read again now and then, and the same answer must not read the list again. */
  private readonly manySpaces = computed(() => !!this.auth.user()?.multiSpace);
  protected readonly actionOptions = computed(() => auditActionOptions({ installation: this.inConsole(), manySpaces: this.manySpaces() }));
  protected readonly spaceOptions = computed(() => [{ id: 'none', name: 'Toda la instalación (sin espacio)' }, ...this.spaces()]);

  private readonly query = computed((): AuditQuery => {
    const { from, to, actor, action, space } = this.filters();
    const actions = this.actionOptions().find(({ id }) => id === action)?.actions;
    return {
      ...(from && { from: startOfDay(from) }),
      // The whole day: until the next one starts.
      ...(to && { to: startOfDay(to, 1) }),
      ...(actor !== null && { actor }),
      ...(actions && { action: actions.join(',') }),
      ...(space !== null && { space }),
    };
  });

  private readonly older = latest();
  protected readonly loadingMore = signal(false);
  protected readonly error = signal('');
  protected readonly list = liveResource({
    params: () => ({ scope: this.scope(), query: this.query() }),
    load: async ({ scope, query }, abort) => {
      // More of the list as it was, if it was on its way.
      this.older.end();
      this.loadingMore.set(false);
      const page = await this.api.page(scope, query, abort);
      this.error.set('');
      return page;
    },
    failed: (error) => this.error.set(`No se pudo cargar la auditoría: ${errorMessage(error)}`),
  });
  protected readonly lines = computed(() => (this.list.value()?.items ?? []).map(lineOf));
  protected readonly countText = computed(() => {
    const page = this.list.value();
    if (!page?.items.length) return '';
    const total = page.items.length;
    if (page.next) return `Los ${total} eventos más recientes.`;
    return total === 1 ? '1 evento.' : `${total} eventos.`;
  });

  private readonly actors = liveResource({
    params: () => this.scope(),
    load: (scope, abort) => this.api.actors(scope, abort),
    // The list says what is wrong, when something is: this one only offers fewer people.
    failed: () => undefined,
  });
  protected readonly actorOptions = computed(() => {
    const options = (this.actors.value() ?? []).map((actor) => ({ id: actor.id ?? actor.username, label: auditActorName(actor), user: actor.id !== null }));
    return [...options.filter(({ user }) => user), ...options.filter(({ user }) => !user)];
  });

  protected readonly formatBytes = formatBytes;
  protected readonly formatDateTime = formatDateTime;

  /** The list, and who has rows in it: whoever did something since is in both. */
  protected refresh(): void {
    this.list.refresh();
    this.actors.refresh();
  }

  protected set<K extends keyof AuditFilters>(field: K, value: AuditFilters[K]): void {
    this.filters.update((filters) => ({ ...filters, [field]: value }));
  }

  /** The page after the last row, under the ones on screen. Asked for by the key of that row: what is written meanwhile moves nothing. */
  protected async loadMore(): Promise<void> {
    const shown = this.list.value();
    if (!shown?.next || this.loadingMore()) return;
    const turn = this.older.next();
    this.loadingMore.set(true);
    try {
      const page = await this.api.page(this.scope(), { ...this.query(), before: shown.next }, turn.signal);
      if (!turn.current()) return;
      this.list.value.set({ ...page, items: [...shown.items, ...page.items] });
      // With the last page the button goes: on to the first of the rows it brought.
      if (!page.next) focusAfterRender(this.injector, () => this.host.querySelectorAll('summary')[shown.items.length], () => this.host.querySelector('#audit-from'));
    } catch (error) {
      if (turn.current()) this.toast.error(error);
    } finally {
      if (turn.current()) this.loadingMore.set(false);
    }
  }
}
