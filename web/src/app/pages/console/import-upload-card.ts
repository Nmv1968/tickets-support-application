import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Say } from '../../core/announcer';
import { Icon } from '../../core/icon';
import { Status } from '../../core/status';
import { formatBytes } from '../../core/ui';
import { IMPORT_ACCEPT, takeFile } from './import-source';
import { ImportUploads } from './import-uploads';
import { ProgressBar } from './progress';

/** The upload of a file to import: how far it got, and what there is to do when it stopped. Nothing while there is none. */
@Component({
  selector: 'app-import-upload-card',
  imports: [Icon, ProgressBar, Say, Status],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'contents' },
  template: `
    <app-status class="sr-only">{{ title() }}</app-status>
    @if (uploads.state(); as upload) {
      <section class="card space-y-3 p-4" aria-labelledby="upload-title">
        <div>
          <h2 id="upload-title" tabindex="-1" class="font-semibold outline-none" data-stage>{{ title() }}</h2>
          <p class="text-muted">{{ upload.name }}</p>
        </div>
        @if (upload.step !== 'refused') {
          <app-progress label="Subido" [done]="upload.sent" [total]="upload.size" [detail]="detail()" />
        }

        @if (upload.error) {
          <p class="alert-error" [appSay]="upload.error" sayAs="assertive">{{ upload.error }}</p>
        }
        @if (notIt(); as name) {
          <p class="alert-error" [appSay]="name" sayAs="assertive">«{{ name }}» no es el archivo que se estaba subiendo, o cambió desde entonces. Elige el mismo, o descarta la subida y empieza con otro.</p>
        }
        @if (hint()) {
          <p class="text-xs text-muted">{{ hint() }}</p>
        }

        @if (upload.step !== 'opening') {
          <div class="flex flex-wrap items-center gap-2">
            @switch (upload.step) {
              @case ('waiting') {
                <label class="btn btn-primary cursor-pointer">
                  <app-icon name="upload" /> Elegir el archivo
                  <input type="file" class="sr-only" [accept]="accept" (change)="choose($event)" />
                </label>
              }
              @case ('stopped') {
                <button type="button" class="btn btn-primary" (click)="uploads.resume()"><app-icon name="refresh" /> Seguir subiendo</button>
              }
            }
            <button type="button" class="btn" [class]="upload.step === 'refused' ? 'btn-primary' : upload.step === 'sending' ? 'btn-soft' : 'btn-ghost'" (click)="discard()">
              {{ upload.step === 'sending' ? 'Cancelar la subida' : upload.step === 'refused' ? 'Elegir otro archivo' : 'Descartar la subida' }}
            </button>
          </div>
        }
      </section>
    }
  `,
})
export class ImportUploadCard {
  protected readonly uploads = inject(ImportUploads);
  protected readonly accept = IMPORT_ACCEPT;

  protected readonly title = computed(() => {
    switch (this.uploads.state()?.step) {
      case undefined:
        return '';
      case 'waiting':
        return 'Quedó una subida a medias';
      case 'stopped':
        return 'La subida se detuvo';
      case 'refused':
        return 'Ese archivo no se puede importar';
      case 'opening':
        return 'Archivo subido';
      default:
        return 'Subiendo el archivo…';
    }
  });
  protected readonly hint = computed(() => {
    switch (this.uploads.state()?.step) {
      case 'waiting':
        return 'Elige otra vez el mismo archivo, y la subida sigue desde donde iba. El servidor guarda lo que ya recibió durante un día.';
      case 'stopped':
        return 'Lo que ya se subió está en el servidor: la subida sigue desde ahí.';
      case 'refused':
        return '';
      default:
        return 'Puedes usar las demás pantallas de la consola mientras sube. Si cierras esta pestaña, se detiene, y sigue cuando elijas el mismo archivo otra vez.';
    }
  });
  protected readonly detail = computed(() => {
    const upload = this.uploads.state();
    if (!upload) return '';
    const percent = upload.size ? Math.floor((upload.sent / upload.size) * 100) : 100;
    return `${formatBytes(upload.sent)} de ${formatBytes(upload.size)} · ${percent} %`;
  });
  /** The name of the file that was chosen to go on with, and is another one. */
  protected readonly notIt = signal('');

  protected choose(event: Event): void {
    const file = takeFile(event);
    if (file) this.notIt.set(this.uploads.send(file) ? '' : file.name);
  }

  protected discard(): void {
    this.notIt.set('');
    void this.uploads.discard();
  }
}
