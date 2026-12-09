import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { DEFAULT_SPACE_SETTING, readDefaultSpaceId } from './default-space';

/**
 * What `currentSpaceId()` answers: undefined until `DefaultSpaceLoader` read it, null when the
 * installation has no default space.
 */
let defaultSpace: number | null | undefined;

/**
 * The space the work in progress belongs to: the `spaceId` every read and write of a team's data goes
 * with (the compound keys `spaceId_key`, `spaceId_priority`..., the `spaceId` of raw SQL).
 *
 * Phase 1B: the installation has one space, its default one (`InstanceSetting.defaultSpaceId`).
 * `DefaultSpaceLoader` reads it once, as the API starts, and it is kept: nothing changes it while the
 * API runs. So it can be called from a request and from the `onApplicationBootstrap` of a provider
 * (the seed), not from an `onModuleInit`, which may run before the read. Phase 1C replaces the body
 * with the space of the request (AsyncLocalStorage, docs/multi-tenant.md 3.1), with this same
 * signature: the callers do not change.
 *
 * Throws, never answers a space it is not sure of: before the read, and when there is no default
 * space. The request then fails with a 500 and the log says why.
 */
export function currentSpaceId(): number {
  if (defaultSpace === undefined) {
    throw new Error('Todavía no se leyó el espacio por defecto: currentSpaceId() se llamó antes de que DefaultSpaceLoader terminara.');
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
 * Sets what `currentSpaceId()` answers: `DefaultSpaceLoader` with what it read, and the unit tests that
 * run a service without the API (`setCurrentSpaceId(1)` before, `setCurrentSpaceId(undefined)` after).
 * Nothing else calls it.
 */
export function setCurrentSpaceId(id: number | null | undefined): void {
  defaultSpace = id;
}

/**
 * Reads the default space as the API starts, for `currentSpaceId()`. Without one it logs an error
 * and the API starts anyway, as the seed does without one (docs/multi-tenant.md 6.1): the requests
 * that need the space fail until the row is fixed and the API restarts. A database it cannot read
 * stops the start, as it would at any other step.
 */
@Injectable()
export class DefaultSpaceLoader implements OnModuleInit {
  private readonly logger = new Logger(DefaultSpaceLoader.name);

  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit(): Promise<void> {
    const id = await readDefaultSpaceId(this.prisma);
    setCurrentSpaceId(id);
    if (id === null) {
      this.logger.error(
        `No hay espacio por defecto: la fila ${DEFAULT_SPACE_SETTING} de InstanceSetting falta o nombra un espacio que no existe. ` +
          'El API arranca, pero no podrá leer ni guardar casos, catálogos ni configuración hasta que la fila nombre un espacio y se reinicie.',
      );
    }
  }
}
