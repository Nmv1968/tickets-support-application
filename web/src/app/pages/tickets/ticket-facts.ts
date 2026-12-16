import { ChangeDetectionStrategy, Component, booleanAttribute, input } from '@angular/core';
import type { TicketDetail } from '../../core/api';
import { Icon } from '../../core/icon';
import { StatusBadge } from '../../core/status-badge';
import { TypeChip } from '../../core/type-chip';
import { PRIORITY_CLASS, PRIORITY_ICON, PRIORITY_LABEL, PROMISE_CLASS, assigneesText, formatCaseDate, formatDateTime, formatDay, promiseText } from '../../core/ui';

/**
 * The fields of a case to read, for who may not edit it: in the place of the form of the case panel,
 * with its names and in its order. Text and not fields that cannot be used: nothing here asks to be pressed.
 */
@Component({
  selector: 'app-ticket-facts',
  imports: [Icon, StatusBadge, TypeChip],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @let t = ticket();
    <dl class="grid grid-cols-1 gap-3 xs:grid-cols-2">
      <div>
        <dt class="label">Fecha del caso</dt>
        <dd>{{ formatCaseDate(t) }}</dd>
      </div>
      <div>
        <dt class="label">Fecha de registro</dt>
        <dd>{{ formatDateTime(t.createdAt) }}{{ t.createdByName ? ' · ' + t.createdByName : '' }}</dd>
      </div>
      <div class="xs:col-span-2">
        <dt class="label">Empresa</dt>
        <dd class="font-medium">{{ t.company }}</dd>
      </div>
      <div class="xs:col-span-2">
        <dt class="label">Descripción</dt>
        <dd class="whitespace-pre-line">{{ t.description }}</dd>
      </div>
      @if (!statusApart()) {
        <div>
          <dt class="label">Estado</dt>
          <dd><span appStatusBadge [status]="t.status"></span></dd>
        </div>
      }
      <div>
        <dt class="label">Responsables</dt>
        <dd [class.text-muted]="!t.assignees.length">{{ assigneesText(t) || 'Sin asignar' }}</dd>
      </div>
      <div>
        <dt class="label">Prioridad</dt>
        @if (t.priority; as priority) {
          <dd><app-icon [name]="priorityIcon[priority]" [class]="priorityClass[priority]" /> {{ priorityLabel[priority] }}</dd>
        } @else {
          <dd class="text-muted">Sin prioridad</dd>
        }
      </div>
      <div>
        <dt class="label">Módulo</dt>
        <dd [class.text-muted]="!t.moduleName">{{ t.moduleName ?? 'Sin módulo' }}</dd>
      </div>
      <div>
        <dt class="label">Tipos de soporte</dt>
        @if (t.supportTypes.length) {
          <dd class="flex flex-wrap gap-1">
            @for (type of t.supportTypes; track type.id) {
              <app-type-chip [type]="type" />
            }
          </dd>
        } @else {
          <dd class="text-muted">Sin tipo de soporte</dd>
        }
      </div>
      <div>
        <dt class="label">Promesa de entrega</dt>
        @if (t.promisedDate) {
          <dd>
            {{ formatDay(t.promisedDate) }}
            @if (t.promiseState) {
              <span class="text-xs font-medium" [class]="promiseClass[t.promiseState]">{{ promiseText(t.promisedDate) }}</span>
            }
          </dd>
        } @else {
          <dd class="text-muted">Sin fecha prometida al cliente</dd>
        }
      </div>
    </dl>
  `,
})
export class TicketFacts {
  readonly ticket = input.required<TicketDetail>();
  /** The status is not here: the person may change it, in a field of its own. */
  readonly statusApart = input(false, { transform: booleanAttribute });

  protected readonly priorityIcon = PRIORITY_ICON;
  protected readonly priorityClass = PRIORITY_CLASS;
  protected readonly priorityLabel = PRIORITY_LABEL;
  protected readonly promiseClass = PROMISE_CLASS;
  protected readonly promiseText = promiseText;
  protected readonly assigneesText = assigneesText;
  protected readonly formatCaseDate = formatCaseDate;
  protected readonly formatDateTime = formatDateTime;
  protected readonly formatDay = formatDay;
}
