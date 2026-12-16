import { TestBed } from '@angular/core/testing';
import { httpTestBed } from '../testing/http';
import { sessionWith } from '../testing/space';
import { SPACE_ROLES, sessionUser } from '../testing/users';
import { Auth, ROLE_PERMISSIONS } from './auth';
import { NEED_TO_SEE_CASES, withNeeded, withinReach } from './roles';
import { PERMISSION_GROUPS } from './ui';

describe('The permissions of a role', () => {
  it('are in the form each in one group, all of them', () => {
    const listed = PERMISSION_GROUPS.flatMap((group) => group.permissions);
    expect([...listed].sort()).toEqual([...ROLE_PERMISSIONS.ADMIN].sort());
  });

  // The API refuses a set without what one of them needs.
  it('to do something with the cases come with the one to see them', () => {
    for (const permission of NEED_TO_SEE_CASES) expect(withNeeded([permission])).withContext(permission).toEqual(['casos.ver', permission]);
    for (const permission of ['casos.ver', 'exportar', 'dashboard.ver', 'catalogos.editar'] as const) expect(withNeeded([permission])).withContext(permission).toEqual([permission]);
    expect(withNeeded([])).toEqual([]);
    // Each once, in the order of the form.
    expect(withNeeded(['importar', 'casos.editar', 'casos.ver'])).toEqual(['casos.ver', 'casos.editar', 'importar']);
  });
});

describe('withinReach', () => {
  const [admin, agent] = SPACE_ROLES;
  const all = { systemKey: null, permissions: ROLE_PERMISSIONS.ADMIN };
  const reader = { systemKey: null, permissions: ['casos.ver' as const] };

  function reaches(user: ReturnType<typeof sessionUser>): boolean[] {
    httpTestBed();
    const auth = TestBed.inject(Auth);
    auth.user.set(user);
    const reached = [admin, agent, all, reader].map((role) => withinReach(auth, { ...role, permissions: [...role.permissions] }));
    TestBed.resetTestingModule();
    return reached;
  }

  it('is every role for an administrator and for a superadmin', () => {
    expect(reaches(sessionUser({ role: 'ADMIN' }))).toEqual([true, true, true, true]);
    expect(reaches(sessionWith([], { superadmin: true }))).toEqual([true, true, true, true]);
  });

  it('is, for anybody else, the roles that let do no more than theirs: never Administrador', () => {
    expect(reaches(sessionWith(ROLE_PERMISSIONS.ADMIN))).toEqual([false, true, true, true]);
    expect(reaches(sessionWith(['casos.ver', 'usuarios.gestionar']))).toEqual([false, false, false, true]);
    expect(reaches(sessionWith(['usuarios.gestionar']))).toEqual([false, false, false, false]);
  });
});
