import { ChangeDetectionStrategy, Component, ElementRef, Injector, inject, input, output, signal, viewChild } from '@angular/core';
import { AdminApi } from '../../core/admin-api';
import { Icon } from '../../core/icon';
import { liveResource } from '../../core/loading';
import { SoftDisabled } from '../../core/soft-disabled';
import type { ServerFile } from '../../core/space-transfer';
import { Toast } from '../../core/toast';
import { errorMessage, formatBytes, formatDateTime } from '../../core/ui';
import { ListState } from './list-state';
import { keepFocus } from './writes';

/** What an import may be made from, for the window of files of the browser. What it is says its content, which the API reads. */
export const IMPORT_ACCEPT = '.zip,.cifrado,.dump';

/** Takes the file out of the field, which is then ready for the same one again: the browser says nothing of a file it already has. */
export function takeFile(event: Event): File | null {
  const field = event.target as HTMLInputElement;
  const file = field.files?.[0] ?? null;
  field.value = '';
  return file;
}

/** The file to import: one of this computer, which is uploaded, or one that somebody put in the import folder of the server. */
@Component({
  selector: 'app-import-source',
  imports: [Icon, ListState, SoftDisabled],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex flex-col gap-4' },
  template: `
    <section class="card space-y-3 p-4" aria-labelledby="source-upload">
      <h2 id="source-upload" class="font-semibold">Subir un archivo</h2>
      <ul class="list-disc space-y-1 pl-5 text-muted">
        <li>El <strong class="font-medium text-ink">paquete</strong> que da «Exportar» en la consola de la otra instalación: un .zip, o un .zip.cifrado.</li>
        <li>
          El <strong class="font-medium text-ink">respaldo de una instalación 1.0.0</strong>: un .zip con su soporte-AAAA-MM-DD.dump y la carpeta adjuntos. También el .dump solo, y entonces los casos
          llegan sin sus archivos.
        </li>
      </ul>
      <label class="btn btn-primary cursor-pointer">
        <app-icon name="upload" /> Elegir archivo
        <input type="file" class="sr-only" [accept]="accept" (change)="choose($event)" />
      </label>
      <p class="text-xs text-muted">Nada se importa todavía: primero ves lo que trae. Si la conexión se corta, la subida sigue desde donde iba.</p>
    </section>

    <section class="card space-y-3 p-4" aria-labelledby="source-folder">
      <div class="flex flex-wrap items-center gap-2">
        <h2 #folderTitle id="source-folder" tabindex="-1" class="mr-auto font-semibold outline-none">Elegir uno del servidor</h2>
        <button type="button" class="btn btn-soft px-2 py-1 text-xs" [appSoftDisabled]="files.loading()" (click)="files.refresh()">
          <app-icon name="refresh" [spin]="files.loading()" /> Actualizar
        </button>
      </div>
      <p class="text-muted">
        Para un archivo muy grande, cópialo en la carpeta <strong class="font-medium text-ink">importar</strong> de la instalación, junto a docker-compose.yml. De una 1.0.0 sirve la carpeta de sus
        respaldos entera.
      </p>
      <app-list-state [ready]="!!files.value()" [loading]="files.loading()" [asked]="files.asked()" [error]="error()" (retry)="files.refresh()" />
      @if (files.value(); as found) {
        <ul class="divide-y divide-line rounded-control border border-line" aria-label="Archivos del servidor">
          @for (file of found; track file.name) {
            <li class="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2">
              <app-icon [name]="file.kind === 'folder' ? 'folder-outline' : 'file-outline'" class="text-xl leading-none text-muted" />
              <div class="min-w-40 flex-1">
                <div class="font-medium">{{ file.name }}</div>
                <div class="text-xs text-muted">{{ file.bytes === null ? 'Carpeta' : formatBytes(file.bytes) }} · {{ formatDateTime(file.modifiedAt) }}</div>
              </div>
              <button type="button" class="btn btn-soft px-2 py-1 text-xs" [appSoftDisabled]="busy() || opening() !== null" [attr.aria-label]="'Revisar ' + file.name" (click)="open(file)">
                {{ opening() === file.name ? 'Abriendo…' : 'Revisar' }}
              </button>
            </li>
          } @empty {
            <li class="px-3 py-4 text-center text-muted">No hay ningún archivo en esa carpeta.</li>
          }
        </ul>
      }
    </section>
  `,
})
export class ImportSource {
  private readonly api = inject(AdminApi);
  private readonly toast = inject(Toast);
  private readonly injector = inject(Injector);
  private readonly folderTitle = viewChild.required<ElementRef<HTMLElement>>('folderTitle');

  /** Something else of the page is on its way. */
  readonly busy = input(false);
  /** The file to upload. */
  readonly chosen = output<File>();
  /** The server began to read one of its folder. */
  readonly opened = output<void>();

  protected readonly accept = IMPORT_ACCEPT;
  protected readonly formatBytes = formatBytes;
  protected readonly formatDateTime = formatDateTime;

  protected readonly error = signal('');
  protected readonly files = liveResource({
    load: async (_, abort) => {
      const files = await this.api.importFiles(abort);
      this.error.set('');
      keepFocus(this.injector, () => this.folderTitle().nativeElement);
      return files;
    },
    failed: (error) => this.error.set(`No se pudo leer la carpeta del servidor: ${errorMessage(error)}`),
  });
  /** The name of the one the server is asked to read. */
  protected readonly opening = signal<string | null>(null);

  protected choose(event: Event): void {
    const file = takeFile(event);
    if (file) this.chosen.emit(file);
  }

  protected async open({ name }: ServerFile): Promise<void> {
    if (this.opening() !== null) return;
    this.opening.set(name);
    try {
      await this.api.openImport({ file: name });
      this.opened.emit();
    } catch (error) {
      this.toast.error(error);
      this.files.reread();
    } finally {
      this.opening.set(null);
    }
  }
}
