import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';
import type { Signal, WritableSignal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { AdminSpace } from '../../core/admin-api';
import { Icon } from '../../core/icon';
import { nameKey } from '../../core/ui';

/** The longest slug and name the API stores. */
const SLUG_MAX = 40;
export const SPACE_NAME_MAX = 80;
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

/** The name and the identifier of a space that is about to be made, as the person writes them. */
export interface NewSpace {
  readonly name: WritableSignal<string>;
  /** The slug as the person typed it. Null until they do: one is proposed. */
  readonly typedSlug: WritableSignal<string | null>;
  readonly slug: Signal<string>;
  /** What is wrong with each, once `check` was called and until it is right. */
  readonly problems: Signal<{ name?: string; slug?: string }>;
  /** Whether they can be sent: the first field that cannot, by its id, and what it says. Null when both can. */
  check(): { field: string; message: string } | null;
  /** As if nothing had been written. */
  clear(): void;
}

/** `spaces`: the ones there are, undefined until they are read. `proposed`: the name and the slug to start with, if any. */
export function newSpace(spaces: () => readonly AdminSpace[] | undefined, proposed?: { name: string; slug: string }): NewSpace {
  const name = signal(proposed?.name ?? '');
  const typedSlug = signal<string | null>(null);
  const slug = computed(() => typedSlug() ?? (proposed?.slug && name() === proposed.name ? proposed.slug : slugOf(name())));
  const tried = signal(false);
  const problems = computed((): { name?: string; slug?: string } => {
    if (!tried()) return {};
    const taken = spaces()?.some((space) => space.slug === slug());
    // The name of one being deleted is free already, and its slug is not yet.
    const named = spaces()?.some((space) => !space.deleting && nameKey(space.name) === nameKey(name()));
    return {
      name: !name().trim() ? 'Escribe el nombre del espacio.' : named ? 'Ya existe un espacio con ese nombre.' : undefined,
      slug: !SLUG.test(slug())
        ? 'De 2 a 40 caracteres: letras minúsculas sin tildes, números y guiones entre ellos.'
        : taken
          ? 'Ya existe un espacio con ese identificador.'
          : undefined,
    };
  });
  return {
    name,
    typedSlug,
    slug,
    problems,
    check() {
      tried.set(true);
      const wrong = problems();
      if (wrong.name) return { field: 'space-name', message: wrong.name };
      return wrong.slug ? { field: 'space-slug', message: wrong.slug } : null;
    },
    clear() {
      name.set('');
      typedSlug.set(null);
      tried.set(false);
    },
  };
}

/** The two fields of a `NewSpace`, each a cell of the grid they are in. */
@Component({
  selector: 'app-new-space-fields',
  imports: [FormsModule, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'contents' },
  template: `
    @let problems = space().problems();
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
        [ngModel]="space().name()"
        (ngModelChange)="space().name.set($event)"
        [attr.aria-invalid]="problems.name ? 'true' : null"
        [attr.aria-describedby]="problems.name ? 'space-name-error' : null"
      />
      @if (problems.name; as problem) {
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
        [ngModel]="space().slug()"
        (ngModelChange)="space().typedSlug.set($event.toLowerCase())"
        [attr.aria-invalid]="problems.slug ? 'true' : null"
        [attr.aria-describedby]="problems.slug ? 'space-slug-error space-slug-hint' : 'space-slug-hint'"
      />
      @if (problems.slug; as problem) {
        <p class="field-error" id="space-slug-error"><app-icon name="alert-circle-outline" class="text-danger" /> {{ problem }}</p>
      }
      <p class="mt-1 text-xs text-muted" id="space-slug-hint">
        Sus direcciones empezarán por <strong class="font-medium text-ink" data-address>/o/{{ space().slug() || 'equipo-norte' }}</strong>. No se puede cambiar después.
      </p>
    </div>
  `,
})
export class NewSpaceFields {
  readonly space = input.required<NewSpace>();
  protected readonly nameMax = SPACE_NAME_MAX;
  protected readonly slugMax = SLUG_MAX;
}
