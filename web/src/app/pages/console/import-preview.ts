import { ChangeDetectionStrategy, Component, ElementRef, Injector, computed, inject, input, linkedSignal, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AdminApi } from '../../core/admin-api';
import type { AdminUser } from '../../core/admin-api';
import { Say } from '../../core/announcer';
import { AI_PROVIDERS } from '../../core/audit-sentences';
import { focusProblem } from '../../core/focus';
import { Icon } from '../../core/icon';
import { liveResource } from '../../core/loading';
import { SELECT } from '../../core/select';
import { SoftDisabled } from '../../core/soft-disabled';
import type { ImportJob, ImportPreview } from '../../core/space-transfer';
import { PERMISSION_LABEL, errorMessage, formatBytes, formatMomentDay } from '../../core/ui';
import { importAnswers } from './import-answers';
import type { ImportAnswersDraft } from './import-answers';
import { ImportUsers } from './import-users';
import { NewSpaceFields, newSpace } from './new-space';
import type { NewSpace } from './new-space';
import { countOf } from './writes';

/** The most users the API gives at once. */
const ACCOUNTS_PAGE = 200;

/** The answers to one import, as the person writes them. */
interface Draft {
  space: NewSpace;
  users: ImportAnswersDraft;
}

/** Words in a sentence: "a, b y c". */
const joined = (parts: readonly string[]): string => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} y ${parts.at(-1)}`);

/** What the file of an import has, and what its space is to be: the name, what is done with each of its users, and the assistant. Nothing is written until it is sent. */
@Component({
  selector: 'app-import-preview',
  imports: [FormsModule, ...SELECT, Icon, ImportUsers, NewSpaceFields, Say, SoftDisabled],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @let p = preview();
    @let d = draft();
    <form class="flex flex-col gap-4" (ngSubmit)="submit()">
      <section class="card space-y-3 p-4" aria-labelledby="preview-title">
        <div>
          <h2 id="preview-title" tabindex="-1" class="font-semibold outline-none" data-stage>Lo que trae el archivo</h2>
          <p class="wrap-anywhere text-muted">{{ job().source.name }} · {{ origin() }}</p>
        </div>
        <dl class="grid grid-cols-2 gap-2 sm:grid-cols-4">
          @for (tile of tiles(); track tile.label) {
            <div class="flex flex-col-reverse justify-end rounded-control bg-elevated p-2.5">
              <dt class="text-xs text-muted">{{ tile.label }}</dt>
              <dd class="text-xl font-semibold">{{ tile.value }}</dd>
            </div>
          }
        </dl>
        <p class="text-muted">También trae {{ alsoBrings() }}. El próximo caso que se registre será {{ p.nextCode }}.</p>
        @if (p.roles.length) {
          <div>
            <h3 class="section-title mb-1">Roles propios del equipo</h3>
            <ul class="space-y-1">
              @for (role of p.roles; track role.name) {
                <li>
                  <div class="font-medium wrap-anywhere">{{ role.name }}</div>
                  <div class="text-xs text-muted">{{ permissionsOf(role.permissions) }}</div>
                </li>
              }
            </ul>
          </div>
        }
        @if (notes().length) {
          <ul class="space-y-1.5 rounded-control bg-warning/10 px-3 py-2" aria-label="Para tener en cuenta">
            @for (note of notes(); track note) {
              <li class="flex gap-2"><app-icon name="alert-circle-outline" class="text-warning" /> <span class="min-w-0">{{ note }}</span></li>
            }
          </ul>
        }
      </section>

      <section class="card space-y-3 p-4" aria-labelledby="space-title">
        <h2 id="space-title" class="font-semibold">El espacio nuevo</h2>
        <div class="grid gap-3 sm:grid-cols-2 sm:items-start">
          <app-new-space-fields [space]="d.space" />
        </div>
        @if (second()) {
          <div class="space-y-1 rounded-control bg-warning/10 px-3 py-2">
            <p class="font-medium"><app-icon name="alert-circle-outline" class="text-warning" /> Será el segundo espacio de la instalación</p>
            <ul class="list-disc space-y-1 pl-5">
              <li>La dirección de cada pantalla dirá en qué espacio estás. Los enlaces que ya tenga tu equipo siguen funcionando.</li>
              <li>Cada espacio numera sus casos por su cuenta, y eso no vuelve atrás, tampoco si la importación falla.</li>
              <li>Un servidor MCP de la versión 1 podría cambiar un caso por otro: actualiza antes el de cada persona que lo use.</li>
            </ul>
          </div>
        }
      </section>

      <section class="card space-y-3 p-4" aria-labelledby="users-title">
        <div>
          <div class="flex flex-wrap items-center gap-2">
            <h2 id="users-title" class="mr-auto font-semibold">Sus usuarios</h2>
            @if (d.users.undecided(); as left) {
              <span class="badge st-PENDING">{{ left === 1 ? 'Falta 1 por decidir' : 'Faltan ' + left + ' por decidir' }}</span>
            }
          </div>
          <p class="text-muted">{{ passwordsNote() }}</p>
        </div>
        @if (accountsError()) {
          <div class="flex flex-wrap items-center gap-2">
            <p class="alert-error min-w-56 flex-1" [appSay]="accountsError()" sayAs="assertive">{{ accountsError() }}</p>
            <button type="button" class="btn btn-soft" [appSoftDisabled]="accounts.loading()" (click)="accounts.refresh()"><app-icon name="refresh" [spin]="accounts.loading()" /> Reintentar</button>
          </div>
        }
        <app-import-users [draft]="d.users" [accounts]="accounts.value()" />
        <div class="max-w-md">
          <label class="label" for="import-assistant">Asistente MCP del espacio</label>
          <ng-select
            labelForId="import-assistant"
            name="assistant"
            bindValue="id"
            bindLabel="label"
            appendTo="body"
            placeholder="Ninguno por ahora"
            clearAllText="Quitar el asistente"
            [items]="assistants()"
            [inputAttrs]="{ 'aria-describedby': 'import-assistant-hint' }"
            [ngModel]="d.users.assistant()"
            (ngModelChange)="d.users.chooseAssistant($event)"
          />
          <p class="mt-1 text-xs text-muted" id="import-assistant-hint">Es el usuario de su servidor MCP: uno de los que se crean. También puedes crear otro después, en Asistentes.</p>
        </div>
      </section>

      <div class="card space-y-3 p-4">
        <p data-summary>{{ summary() }}</p>
        @if (error()) {
          <p class="alert-error" [appSay]="error()" sayAs="assertive">{{ error() }}</p>
        }
        <div class="flex flex-wrap items-center gap-2">
          <!-- Never disabled for what is left to decide: pressed, it says where. -->
          <button type="submit" class="btn btn-primary" [appSoftDisabled]="starting()"><app-icon name="database-import-outline" /> {{ starting() ? 'Empezando…' : 'Importar espacio' }}</button>
          <button type="button" class="btn btn-ghost" [appSoftDisabled]="starting() || busy()" (click)="discarded.emit()">Descartar</button>
        </div>
      </div>
    </form>
  `,
})
export class ImportPreviewForm {
  private readonly api = inject(AdminApi);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  /** One that is `ready`. */
  readonly job = input.required<ImportJob>();
  /** Something else of the page is on its way. */
  readonly busy = input(false);
  /** The server began to make the space: the import as it is now. */
  readonly started = output<ImportJob>();
  /** It did not: the import may be gone. */
  readonly refused = output<void>();
  readonly discarded = output<void>();

  protected readonly preview = computed(() => this.job().preview!);
  private readonly jobId = computed(() => this.job().id);

  // Only to say sooner what the API would refuse: without them it says it all the same.
  private readonly spaces = liveResource({ load: (_, abort) => this.api.spaces(abort), failed: () => undefined });
  protected readonly accountsError = signal('');
  protected readonly accounts = liveResource({
    load: async (_, abort) => {
      const accounts = await this.everyAccount(abort);
      this.accountsError.set('');
      return accounts;
    },
    failed: (error) => this.accountsError.set(`No se pudieron cargar las cuentas de esta instalación: ${errorMessage(error)}`),
  });

  /** Of this import until there is another one: the page may read it again meanwhile. */
  protected readonly draft = linkedSignal<string, Draft>({
    source: this.jobId,
    computation: () => {
      const { suggestedName, suggestedSlug, ...preview } = untracked(this.preview);
      return {
        space: newSpace(this.spaces.value, { name: suggestedName, slug: suggestedSlug }),
        users: importAnswers({ ...preview, suggestedName, suggestedSlug }, this.accounts.value),
      };
    },
  });

  protected readonly starting = signal(false);
  protected readonly error = signal('');

  protected readonly second = computed(() => this.spaces.value()?.length === 1);
  protected readonly origin = computed(() => {
    const { kind, app, madeAt, space } = this.preview();
    const made = madeAt ? ` del ${formatMomentDay(madeAt)}` : '';
    return kind === 'v1' ? `Respaldo${made} de una instalación ${app}` : `Paquete${made} del espacio «${space?.name ?? ''}»`;
  });
  protected readonly tiles = computed(() => {
    const { counts, attachments } = this.preview();
    return [
      { label: 'Casos', value: counts.cases },
      { label: 'Observaciones', value: counts.notes },
      { label: attachments.found ? `Adjuntos (${formatBytes(attachments.bytes)})` : 'Adjuntos', value: attachments.found },
      { label: 'Usuarios', value: counts.users },
    ];
  });
  protected readonly alsoBrings = computed(() => {
    const { counts } = this.preview();
    const some = (count: number, one: string, many: string): string[] => (count ? [countOf(count, one, many)] : []);
    return joined([
      ...some(counts.companies, 'empresa', 'empresas'),
      ...some(counts.assignees, 'responsable', 'responsables'),
      ...some(counts.supportTypes, 'tipo de soporte', 'tipos de soporte'),
      ...some(counts.modules, 'módulo', 'módulos'),
      ...some(counts.history, 'cambio en el historial', 'cambios en el historial'),
      'la configuración del equipo',
    ]);
  });
  /** What does not come with the file, or comes in another way than it was. */
  protected readonly notes = computed(() => {
    const { attachments, aiProviders, kind } = this.preview();
    const { missing, damaged } = attachments;
    return [
      ...(missing
        ? [
            `${missing === 1 ? 'Falta el archivo de 1 adjunto' : `Faltan los archivos de ${missing} adjuntos`}. Los casos quedan, sin ${missing === 1 ? 'ese archivo' : 'esos archivos'}.${
              kind === 'v1' && !attachments.found ? ' Para traerlos, sube un .zip con el respaldo y su carpeta adjuntos.' : ''
            }`,
          ]
        : []),
      ...(damaged
        ? [`${damaged === 1 ? '1 adjunto tiene' : `${damaged} adjuntos tienen`} el archivo incompleto o dañado: no pesa lo que pesaba al subirlo. Se ${damaged === 1 ? 'importa como está' : 'importan como están'}. Si tienes otra copia, cancela e impórtala en su lugar.`]
        : []),
      ...(aiProviders.length ? [`La IA llega apagada y sin su clave (${joined(aiProviders.map((provider) => AI_PROVIDERS[provider] ?? provider))}): escríbela otra vez en Configuración > IA del espacio.`] : []),
    ];
  });
  protected readonly passwordsNote = computed(() =>
    this.preview().passwords
      ? 'Llegan con la contraseña que ya tenían. Quien era superadmin o ya no estaba en el espacio llega sin ella: si va a entrar, ponle una temporal en Usuarios. Nadie llega como superadmin.'
      : 'El archivo no trae contraseñas: a quien se crea le pones una temporal en Usuarios, después de importar. Nadie llega como superadmin.',
  );

  protected readonly assistants = computed(() => this.draft().users.candidates().map(({ user, username }) => ({ id: user.sourceId, label: `${user.name} (${username()})` })));
  /** What is going to be done, in a sentence, from what is chosen. */
  protected readonly summary = computed(() => {
    const { rows } = this.draft().users;
    const count = (action: string): number => rows.filter((row) => row.action() === action).length;
    const [created, linked, inactive] = [count('create'), count('link'), count('createInactive')];
    const users = joined([
      ...(created ? [`se ${created === 1 ? 'crea' : 'crean'} ${countOf(created, 'usuario', 'usuarios')}`] : []),
      ...(linked ? [`${linked === 1 ? 'se vincula 1 a una cuenta' : `se vinculan ${linked} a cuentas`} de aquí`] : []),
      ...(inactive ? [`${inactive === 1 ? 'queda 1' : `quedan ${inactive}`} sin acceso`] : []),
    ]);
    return `${users ? `Al importar, ${users}. ` : ''}Nadie puede entrar al espacio hasta que termine, y si algo falla no queda nada de él.`;
  });

  /** Every account there is: whose username is free, and whom a user of the file can be linked to. */
  private async everyAccount(abort: AbortSignal): Promise<AdminUser[]> {
    const accounts: AdminUser[] = [];
    for (let page = 1; ; page++) {
      const { items, total } = await this.api.users({ q: '', page, pageSize: ACCOUNTS_PAGE }, abort);
      accounts.push(...items);
      if (!items.length || accounts.length >= total) return accounts;
    }
  }

  protected permissionsOf(permissions: ImportPreview['roles'][number]['permissions']): string {
    return permissions.map((permission) => PERMISSION_LABEL[permission]).join(', ');
  }

  protected async submit(): Promise<void> {
    if (this.starting()) return;
    this.error.set('');
    const { space, users } = this.draft();
    // Both, so that each field says what is wrong with it.
    const [wrongSpace, wrongUser] = [space.check(), users.check()];
    if (wrongSpace) return focusProblem(this.injector, () => this.host.querySelector(`#${wrongSpace.field}`), wrongSpace.message);
    if (wrongUser) {
      const { field, message } = users.problems().get(wrongUser.user.sourceId)!;
      const box = `[data-field="user-${wrongUser.user.sourceId}-${field}"]`;
      return focusProblem(this.injector, () => this.host.querySelector(`input${box}, ${box} input`), `${wrongUser.user.name}: ${message}`);
    }
    this.starting.set(true);
    try {
      this.started.emit(await this.api.startImport(this.job().id, { slug: space.slug(), name: space.name().trim(), users: users.answers(), assistantSourceId: users.assistant() }));
    } catch (error) {
      this.error.set(errorMessage(error));
      this.refused.emit();
      // What it was refused for may be what changed since they were read.
      this.spaces.reread();
      this.accounts.reread();
    } finally {
      this.starting.set(false);
    }
  }
}
