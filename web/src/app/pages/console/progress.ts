import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

/** "12 de 40", or only what is done while nobody knows of how many. */
export const progressText = (done: number, total: number | null): string => (total === null ? String(done) : `${done} de ${total}`);

/**
 * How far something long has got: what it is doing, how much of it, and a bar. Without a `total`, the bar
 * only says that it goes on. It is no live region: who hears it is told of each step, not of each number.
 */
@Component({
  selector: 'app-progress',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <div class="mb-1 flex flex-wrap items-baseline justify-between gap-x-3 text-xs" aria-hidden="true">
      <span class="font-medium">{{ label() }}</span>
      <span class="text-muted tabular-nums">{{ detail() }}</span>
    </div>
    <div
      class="h-2.5 overflow-hidden rounded-full border border-control-line bg-elevated"
      role="progressbar"
      aria-valuemin="0"
      aria-valuemax="100"
      [attr.aria-label]="label()"
      [attr.aria-valuenow]="percent()"
      [attr.aria-valuetext]="detail() || null"
    >
      @if (percent() === null) {
        <div class="h-full animate-pulse bg-primary-fill/40"></div>
      } @else {
        <div class="h-full bg-primary-fill transition-[width]" [style.width.%]="percent()"></div>
      }
    </div>
  `,
})
export class ProgressBar {
  readonly label = input.required<string>();
  readonly done = input.required<number>();
  readonly total = input.required<number | null>();
  /** How much, in words: "12 de 40". */
  readonly detail = input('');

  protected readonly percent = computed(() => {
    const total = this.total();
    if (total === null) return null;
    return total > 0 ? Math.min(100, Math.floor((this.done() / total) * 100)) : 100;
  });
}
