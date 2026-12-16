import { TestBed } from '@angular/core/testing';
import { httpTestBed } from '../testing/http';
import { provideActiveSpace, sessionWith } from '../testing/space';
import { Auth } from './auth';
import { caseEvents } from './case-events';
import { TicketEvents } from './ticket-events';

describe('caseEvents', () => {
  it('says what happens to the cases while the person may see what the screen shows', () => {
    httpTestBed(provideActiveSpace(sessionWith(['casos.ver'])));
    const events = TestBed.inject(TicketEvents);
    const auth = TestBed.inject(Auth);
    const heard: string[] = [];
    TestBed.runInInjectionContext(() => {
      caseEvents().subscribe(({ kind }) => heard.push(`cases ${kind}`));
      caseEvents('dashboard.ver').subscribe(({ kind }) => heard.push(`numbers ${kind}`));
    });

    events.outdated(null);
    auth.user.set(sessionWith(['dashboard.ver']));
    events.outdated(null);
    auth.user.set(sessionWith([]));
    events.outdated(null);
    expect(heard).toEqual(['cases outdated', 'numbers outdated']);
  });
});
