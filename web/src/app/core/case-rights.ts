import { computed, inject } from '@angular/core';
import type { TicketStatus } from './api';
import { SpaceSession } from './space';
import { STATUSES } from './ui';

/**
 * What the person may do with the cases of the space, for the screens that show them (`rights =
 * caseRights()` in a field). As the API asks for it, field by field (api/src/tickets/ticket-permissions.ts):
 *
 * - `edit`: to register cases, and to change everything in one but its status to or from Resuelto.
 * - `close`: that change of status, with the reply for the client that goes with it.
 * - `archive`: to put a case away, bring it back or delete it.
 *
 * Without any of them a case is only read.
 */
export function caseRights() {
  const space = inject(SpaceSession);
  const edit = computed(() => space.can('casos.editar'));
  const close = computed(() => space.can('casos.cerrar'));
  return {
    edit,
    close,
    archive: computed(() => space.can('casos.archivar')),
    /** The statuses a case may have after a change made by the person: the one it has stored, `from`, and the ones they may give it. Null for a new case. */
    statusesFrom: (from: TicketStatus | null): TicketStatus[] =>
      STATUSES.filter((status) => status === from || (status === 'RESOLVED' || from === 'RESOLVED' ? close() : edit())),
  };
}
