import { ChangeDetectionStrategy, Component, input } from '@angular/core';

/**
 * The first stop of the Tab key: past the menu, to the screen itself. Hidden until it has the focus.
 * `<app-skip-link [to]="main" />`, where `main` is the element of the screen, with `tabindex="-1"`.
 */
@Component({
  selector: 'app-skip-link',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <a
      [href]="'#' + to().id"
      class="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-100 focus:rounded-control focus:bg-primary-fill focus:px-3 focus:py-2 focus:font-medium focus:text-white"
      (click)="skip($event)"
      >Saltar al contenido</a
    >
  `,
})
export class SkipLink {
  readonly to = input.required<HTMLElement>();

  /** The focus goes to the screen, and the next Tab to its first control. Without following the link, which would put its `#…` in the address of the screen. */
  protected skip(event: MouseEvent): void {
    event.preventDefault();
    this.to().focus();
  }
}
