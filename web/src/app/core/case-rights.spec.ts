import { TestBed } from '@angular/core/testing';
import { httpTestBed } from '../testing/http';
import { provideActiveSpace, sessionWith } from '../testing/space';
import type { Permission, TicketStatus } from './api';
import { caseRights } from './case-rights';

// The rules of the API, field by field: api/src/tickets/ticket-permissions.ts.
describe('caseRights, the statuses a person may give a case', () => {
  const all: TicketStatus[] = ['UNRESOLVED', 'PENDING', 'RESOLVED'];
  const open: TicketStatus[] = ['UNRESOLVED', 'PENDING'];
  const rightsOf = (...permissions: Permission[]): ReturnType<typeof caseRights> => {
    httpTestBed(provideActiveSpace(sessionWith(['casos.ver', ...permissions])));
    return TestBed.runInInjectionContext(caseRights);
  };

  it('are the three for who edits and closes, whatever it has', () => {
    const rights = rightsOf('casos.editar', 'casos.cerrar');
    for (const from of [null, ...all]) expect(rights.statusesFrom(from)).withContext(String(from)).toEqual(all);
  });

  it('are the open ones for who only edits: a resolved case stays so', () => {
    const rights = rightsOf('casos.editar');
    for (const from of [null, ...open]) expect(rights.statusesFrom(from)).withContext(String(from)).toEqual(open);
    expect(rights.statusesFrom('RESOLVED')).toEqual(['RESOLVED']);
  });

  it('are to resolve it, or to open it again, for who only closes', () => {
    const rights = rightsOf('casos.cerrar');
    expect(rights.statusesFrom('PENDING')).toEqual(['PENDING', 'RESOLVED']);
    expect(rights.statusesFrom('UNRESOLVED')).toEqual(['UNRESOLVED', 'RESOLVED']);
    expect(rights.statusesFrom('RESOLVED')).toEqual(all);
  });

  it('are only the one it has for who only sees it', () => {
    const rights = rightsOf('casos.archivar');
    for (const from of all) expect(rights.statusesFrom(from)).withContext(from).toEqual([from]);
    expect([rights.edit(), rights.close(), rights.archive()]).toEqual([false, false, true]);
  });
});
