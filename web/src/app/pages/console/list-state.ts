import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { Say } from '../../core/announcer';
import { Icon } from '../../core/icon';
import { SoftDisabled } from '../../core/soft-disabled';
import { Status } from '../../core/status';

/**
 * Over a list of the console, what is to be said of its reading: that it is on its way, until the first
 * answer, and what failed, with a button to try again. Nothing on screen once there is a list and it is
 * as the server has it.
 */
@Component({
  selector: 'app-list-state',
  imports: [Icon, Say, SoftDisabled, Status],
  changeDetection: ChangeDetectionStrategy.OnPush,
  // What it shows is of the column it is in, which leaves no room for it when there is nothing.
  host: { class: 'contents' },
  template: `
    <app-status class="sr-only">{{ asked() ? 'Cargando…' : '' }}</app-status>
    @if (error()) {
      <!-- On a card: the text of an error does not have the contrast it needs on the grey of the page. -->
      <div class="card flex flex-wrap items-center gap-2 p-3">
        <p class="alert-error min-w-56 flex-1" [appSay]="error()" sayAs="assertive">{{ error() }}</p>
        <button type="button" class="btn btn-soft" [appSoftDisabled]="loading()" (click)="retry.emit()"><app-icon name="refresh" [spin]="loading()" /> Reintentar</button>
      </div>
    } @else if (!ready()) {
      <p class="card p-6 text-center text-muted" aria-hidden="true">Cargando…</p>
    }
  `,
})
export class ListState {
  /** There is an answer on screen. */
  readonly ready = input.required<boolean>();
  readonly loading = input.required<boolean>();
  /** A read the person asked for is on its way (see LiveResource). */
  readonly asked = input.required<boolean>();
  /** What failed, in words. Empty once a read is answered. */
  readonly error = input.required<string>();
  readonly retry = output<void>();
}
