import { inject, provideEnvironmentInitializer } from '@angular/core';
import type { EnvironmentProviders } from '@angular/core';
import type { Permission, SessionUser } from '../core/api';
import { Auth } from '../core/auth';
import { sessionUser } from './users';

/** The role of a team in the specs: none of the two every space has. */
export const TEAM_ROLE = { id: 43, name: 'Supervisor', systemKey: null };

/** For specs: Ana with a role of her team, which lets her do `permissions` and nothing else. */
export function sessionWith(permissions: readonly Permission[], overrides: Partial<SessionUser> = {}): SessionUser {
  return sessionUser({ role: null, spaceRole: TEAM_ROLE, permissions: [...permissions], ...overrides });
}

/**
 * For specs of a screen of a space: somebody is in one, who may do everything there (an administrator),
 * so that a spec that is not about permissions has every button. `user` puts somebody else in their place:
 * `provideActiveSpace(sessionWith(['casos.ver']))`.
 */
export function provideActiveSpace(user: SessionUser = sessionUser({ role: 'ADMIN' })): EnvironmentProviders {
  return provideEnvironmentInitializer(() => inject(Auth).user.set(user));
}
