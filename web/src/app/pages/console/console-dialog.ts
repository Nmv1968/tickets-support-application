import { A11yModule } from '@angular/cdk/a11y';
import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { BackdropClick } from '../../core/backdrop-click';
import { Icon } from '../../core/icon';
import type { IconName } from '../../core/icons';

let dialogs = 0;

/**
 * The frame of the dialogs of the console, as the one of every dialog of the app: its title, its "×", and
 * the ways to leave it (Escape, the area behind it), all of them `closed`. The focus starts on what is
 * marked with `cdkFocusInitial`, and goes back to where it was.
 *
 * What goes between its tags is a `.overlay-body` and a footer, or a form with the class `contents` around both.
 */
@Component({
  selector: 'app-console-dialog',
  imports: [A11yModule, BackdropClick, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(document:keydown.escape)': 'closed.emit()' },
  template: `
    <div class="modal-backdrop" (appBackdropClick)="closed.emit()">
      <div class="card overlay max-h-full w-full max-w-lg" role="dialog" aria-modal="true" [attr.aria-labelledby]="titleId" cdkTrapFocus [cdkTrapFocusAutoCapture]="true">
        <header class="flex items-center gap-2 border-b border-line px-4 py-3">
          <app-icon [name]="icon()" class="text-xl text-primary" />
          <h2 [id]="titleId" tabindex="-1" class="min-w-0 font-semibold outline-none">{{ title() }}</h2>
          <button type="button" class="btn btn-ghost btn-icon ml-auto px-2" (click)="closed.emit()" aria-label="Cerrar">
            <app-icon name="close" class="text-lg" />
          </button>
        </header>
        <ng-content />
      </div>
    </div>
  `,
})
export class ConsoleDialog {
  readonly title = input.required<string>();
  readonly icon = input.required<IconName>();
  readonly closed = output<void>();

  protected readonly titleId = `console-dialog-${++dialogs}`;
}
