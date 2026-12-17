import { ChangeDetectionStrategy, Component, ElementRef, Injector, computed, inject, linkedSignal, output, signal } from '@angular/core';
import type { WritableSignal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Say } from '../../core/announcer';
import { AdminApi, isOpen } from '../../core/admin-api';
import { focusProblem } from '../../core/focus';
import { Icon } from '../../core/icon';
import { PasswordReveal } from '../../core/password-reveal';
import { liveResource } from '../../core/loading';
import { SELECT } from '../../core/select';
import { SoftDisabled } from '../../core/soft-disabled';
import { Toast } from '../../core/toast';
import { PASSWORD_MIN, errorMessage } from '../../core/ui';
import { ConsoleDialog } from './console-dialog';
import { spaceRoles } from './space-roles';

/** The shape of a username: the rule of the API (api/src/users/users.service.ts). */
const USERNAME = /^[a-z0-9._-]{3,40}$/i;
export const USERNAME_PROBLEM = 'De 3 a 40 caracteres: letras sin tildes, números, punto y guion.';
export const isUsername = (text: string): boolean => USERNAME.test(text);

type Field = 'name' | 'username' | 'password';

interface TextField {
  id: Field;
  label: string;
  type: 'text' | 'password';
  placeholder: string;
  autocomplete: string;
  max: number;
  value: WritableSignal<string>;
}

/** Makes a user: who they are, the password they log in with the first time, and the space they start in, if any. */
@Component({
  selector: 'app-new-user-dialog',
  imports: [FormsModule, ...SELECT, ConsoleDialog, Icon, PasswordReveal, Say, SoftDisabled],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-console-dialog title="Nuevo usuario" icon="account-outline" (closed)="closed.emit()">
      <form class="contents" (ngSubmit)="submit()">
        <div class="overlay-body space-y-3 p-4">
          <div class="grid gap-3 xs:grid-cols-2">
            @for (field of fields; track field.id) {
              @let problem = problems()[field.id];
              <div [class.xs:col-span-2]="field.id === 'password'">
                <label class="label" [for]="'new-' + field.id">{{ field.label }}</label>
                <app-password-reveal>
                  <input
                    class="input aria-[invalid=true]:border-danger"
                    required
                    [attr.cdkFocusInitial]="$first ? '' : null"
                    [id]="'new-' + field.id"
                    [name]="field.id"
                    [type]="field.type"
                    [placeholder]="field.placeholder"
                    [attr.autocomplete]="field.autocomplete"
                    [attr.maxlength]="field.max"
                    [(ngModel)]="field.value"
                    [attr.aria-invalid]="problem ? 'true' : null"
                    [attr.aria-describedby]="problem ? 'new-' + field.id + '-error' : field.id === 'password' ? 'new-password-hint' : null"
                  />
                </app-password-reveal>
                @if (problem) {
                  <p class="field-error" [id]="'new-' + field.id + '-error'"><app-icon name="alert-circle-outline" class="text-danger" /> {{ problem }}</p>
                }
                @if (field.id === 'password') {
                  <p class="mt-1 text-xs text-muted" id="new-password-hint">Dásela tú: tendrá que cambiarla la primera vez que ingrese.</p>
                }
              </div>
            }
          </div>

          <div class="grid gap-3 xs:grid-cols-2">
            <div>
              <label class="label" for="new-space">Espacio</label>
              <ng-select
                labelForId="new-space"
                name="space"
                bindValue="id"
                bindLabel="name"
                appendTo="body"
                placeholder="Ninguno por ahora"
                [items]="spaces.value() ?? []"
                [loading]="spaces.loading()"
                [(ngModel)]="spaceId"
              />
            </div>
            @if (spaceId() !== null) {
              <div>
                <label class="label" for="new-role">Rol en ese espacio</label>
                <ng-select
                  labelForId="new-role"
                  name="role"
                  bindValue="id"
                  bindLabel="name"
                  appendTo="body"
                  [items]="roles.of(spaceId()) ?? []"
                  [loading]="!roles.of(spaceId())"
                  [clearable]="false"
                  [searchable]="false"
                  [(ngModel)]="role"
                />
              </div>
            }
          </div>

          <div>
            <label class="flex cursor-pointer items-center gap-2">
              <input type="checkbox" class="sr-only" role="switch" name="superadmin" aria-describedby="new-superadmin-hint" [(ngModel)]="superadmin" />
              <span class="toggle" aria-hidden="true"></span>
              Superadmin
            </label>
            <p class="mt-1 text-xs text-muted" id="new-superadmin-hint">Entra a todos los espacios con todos los permisos, y usa esta consola.</p>
          </div>
          @if (spaceId() === null && !superadmin()) {
            <p class="text-xs text-muted"><app-icon name="alert-circle-outline" class="text-warning" /> Sin un espacio no podrá ingresar. Puedes agregarlo a uno después.</p>
          }
          @if (error()) {
            <p class="alert-error" [appSay]="error()" sayAs="assertive">{{ error() }}</p>
          }
        </div>
        <footer class="flex flex-wrap items-center justify-end gap-2 border-t border-line px-4 py-3">
          <button type="button" class="btn btn-ghost" (click)="closed.emit()">Cancelar</button>
          <button type="submit" class="btn btn-primary" [appSoftDisabled]="busy()">{{ busy() ? 'Creando…' : 'Crear usuario' }}</button>
        </footer>
      </form>
    </app-console-dialog>
  `,
})
export class NewUserDialog {
  private readonly api = inject(AdminApi);
  private readonly toast = inject(Toast);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  readonly closed = output<void>();
  readonly created = output<void>();

  private readonly name = signal('');
  private readonly username = signal('');
  private readonly password = signal('');
  protected readonly fields: readonly TextField[] = [
    { id: 'name', label: 'Nombre', type: 'text', placeholder: 'Ana Torres', autocomplete: 'off', max: 80, value: this.name },
    { id: 'username', label: 'Usuario', type: 'text', placeholder: 'ana.torres', autocomplete: 'off', max: 40, value: this.username },
    { id: 'password', label: `Contraseña temporal (mínimo ${PASSWORD_MIN} caracteres)`, type: 'password', placeholder: '', autocomplete: 'new-password', max: 200, value: this.password },
  ];
  protected readonly spaceId = signal<number | null>(null);
  protected readonly roles = spaceRoles(() => (this.spaceId() === null ? [] : [this.spaceId()!]));
  /** Agente until another one is chosen. */
  protected readonly role = linkedSignal(() => this.roles.agent(this.spaceId()));
  protected readonly superadmin = signal(false);

  protected readonly spaces = liveResource({
    load: async (_, abort) => (await this.api.spaces(abort)).filter(isOpen),
    failed: (error) => this.error.set(`No se pudieron cargar los espacios: ${errorMessage(error)}`),
  });

  protected readonly busy = signal(false);
  protected readonly error = signal('');
  /** "Crear usuario" was pressed with a field wrong: from then on each one says so, until it is right. */
  private readonly tried = signal(false);
  protected readonly problems = computed((): Partial<Record<Field, string>> => {
    if (!this.tried()) return {};
    return {
      name: this.name().trim() ? undefined : 'Escribe el nombre.',
      username: isUsername(this.username().trim()) ? undefined : USERNAME_PROBLEM,
      password: this.password().length >= PASSWORD_MIN ? undefined : `La contraseña necesita al menos ${PASSWORD_MIN} caracteres.`,
    };
  });

  protected async submit(): Promise<void> {
    if (this.busy()) return;
    this.error.set('');
    this.tried.set(true);
    const wrong = this.fields.find(({ id }) => this.problems()[id]);
    if (wrong) return focusProblem(this.injector, () => this.host.querySelector(`#new-${wrong.id}`), this.problems()[wrong.id]!);
    this.busy.set(true);
    try {
      const space = this.spaces.value()?.find(({ id }) => id === this.spaceId());
      await this.api.createUser({
        name: this.name().trim(),
        username: this.username().trim(),
        password: this.password(),
        superadmin: this.superadmin(),
        ...(space && { membership: { spaceId: space.id, roleId: this.role() ?? (await this.roles.readAgent(space.id)) } }),
      });
      this.toast.ok('Usuario creado');
      this.created.emit();
    } catch (error) {
      this.error.set(errorMessage(error));
    } finally {
      this.busy.set(false);
    }
  }
}
