import { effect } from '@angular/core';
import type { LiveResource } from '../../core/loading';

/**
 * Has `list` read again every `ms` while `active` says so: for what the server does in the background (a
 * space being deleted, an import), which says nothing by itself when it is over. Also after a read that
 * failed: the server may be starting again.
 */
export function rereadWhile(list: LiveResource<unknown>, active: () => boolean, ms: number): void {
  effect((onCleanup) => {
    if (list.loading() || !active()) return;
    const timer = setTimeout(() => list.reread(), ms);
    onCleanup(() => clearTimeout(timer));
  });
}
