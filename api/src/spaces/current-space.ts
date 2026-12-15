import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { DEFAULT_SPACE_SETTING, readDefaultSpaceId } from './default-space';
import { requireStore, storedId } from './space-context';
import { TenantPrisma } from './tenant-prisma';

/**
 * The space of the work in progress: the `spaceId` every read and write of a team's data goes with
 * (the compound keys `spaceId_key`, `spaceId_priority`..., the `spaceId` of raw SQL, the caches by
 * space). It is the one of the context (docs/multi-tenant.md 3.1): in a request, the one `JwtGuard`
 * gave it; outside one, the one of `withSpace`.
 *
 * Throws, never answers a space it is not sure of: without a context, with one that has no space
 * (a public route, `allSpaces`, `forUser`, `asConsole`, an installation without a default space), and
 * with one whose space is not an id (`storedId`). The request then fails with a 500 and the log says
 * why.
 */
export function currentSpaceId(): number {
  const spaceId = storedId(requireStore('currentSpaceId()'), 'spaceId', 'currentSpaceId()');
  if (spaceId === null) {
    throw new Error(
      'El contexto no tiene un espacio: la ruta es pública, o el trabajo corre con allSpaces, forUser o asConsole, ' +
        `o la instalación no tiene espacio por defecto (la fila ${DEFAULT_SPACE_SETTING} de InstanceSetting). Usa withSpace(id, …).`,
    );
  }
  return spaceId;
}

/** The default space as `DefaultSpaceLoader` read it: undefined until then, null when there is none. */
let defaultSpace: number | null | undefined;

/**
 * The default space (`InstanceSetting.defaultSpaceId`), read once as the API starts: the space of
 * the public routes and of the seed. Throws before the read (so not from an `onModuleInit`, which may
 * run before it), and when the installation has none.
 */
export function defaultSpaceId(): number {
  if (defaultSpace === undefined) {
    throw new Error('Todavía no se leyó el espacio por defecto: defaultSpaceId() se llamó antes de que DefaultSpaceLoader terminara.');
  }
  if (defaultSpace === null) {
    throw new Error(
      `La instalación no tiene espacio por defecto (la fila ${DEFAULT_SPACE_SETTING} de InstanceSetting falta o nombra un espacio que no existe). ` +
        'Corrígelo en la base de datos y reinicia el API.',
    );
  }
  return defaultSpace;
}

/**
 * The default space, or null when there is none or it was not read yet. For `spaceAccess`, which
 * gives each session its space: a member works in the one of the membership, with or without a
 * default one, and a superadmin who is a member of none still logs in, and only what needs a space
 * fails (`currentSpaceId`).
 */
export function defaultSpaceIdOrNull(): number | null {
  return defaultSpace ?? null;
}

/**
 * Sets the default space: `DefaultSpaceLoader` with what it read, and the tests of what reads it
 * (`setDefaultSpaceId(1)` before, `setDefaultSpaceId(undefined)` after). Nothing else calls it.
 */
export function setDefaultSpaceId(id: number | null | undefined): void {
  defaultSpace = id;
}

/**
 * Reads the default space as the API starts. Without one it logs an error and the API starts anyway,
 * as the seed does without one (docs/multi-tenant.md 6.1): what needs the default space fails until
 * the row is fixed and the API restarts. A database it cannot read stops the start, as it would at
 * any other step. InstanceSetting and Space are global: the read needs no context.
 */
@Injectable()
export class DefaultSpaceLoader implements OnModuleInit {
  private readonly logger = new Logger(DefaultSpaceLoader.name);

  constructor(private readonly prisma: TenantPrisma) {}

  async onModuleInit(): Promise<void> {
    const id = await readDefaultSpaceId(this.prisma);
    setDefaultSpaceId(id);
    if (id === null) {
      this.logger.error(
        `No hay espacio por defecto: la fila ${DEFAULT_SPACE_SETTING} de InstanceSetting falta o nombra un espacio que no existe. ` +
          'El API arranca y cada usuario trabaja en el espacio del que es miembro, pero el logo de la pantalla de ingreso no se muestra ' +
          'y un superadministrador que no es miembro de ninguno no tiene dónde trabajar, hasta que la fila nombre un espacio y se reinicie.',
      );
    }
  }
}
