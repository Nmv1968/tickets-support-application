import { ChangeDetectionStrategy, Component, ElementRef, Injector, computed, inject, input, output, signal, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Say } from '../../core/announcer';
import { AdminApi } from '../../core/admin-api';
import type { AdminSpace } from '../../core/admin-api';
import { focusProblem } from '../../core/focus';
import { Icon } from '../../core/icon';
import { SoftDisabled } from '../../core/soft-disabled';
import { errorMessage } from '../../core/ui';
import { ConsoleDialog } from './console-dialog';
import { countOf } from './writes';

/** A name as the API compares it: without spaces around it, and with one between its words. */
const tidy = (name: string): string => name.trim().replace(/\s+/g, ' ');

/** Asks before a space is deleted for good: says which one, also by its slug, and what goes with it, and has its name typed. The API checks the name too. */
@Component({
  selector: 'app-delete-space-dialog',
  imports: [FormsModule, ConsoleDialog, Icon, Say, SoftDisabled],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-console-dialog [title]="'¿Eliminar el espacio «' + space().name + '»?'" icon="trash-can-outline" (closed)="closed.emit()">
      <form class="contents" (ngSubmit)="submit()">
        <div class="overlay-body space-y-3 p-4">
          <div id="delete-space-losses" class="space-y-2">
            <p class="text-muted">Identificador: <strong class="font-medium text-ink">{{ space().slug }}</strong></p>
            <p>Se borra para siempre, sin manera de recuperarlo:</p>
            <ul class="list-disc space-y-1 pl-5">
              @for (loss of losses(); track loss) {
                <li>{{ loss }}</li>
              }
            </ul>
            <p class="text-muted">{{ keeps() }}</p>
          </div>
          <div>
            <label class="label" for="delete-space-name">Escribe el nombre del espacio para confirmar</label>
            <input
              #nameBox
              cdkFocusInitial
              id="delete-space-name"
              class="input aria-[invalid=true]:border-danger"
              name="name"
              autocomplete="off"
              required
              [placeholder]="space().name"
              [(ngModel)]="name"
              [attr.aria-invalid]="problem() ? 'true' : null"
              [attr.aria-describedby]="problem() ? 'delete-space-error' : 'delete-space-losses'"
            />
            @if (problem()) {
              <p class="field-error" id="delete-space-error"><app-icon name="alert-circle-outline" class="text-danger" /> {{ problem() }}</p>
            }
          </div>
          @if (error()) {
            <p class="alert-error" [appSay]="error()" sayAs="assertive">{{ error() }}</p>
          }
        </div>
        <footer class="flex flex-wrap items-center justify-end gap-2 border-t border-line px-4 py-3">
          <button type="button" class="btn btn-ghost" (click)="closed.emit()">Cancelar</button>
          <button type="submit" class="btn btn-danger" [appSoftDisabled]="busy()">{{ busy() ? 'Eliminando…' : 'Eliminar espacio' }}</button>
        </footer>
      </form>
    </app-console-dialog>
  `,
})
export class DeleteSpaceDialog {
  private readonly api = inject(AdminApi);
  private readonly injector = inject(Injector);
  private readonly nameBox = viewChild.required<ElementRef<HTMLInputElement>>('nameBox');

  readonly space = input.required<AdminSpace>();
  readonly closed = output<void>();
  /** It is being deleted: the space as the API has it now. */
  readonly deleted = output<AdminSpace>();

  protected readonly losses = computed(() => {
    const { cases, members } = this.space();
    return [
      ...(cases ? [`${countOf(cases, 'caso', 'casos')}, con sus observaciones, su historial y sus archivos adjuntos`] : []),
      'Sus empresas, responsables, tipos de soporte y módulos',
      'Su configuración: SLA, recordatorios, IA y logo',
      ...(members ? [members === 1 ? 'El acceso de su único miembro' : `El acceso de sus ${members} miembros`] : []),
    ];
  });
  protected readonly keeps = computed(() => `${this.space().members ? 'Los usuarios no se borran. ' : ''}Si solo quieres cerrarlo, suspéndelo: así no pierde nada.`);

  protected readonly name = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  private readonly tried = signal(false);
  protected readonly problem = computed(() => (this.tried() && tidy(this.name()) !== this.space().name ? `No es el nombre del espacio. Escribe «${this.space().name}».` : ''));

  protected async submit(): Promise<void> {
    if (this.busy()) return;
    this.error.set('');
    this.tried.set(true);
    if (this.problem()) return focusProblem(this.injector, this.nameBox().nativeElement, this.problem());
    this.busy.set(true);
    try {
      this.deleted.emit(await this.api.deleteSpace(this.space().id, tidy(this.name())));
    } catch (error) {
      this.error.set(errorMessage(error));
    } finally {
      this.busy.set(false);
    }
  }
}
