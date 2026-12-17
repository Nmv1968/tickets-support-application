import { ChangeDetectionStrategy, Component, ElementRef, Injector, computed, inject, input, output, signal, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Say } from '../../core/announcer';
import { AdminApi } from '../../core/admin-api';
import type { AdminUser } from '../../core/admin-api';
import { focusProblem } from '../../core/focus';
import { Icon } from '../../core/icon';
import { PasswordReveal } from '../../core/password-reveal';
import { SoftDisabled } from '../../core/soft-disabled';
import { Toast } from '../../core/toast';
import { PASSWORD_MIN, errorMessage } from '../../core/ui';
import { ConsoleDialog } from './console-dialog';

/** Gives a user another password, which they have to change as they log in. */
@Component({
  selector: 'app-reset-password-dialog',
  imports: [FormsModule, ConsoleDialog, Icon, PasswordReveal, Say, SoftDisabled],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-console-dialog [title]="'Restablecer la contraseña de ' + user().name" icon="key-outline" (closed)="closed.emit()">
      <form class="contents" (ngSubmit)="submit()">
        <div class="overlay-body space-y-3 p-4">
          <p id="reset-what">
            Se cierran las sesiones que tenga abiertas. Dale tú la contraseña nueva: al ingresar con ella tendrá que cambiarla por una suya antes de hacer otra cosa.
          </p>
          <div>
            <label class="label" for="reset-password">Contraseña temporal (mínimo {{ min }} caracteres)</label>
            <app-password-reveal>
              <input
                #box
                cdkFocusInitial
                id="reset-password"
                class="input aria-[invalid=true]:border-danger"
                name="password"
                type="password"
                autocomplete="new-password"
                maxlength="200"
                required
                [(ngModel)]="password"
                [attr.aria-invalid]="problem() ? 'true' : null"
                [attr.aria-describedby]="problem() ? 'reset-error' : 'reset-what'"
              />
            </app-password-reveal>
            @if (problem()) {
              <p class="field-error" id="reset-error"><app-icon name="alert-circle-outline" class="text-danger" /> {{ problem() }}</p>
            }
          </div>
          @if (error()) {
            <p class="alert-error" [appSay]="error()" sayAs="assertive">{{ error() }}</p>
          }
        </div>
        <footer class="flex flex-wrap items-center justify-end gap-2 border-t border-line px-4 py-3">
          <button type="button" class="btn btn-ghost" (click)="closed.emit()">Cancelar</button>
          <button type="submit" class="btn btn-primary" [appSoftDisabled]="busy()">{{ busy() ? 'Guardando…' : 'Restablecer contraseña' }}</button>
        </footer>
      </form>
    </app-console-dialog>
  `,
})
export class ResetPasswordDialog {
  private readonly api = inject(AdminApi);
  private readonly toast = inject(Toast);
  private readonly injector = inject(Injector);
  private readonly box = viewChild.required<ElementRef<HTMLInputElement>>('box');

  readonly user = input.required<AdminUser>();
  readonly closed = output<void>();
  readonly done = output<void>();

  protected readonly min = PASSWORD_MIN;
  protected readonly password = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  private readonly tried = signal(false);
  protected readonly problem = computed(() => (this.tried() && this.password().length < PASSWORD_MIN ? `La contraseña necesita al menos ${PASSWORD_MIN} caracteres.` : ''));

  protected async submit(): Promise<void> {
    if (this.busy()) return;
    this.error.set('');
    this.tried.set(true);
    if (this.problem()) return focusProblem(this.injector, this.box().nativeElement, this.problem());
    this.busy.set(true);
    try {
      await this.api.setPassword(this.user().id, this.password());
      this.toast.ok(`Contraseña de ${this.user().name} restablecida`);
      this.done.emit();
    } catch (error) {
      this.error.set(errorMessage(error));
    } finally {
      this.busy.set(false);
    }
  }
}
