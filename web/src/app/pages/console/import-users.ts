import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { AdminUser } from '../../core/admin-api';
import { Icon } from '../../core/icon';
import { SELECT } from '../../core/select';
import type { PreviewUser } from '../../core/space-transfer';
import { ACTIONS, canLink } from './import-answers';
import type { ImportAnswersDraft, UserRow } from './import-answers';

interface Group {
  id: UserRow['group'];
  title: string;
  about: string;
  rows: readonly UserRow[];
  /** There is more than one to link to the account with their username. */
  linkAll: boolean;
}

const usernameLabel = 'Nombre de usuario';

/** What is done with each user of the file: the ones that need an answer first, then who worked in it, and who only appears as the author of something. */
@Component({
  selector: 'app-import-users',
  imports: [FormsModule, ...SELECT, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block space-y-4' },
  template: `
    @for (group of groups(); track group.id) {
      <section class="space-y-1.5" [attr.aria-labelledby]="'users-' + group.id" [attr.data-group]="group.id">
        <div class="flex flex-wrap items-center gap-2">
          <h3 class="section-title mr-auto" [id]="'users-' + group.id">{{ group.title }} ({{ group.rows.length }})</h3>
          @if (group.linkAll) {
            <button type="button" class="btn btn-soft px-2 py-1 text-xs" (click)="draft().linkAll()">Vincular a todos</button>
          }
        </div>
        <p class="text-xs text-muted">{{ group.about }}</p>
        <ul class="divide-y divide-line rounded-control border border-line" [attr.aria-label]="group.title">
          <!-- Each field has its own name: this is only for the eye, and a phone has no columns to name. -->
          <li class="hidden gap-x-3 rounded-t-control bg-elevated px-3 py-1.5 text-xs text-muted sm:grid" [class]="columns" aria-hidden="true">
            <span>En el archivo</span>
            <span>Qué se hace</span>
            <span>Usuario aquí</span>
          </li>
          @for (row of group.rows; track row.user.sourceId) {
            @let user = row.user;
            @let id = 'user-' + user.sourceId;
            @let problem = draft().problems().get(user.sourceId);
            <!-- Aligned at the top: what is said under a field must not move the others. -->
            <li class="grid gap-x-3 gap-y-2 px-3 py-2.5" [class]="columns" [attr.data-source]="user.username">
              <div class="min-w-0 xs:max-sm:col-span-2">
                <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span class="font-medium wrap-anywhere">{{ user.name }}</span>
                  @if (user.assistant) {
                    <span class="badge bg-elevated text-muted"><app-icon name="connection" /> Asistente MCP</span>
                  }
                  @if (STATES[user.state]; as state) {
                    <span class="badge bg-elevated text-muted">{{ state }}</span>
                  }
                </div>
                <div class="text-xs wrap-anywhere text-muted">{{ user.username }}{{ user.role ? ' · ' + user.role : '' }}</div>
                @if (user.taken; as taken) {
                  <p class="mt-1 text-xs wrap-anywhere" [id]="id + '-taken'">
                    <app-icon name="alert-circle-outline" class="text-warning" /> Aquí, <strong class="font-medium">{{ taken.username }}</strong> es {{ taken.name }}{{ takenNote(taken) }}.
                  </p>
                }
              </div>
              <!-- The state of a select goes on the box the person types in, which has the focus. Each is always given: ng-select never takes one away. -->
              <div>
                <ng-select
                  bindValue="id"
                  bindLabel="label"
                  placeholder="Elige"
                  appendTo="body"
                  [ariaLabel]="'Qué se hace con ' + user.name"
                  [items]="actions"
                  [clearable]="false"
                  [searchable]="false"
                  [inputAttrs]="{ 'aria-invalid': problem?.field === 'action' ? 'true' : 'false', 'aria-describedby': (problem?.field === 'action' ? id + '-error ' : '') + (user.taken ? id + '-taken' : '') }"
                  [ngModel]="row.action()"
                  (ngModelChange)="row.action.set($event)"
                  [attr.data-field]="id + '-action'"
                />
                @if (problem?.field === 'action') {
                  <p class="field-error" [id]="id + '-error'"><app-icon name="alert-circle-outline" class="text-danger" /> {{ problem?.message }}</p>
                }
              </div>
              @if (row.action() === 'link') {
                <div>
                  <ng-select
                    bindValue="id"
                    bindLabel="label"
                    placeholder="Elige la cuenta"
                    appendTo="body"
                    [ariaLabel]="'Cuenta a la que se vincula ' + user.name"
                    [items]="options()"
                    [loading]="!accounts()"
                    [clearable]="false"
                    [inputAttrs]="{ 'aria-invalid': problem?.field === 'account' ? 'true' : 'false', 'aria-describedby': problem?.field === 'account' ? id + '-error' : '' }"
                    [ngModel]="row.userId()"
                    (ngModelChange)="row.userId.set($event)"
                    [attr.data-field]="id + '-account'"
                  />
                  @if (problem?.field === 'account') {
                    <p class="field-error" [id]="id + '-error'"><app-icon name="alert-circle-outline" class="text-danger" /> {{ problem?.message }}</p>
                  }
                </div>
              } @else if (row.action() !== null) {
                <div>
                  <input
                    class="input aria-[invalid=true]:border-danger"
                    maxlength="40"
                    autocomplete="off"
                    autocapitalize="none"
                    spellcheck="false"
                    [placeholder]="usernameLabel"
                    [attr.aria-label]="usernameLabel + ' de ' + user.name"
                    [attr.aria-invalid]="problem?.field === 'username' ? 'true' : null"
                    [attr.aria-describedby]="problem?.field === 'username' ? id + '-error' : null"
                    [ngModel]="row.username()"
                    (ngModelChange)="row.username.set($event)"
                    [attr.data-field]="id + '-username'"
                  />
                  @if (problem?.field === 'username') {
                    <p class="field-error" [id]="id + '-error'"><app-icon name="alert-circle-outline" class="text-danger" /> {{ problem?.message }}</p>
                  }
                </div>
              }
            </li>
          }
        </ul>
      </section>
    }
  `,
})
export class ImportUsers {
  readonly draft = input.required<ImportAnswersDraft>();
  /** Every account of the installation, undefined until they are read. */
  readonly accounts = input.required<readonly AdminUser[] | undefined>();

  protected readonly actions = ACTIONS;
  protected readonly columns = 'xs:max-sm:grid-cols-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,11.5rem)_minmax(0,14rem)]';
  protected readonly usernameLabel = usernameLabel;
  /** What is said of who could not use the space. */
  protected readonly STATES: Readonly<Record<PreviewUser['state'], string>> = { active: '', inactive: 'Inactivo', removed: 'Ya no estaba en el espacio', author: '' };

  protected readonly options = computed(() => this.accounts()?.flatMap(({ id, name, username, assistant }) => (assistant ? [] : [{ id, label: `${name} (${username})` }])) ?? []);

  protected readonly groups = computed((): Group[] => {
    const of = (group: UserRow['group']): UserRow[] => this.draft().rows.filter((row) => row.group === group);
    const decide = of('decide');
    const groups: Group[] = [
      {
        id: 'decide',
        title: 'Por decidir',
        about:
          'Su nombre de usuario ya existe en esta instalación. Si es la misma persona, vincúlala: entra al espacio nuevo con la cuenta y la contraseña que ya tiene aquí. Si es otra, créala con otro nombre de usuario.',
        rows: decide,
        linkAll: decide.filter(({ user }) => canLink(user)).length > 1,
      },
      { id: 'members', title: 'Del equipo', about: 'Cada uno llega con su rol. Quien ya no podía entrar queda sin acceso, y sus casos conservan su nombre.', rows: of('members'), linkAll: false },
      { id: 'authors', title: 'Solo aparecen como autores', about: 'No eran del equipo, pero registraron casos u observaciones. Sin acceso, lo que escribieron conserva su nombre.', rows: of('authors'), linkAll: false },
    ];
    return groups.filter(({ rows }) => rows.length > 0);
  });

  protected takenNote({ active, superadmin, assistant }: NonNullable<PreviewUser['taken']>): string {
    return assistant ? ', el asistente de otro espacio' : !active ? ', una cuenta inactiva' : superadmin ? ', superadmin' : '';
  }
}
