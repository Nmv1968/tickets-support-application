import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, inject, signal, viewChild } from '@angular/core';
import { AdminApi } from '../../core/admin-api';
import type { AdminAssistant, AssistantCredentials } from '../../core/admin-api';
import { Confirm } from '../../core/confirm';
import { focusAfterRender } from '../../core/focus';
import { Icon } from '../../core/icon';
import { liveResource } from '../../core/loading';
import { SoftDisabled } from '../../core/soft-disabled';
import { errorMessage } from '../../core/ui';
import { AssistantCredentialsDialog } from './assistant-credentials-dialog';
import { ListState } from './list-state';
import { NewAssistantDialog } from './new-assistant-dialog';
import { consoleWrites, keepFocus } from './writes';

/** The assistant of each space: the user its MCP server logs in with. Their passwords are made by the API, and shown once. */
@Component({
  selector: 'app-console-assistants',
  imports: [AssistantCredentialsDialog, Icon, ListState, NewAssistantDialog, SoftDisabled],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="mx-auto flex max-w-4xl flex-col gap-4 p-3 md:p-5">
      <div>
        <h1 #title tabindex="-1" class="text-lg font-semibold outline-none">Asistentes MCP</h1>
        <p class="text-muted">
          Con su asistente, un servidor MCP registra y consulta los casos de un espacio desde herramientas como Claude. Cada espacio tiene uno como máximo, con el rol Agente.
        </p>
      </div>

      <app-list-state [ready]="!!list.value()" [loading]="list.loading()" [asked]="list.asked()" [error]="error()" (retry)="list.refresh()" />

      @if (list.value(); as entries) {
        <ul class="card divide-y divide-line" aria-label="Asistentes por espacio">
          @for (entry of entries; track entry.space.id) {
            @let space = entry.space;
            <li class="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5" [attr.data-space]="space.slug">
              <div class="min-w-48 flex-1 px-1.5">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="font-medium">{{ space.name }}</span>
                  @if (space.status === 'SUSPENDED') {
                    <span class="badge bg-warning/10 text-warning">Suspendido</span>
                  }
                </div>
                @if (entry.assistant; as assistant) {
                  <p class="text-xs text-muted">Usuario <strong class="font-medium text-ink">{{ assistant.username }}</strong></p>
                } @else {
                  <p class="text-xs text-muted">{{ entry.fromEnv ? 'Todavía no está preparado, o se desactivó' : 'Sin asistente' }}</p>
                }
                @if (entry.fromEnv) {
                  <p class="mt-1 text-xs text-muted">
                    Es el del archivo .env de la instalación (MCP_USERNAME y MCP_PASSWORD), que se prepara cada vez que inicia. Para cambiar su contraseña, cambia MCP_PASSWORD ahí y reinicia.
                  </p>
                }
              </div>
              @if (!entry.fromEnv) {
                <div class="flex flex-wrap items-center gap-1">
                  @if (entry.assistant) {
                    <button type="button" class="btn btn-soft px-2 py-1 text-xs" [appSoftDisabled]="writes.busy()" [attr.aria-label]="'Nueva contraseña del asistente de ' + space.name" (click)="renew(entry)">
                      <app-icon name="key-outline" /> Nueva contraseña
                    </button>
                    <button type="button" class="btn btn-ghost btn-icon px-2 py-1 text-danger" title="Quitar" [appSoftDisabled]="writes.busy()" [attr.aria-label]="'Quitar el asistente de ' + space.name" (click)="remove(entry)">
                      <app-icon name="trash-can-outline" class="text-base leading-none" />
                    </button>
                  } @else {
                    <button type="button" class="btn btn-soft px-2 py-1 text-xs" [attr.aria-label]="'Crear asistente de ' + space.name" (click)="creating.set(entry)"><app-icon name="plus" /> Crear asistente</button>
                  }
                </div>
              }
            </li>
          } @empty {
            <li class="p-6 text-center text-muted">Todavía no hay espacios: crea el primero en Espacios.</li>
          }
        </ul>
      }
    </div>

    @if (creating(); as entry) {
      <app-new-assistant-dialog [entry]="entry" (closed)="creating.set(null)" (created)="onCreated($event)" />
    }
    @if (made(); as credentials) {
      <app-assistant-credentials-dialog [credentials]="credentials" (closed)="onSaved()" />
    }
  `,
})
export class ConsoleAssistantsPage {
  private readonly api = inject(AdminApi);
  private readonly confirm = inject(Confirm);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly title = viewChild.required<ElementRef<HTMLElement>>('title');

  protected readonly error = signal('');
  protected readonly list = liveResource({
    load: async (_, abort) => {
      const entries = await this.api.assistants(abort);
      this.error.set('');
      // What leaves is a button of the page: never while a dialog has the focus.
      keepFocus(this.injector, () => this.title().nativeElement);
      return entries;
    },
    failed: (error) => this.error.set(`No se pudieron cargar los asistentes: ${errorMessage(error)}`),
  });
  protected readonly writes = consoleWrites(() => this.list.reread());

  /** The space whose assistant is being made. */
  protected readonly creating = signal<AdminAssistant | null>(null);
  /** What the API has just made, password included: nowhere else, and gone with its dialog. */
  protected readonly made = signal<AssistantCredentials | null>(null);

  protected onCreated(credentials: AssistantCredentials): void {
    this.creating.set(null);
    this.made.set(credentials);
    this.list.reread();
  }

  protected onSaved(): void {
    this.made.set(null);
    // "Crear asistente", which had the focus before the dialogs, is gone: the space has its assistant now.
    focusAfterRender(this.injector, () => this.title().nativeElement);
  }

  protected async renew({ space }: AdminAssistant): Promise<void> {
    const message = 'La de ahora deja de servir al momento: el servidor MCP que la usa no podrá entrar hasta que le pongas la nueva.';
    if (!(await this.confirm.ask({ title: `¿Cambiar la contraseña del asistente de ${space.name}?`, message, confirmLabel: 'Cambiar contraseña' }, this.destroyRef))) return;
    await this.writes.run(async () => this.made.set((await this.api.renewAssistantPassword(space.id)).credentials), 'Contraseña cambiada');
  }

  protected async remove({ space, assistant }: AdminAssistant): Promise<void> {
    const message = `El servidor MCP de ${space.name} deja de entrar al momento, y su usuario, ${assistant?.username}, se desactiva. Los casos que registró se conservan. Puedes crear otro después.`;
    if (!(await this.confirm.ask({ title: `¿Quitar el asistente de ${space.name}?`, message, confirmLabel: 'Quitar asistente', danger: true }, this.destroyRef))) return;
    await this.writes.run(() => this.api.removeAssistant(space.id), 'Asistente quitado');
  }
}
