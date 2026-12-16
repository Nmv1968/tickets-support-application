import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AdminApi } from '../../core/admin-api';
import type { AdminSpace } from '../../core/admin-api';
import { Confirm } from '../../core/confirm';
import { focusAfterRender, focusProblem } from '../../core/focus';
import { Icon } from '../../core/icon';
import { liveResource } from '../../core/loading';
import { SoftDisabled } from '../../core/soft-disabled';
import { SpaceSession } from '../../core/space';
import { Toast } from '../../core/toast';
import { errorMessage, formatMomentDay, nameKey } from '../../core/ui';
import { DeleteSpaceDialog } from './delete-space-dialog';
import { ListState } from './list-state';
import { consoleWrites, countOf, keepFocus, renameField } from './writes';

/** How often the list is read again while a space is being deleted, in ms. */
export const DELETING_POLL_MS = 3000;

/** The longest slug and name the API stores. */
const SLUG_MAX = 40;
const NAME_MAX = 80;
/** What a slug is made of: the rule of the API (api/src/admin/admin.dto.ts). */
const SLUG = /^(?=.{2,40}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The slug to propose for the space `name`: "Equipo Ñandú (Sur)" is "equipo-nandu-sur". */
export function slugOf(name: string): string {
  return nameKey(name)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-/, '')
    .slice(0, SLUG_MAX)
    .replace(/-$/, '');
}

const DEFAULT_STAYS = 'Es el espacio predeterminado: antes haz predeterminado a otro.';

/** The spaces of the installation: making them, their names, which one is the default, closing them and deleting them. */
@Component({
  selector: 'app-console-spaces',
  imports: [FormsModule, DeleteSpaceDialog, Icon, ListState, SoftDisabled],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="mx-auto flex max-w-4xl flex-col gap-4 p-3 md:p-5">
      <h1 #title tabindex="-1" class="text-lg font-semibold outline-none">Espacios</h1>

      <form class="card space-y-3 p-4" (ngSubmit)="create()">
        <!-- Aligned at the top: what is said under a field must not move the others. -->
        <div class="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-start">
          <div>
            <label class="label" for="space-name">Nombre del espacio</label>
            <input
              id="space-name"
              class="input aria-[invalid=true]:border-danger"
              name="name"
              placeholder="Equipo Norte"
              autocomplete="off"
              required
              [attr.maxlength]="nameMax"
              [(ngModel)]="name"
              [attr.aria-invalid]="problems().name ? 'true' : null"
              [attr.aria-describedby]="problems().name ? 'space-name-error' : null"
            />
            @if (problems().name; as problem) {
              <p class="field-error" id="space-name-error"><app-icon name="alert-circle-outline" class="text-danger" /> {{ problem }}</p>
            }
          </div>
          <div>
            <label class="label" for="space-slug">Identificador</label>
            <input
              id="space-slug"
              class="input aria-[invalid=true]:border-danger"
              name="slug"
              placeholder="equipo-norte"
              autocomplete="off"
              autocapitalize="none"
              spellcheck="false"
              required
              [attr.maxlength]="slugMax"
              [ngModel]="slug()"
              (ngModelChange)="typedSlug.set($event.toLowerCase())"
              [attr.aria-invalid]="problems().slug ? 'true' : null"
              [attr.aria-describedby]="problems().slug ? 'space-slug-error space-slug-hint' : 'space-slug-hint'"
            />
            @if (problems().slug; as problem) {
              <p class="field-error" id="space-slug-error"><app-icon name="alert-circle-outline" class="text-danger" /> {{ problem }}</p>
            }
            <p class="mt-1 text-xs text-muted" id="space-slug-hint">
              Sus direcciones empezarán por <strong class="font-medium text-ink" data-address>/o/{{ slug() || 'equipo-norte' }}</strong>. No se puede cambiar después.
            </p>
          </div>
          <!-- Never disabled for a field left wrong: pressed, it says which one. -->
          <button type="submit" class="btn btn-primary sm:mt-5" [appSoftDisabled]="creating()"><app-icon name="plus" /> Crear</button>
        </div>
        @if (spaces()?.length === 1) {
          <p class="text-xs text-muted">
            Desde el segundo espacio, la dirección de cada pantalla dice en cuál estás. Los enlaces que ya tenga tu equipo siguen funcionando.
          </p>
        }
      </form>

      <app-list-state [ready]="!!spaces()" [loading]="list.loading()" [asked]="list.asked()" [error]="error()" (retry)="list.refresh()" />

      @if (spaces(); as all) {
        <ul class="card divide-y divide-line" aria-label="Espacios">
          @for (space of all; track space.id) {
            <li class="space-y-1.5 px-3 py-2.5" [attr.data-space]="space.slug">
              <div class="flex flex-wrap items-center gap-2">
                @if (space.deleting) {
                  <!-- In the place the field would give it. -->
                  <span class="min-w-40 flex-1 border border-transparent px-1.5 py-1 font-medium text-muted">{{ space.name }}</span>
                  <span class="badge bg-elevated text-muted"><app-icon name="loading" /> Eliminando…</span>
                } @else {
                  <input
                    class="cell-control min-w-40 flex-1 cursor-text font-medium"
                    [attr.maxlength]="nameMax"
                    [value]="space.name"
                    [attr.aria-label]="'Nombre del espacio ' + space.name"
                    (change)="rename(space, $event)"
                  />
                  @if (space.isDefault) {
                    <span class="badge st-RESOLVED">Predeterminado</span>
                  }
                  @if (space.status === 'SUSPENDED') {
                    <span class="badge bg-warning/10 text-warning">Suspendido</span>
                  }
                }
              </div>
              <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <p class="min-w-40 flex-1 px-1.5 text-xs text-muted">
                  @if (space.deleting) {
                    Se están borrando sus datos. Su identificador, {{ space.slug }}, queda libre al terminar.
                  } @else {
                    {{ space.slug }} · {{ countOf(space.members, 'miembro', 'miembros') }} · {{ countOf(space.cases, 'caso', 'casos') }} · creado el {{ day(space.createdAt) }}
                  }
                </p>
                @if (!space.deleting) {
                  @let waiting = writes.busy() || entering() !== null;
                  <div class="flex flex-wrap items-center gap-1">
                    <button type="button" class="btn btn-soft px-2 py-1 text-xs" [appSoftDisabled]="waiting" [attr.aria-label]="'Entrar a ' + space.name" (click)="enter(space)">
                      {{ entering() === space.id ? 'Entrando…' : 'Entrar' }}
                    </button>
                    @if (!space.isDefault && space.status === 'ACTIVE') {
                      <button type="button" class="btn btn-soft px-2 py-1 text-xs" [appSoftDisabled]="waiting" [attr.aria-label]="'Hacer predeterminado a ' + space.name" (click)="makeDefault(space)">
                        Hacer predeterminado
                      </button>
                    }
                    <button
                      type="button"
                      class="btn btn-soft px-2 py-1 text-xs"
                      [appSoftDisabled]="waiting || space.isDefault"
                      [attr.aria-label]="(space.status === 'ACTIVE' ? 'Suspender ' : 'Reactivar ') + space.name"
                      [attr.aria-describedby]="space.isDefault ? 'default-stays' : null"
                      (click)="toggle(space)"
                      (refused)="sayWhy(space)"
                    >
                      {{ space.status === 'ACTIVE' ? 'Suspender' : 'Reactivar' }}
                    </button>
                    <button
                      type="button"
                      class="btn btn-ghost btn-icon px-2 py-1 text-danger aria-disabled:text-muted"
                      title="Eliminar"
                      [appSoftDisabled]="waiting || space.isDefault"
                      [attr.aria-label]="'Eliminar ' + space.name"
                      [attr.aria-describedby]="space.isDefault ? 'default-stays' : null"
                      (click)="askDelete(space)"
                      (refused)="sayWhy(space)"
                    >
                      <app-icon name="trash-can-outline" class="text-base leading-none" />
                    </button>
                  </div>
                }
              </div>
            </li>
          } @empty {
            <li class="p-6 text-center text-muted">Todavía no hay espacios. Crea arriba el primero.</li>
          }
        </ul>
        <span hidden id="default-stays">{{ defaultStays }}</span>
        <p class="text-xs text-muted">
          Un espacio nuevo empieza sin miembros ni módulos: agrégale personas en Usuarios. Suspendido, sus miembros no pueden entrar, pero no pierde nada. El
          predeterminado es el que la instalación usa al iniciar: no se puede suspender ni eliminar, y cambiarlo no mueve a nadie de su espacio.
        </p>
      }
    </div>

    @if (toDelete(); as space) {
      <app-delete-space-dialog [space]="space" (closed)="deleting.set(null)" (deleted)="onDeleted($event)" />
    }
  `,
})
export class ConsoleSpacesPage {
  private readonly api = inject(AdminApi);
  private readonly session = inject(SpaceSession);
  private readonly toast = inject(Toast);
  private readonly confirm = inject(Confirm);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly title = viewChild.required<ElementRef<HTMLElement>>('title');

  protected readonly error = signal('');
  protected readonly list = liveResource({
    load: async (_, abort) => {
      const spaces = await this.api.spaces(abort);
      this.error.set('');
      this.sayGone(spaces);
      keepFocus(this.injector, () => this.title().nativeElement);
      return spaces;
    },
    failed: (error) => this.error.set(`No se pudieron cargar los espacios: ${errorMessage(error)}`),
  });
  protected readonly spaces = this.list.value;
  protected readonly writes = consoleWrites(() => this.list.reread());

  protected readonly name = signal('');
  /** The slug as the person typed it. Null until they do: the one of the name is proposed. */
  protected readonly typedSlug = signal<string | null>(null);
  protected readonly slug = computed(() => this.typedSlug() ?? slugOf(this.name()));
  protected readonly creating = signal(false);
  /** "Crear" was pressed with a field wrong: from then on each one says so, until it is right. */
  private readonly tried = signal(false);
  protected readonly problems = computed((): { name?: string; slug?: string } => {
    if (!this.tried()) return {};
    const slug = this.slug();
    const taken = this.spaces()?.some((space) => space.slug === slug);
    // The name of one being deleted is free already, and its slug is not yet.
    const named = this.spaces()?.some((space) => !space.deleting && nameKey(space.name) === nameKey(this.name()));
    return {
      name: !this.name().trim() ? 'Escribe el nombre del espacio.' : named ? 'Ya existe un espacio con ese nombre.' : undefined,
      slug: !SLUG.test(slug)
        ? 'De 2 a 40 caracteres: letras minúsculas sin tildes, números y guiones entre ellos.'
        : taken
          ? 'Ya existe un espacio con ese identificador.'
          : undefined,
    };
  });

  /** The space being entered, by its id. It stays so while its document opens. */
  protected readonly entering = signal<number | null>(null);
  /** The space the dialog asks about, by its id: what it says it loses is as the list last had it. */
  protected readonly deleting = signal<number | null>(null);
  protected readonly toDelete = computed(() => this.spaces()?.find((space) => space.id === this.deleting() && !space.deleting));

  protected readonly nameMax = NAME_MAX;
  protected readonly slugMax = SLUG_MAX;
  protected readonly defaultStays = DEFAULT_STAYS;
  protected readonly countOf = countOf;
  protected readonly day = formatMomentDay;

  constructor() {
    // A space is deleted in the background, and nothing says when it is done: the list is read until it is.
    effect((onCleanup) => {
      if (this.list.loading() || !this.spaces()?.some((space) => space.deleting)) return;
      const timer = setTimeout(() => this.list.reread(), DELETING_POLL_MS);
      onCleanup(() => clearTimeout(timer));
    });
  }

  /** Says which spaces, of the ones that were being deleted, are gone from the list that came. */
  private sayGone(now: AdminSpace[]): void {
    for (const space of untracked(this.spaces) ?? []) {
      if (space.deleting && !now.some(({ id }) => id === space.id)) this.toast.ok(`Se eliminó el espacio «${space.name}»`);
    }
  }

  protected async create(): Promise<void> {
    if (this.creating()) return;
    this.tried.set(true);
    const problems = this.problems();
    if (problems.name || problems.slug) {
      const [field, message] = problems.name ? ['space-name', problems.name] : ['space-slug', problems.slug!];
      return focusProblem(this.injector, () => this.host.querySelector(`#${field}`), message);
    }
    this.creating.set(true);
    const name = this.name().trim();
    if (await this.writes.run(() => this.api.createSpace({ slug: this.slug(), name }), `Espacio «${name}» creado`)) {
      this.name.set('');
      this.typedSlug.set(null);
      this.tried.set(false);
    }
    this.creating.set(false);
  }

  protected rename(space: AdminSpace, event: Event): Promise<void> {
    return renameField(event, space.name, (name) => this.writes.run(() => this.api.updateSpace(space.id, { name }), 'Nombre actualizado'));
  }

  protected makeDefault(space: AdminSpace): void {
    void this.writes.run(() => this.api.setDefaultSpace(space.id), `«${space.name}» es ahora el espacio predeterminado`);
  }

  protected async toggle(space: AdminSpace): Promise<void> {
    const suspend = space.status === 'ACTIVE';
    if (suspend) {
      // The assistant is one of the members.
      const who = space.members
        ? `${countOf(space.members, 'miembro no podrá', 'miembros no podrán')} entrar hasta que lo reactives, incluido su asistente si tiene uno.`
        : 'Nadie podrá entrar hasta que lo reactives.';
      const message = `${who} No se borra nada.`;
      if (!(await this.confirm.ask({ title: `¿Suspender el espacio «${space.name}»?`, message, confirmLabel: 'Suspender' }, this.destroyRef))) return;
    }
    await this.writes.run(() => this.api.updateSpace(space.id, { status: suspend ? 'SUSPENDED' : 'ACTIVE' }), suspend ? 'Espacio suspendido' : 'Espacio reactivado');
  }

  /** "Suspender" or the trash of the default space was pressed: why it does nothing, and what to do first. */
  protected sayWhy(space: AdminSpace): void {
    if (space.isDefault && !this.writes.busy()) this.toast.error(DEFAULT_STAYS);
  }

  protected askDelete(space: AdminSpace): void {
    // With the counts of now: the dialog says what is lost.
    this.list.reread();
    this.deleting.set(space.id);
  }

  /** `space`, as the API has it now: being deleted. The trash that opened the dialog, where the focus would go back, is gone. */
  protected onDeleted(space: AdminSpace): void {
    this.deleting.set(null);
    this.spaces.update((spaces) => spaces?.map((other) => (other.id === space.id ? space : other)));
    this.toast.ok(`El espacio «${space.name}» se está eliminando`);
    focusAfterRender(this.injector, () => this.title().nativeElement);
  }

  /** Into the space, as the selector does: it opens as a document of its own. */
  protected async enter(space: AdminSpace): Promise<void> {
    this.entering.set(space.id);
    try {
      await this.session.enter(space.slug);
    } catch (error) {
      this.entering.set(null);
      this.toast.error(error);
      this.list.reread();
    }
  }
}
