import { computed, inject, signal } from '@angular/core';
import type { Injector, Signal } from '@angular/core';
import { focusAfterRender, focusLost } from '../../core/focus';
import type { FocusTarget } from '../../core/focus';
import { Toast } from '../../core/toast';

/** How a screen of the console changes something. */
export interface Writes {
  /** A change is on its way: the buttons wait for it. */
  readonly busy: Signal<boolean>;
  /**
   * Makes the change, says `done` in a toast, or why not, and has the list read again: also after one the
   * API refused, which may come of a list that is out of date. Resolves to whether it was made.
   */
  run(action: () => Promise<unknown>, done: string): Promise<boolean>;
}

/** The changes of a screen of the console. `reread` reads its list again. */
export function consoleWrites(reread: () => void): Writes {
  const toast = inject(Toast);
  const pending = signal(0);
  return {
    busy: computed(() => pending() > 0),
    async run(action, done) {
      pending.update((count) => count + 1);
      try {
        await action();
        toast.ok(done);
        return true;
      } catch (error) {
        toast.error(error);
        return false;
      } finally {
        pending.update((count) => count - 1);
        reread();
      }
    },
  };
}

/** A name edited in its row, when the person leaves the field: `save` stores it. An empty or a refused one goes back to `current`, the one it has. */
export async function renameField(event: Event, current: string, save: (name: string) => Promise<boolean>): Promise<void> {
  const field = event.target as HTMLInputElement;
  const name = field.value.trim();
  if (!name || name === current || !(await save(name))) field.value = current;
}

/**
 * For an answer of a list, before it is drawn: a button that leaves the screen with it ("Hacer
 * predeterminado") may have the focus, which then goes to the first of `targets` that is there. Not when
 * nothing had it: a list that is read again by itself must not move the page.
 */
export function keepFocus(injector: Injector, ...targets: FocusTarget[]): void {
  if (!focusLost()) focusAfterRender(injector, ...targets);
}

/** How many of something, in words: "1 caso", "3 casos". */
export const countOf = (total: number, one: string, many: string): string => `${total} ${total === 1 ? one : many}`;
