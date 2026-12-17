import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, computed, effect, inject, linkedSignal, signal, untracked, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { AdminApi } from '../../core/admin-api';
import { Say } from '../../core/announcer';
import { Confirm } from '../../core/confirm';
import { focusProblem } from '../../core/focus';
import { Icon } from '../../core/icon';
import { PasswordReveal } from '../../core/password-reveal';
import { liveResource } from '../../core/loading';
import { SoftDisabled } from '../../core/soft-disabled';
import { CONSOLE_URL, SpaceSession } from '../../core/space';
import { isOver, isWorking } from '../../core/space-transfer';
import type { ImportJob, ImportStep } from '../../core/space-transfer';
import { Status } from '../../core/status';
import { Toast } from '../../core/toast';
import { errorMessage } from '../../core/ui';
import { ImportPreviewForm } from './import-preview';
import { ImportSource } from './import-source';
import { ImportUploadCard } from './import-upload-card';
import { ImportUploads } from './import-uploads';
import { ListState } from './list-state';
import { rereadWhile } from './polling';
import { ProgressBar, progressText } from './progress';
import { countOf, keepFocus } from './writes';

/** How often the import is asked for while the server is at it, in ms. */
export const IMPORT_POLL_MS = 1500;

/** What the server does as it fills a space, in its order. */
const STEPS: readonly { id: ImportStep; label: string }[] = [
  { id: 'space', label: 'El espacio y sus usuarios' },
  { id: 'cases', label: 'Casos' },
  { id: 'notes', label: 'Observaciones' },
  { id: 'files', label: 'Adjuntos' },
  { id: 'history', label: 'Historial' },
  { id: 'finishing', label: 'Últimos pasos' },
];

/**
 * Making a space from a file: the package of one, or the backup of an installation of the v1 (docs/multi-tenant.md
 * 6.2). There is one import at a time in the installation, and it goes on in the server: the page shows the one
 * there is, whoever began it.
 */
@Component({
  selector: 'app-console-import',
  imports: [FormsModule, RouterLink, Icon, PasswordReveal, ImportPreviewForm, ImportSource, ImportUploadCard, ListState, ProgressBar, Say, SoftDisabled, Status],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="mx-auto flex max-w-4xl flex-col gap-4 p-3 md:p-5">
      <div>
        <a class="btn btn-ghost mb-1 -ml-3 px-3" [routerLink]="spacesUrl"><app-icon name="chevron-left" /> Espacios</a>
        <h1 #title tabindex="-1" class="text-lg font-semibold outline-none">Importar instalación</h1>
        <p class="text-muted">
          Lo que un equipo tiene en otra instalación de Soporte llega aquí como un espacio nuevo: sus casos con su código, sus observaciones, sus adjuntos, sus catálogos y sus usuarios. Los
          espacios que ya hay no cambian.
        </p>
      </div>

      <app-status class="sr-only">{{ saying() }}</app-status>
      <app-list-state [ready]="list.value() !== undefined" [loading]="list.loading()" [asked]="list.asked()" [error]="error()" (retry)="list.refresh()" />
      @if (gone()) {
        <div class="card p-3">
          <p class="alert-error" [appSay]="gone()" sayAs="assertive">{{ gone() }}</p>
        </div>
      }

      <!-- Over the import there is: the file may be of the next one. -->
      <app-import-upload-card />

      @if (job(); as job) {
        @switch (job.state) {
          @case ('checking') {
            <section class="card space-y-3 p-4" aria-labelledby="job-title">
              <div>
                <h2 id="job-title" tabindex="-1" class="font-semibold outline-none" data-stage>Revisando el archivo…</h2>
                <p class="wrap-anywhere text-muted">{{ job.source.name }}</p>
              </div>
              <app-progress [label]="checking().label" [done]="checking().done" [total]="checking().total" [detail]="checking().detail" />
              <p class="text-xs text-muted">Se lee entero antes de escribir nada. Puedes salir de esta página: sigue en el servidor.</p>
              <div>
                <button type="button" class="btn btn-soft" [appSoftDisabled]="removing()" (click)="cancel(job)">{{ removing() ? 'Cancelando…' : 'Cancelar' }}</button>
              </div>
            </section>
          }
          @case ('locked') {
            <form class="card space-y-3 p-4" aria-labelledby="job-title" (ngSubmit)="unlock(job)">
              <div>
                <h2 id="job-title" tabindex="-1" class="font-semibold outline-none" data-stage><app-icon name="lock-outline" class="text-primary" /> El paquete está cifrado</h2>
                <p class="wrap-anywhere text-muted">{{ job.source.name }}</p>
              </div>
              <div class="max-w-md">
                <label class="label" for="import-passphrase">Frase de paso</label>
                <app-password-reveal what="frase de paso">
                  <input
                    id="import-passphrase"
                    class="input aria-[invalid=true]:border-danger"
                    name="passphrase"
                    type="password"
                    autocomplete="off"
                    required
                    [(ngModel)]="passphrase"
                    [attr.aria-invalid]="passphraseProblem() ? 'true' : null"
                    [attr.aria-describedby]="passphraseProblem() ? 'import-passphrase-error import-passphrase-hint' : 'import-passphrase-hint'"
                  />
                </app-password-reveal>
                @if (passphraseProblem(); as problem) {
                  <p class="field-error" id="import-passphrase-error"><app-icon name="alert-circle-outline" class="text-danger" /> {{ problem }}</p>
                }
                <p class="mt-1 text-xs text-muted" id="import-passphrase-hint">La que escribió quien exportó el espacio. Sin ella no se puede abrir.</p>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <button type="submit" class="btn btn-primary" [appSoftDisabled]="unlocking()">{{ unlocking() ? 'Abriendo…' : 'Abrir' }}</button>
                <button type="button" class="btn btn-ghost" [appSoftDisabled]="unlocking() || removing()" (click)="discard(job)">Descartar</button>
              </div>
            </form>
          }
          @case ('ready') {
            <app-import-preview [job]="job" [busy]="removing()" (started)="list.value.set($event)" (refused)="list.reread()" (discarded)="discard(job)" />
          }
          @case ('importing') {
            <section class="card space-y-3 p-4" aria-labelledby="job-title">
              <div>
                <h2 id="job-title" tabindex="-1" class="font-semibold outline-none" data-stage>Importando…</h2>
                <p class="wrap-anywhere text-muted">{{ job.source.name }}</p>
              </div>
              <ol class="space-y-2.5">
                @for (step of steps(); track step.id) {
                  <li class="flex gap-2" [class.text-muted]="step.state === 'later'" [attr.aria-current]="step.state === 'now' ? 'step' : null">
                    <app-icon [name]="step.state === 'done' ? 'check-circle' : step.state === 'now' ? 'loading' : 'circle-outline'" [class]="step.state === 'done' ? 'text-success' : 'text-muted'" />
                    @if (step.state === 'now') {
                      <app-progress class="min-w-0 flex-1" [label]="step.label" [done]="step.done" [total]="step.total" [detail]="step.detail" />
                    } @else {
                      <span>{{ step.label }}@if (step.state === 'done') {<span class="sr-only">, listo</span>}</span>
                    }
                  </li>
                }
              </ol>
              <p class="text-xs text-muted">Puedes salir de esta página: sigue en el servidor. Nadie entra al espacio hasta que termine.</p>
              <div>
                <button type="button" class="btn btn-soft" [appSoftDisabled]="removing()" (click)="cancel(job)">{{ removing() ? 'Cancelando…' : 'Cancelar la importación' }}</button>
              </div>
            </section>
          }
          @case ('done') {
            @if (job.result; as result) {
              <section class="card space-y-3 p-4" aria-labelledby="job-title">
                <h2 id="job-title" tabindex="-1" class="font-semibold wrap-anywhere outline-none" data-stage><app-icon name="check-circle" class="text-success" /> «{{ result.space.name }}» ya está aquí</h2>
                <ul class="list-disc space-y-1 pl-5">
                  @for (line of made(); track line) {
                    <li>{{ line }}</li>
                  }
                </ul>
                @if (left().length) {
                  <div>
                    <h3 class="section-title mb-1">Lo que falta</h3>
                    <ul class="list-disc space-y-1 pl-5">
                      @for (item of left(); track item.text) {
                        <li>
                          {{ item.text }}
                          @if (item.link; as link) {
                            <a class="font-medium text-primary underline underline-offset-2" [routerLink]="link.url">{{ link.label }}</a>
                          }
                        </li>
                      }
                    </ul>
                  </div>
                }
                <div class="flex flex-wrap items-center gap-2">
                  <button type="button" class="btn btn-primary" [appSoftDisabled]="entering()" (click)="enter(result.space.slug)">{{ entering() ? 'Entrando…' : 'Entrar al espacio' }}</button>
                  <button type="button" class="btn btn-soft" [appSoftDisabled]="removing()" (click)="forget(job)">Importar otra</button>
                </div>
              </section>
            }
          }
          @case ('failed') {
            <section class="card space-y-3 p-4" aria-labelledby="job-title">
              <div>
                <h2 id="job-title" tabindex="-1" class="font-semibold outline-none" data-stage>No se importó</h2>
                <p class="wrap-anywhere text-muted">{{ job.source.name }}</p>
              </div>
              <p class="alert-error">{{ job.error?.message }}</p>
              <p class="text-muted">No se creó ningún espacio, y los que hay están como estaban.</p>
              <div>
                <button type="button" class="btn btn-primary" [appSoftDisabled]="removing()" (click)="forget(job)">Empezar de nuevo</button>
              </div>
            </section>
          }
        }
      } @else if (list.value() === null && !uploads.state()) {
        <app-import-source [busy]="removing()" (chosen)="uploads.send($event)" (opened)="onOpened()" />
      }
    </div>
  `,
})
export class ConsoleImportPage {
  private readonly api = inject(AdminApi);
  private readonly session = inject(SpaceSession);
  private readonly confirm = inject(Confirm);
  private readonly toast = inject(Toast);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly title = viewChild.required<ElementRef<HTMLElement>>('title');
  protected readonly uploads = inject(ImportUploads);
  protected readonly spacesUrl = `${CONSOLE_URL}/espacios`;

  protected readonly error = signal('');
  /** The import this page was showing is not there any more, and nobody here took it away. */
  protected readonly gone = signal('');
  protected readonly list = liveResource<ImportJob | null>({
    load: async (_, abort) => {
      const job = await this.api.currentImport(abort);
      this.error.set('');
      const before = untracked(this.list.value);
      if (job) this.gone.set('');
      else if (before && !isOver(before) && before.id !== this.removed) {
        this.gone.set('La importación ya no está: alguien la canceló, o el servidor se reinició. No quedó nada de ella. Empieza otra.');
      }
      return job;
    },
    failed: (error) => this.error.set(`No se pudo saber si hay una importación: ${errorMessage(error)}`),
  });
  protected readonly job = this.list.value;
  private readonly stage = computed(() => `${this.job()?.id} ${this.job()?.state}`);
  /** It is being cancelled or forgotten, until it is there no more or is over. */
  protected readonly removing = linkedSignal({ source: this.stage, computation: () => false });
  /** The last one this page took away, by its id. */
  private removed = '';
  protected readonly entering = signal(false);

  protected readonly passphrase = signal('');
  protected readonly unlocking = signal(false);
  private readonly noPassphrase = signal(false);
  protected readonly passphraseProblem = computed(() => {
    if (this.noPassphrase() && !this.passphrase()) return 'Escribe la frase de paso.';
    const error = this.job()?.error;
    return error?.code === 'PASSPHRASE_WRONG' && !this.passphrase() ? error.message : '';
  });

  /** What a screen reader hears of the import as it goes on: each step, and not each number. */
  protected readonly saying = computed(() => {
    const job = this.job();
    switch (job?.state) {
      case 'checking':
        return 'Revisando el archivo…';
      case 'locked':
        return this.passphraseProblem() || 'El paquete está cifrado: escribe su frase de paso.';
      case 'ready':
        return 'Archivo revisado: ya se puede ver lo que trae.';
      case 'importing':
        return `Importando: ${this.steps().find(({ state }) => state === 'now')?.label ?? 'empezando'}`;
      case 'done':
        return `«${job!.result?.space.name}» ya está aquí.`;
      case 'failed':
        return `No se importó. ${job!.error?.message}`;
      default:
        return '';
    }
  });

  protected readonly checking = computed(() => {
    const { step, done, total } = this.job()?.progress ?? { step: 'rows', done: 0, total: null };
    return { label: step === 'files' ? 'Adjuntos' : 'Casos y demás datos', done, total, detail: done ? progressText(done, total) : '' };
  });
  protected readonly steps = computed(() => {
    const progress = this.job()?.progress;
    const now = Math.max(0, STEPS.findIndex(({ id }) => id === progress?.step));
    return STEPS.map((step, index) => {
      const { done, total } = progress ?? { done: 0, total: null };
      const state = index < now ? ('done' as const) : index === now ? ('now' as const) : ('later' as const);
      return { ...step, state, done, total, detail: total ? progressText(done, total) : '' };
    });
  });

  protected readonly made = computed(() => {
    const result = this.job()?.result;
    if (!result) return [];
    const { created, createdInactive, linked } = result.users;
    const people = [
      ...(created ? [countOf(created, 'usuario creado', 'usuarios creados')] : []),
      ...(linked ? [countOf(linked, 'vinculado a una cuenta que ya había', 'vinculados a cuentas que ya había')] : []),
      ...(createdInactive ? [`${createdInactive} sin acceso`] : []),
    ].join(', ');
    return [`${countOf(result.cases, 'caso', 'casos')} y ${countOf(result.attachments, 'adjunto', 'adjuntos')}`, ...(people ? [people] : []), `El próximo caso será ${result.nextCode}`];
  });
  /** What somebody still has to do by hand. */
  protected readonly left = computed((): { text: string; link?: { url: string; label: string } }[] => {
    const job = this.job();
    if (!job?.result) return [];
    const { missingFiles, damagedFiles, users, assistant } = job.result;
    const people = users.withoutPassword.filter((username) => username !== assistant?.username);
    const named = people.length > 5 ? `${people.slice(0, 5).join(', ')} y ${people.length - 5} más` : people.join(', ');
    return [
      ...(people.length
        ? [{ text: `${people.length === 1 ? 'Ponerle una contraseña temporal a' : `Ponerles una contraseña temporal a ${people.length} personas, que sin ella no pueden ingresar:`} ${named}.`, link: { url: `${CONSOLE_URL}/usuarios`, label: 'Ir a Usuarios' } }]
        : []),
      ...(assistant ? [{ text: `Sacar la contraseña del asistente, ${assistant.username}, y ponerla en su servidor MCP.`, link: { url: `${CONSOLE_URL}/asistentes`, label: 'Ir a Asistentes' } }] : []),
      ...(job.preview?.aiProviders.length ? [{ text: 'Escribir otra vez la clave de la IA, en Configuración > IA del espacio.' }] : []),
      ...(missingFiles ? [{ text: `${missingFiles === 1 ? '1 adjunto quedó sin su archivo' : `${missingFiles} adjuntos quedaron sin su archivo`}: no ${missingFiles === 1 ? 'venía' : 'venían'} con lo importado.` }] : []),
      ...(damagedFiles ? [{ text: `${damagedFiles === 1 ? '1 adjunto llegó' : `${damagedFiles} adjuntos llegaron`} con el archivo incompleto o dañado: no pesa lo que pesaba al subirlo. Si tienes otra copia, súbela a su caso.` }] : []),
    ];
  });

  constructor() {
    rereadWhile(this.list, () => isWorking(this.job()), IMPORT_POLL_MS);
    // A file that was uploaded is the import there is now.
    let seen = untracked(this.uploads.opened);
    effect(() => {
      const opened = this.uploads.opened();
      if (opened !== seen) untracked(() => this.onOpened());
      seen = opened;
    });
    // What had the focus goes with each stage: its title takes it.
    effect(() => {
      this.job();
      this.uploads.state();
      keepFocus(this.injector, () => this.host.querySelector('#import-passphrase[aria-invalid]'), () => this.host.querySelector('[data-stage]'), () => this.title().nativeElement);
    });
    void this.uploads.recall();
  }

  protected onOpened(): void {
    this.gone.set('');
    this.list.reread();
  }

  protected async unlock({ id }: ImportJob): Promise<void> {
    if (this.unlocking()) return;
    const passphrase = this.passphrase();
    this.noPassphrase.set(!passphrase);
    const box = (): HTMLElement | null => this.host.querySelector('#import-passphrase');
    if (!passphrase) return focusProblem(this.injector, box, 'Escribe la frase de paso.');
    this.unlocking.set(true);
    try {
      this.list.value.set(await this.api.unlockImport(id, passphrase));
      this.passphrase.set('');
      this.noPassphrase.set(false);
    } catch (error) {
      this.toast.error(error);
      this.list.reread();
    } finally {
      this.unlocking.set(false);
    }
  }

  protected async cancel(job: ImportJob): Promise<void> {
    const importing = job.state === 'importing';
    const message = importing ? 'Se borra lo que ya se había escrito del espacio nuevo. Los demás espacios no cambian.' : 'No se ha escrito nada todavía.';
    if (await this.confirm.ask({ title: '¿Cancelar la importación?', message, confirmLabel: 'Cancelar importación', cancelLabel: 'Seguir importando', danger: importing }, this.destroyRef)) await this.forget(job);
  }

  /** An uploaded file would have to be uploaded again, and what was chosen for each user is nowhere else. */
  protected async discard(job: ImportJob): Promise<void> {
    const message = job.source.kind === 'upload' ? 'Se borra el archivo que subiste: para importarlo tendrás que subirlo otra vez.' : 'El archivo sigue en la carpeta del servidor.';
    if (await this.confirm.ask({ title: '¿Descartar esta importación?', message, confirmLabel: 'Descartar', danger: true }, this.destroyRef)) await this.forget(job);
  }

  /** One that is filling its space is undone first, and then it is there as one that failed. */
  protected async forget({ id, state }: ImportJob): Promise<void> {
    if (this.removing()) return;
    this.removing.set(true);
    this.removed = id;
    try {
      await this.api.removeImport(id);
      if (state !== 'importing') this.list.value.set(null);
    } catch (error) {
      this.removing.set(false);
      this.toast.error(error);
    }
    this.list.reread();
  }

  protected async enter(slug: string): Promise<void> {
    this.entering.set(true);
    try {
      await this.session.enter(slug);
    } catch (error) {
      this.entering.set(false);
      this.toast.error(error);
    }
  }
}
