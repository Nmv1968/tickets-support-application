import { ChangeDetectionStrategy, Component, ElementRef, Injector, computed, inject, input, linkedSignal, output, signal, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Say } from '../../core/announcer';
import { AdminApi } from '../../core/admin-api';
import type { AdminAssistant, AssistantCredentials } from '../../core/admin-api';
import { focusProblem } from '../../core/focus';
import { Icon } from '../../core/icon';
import { SoftDisabled } from '../../core/soft-disabled';
import { errorMessage } from '../../core/ui';
import { ConsoleDialog } from './console-dialog';
import { USERNAME_PROBLEM, isUsername } from './new-user-dialog';

/** Makes the assistant of a space, with the username proposed for it or another one. Its password is made by the API. */
@Component({
  selector: 'app-new-assistant-dialog',
  imports: [FormsModule, ConsoleDialog, Icon, Say, SoftDisabled],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-console-dialog [title]="'Crear el asistente de ' + entry().space.name" icon="connection" (closed)="closed.emit()">
      <form class="contents" (ngSubmit)="submit()">
        <div class="overlay-body space-y-3 p-4">
          <p id="assistant-what">Entra solo a este espacio, con el rol Agente. Al crearlo verás su contraseña una única vez.</p>
          <div>
            <label class="label" for="assistant-username">Usuario</label>
            <input
              #box
              cdkFocusInitial
              id="assistant-username"
              class="input aria-[invalid=true]:border-danger"
              name="username"
              autocomplete="off"
              autocapitalize="none"
              spellcheck="false"
              maxlength="40"
              required
              [(ngModel)]="username"
              [attr.aria-invalid]="problem() ? 'true' : null"
              [attr.aria-describedby]="problem() ? 'assistant-error' : 'assistant-what'"
            />
            @if (problem()) {
              <p class="field-error" id="assistant-error"><app-icon name="alert-circle-outline" class="text-danger" /> {{ problem() }}</p>
            }
          </div>
          @if (error()) {
            <p class="alert-error" [appSay]="error()" sayAs="assertive">{{ error() }}</p>
          }
        </div>
        <footer class="flex flex-wrap items-center justify-end gap-2 border-t border-line px-4 py-3">
          <button type="button" class="btn btn-ghost" (click)="closed.emit()">Cancelar</button>
          <button type="submit" class="btn btn-primary" [appSoftDisabled]="busy()">{{ busy() ? 'Creando…' : 'Crear asistente' }}</button>
        </footer>
      </form>
    </app-console-dialog>
  `,
})
export class NewAssistantDialog {
  private readonly api = inject(AdminApi);
  private readonly injector = inject(Injector);
  private readonly box = viewChild.required<ElementRef<HTMLInputElement>>('box');

  readonly entry = input.required<AdminAssistant>();
  readonly closed = output<void>();
  readonly created = output<AssistantCredentials>();

  protected readonly username = linkedSignal(() => this.entry().suggestedUsername);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  private readonly tried = signal(false);
  protected readonly problem = computed(() => (this.tried() && !isUsername(this.username().trim()) ? USERNAME_PROBLEM : ''));

  protected async submit(): Promise<void> {
    if (this.busy()) return;
    this.error.set('');
    this.tried.set(true);
    if (this.problem()) return focusProblem(this.injector, this.box().nativeElement, this.problem());
    this.busy.set(true);
    try {
      this.created.emit((await this.api.createAssistant(this.entry().space.id, this.username().trim())).credentials);
    } catch (error) {
      this.error.set(errorMessage(error));
    } finally {
      this.busy.set(false);
    }
  }
}
