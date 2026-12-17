import { ChangeDetectionStrategy, Component, ElementRef, Injector, computed, effect, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AdminApi } from '../../core/admin-api';
import type { AdminSpace } from '../../core/admin-api';
import { Say } from '../../core/announcer';
import { focusProblem } from '../../core/focus';
import { Icon } from '../../core/icon';
import { PasswordReveal } from '../../core/password-reveal';
import { liveResource } from '../../core/loading';
import { SoftDisabled } from '../../core/soft-disabled';
import type { ExportJob } from '../../core/space-transfer';
import { Status } from '../../core/status';
import { PASSWORD_MIN, errorMessage, formatBytes, formatDateTime } from '../../core/ui';
import { ConsoleDialog } from './console-dialog';
import { rereadWhile } from './polling';
import { ProgressBar, progressText } from './progress';
import { countOf, keepFocus } from './writes';

/** How often the exports are read again while one is being prepared, in ms. */
export const EXPORT_POLL_MS = 1500;

/** The longest passphrase the API takes. */
const PASSPHRASE_MAX = 200;

/**
 * Takes a space out in a file: how, how far it is, and where to download it. The server prepares it by itself, one
 * for the whole installation at a time, so the dialog may be closed, and opened again it shows the last one of the space.
 */
@Component({
  selector: 'app-export-space-dialog',
  imports: [FormsModule, ConsoleDialog, Icon, PasswordReveal, ProgressBar, Say, SoftDisabled, Status],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-console-dialog [title]="'Exportar «' + space().name + '»'" icon="file-export-outline" (closed)="closed.emit()">
      <app-status class="sr-only">{{ saying() }}</app-status>
      @if (view() === 'form') {
        <form class="contents" (ngSubmit)="start()">
          <div class="overlay-body space-y-3 p-4">
            <p>
              Un archivo .zip con todo lo del espacio: sus casos, observaciones, historial, adjuntos, catálogos, configuración, roles y usuarios. Se importa en otra instalación, o en esta, como un
              espacio nuevo. Aquí no cambia nada.
            </p>
            <div>
              <label class="flex cursor-pointer items-center gap-2">
                <input type="checkbox" class="sr-only" role="switch" name="encrypted" aria-describedby="export-encrypted-hint" [(ngModel)]="encrypted" />
                <span class="toggle" aria-hidden="true"></span>
                Cifrar con una frase de paso
              </label>
              <p class="mt-1 text-xs text-muted" id="export-encrypted-hint">
                {{ encrypted() ? 'Sin la frase nadie puede abrir el archivo, y no se puede recuperar: guárdala en otro lugar.' : 'Sin cifrar, cualquiera que tenga el archivo puede leer todos los casos.' }}
              </p>
            </div>
            @if (encrypted()) {
              <div class="grid gap-3 xs:grid-cols-2">
                <div>
                  <label class="label" for="export-passphrase">Frase de paso (mínimo {{ passphraseMin }} caracteres)</label>
                  <app-password-reveal what="frase de paso">
                    <input
                      id="export-passphrase"
                      class="input aria-[invalid=true]:border-danger"
                      name="passphrase"
                      type="password"
                      autocomplete="new-password"
                      required
                      [attr.maxlength]="passphraseMax"
                      [(ngModel)]="passphrase"
                      [attr.aria-invalid]="problems().passphrase ? 'true' : null"
                      [attr.aria-describedby]="problems().passphrase ? 'export-passphrase-error' : null"
                    />
                  </app-password-reveal>
                  @if (problems().passphrase; as problem) {
                    <p class="field-error" id="export-passphrase-error"><app-icon name="alert-circle-outline" class="text-danger" /> {{ problem }}</p>
                  }
                </div>
                <div>
                  <label class="label" for="export-repeat">Repite la frase de paso</label>
                  <app-password-reveal what="frase de paso">
                    <input
                      id="export-repeat"
                      class="input aria-[invalid=true]:border-danger"
                      name="repeat"
                      type="password"
                      autocomplete="new-password"
                      required
                      [attr.maxlength]="passphraseMax"
                      [(ngModel)]="repeated"
                      [attr.aria-invalid]="problems().repeat ? 'true' : null"
                      [attr.aria-describedby]="problems().repeat ? 'export-repeat-error' : null"
                    />
                  </app-password-reveal>
                  @if (problems().repeat; as problem) {
                    <p class="field-error" id="export-repeat-error"><app-icon name="alert-circle-outline" class="text-danger" /> {{ problem }}</p>
                  }
                </div>
              </div>
              <div>
                <label class="flex cursor-pointer items-center gap-2">
                  <input type="checkbox" class="sr-only" role="switch" name="passwords" aria-describedby="export-passwords-hint" [(ngModel)]="passwords" />
                  <span class="toggle" aria-hidden="true"></span>
                  Incluir las contraseñas de sus usuarios
                </label>
                <p class="mt-1 text-xs text-muted" id="export-passwords-hint">Así entran con la misma en la otra instalación. Van como las guarda el sistema: nadie las puede leer en el archivo. Las de los superadmins, y las de quien ya no está en el espacio, no van.</p>
              </div>
            }
            <p class="text-xs text-muted">Las claves de la IA no se exportan nunca. Los administradores del espacio reciben una alerta de que se exportó.</p>
            @if (failed()) {
              <p class="alert-error" [appSay]="failed()" sayAs="assertive">{{ failed() }}</p>
            }
          </div>
          <footer class="flex flex-wrap items-center justify-end gap-2 border-t border-line px-4 py-3">
            <button type="button" class="btn btn-ghost" (click)="closed.emit()">Cancelar</button>
            <button type="submit" class="btn btn-primary" [appSoftDisabled]="busy()">{{ busy() ? 'Empezando…' : 'Preparar el archivo' }}</button>
          </footer>
        </form>
      } @else {
        <div class="overlay-body space-y-3 p-4">
          @switch (view()) {
            @case ('reading') {
              @if (readError()) {
                <p class="alert-error" [appSay]="readError()" sayAs="assertive">{{ readError() }}</p>
                <button type="button" class="btn btn-soft" [appSoftDisabled]="list.loading()" (click)="list.refresh()"><app-icon name="refresh" [spin]="list.loading()" /> Reintentar</button>
              } @else {
                <p class="py-4 text-center text-muted" aria-hidden="true">Cargando…</p>
              }
            }
            @case ('waiting') {
              <h3 tabindex="-1" class="font-medium outline-none" data-stage>Se está preparando otro espacio</h3>
              <p class="text-muted">Es «{{ preparing()?.space?.name }}», y se exporta uno a la vez. En cuanto termine, puedes empezar con este.</p>
            }
            @case ('preparing') {
              <h3 tabindex="-1" class="font-medium outline-none" data-stage>Preparando el archivo…</h3>
              <app-progress [label]="progress().label" [done]="progress().done" [total]="progress().total" [detail]="progress().detail" />
              <p class="text-xs text-muted">Puedes cerrar esta ventana: sigue en el servidor. El archivo te espera aquí, en «Exportar».</p>
            }
            @case ('ready') {
              @if (job()?.file; as file) {
                <h3 tabindex="-1" class="font-medium outline-none" data-stage><app-icon name="check-circle" class="text-success" /> El archivo está listo</h3>
                <div class="flex items-center gap-3 rounded-control border border-line px-3 py-2.5">
                  <app-icon [name]="job()?.encrypted ? 'lock-outline' : 'file-outline'" class="text-2xl leading-none text-muted" />
                  <div class="min-w-0 flex-1">
                    <div class="font-medium wrap-anywhere">{{ file.name }}</div>
                    <div class="text-xs text-muted">{{ contents() }}</div>
                  </div>
                </div>
                @if (file.missingFiles) {
                  <p><app-icon name="alert-circle-outline" class="text-warning" /> {{ countOf(file.missingFiles, 'adjunto ya no tenía su archivo en el servidor, y va sin él.', 'adjuntos ya no tenían su archivo en el servidor, y van sin él.') }}</p>
                }
                <p class="text-xs text-muted">
                  {{ job()?.encrypted ? 'Para abrirlo hará falta la frase de paso.' : 'No está cifrado: guárdalo como un respaldo, y bórralo cuando termines.' }}
                  Se puede descargar hasta el {{ expiry() }}.
                </p>
              }
            }
          }
          @if (failed()) {
            <p class="alert-error" [appSay]="failed()" sayAs="assertive">{{ failed() }}</p>
          }
        </div>
        <footer class="flex flex-wrap items-center justify-end gap-2 border-t border-line px-4 py-3">
          @switch (view()) {
            @case ('preparing') {
              <button type="button" class="btn btn-ghost" [appSoftDisabled]="busy()" (click)="remove()">{{ busy() ? 'Cancelando…' : 'Cancelar la exportación' }}</button>
              <button type="button" class="btn btn-soft" (click)="closed.emit()">Cerrar</button>
            }
            @case ('ready') {
              <button type="button" class="btn btn-ghost" [appSoftDisabled]="busy()" (click)="remove()">{{ busy() ? 'Borrando…' : 'Borrar del servidor' }}</button>
              <a class="btn btn-primary" download [href]="url()"><app-icon name="download" /> Descargar</a>
            }
            @default {
              <button type="button" class="btn btn-soft" (click)="closed.emit()">Cerrar</button>
            }
          }
        </footer>
      }
    </app-console-dialog>
  `,
})
export class ExportSpaceDialog {
  private readonly api = inject(AdminApi);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  readonly space = input.required<AdminSpace>();
  readonly closed = output<void>();

  protected readonly readError = signal('');
  protected readonly list = liveResource({
    load: async (_, abort) => {
      const jobs = await this.api.exports(abort);
      this.readError.set('');
      return jobs;
    },
    failed: (error) => this.readError.set(`No se pudo saber si hay una exportación: ${errorMessage(error)}`),
  });
  /** The last one of this space. */
  protected readonly job = computed(() => this.list.value()?.find(({ space }) => space.id === this.space().id));
  protected readonly preparing = computed(() => this.list.value()?.find(({ state }) => state === 'preparing'));
  /** One that failed, or that is gone, leaves the form to begin another. */
  protected readonly view = computed(() => {
    if (!this.list.value()) return 'reading';
    const state = this.job()?.state;
    if (state === 'preparing' || state === 'ready') return state;
    return this.preparing() ? 'waiting' : 'form';
  });

  protected readonly encrypted = signal(true);
  protected readonly passphrase = signal('');
  protected readonly repeated = signal('');
  protected readonly passwords = signal(false);
  protected readonly passphraseMin = PASSWORD_MIN;
  protected readonly passphraseMax = PASSPHRASE_MAX;
  private readonly tried = signal(false);
  protected readonly problems = computed((): { passphrase?: string; repeat?: string } => {
    if (!this.tried() || !this.encrypted()) return {};
    return {
      passphrase: this.passphrase().trim().length < PASSWORD_MIN ? `La frase de paso necesita al menos ${PASSWORD_MIN} caracteres.` : undefined,
      repeat: this.repeated() !== this.passphrase() ? 'No es igual a la frase de paso.' : undefined,
    };
  });

  protected readonly busy = signal(false);
  private readonly error = signal('');
  protected readonly failed = computed(() => this.error() || (this.view() === 'form' ? (this.job()?.error ?? '') : ''));

  protected readonly progress = computed(() => {
    const { step, done, total } = this.job()?.progress ?? { step: 'rows', done: 0, total: null };
    return { label: step === 'files' ? 'Adjuntos' : 'Casos y demás datos', done, total, detail: done ? progressText(done, total) : '' };
  });
  protected readonly contents = computed(() => {
    const file = this.job()?.file;
    return file ? `${formatBytes(file.bytes)} · ${countOf(file.cases, 'caso', 'casos')} · ${countOf(file.attachments, 'adjunto', 'adjuntos')}${this.job()?.passwords ? ' · con las contraseñas' : ''}` : '';
  });
  protected readonly expiry = computed(() => formatDateTime(this.job()?.expiresAt));
  protected readonly url = computed(() => this.api.exportFileUrl(this.job()?.id ?? ''));
  protected readonly saying = computed(() => {
    switch (this.view()) {
      case 'reading':
        return 'Cargando…';
      case 'waiting':
        return 'Se está preparando otro espacio.';
      case 'preparing':
        return 'Preparando el archivo…';
      case 'ready':
        return 'El archivo está listo para descargar.';
      default:
        return '';
    }
  });
  protected readonly countOf = countOf;

  constructor() {
    rereadWhile(this.list, () => !!this.preparing(), EXPORT_POLL_MS);
    // What had the focus goes with each view of the dialog: its title takes it.
    effect(() => {
      this.view();
      keepFocus(this.injector, () => this.host.querySelector('[data-stage]'), () => this.host.querySelector('[role=dialog] h2'));
    });
  }

  protected async start(): Promise<void> {
    if (this.busy()) return;
    this.error.set('');
    this.tried.set(true);
    const { passphrase, repeat } = this.problems();
    if (passphrase) return focusProblem(this.injector, () => this.host.querySelector('#export-passphrase'), passphrase);
    if (repeat) return focusProblem(this.injector, () => this.host.querySelector('#export-repeat'), repeat);
    this.busy.set(true);
    try {
      const job = await this.api.startExport({ spaceId: this.space().id, ...(this.encrypted() && { passphrase: this.passphrase(), passwords: this.passwords() }) });
      this.keep(job);
      this.passphrase.set('');
      this.repeated.set('');
      this.tried.set(false);
    } catch (error) {
      this.error.set(errorMessage(error));
      this.list.reread();
    } finally {
      this.busy.set(false);
    }
  }

  /** Cancels the one that is being prepared, or deletes the package that is ready. */
  protected async remove(): Promise<void> {
    const job = this.job();
    if (!job || this.busy()) return;
    this.error.set('');
    this.busy.set(true);
    try {
      await this.api.removeExport(job.id);
      this.list.value.update((jobs) => jobs?.filter(({ id }) => id !== job.id));
    } catch (error) {
      this.error.set(errorMessage(error));
    } finally {
      this.busy.set(false);
      this.list.reread();
    }
  }

  private keep(job: ExportJob): void {
    this.list.value.update((jobs) => [job, ...(jobs ?? [])]);
  }
}
