import { ChangeDetectionStrategy, Component, ElementRef, Injector, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { Say } from '../core/announcer';
import { AppLogo } from '../core/app-logo';
import { Auth } from '../core/auth';
import type { LoginState } from '../core/auth';
import { focusAfterRender, focusProblem } from '../core/focus';
import { Icon } from '../core/icon';
import { PasswordReveal } from '../core/password-reveal';
import { SoftDisabled } from '../core/soft-disabled';
import { PASSWORD_MIN, errorMessage } from '../core/ui';

type Field = 'current' | 'next' | 'again';

/**
 * "Cambia tu contraseña": all there is for who logged in with the password a superadmin gave them, until
 * they have one of their own (see the guards). It goes on to the screen they were going to.
 */
@Component({
  selector: 'app-change-password',
  imports: [FormsModule, AppLogo, Icon, PasswordReveal, Say, SoftDisabled],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <main class="grid min-h-dvh place-items-center p-4">
      <form class="card w-full max-w-sm space-y-4 p-6" (ngSubmit)="submit()">
        <div class="flex items-center gap-3">
          <app-logo size="lg" />
          <div class="min-w-0">
            <h1 class="text-lg leading-tight font-semibold">Cambia tu contraseña</h1>
            <p class="text-xs text-muted">Entraste como {{ auth.user()?.name }}</p>
          </div>
        </div>
        <p class="text-muted" id="change-why">La contraseña con la que entraste te la dio otra persona. Elige una que solo sepas tú para continuar.</p>

        @for (field of fields; track field.id) {
          @let problem = problems()[field.id];
          <div>
            <label class="label" [for]="'change-' + field.id">{{ field.label }}</label>
            <app-password-reveal>
              <input
                class="input aria-[invalid=true]:border-danger"
                type="password"
                required
                maxlength="200"
                [id]="'change-' + field.id"
                [name]="field.id"
                [attr.autocomplete]="field.autocomplete"
                [(ngModel)]="field.value"
                [attr.aria-invalid]="problem ? 'true' : null"
                [attr.aria-describedby]="problem ? 'change-' + field.id + '-error' : $first ? 'change-why' : null"
              />
            </app-password-reveal>
            @if (problem) {
              <p class="field-error" [id]="'change-' + field.id + '-error'"><app-icon name="alert-circle-outline" class="text-danger" /> {{ problem }}</p>
            }
          </div>
        }

        @if (error()) {
          <p class="alert-error" [appSay]="error()" sayAs="assertive">{{ error() }}</p>
        }

        <div class="space-y-2">
          <!-- As the one of the login: never disabled for a field, and it keeps the focus while it waits. -->
          <button type="submit" class="btn btn-primary w-full" [appSoftDisabled]="busy()">{{ busy() ? 'Guardando…' : 'Cambiar contraseña' }}</button>
          <button type="button" class="btn btn-ghost w-full" (click)="auth.logout()"><app-icon name="logout" /> Salir</button>
        </div>
      </form>
    </main>
  `,
})
export class ChangePasswordPage {
  protected readonly auth = inject(Auth);
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  /** Where the person was going. Read while the page opens, also again after a reload of it. */
  private readonly from = this.router.currentNavigation()?.extras.state as Partial<LoginState> | undefined;

  private readonly current = signal('');
  private readonly next = signal('');
  private readonly again = signal('');
  protected readonly fields = [
    { id: 'current', label: 'Contraseña que te dieron', autocomplete: 'current-password', value: this.current },
    { id: 'next', label: `Contraseña nueva (mínimo ${PASSWORD_MIN} caracteres)`, autocomplete: 'new-password', value: this.next },
    { id: 'again', label: 'Repite la contraseña nueva', autocomplete: 'new-password', value: this.again },
  ] as const;

  protected readonly busy = signal(false);
  protected readonly error = signal('');
  /** The button was pressed with a field wrong: from then on each one says so, until it is right. */
  private readonly tried = signal(false);
  protected readonly problems = computed((): Partial<Record<Field, string>> => {
    if (!this.tried()) return {};
    return {
      current: this.current() ? undefined : 'Escribe la contraseña con la que entraste.',
      next: this.next().length >= PASSWORD_MIN ? undefined : `La contraseña necesita al menos ${PASSWORD_MIN} caracteres.`,
      again: this.again() === this.next() ? undefined : 'No es igual a la contraseña nueva.',
    };
  });

  constructor() {
    // The form of the login had it, and is gone.
    focusAfterRender(this.injector, () => this.host.querySelector('input'));
    // Changed here, or in another tab of this browser: there is nothing left to do on this screen.
    effect(() => {
      const user = this.auth.user();
      if (user && !user.mustChangePassword) untracked(() => void this.router.navigateByUrl(this.from?.returnUrl ?? '/'));
    });
  }

  protected async submit(): Promise<void> {
    // Also Enter in a field while the answer is on its way.
    if (this.busy()) return;
    this.error.set('');
    this.tried.set(true);
    const wrong = this.fields.find(({ id }) => this.problems()[id]);
    if (wrong) return focusProblem(this.injector, () => this.host.querySelector(`#change-${wrong.id}`), this.problems()[wrong.id]!);
    this.busy.set(true);
    try {
      await this.auth.changePassword(this.current(), this.next());
    } catch (error) {
      this.error.set(errorMessage(error));
    } finally {
      this.busy.set(false);
    }
  }
}
