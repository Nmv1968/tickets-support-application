import { effect, inject, signal } from '@angular/core';
import { AdminApi } from '../../core/admin-api';
import type { UserRole } from '../../core/api';
import { Toast } from '../../core/toast';

/** The roles a dialog of the console gives people in the spaces it is about. */
export interface SpaceRoles {
  /** Every role of a space, the ones it made too. Undefined until they are read. */
  of(spaceId: number | null): readonly UserRole[] | undefined;
  /** The one a dialog proposes: Agente. Undefined until they are read. */
  agent(spaceId: number | null): number | undefined;
  /** The id of Agente in a space, for a form sent before its roles arrived. Fails with what the server said. */
  readAgent(spaceId: number): Promise<number>;
}

const agentIn = (roles: readonly UserRole[] | undefined): number | undefined => roles?.find(({ systemKey }) => systemKey === 'AGENT')?.id;

/** For a field of the dialog. `spaces`: the ids of the spaces it needs the roles of. Each is read once, while the dialog is open. */
export function spaceRoles(spaces: () => readonly number[]): SpaceRoles {
  const api = inject(AdminApi);
  const toast = inject(Toast);
  const asked = new Map<number, Promise<readonly UserRole[]>>();
  const read = signal<ReadonlyMap<number, readonly UserRole[]>>(new Map());

  const load = (spaceId: number): Promise<readonly UserRole[]> => {
    const before = asked.get(spaceId);
    if (before) return before;
    const answer = api.roles(spaceId).then(
      (roles) => {
        read.update((all) => new Map(all).set(spaceId, roles));
        return roles;
      },
      (error: unknown) => {
        // Asked again by the next one who needs them.
        asked.delete(spaceId);
        throw error;
      },
    );
    asked.set(spaceId, answer);
    return answer;
  };

  effect(() => {
    for (const spaceId of spaces()) load(spaceId).catch((error: unknown) => toast.error(error));
  });

  const of = (spaceId: number | null): readonly UserRole[] | undefined => (spaceId === null ? undefined : read().get(spaceId));
  return {
    of,
    agent: (spaceId) => agentIn(of(spaceId)),
    async readAgent(spaceId) {
      const id = agentIn(await load(spaceId));
      if (id === undefined) throw new Error('No se encontró el rol Agente en ese espacio. Recarga la página.');
      return id;
    },
  };
}
