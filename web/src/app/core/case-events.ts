import { inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { filter } from 'rxjs';
import type { Observable } from 'rxjs';
import type { Permission } from './api';
import { SpaceSession } from './space';
import { TicketEvents } from './ticket-events';
import type { TicketEvent } from './ticket-events';

/**
 * What happens to the cases (see TicketEvents), for a screen to follow while it is on and the person may see what it
 * shows (`needs`). When their role loses that, the shell is taking them to another screen: this one asks for nothing
 * more, which the API would refuse.
 */
export function caseEvents(needs: Permission = 'casos.ver'): Observable<TicketEvent> {
  const space = inject(SpaceSession);
  return inject(TicketEvents).events.pipe(
    filter(() => space.can(needs)),
    takeUntilDestroyed(),
  );
}
